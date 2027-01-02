import { EventEmitter } from 'node:events'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { validateJsonSchemaValue } from '@deepseek-ai/dsh-tools'
import { afterEach, describe, expect, it } from 'vitest'
import { forAll, type Arbitrary } from '../../../shared/testing/pbt.ts'
import type { PoolEngine } from '../src/engine/connection-pool.ts'
import { execStreamCommand } from '../src/engine/stream-exec.ts'
import { OverflowStore, planToolCallGroupCleanup } from '../src/engine/overflow-store.ts'
import type { ClusterResult, ExecResult } from '../src/protocol.ts'
import type { SshEngine } from '../src/engine.ts'
import { sshClusterTool, sshExecTool } from '../src/tools.ts'

const dirs: string[] = []
const stores: OverflowStore[] = []

afterEach(() => {
  for (const store of stores.splice(0)) store.dispose()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-ssh-overflow-test-'))
  dirs.push(dir)
  return dir
}

function trackedStore(options: ConstructorParameters<typeof OverflowStore>[0] = {}): OverflowStore {
  const store = new OverflowStore(options)
  stores.push(store)
  return store
}

function execCtx(callId?: string): never {
  return {
    ...(callId === undefined ? {} : { callId }),
    signal: new AbortController().signal,
  } as never
}

function fakeExecEngine(result: Partial<ExecResult>, clusterRows?: ClusterResult[]): SshEngine {
  return {
    async exec(): Promise<ExecResult> {
      return { success: true, exitCode: 0, timedOut: false, stdout: '', stderr: '', durationMs: 5, ...result }
    },
    async cluster(): Promise<ClusterResult[]> {
      return clusterRows ?? []
    },
  } as unknown as SshEngine
}

describe('OverflowStore: toolCallId-boundary retention and private spill files', () => {
  it('operator keeps newest N toolCallId groups and deletes older overflow files as one group', () => {
    // Given an overflow store keeping the newest 3 toolCallId groups
    const dir = tempDir()
    const store = trackedStore({ dir, keepToolCalls: 3 })
    const c1a = store.save('call-1', 'stdout', 'c1-stdout-body')
    const c1b = store.save('call-1', 'stderr', 'c1-stderr-body')
    const c2 = store.save('call-2', 'stdout', 'c2-body')
    // When a fourth toolCallId group is written
    const c3 = store.save('call-3', 'stdout', 'c3-body')
    const c4 = store.save('call-4', 'stdout', 'c4-body')
    // Then call-1 has both of its files deleted atomically while the newest 3 groups survive
    expect(typeof c1a).toBe('string')
    expect(typeof c1b).toBe('string')
    expect(c1a !== undefined && existsSync(c1a)).toBe(false)
    expect(c1b !== undefined && existsSync(c1b)).toBe(false)
    expect(store.trackedGroupCount).toBe(3)
    expect(store.trackedFileCount).toBe(3)
    for (const path of [c2, c3, c4]) {
      expect(path !== undefined && existsSync(path)).toBe(true)
    }
    expect(c2 !== undefined ? readFileSync(c2, 'utf8') : '').toBe('c2-body')
  })

  it('operator refreshes group recency by toolCallId so touching a group protects all its files', () => {
    // Given call-a and call-b groups with two files in call-a
    const dir = tempDir()
    const store = trackedStore({ dir, keepToolCalls: 2 })
    const a1 = store.save('call-a', 'stdout', 'a1')
    store.save('call-b', 'stdout', 'b1')
    // When call-a receives another stream and then call-c arrives
    const a2 = store.save('call-a', 'stderr', 'a2')
    store.save('call-c', 'stdout', 'c1')
    // Then least-recently-written call-b is pruned while both call-a files survive
    expect(a1 !== undefined && existsSync(a1)).toBe(true)
    expect(a2 !== undefined && existsSync(a2)).toBe(true)
    expect(store.trackedGroupCount).toBe(2)
    expect(store.trackedFileCount).toBe(3)
  })

  it('operator gates cleanup on minimum reclaimed bytes only when expired bytes reach it', () => {
    // Given three ordered toolCallId groups where expired bytes are below or above the threshold
    const groups = [{ key: 'call:a', bytes: 100 }, { key: 'call:b', bytes: 9000 }, { key: 'call:c', bytes: 50 }]
    // When planning cleanup with keepToolCalls 1 and minClearBytes 8000
    // Then expired bytes below the threshold keep everything and bytes at or above it clear the expired boundary
    expect(planToolCallGroupCleanup(groups, { keepToolCalls: 2, minClearBytes: 101 })).toEqual([])
    expect(planToolCallGroupCleanup(groups, { keepToolCalls: 2, minClearBytes: 100 })).toEqual(['call:a'])
    expect(planToolCallGroupCleanup(groups, { keepToolCalls: 1, minClearBytes: 9101 })).toEqual([])
    expect(planToolCallGroupCleanup(groups, { keepToolCalls: 1, minClearBytes: 9100 })).toEqual(['call:a', 'call:b'])
  })

  it('operator writes overflow to a private temp directory and removes it on dispose', () => {
    // Given a default private overflow store
    const store = trackedStore({ labelPrefix: 'dsh-ssh-test' })
    // When a payload spills to disk
    const path = store.save('call-private', 'stdout', 'secret-ish payload')
    const savedDir = store.directory
    if (path === undefined || savedDir === undefined) throw new Error('overflow file was not saved')
    // Then the file is readable in the store until disposal and private on POSIX
    expect(dirname(path)).toBe(savedDir)
    expect(readFileSync(path, 'utf8')).toBe('secret-ish payload')
    if (process.platform !== 'win32') {
      expect(statSync(path).mode & 0o777).toBe(0o600)
      expect(statSync(savedDir).mode & 0o777).toBe(0o700)
    }
    store.dispose()
    expect(existsSync(path)).toBe(false)
    expect(existsSync(savedDir)).toBe(false)
    expect(store.save('call-late', 'stdout', 'late')).toBeUndefined()
  })

  it('operator keeps real on-disk groups matching an LRU model across random toolCallId sequences', () => {
    // Given a deterministic generator of toolCallId write sequences and keep bounds
    const ids = ['t1', 't2', 't3', 't4', 't5']
    const arb: Arbitrary<{ keep: number; ops: { id: string; body: string }[] }> = {
      generate(rng) {
        const keep = rng.int(1, 4)
        const length = rng.int(1, 14)
        const ops: { id: string; body: string }[] = []
        for (let i = 0; i < length; i += 1) {
          ops.push({ id: rng.pick(ids), body: 'payload-' + rng.int(1, 99999) + '-' + i })
        }
        return { keep, ops }
      },
    }
    // When applying each sequence to a fresh store and comparing against an LRU oracle
    const report = forAll(arb, ({ keep, ops }) => {
      const dir = tempDir()
      const store = new OverflowStore({ dir, keepToolCalls: keep })
      try {
        const lru: string[] = []
        const writtenByGroup = new Map<string, string[]>()
        const allWritten: string[] = []
        for (const op of ops) {
          const path = store.save(op.id, 'out', op.body)
          if (path === undefined) return false
          allWritten.push(path)
          const prevIdx = lru.indexOf(op.id)
          const wasAlive = prevIdx >= 0
          if (wasAlive) lru.splice(prevIdx, 1)
          lru.push(op.id)
          const evicted = lru.length > keep ? lru.splice(0, lru.length - keep) : []
          for (const key of evicted) writtenByGroup.delete(key)
          const list = wasAlive ? (writtenByGroup.get(op.id) ?? []) : []
          list.push(path)
          writtenByGroup.set(op.id, list)
          let liveCount = 0
          for (const paths of writtenByGroup.values()) liveCount += paths.length
          if (store.trackedGroupCount !== lru.length || writtenByGroup.size !== lru.length) return false
          if (store.trackedFileCount !== liveCount) return false
          for (const candidate of allWritten) {
            const shouldExist = [...writtenByGroup.values()].some(paths => paths.includes(candidate))
            if (existsSync(candidate) !== shouldExist) return false
          }
        }
      } finally {
        store.dispose()
      }
      return readdirSync(dir).length === 0

    }, { seed: 20261226, runs: 40 })
    // Then every generated run holds the oracle invariant without leaking files
    expect(report.passed).toBe(40)
  })
})

describe('ssh_exec and ssh_cluster overflow truncation', () => {
  it('operator tail-truncates long ssh_exec stdout at the byte threshold and returns a full overflow file', async () => {
    // Given an ssh_exec tool with a small inline byte budget and an overflow store
    const store = trackedStore({ dir: tempDir(), keepToolCalls: 3 })
    const fullOut = 'HEAD-LINE\n' + 'x'.repeat(2000) + '\nTAIL-LINE'
    const tool = sshExecTool(fakeExecEngine({ stdout: fullOut, stderr: 'short-err' }), { maxInlineBytes: 256, overflowStore: store })
    // When executing ssh_exec
    const value = await tool.execute({ alias: 'box', command: 'noisy' }, execCtx('call-long-1')) as Record<string, unknown>
    const overflowPath = value.overflowPath as string
    const overflowText = readFileSync(overflowPath, 'utf8')
    // Then inline stdout is a UTF-8 tail within budget, stderr is untouched, and the file holds the full output
    expect(value.truncated).toBe(true)
    expect(typeof overflowPath).toBe('string')
    expect(existsSync(overflowPath)).toBe(true)
    expect(Buffer.byteLength(String(value.stdout), 'utf8')).toBeLessThanOrEqual(256)
    expect(String(value.stdout).endsWith('TAIL-LINE')).toBe(true)
    expect(String(value.stdout).startsWith('HEAD-LINE')).toBe(false)
    expect(value.stderr).toBe('short-err')
    expect(overflowText).toContain(fullOut)
    expect(overflowText).toContain('short-err')
    expect(validateJsonSchemaValue(tool.output.schema, value as never)).toEqual([])
    const rendered = tool.output.render({} as never, value as never)
    expect(rendered[0]?.type === 'text' ? rendered[0].text : '').toContain(overflowPath)
  })

  it('operator returns short ssh_exec output unchanged and writes no overflow file', async () => {
    // Given an ssh_exec tool and a short command result
    const store = trackedStore({ dir: tempDir() })
    const raw: ExecResult = { success: true, exitCode: 0, timedOut: false, stdout: 'ok\n', stderr: '', durationMs: 3 }
    const tool = sshExecTool(fakeExecEngine(raw), { maxInlineBytes: 1024, overflowStore: store })
    // When executing ssh_exec
    const value = await tool.execute({ alias: 'box', command: 'true' }, execCtx('call-short'))
    // Then the result is identical to the engine result and nothing touched disk
    expect(value).toEqual(raw)
    expect(store.trackedFileCount).toBe(0)
    expect(readdirSync(store.directory ?? '')).toEqual([])
  })

  it('operator reports truncated inline output without a pointer when overflow persistence fails', async () => {
    // Given a store whose save fails
    const failingStore = { save: (): undefined => undefined } as unknown as OverflowStore
    const tool = sshExecTool(fakeExecEngine({ stdout: 'z'.repeat(500) }), { maxInlineBytes: 128, overflowStore: failingStore })
    // When executing ssh_exec
    const value = await tool.execute({ alias: 'box', command: 'noisy' }, execCtx('call-fail')) as Record<string, unknown>
    // Then truncated is true, overflowPath is absent rather than dangling, and render says so
    expect(value.truncated).toBe(true)
    expect('overflowPath' in value).toBe(false)
    expect(validateJsonSchemaValue(tool.output.schema, value as never)).toEqual([])
    const rendered = tool.output.render({} as never, value as never)
    expect(rendered[0]?.type === 'text' ? rendered[0].text : '').toContain('overflow file unavailable')
  })

  it('operator prunes older ssh_exec overflow files by exec.callId keeping only the newest N calls', async () => {
    // Given an ssh_exec tool wired to a store that keeps the newest 2 toolCallIds
    const store = trackedStore({ dir: tempDir(), keepToolCalls: 2 })
    const tool = sshExecTool(fakeExecEngine({ stdout: 'y'.repeat(600) }), { maxInlineBytes: 128, overflowStore: store })
    const paths: string[] = []
    // When four distinct toolCallIds each overflow once
    for (const callId of ['call-1', 'call-2', 'call-3', 'call-4']) {
      const value = await tool.execute({ alias: 'box', command: 'noisy' }, execCtx(callId)) as { overflowPath?: string }
      if (value.overflowPath !== undefined) paths.push(value.overflowPath)
    }
    // Then only the last two toolCallIds still have files on disk
    expect(paths).toHaveLength(4)
    expect(existsSync(paths[0] ?? '')).toBe(false)
    expect(existsSync(paths[1] ?? '')).toBe(false)
    expect(existsSync(paths[2] ?? '')).toBe(true)
    expect(existsSync(paths[3] ?? '')).toBe(true)
  })

  it('operator bounds ssh_cluster per-host outputs under one shared toolCallId group and renders pointers', async () => {
    // Given a cluster result where two hosts exceed the inline budget
    const store = trackedStore({ dir: tempDir(), keepToolCalls: 1 })
    const oldPath = store.save('call-old-1', 'old', 'old-1')
    const oldPath2 = store.save('call-old-2', 'old', 'old-2')
    const rows: ClusterResult[] = [
      { alias: 'a', ok: true, exitCode: 0, stdout: 'A'.repeat(400), stderr: '', durationMs: 2 },
      { alias: 'b', ok: true, exitCode: 0, stdout: 'B'.repeat(400), stderr: 'berr', durationMs: 2 },
    ]
    const tool = sshClusterTool(fakeExecEngine({}, rows), { maxInlineBytes: 128, overflowStore: store })
    // When executing ssh_cluster
    const value = await tool.execute({ aliases: ['a', 'b'], command: 'noisy' }, execCtx('call-cluster-1')) as { results: Array<ClusterResult & { overflowPath?: string }> }
    const outPaths = value.results.map(row => row.overflowPath ?? '')
    // Then both host files survive under one group while both older toolCallId groups are evicted
    expect(outPaths[0] !== '' && existsSync(outPaths[0])).toBe(true)
    expect(outPaths[1] !== '' && existsSync(outPaths[1])).toBe(true)
    expect(oldPath !== undefined && existsSync(oldPath)).toBe(false)
    expect(oldPath2 !== undefined && existsSync(oldPath2)).toBe(false)
    expect(store.trackedGroupCount).toBe(1)
    expect(store.trackedFileCount).toBe(2)
    expect(validateJsonSchemaValue(tool.output.schema, value as never)).toEqual([])
    const rendered = tool.output.render({} as never, value as never)
    const text = rendered[0]?.type === 'text' ? rendered[0].text : ''
    expect(text).toContain(outPaths[0] ?? '')
    expect(text).toContain(outPaths[1] ?? '')
  })
})

function fakeStreamingEngine(chunks: Buffer[], stderrChunks: Buffer[]): PoolEngine {
  const client = {
    exec(_command: string, cb: (error: undefined, stream: unknown) => void) {
      const stream = new EventEmitter() as EventEmitter & Record<string, unknown>
      stream.stderr = new EventEmitter()
      stream.write = (): boolean => true
      stream.end = (): void => undefined
      stream.close = (): void => undefined
      stream.destroy = (): void => undefined
      stream.signal = (): void => undefined
      cb(undefined, stream)
      queueMicrotask(() => {
        for (const chunk of chunks) stream.emit('data', chunk)
        for (const chunk of stderrChunks) (stream.stderr as EventEmitter).emit('data', chunk)
        stream.emit('close', 0)
      })
    },
  }
  return {
    pool: new Map([['fake-host', { client, hops: [], idleAt: 0, pinned: true, broken: false, inFlight: 0 }]]),
    acquireQueue: new Map(),
  } as unknown as PoolEngine
}

describe('execStreamCommand optional overflow spill', () => {
  it('operator spills complete stdout and stderr streams to overflow files once buffers overflow', async () => {
    // Given stream chunks that exceed tiny stdout and stderr caps and an overflow store
    const store = trackedStore({ dir: tempDir() })
    const engine = fakeStreamingEngine(
      [Buffer.from('first-'), Buffer.from('second-'), Buffer.from('third-tail')],
      [Buffer.from('err-one-'), Buffer.from('err-two-tail')],
    )
    // When running execStreamCommand with overflow enabled and maxStdoutBytes 10, maxStderrBytes 12
    const result = await execStreamCommand(engine, 'fake-host', 'cat', {
      maxStdoutBytes: 10,
      maxStderrBytes: 12,
      overflow: { store, toolCallId: 'call-stream-1' },
    })
    // Then result flags truncation and both overflow files hold the complete uncut streams
    expect(result.truncated).toBe(true)
    expect(result.stdoutOverflowPath !== undefined && existsSync(result.stdoutOverflowPath)).toBe(true)
    expect(result.stderrOverflowPath !== undefined && existsSync(result.stderrOverflowPath)).toBe(true)
    expect(result.stdoutOverflowPath !== undefined ? readFileSync(result.stdoutOverflowPath, 'utf8') : '').toBe('first-second-third-tail')
    expect(result.stderrOverflowPath !== undefined ? readFileSync(result.stderrOverflowPath, 'utf8') : '').toBe('err-one-err-two-tail')
  })

  it('operator writes no overflow files for streams below caps or when overflow is not configured', async () => {
    // Given small streams and a store only attached when explicitly requested
    const store = trackedStore({ dir: tempDir() })
    const smallEngine = fakeStreamingEngine([Buffer.from('tiny')], [])
    // When running once below cap with overflow configured and once large without overflow option
    const below = await execStreamCommand(smallEngine, 'fake-host', 'cat', { overflow: { store, toolCallId: 'call-small' } })
    const noOpt = await execStreamCommand(fakeStreamingEngine([Buffer.from('0123456789abcdef')], []), 'fake-host', 'cat', { maxStdoutBytes: 4 })
    // Then no overflow paths are returned and no directory was created
    expect(below.stdoutOverflowPath).toBeUndefined()
    expect(noOpt.truncated).toBe(true)
    expect(noOpt.stdoutOverflowPath).toBeUndefined()
    expect(store.trackedFileCount).toBe(0)
    expect(readdirSync(store.directory ?? '')).toEqual([])
  })
})
