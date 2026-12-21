import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, posix } from 'node:path'
import type { Client, SFTPWrapper } from 'ssh2'
import { afterEach, describe, expect, it } from 'vitest'
import { forAll, type Arbitrary, type Prng } from '../../../shared/testing/pbt.ts'
import { DEFAULTS, type PoolEngine, type PoolRecord } from '../src/engine/connection-pool.ts'
import { download, ensureRemoteDir, mapWithConcurrency, upload, walkLocalDir } from '../src/engine/sftp.ts'
import type { HostStore } from '../src/store.ts'

interface Deferred {
  promise: Promise<void>
  resolve: () => void
}

function deferred(): Deferred {
  let resolveFn: (() => void) | undefined
  const promise = new Promise<void>((resolve) => { resolveFn = resolve })
  return { promise, resolve: () => resolveFn?.() }
}

function yieldTurns(turns: number): Promise<void> {
  return new Promise<void>((resolve) => {
    const step = (left: number): void => {
      if (left <= 0) {
        resolve()
        return
      }
      setImmediate(() => step(left - 1))
    }
    step(turns)
  })
}

function scheduleTurns(turns: number, run: () => void): void {
  if (turns <= 1) {
    setImmediate(run)
    return
  }
  setImmediate(() => scheduleTurns(turns - 1, run))
}

async function waitForCondition(condition: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 1000; attempt += 1) {
    if (condition()) return
    await yieldTurns(1)
  }
  throw new Error('condition was not reached within 1000 event-loop turns')
}

function errnoError(code: string, path: string): NodeJS.ErrnoException {
  const error = new Error(code + ': ' + path) as NodeJS.ErrnoException
  error.code = code
  return error
}

interface FakeStats {
  isDirectory: () => boolean
  isFile: () => boolean
  size: number
}

interface TransferOpts {
  concurrency?: number
  fileSize?: number
  step?: (total: number, nb: number, fsize: number) => void
}

interface FakeSftpOptions {
  initialFiles?: Record<string, Uint8Array>
  initialDirs?: string[]
  statTurns?: number
  mkdirTurns?: number
  turnsForDst?: (dst: string) => number
  failForDst?: (dst: string) => Error | undefined
  gateForDst?: (dst: string) => Promise<void> | undefined
  failNextMkdir?: Map<string, number>
  onPutStart?: (dst: string) => void
  onPutError?: (dst: string, error: Error) => void
}

function makeStats(size: number, isDir: boolean): FakeStats {
  return { isDirectory: () => isDir, isFile: () => !isDir, size }
}

function createFakeSftp(options: FakeSftpOptions = {}) {
  const dirs = new Set<string>(['/', ...(options.initialDirs ?? [])])
  const files = new Map<string, Buffer>()
  for (const [path, data] of Object.entries(options.initialFiles ?? {})) files.set(path, Buffer.from(data))
  const mkdirPaths: string[] = []
  const statPaths: string[] = []
  const putOptions: TransferOpts[] = []
  const getOptions: TransferOpts[] = []
  const putStartOrder: string[] = []
  const putFinishOrder: string[] = []
  const state = {
    dirs,
    files,
    mkdirPaths,
    statPaths,
    putOptions,
    getOptions,
    putStartOrder,
    putFinishOrder,
    activePut: 0,
    maxActivePut: 0,
    endCalls: 0,
    getInternalFstat: 0,
  }
  const fake = {
    once: (_event: string, _listener: () => void) => fake,
    end: () => { state.endCalls += 1 },
    stat(path: string, cb: (error?: Error, stats?: FakeStats) => void) {
      statPaths.push(path)
      scheduleTurns(options.statTurns ?? 2, () => {
        const data = files.get(path)
        if (data !== undefined) cb(undefined, makeStats(data.length, false))
        else if (dirs.has(path)) cb(undefined, makeStats(0, true))
        else cb(errnoError('ENOENT', path))
      })
    },
    mkdir(path: string, cb: (error?: Error) => void) {
      mkdirPaths.push(path)
      scheduleTurns(options.mkdirTurns ?? 2, () => {
        const remaining = options.failNextMkdir?.get(path) ?? 0
        if (remaining > 0) {
          options.failNextMkdir?.set(path, remaining - 1)
          cb(errnoError('EACCES', path))
          return
        }
        if (!dirs.has(posix.dirname(path))) {
          cb(errnoError('ENOENT', posix.dirname(path)))
          return
        }
        if (dirs.has(path)) {
          cb(errnoError('EEXIST', path))
          return
        }
        dirs.add(path)
        cb()
      })
    },
    fastPut(src: string, dst: string, opts: TransferOpts, cb: (error?: Error) => void) {
      putOptions.push(opts)
      putStartOrder.push(dst)
      state.activePut += 1
      state.maxActivePut = Math.max(state.maxActivePut, state.activePut)
      options.onPutStart?.(dst)
      const execute = (): void => {
        state.activePut -= 1
        const injected = options.failForDst?.(dst)
        if (injected !== undefined) {
          options.onPutError?.(dst, injected)
          cb(injected)
          return
        }
        if (!dirs.has(posix.dirname(dst))) {
          cb(errnoError('ENOENT', posix.dirname(dst)))
          return
        }
        const data = readFileSync(src)
        files.set(dst, data)
        opts.step?.(data.length, data.length, data.length)
        putFinishOrder.push(dst)
        cb()
      }
      const afterGate = (): void => { scheduleTurns(options.turnsForDst?.(dst) ?? 4, execute) }
      void (options.gateForDst?.(dst) ?? Promise.resolve()).then(afterGate)
    },
    fastGet(src: string, dst: string, opts: TransferOpts, cb: (error?: Error) => void) {
      getOptions.push(opts)
      const knownSize = typeof opts.fileSize === 'number' && opts.fileSize > 0
      if (!knownSize) state.getInternalFstat += 1
      scheduleTurns(knownSize ? 3 : 5, () => {
        const data = files.get(src)
        if (data === undefined) {
          cb(errnoError('ENOENT', src))
            return
          }
          writeFileSync(dst, data)
          opts.step?.(data.length, data.length, data.length)
          cb()
      })
    },
  }
  return { sftp: fake as unknown as SFTPWrapper, state }
}

function engineWithSftp(sftp: SFTPWrapper, sftpConcurrency = DEFAULTS.sftpConcurrency): PoolEngine {
  const client = { sftp: (cb: (error: Error | undefined, sftp: unknown) => void) => cb(undefined, sftp) } as unknown as Client
  const record: PoolRecord = { client, hops: [], idleAt: Date.now(), pinned: false, broken: false, inFlight: 0 }
  return {
    store: { find: () => undefined } as unknown as HostStore,
    opts: { ...DEFAULTS, sftpConcurrency },
    pool: new Map([['host', record]]),
    acquireQueue: new Map(),
  }
}

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-ssh-sftp-par-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

function writeLocalFiles(root: string, entries: Array<{ rel: string; data: Uint8Array }>): void {
  for (const entry of entries) {
    const full = join(root, entry.rel)
    mkdirSync(dirname(full), { recursive: true })
    writeFileSync(full, entry.data)
  }
}

describe('SFTP parallel upload and transfer invariants', () => {
interface TreeFile {
  rel: string
  data: Uint8Array
  turns: number
}

interface TreeCase {
  remotePath: string
  initialDirs: string[]
  files: TreeFile[]
}

const DIR_POOL = ['.', 'a', 'b', 'a/deep', 'b/nested', 'c/x/y']
const REMOTE_POOL = ['/target', '/target/nested', '/target/a/b', '/target2/deep/x']

function generateTreeCase(rng: Prng): TreeCase {
  const count = rng.int(0, 32)
  const files: TreeFile[] = []
  for (let index = 0; index < count; index += 1) {
    const dir = rng.pick(DIR_POOL)
    const name = 'f' + index + '-' + rng.int(0, 99) + '.bin'
    const rel = dir === '.' ? name : dir + '/' + name
    const size = rng.bool(0.15) ? 0 : rng.int(1, 900)
    const data = new Uint8Array(size)
    for (let byte = 0; byte < size; byte += 1) data[byte] = rng.int(0, 255)
    files.push({ rel, data, turns: rng.int(1, 6) })
  }
  const base = rng.pick(REMOTE_POOL)
  const remotePath = rng.bool(0.3) ? base + '/' : base
  const initialDirs = rng.bool(0.5) ? ['/', base.split('/').slice(0, 2).join('/')] : ['/']
  return { remotePath, initialDirs, files }
}

function expectedRemoteDirs(remotePath: string, rels: readonly string[]): string[] {
  const base = remotePath.replace(/\/+$/, '')
  const dirs = new Set<string>(['/'])
  const addChain = (start: string): void => {
    let current = start
    while (!dirs.has(current)) {
      dirs.add(current)
      current = posix.dirname(current)
    }
  }
  addChain(base === '' ? '/' : base)
  for (const rel of rels) addChain(posix.dirname(base + '/' + rel))
  return [...dirs].sort()
}

  it('operator uploads 32 files to one directory with file concurrency capped at 4, one mkdir and intact bytes', async () => {
    // Given 32 local files in one subdirectory and an initially empty /remote/out tree
    const root = makeTempDir()
    const localDir = join(root, 'src')
    mkdirSync(join(localDir, 'batch'), { recursive: true })
    const entries = Array.from({ length: 32 }, (_, index) => ({
      rel: 'batch/f' + String(index).padStart(2, '0') + '.bin',
      data: Buffer.from('payload-' + index + '-' + 'x'.repeat(index * 3)),
    }))
    writeLocalFiles(localDir, entries)
    const expectedRels = walkLocalDir(localDir)
    const expectedDsts = expectedRels.map(rel => '/remote/out/' + rel)
    const { sftp, state } = createFakeSftp({
      initialDirs: ['/', '/remote'],
      turnsForDst: (dst) => {
        const index = expectedDsts.indexOf(dst)
        if (index >= 0 && index < 4) return [20, 14, 8, 4][index]!
        return 60
      },
    })
    const engine = engineWithSftp(sftp, 64)

    // When recursive upload runs against the in-memory SFTP server
    const outcome = await upload(engine, 'host', localDir, '/remote/out', true)

    // Then file concurrency peaks at 4, the shared directory is created once and bytes match input
    expect(state.maxActivePut).toBe(4)
    expect(state.maxActivePut).toBeLessThanOrEqual(4)
    expect(state.mkdirPaths).toEqual(['/remote/out', '/remote/out/batch'])
    expect(outcome).toEqual({ bytes: entries.reduce((sum, e) => sum + e.data.length, 0), files: 32 })
    const expectedRemote = new Map<string, Buffer>()
    for (const entry of entries) expectedRemote.set('/remote/out/' + entry.rel, Buffer.from(entry.data))
    expect(state.files).toEqual(expectedRemote)
    expect(state.putFinishOrder.slice(0, 4)).toEqual([expectedDsts[3], expectedDsts[2], expectedDsts[1], expectedDsts[0]])
    expect(state.endCalls).toBe(1)
  })

  it('operator returns per-item results in input order under out-of-order completion and handles empty input', async () => {
    // Given eight items whose completion order is driven manually out of input order
    const input = Array.from({ length: 8 }, (_, index) => 'item-' + index)
    const gates = Array.from({ length: 8 }, () => deferred())
    const started: number[] = []
    const completed: number[] = []

    // When the bounded pool runs with three workers and completions finish out of order
    const pending = mapWithConcurrency(input, 3, async (label, index) => {
      started.push(index)
      await gates[index]!.promise
      completed.push(index)
      return { index, label }
    })
    await waitForCondition(() => started.length === 3)
    gates[2]!.resolve()
    await waitForCondition(() => started.length === 4)
    for (const index of [7, 6, 5, 4]) gates[index]!.resolve()
    for (const index of [3, 1, 0]) {
      gates[index]!.resolve()
      await yieldTurns(2)
    }
    const results = await pending
    const emptyResults = await mapWithConcurrency<string, string>([], 4, async item => item)

    // Then result positions follow input indices rather than completion order
    expect(completed[0]).toBe(2)
    expect(completed).not.toEqual([0, 1, 2, 3, 4, 5, 6, 7])
    expect(results).toEqual(input.map((label, index) => ({ index, label })))
    expect(started).toHaveLength(8)
    expect(emptyResults).toEqual([])
  })

  it('operator preserves remote trees, bytes, unique mkdirs and result order across 120 random layouts', async () => {
    // Given 120 seeded random file trees with nested and colliding parent directories
    const root = makeTempDir()
    const arb: Arbitrary<TreeCase> = { generate: generateTreeCase }
    const cases: TreeCase[] = []
    // forAll predicates are synchronous, so collect seeded samples and verify them asynchronously below.
    const report = forAll(arb, (sample) => {
      cases.push(sample)
      return true
    }, { seed: 0x51f7a3c9, runs: 120 })

    // When each case is uploaded in parallel and compared with serial semantics
    for (let caseIndex = 0; caseIndex < cases.length; caseIndex += 1) {
      const sample = cases[caseIndex]!
      const localDir = join(root, 'case-' + caseIndex)
      mkdirSync(localDir, { recursive: true })
      writeLocalFiles(localDir, sample.files)
      const baseRemote = sample.remotePath.replace(/\/$/, '')
      const turnsByDst = new Map(sample.files.map(file => [baseRemote + '/' + file.rel, file.turns]))
      const { sftp, state } = createFakeSftp({
        initialDirs: sample.initialDirs,
        turnsForDst: dst => turnsByDst.get(dst) ?? 2,
      })
      const engine = engineWithSftp(sftp)
      const outcome = await upload(engine, 'host', localDir, sample.remotePath, true)
      const expectedBytes = sample.files.reduce((sum, file) => sum + file.data.length, 0)
      const expectedFiles = new Map<string, Buffer>()
      for (const file of sample.files) expectedFiles.set(baseRemote + '/' + file.rel, Buffer.from(file.data))
      const mkdirCounts = new Map<string, number>()
      for (const path of state.mkdirPaths) mkdirCounts.set(path, (mkdirCounts.get(path) ?? 0) + 1)
      const maxMkdirPerDir = Math.max(0, ...mkdirCounts.values())
      const ordered = await mapWithConcurrency(sample.files, 4, async (file) => {
        await yieldTurns(file.turns)
        return file.rel
      })

      // Then remote directories, file bytes, mkdir dedup and ordered results match the serial model
      expect(outcome).toEqual({ bytes: expectedBytes, files: sample.files.length })
      expect([...state.dirs].sort()).toEqual(expectedRemoteDirs(sample.remotePath, sample.files.map(file => file.rel)))
      expect(state.files).toEqual(expectedFiles)
      expect(maxMkdirPerDir).toBeLessThanOrEqual(1)
      expect(state.maxActivePut).toBeLessThanOrEqual(4)
      expect(state.maxActivePut).toBeGreaterThanOrEqual(sample.files.length > 0 ? 1 : 0)
      expect(ordered).toEqual(sample.files.map(file => file.rel))
    }
    expect(report.passed).toBe(120)
    expect(cases).toHaveLength(120)
  }, 45000)

  it('operator shares one in-flight mkdir promise among concurrent callers of the same directory', async () => {
    // Given a remote server with /remote present and a shared empty directory cache
    const { sftp, state } = createFakeSftp({ initialDirs: ['/', '/remote'], mkdirTurns: 4 })
    const ensured = new Map<string, Promise<void>>()

    // When eight concurrent callers ensure the same multi-segment directory before the first settles
    const promises = Array.from({ length: 8 }, () => ensureRemoteDir(sftp, '/remote/shared/deep', ensured))
    const sameReference = promises.every(promise => promise === promises[0])
    await Promise.all(promises)

    // Then all callers receive the identical promise and mkdir runs exactly once
    expect(sameReference).toBe(true)
    expect(state.mkdirPaths.filter(path => path === '/remote/shared/deep')).toEqual(['/remote/shared/deep'])
    expect(state.mkdirPaths.filter(path => path === '/remote/shared')).toEqual(['/remote/shared'])
    expect(ensured.has('/remote/shared/deep')).toBe(true)
    expect(state.dirs.has('/remote/shared/deep')).toBe(true)
  })

  it('operator evicts rejected mkdir promises from cache for retry without unhandled rejections', async () => {
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown): void => { unhandled.push(reason) }
    process.on('unhandledRejection', onUnhandled)
    try {
      // Given /remote/flaky fails its first mkdir attempt with EACCES and shares a cache
      const { sftp, state } = createFakeSftp({
        initialDirs: ['/', '/remote'],
        failNextMkdir: new Map([['/remote/flaky', 1]]),
      })
      const ensured = new Map<string, Promise<void>>()

      // When two concurrent callers share the failing promise and later retry after rejection
      const first = ensureRemoteDir(sftp, '/remote/flaky', ensured)
      const second = ensureRemoteDir(sftp, '/remote/flaky', ensured)
      const settled = await Promise.allSettled([first, second])
      await yieldTurns(3)
      const cachedAfterFailure = ensured.has('/remote/flaky')
      await ensureRemoteDir(sftp, '/remote/flaky', ensured)

      // Then both fail cleanly, the rejected entry is evicted and the retry creates the directory
      expect(settled.map(result => result.status)).toEqual(['rejected', 'rejected'])
      expect((settled[0] as PromiseRejectedResult).reason.message).toContain('EACCES')
      expect(cachedAfterFailure).toBe(false)
      expect(ensured.has('/remote/flaky')).toBe(true)
      expect(state.dirs.has('/remote/flaky')).toBe(true)
      expect(state.mkdirPaths.filter(path => path === '/remote/flaky')).toEqual(['/remote/flaky', '/remote/flaky'])
      expect(unhandled).toEqual([])
    } finally {
      process.removeListener('unhandledRejection', onUnhandled)
    }
  })

  it('operator stops starting new uploads on file 5 failure, drains started tasks and throws the original error', async () => {
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown): void => { unhandled.push(reason) }
    process.on('unhandledRejection', onUnhandled)
    try {
      // Given 12 files where file index 4 (the fifth file) fails while peers stay blocked on gates
      const root = makeTempDir()
      const localDir = join(root, 'src')
      writeLocalFiles(localDir, Array.from({ length: 12 }, (_, index) => ({
        rel: 'batch/f' + String(index).padStart(2, '0') + '.bin',
        data: Buffer.from('data-' + index),
      })))
      const expectedDsts = walkLocalDir(localDir).map(rel => '/remote/out/' + rel)
      const boom = new Error('injected fastPut failure on fifth file')
      const gates = Array.from({ length: 12 }, () => deferred())
      const failureSeen = deferred()
      const started: string[] = []
      const { sftp, state } = createFakeSftp({
        initialDirs: ['/', '/remote'],
        turnsForDst: () => 1,
        gateForDst: (dst) => {
          const index = expectedDsts.indexOf(dst)
          return index >= 0 && index < 4 ? gates[index]!.promise : undefined
        },
        failForDst: dst => (dst === expectedDsts[4] ? boom : undefined),
        onPutStart: dst => started.push(dst),
        onPutError: (dst) => { if (dst === expectedDsts[4]) failureSeen.resolve() },
      })
      const engine = engineWithSftp(sftp)

      // When the fifth file rejects while three earlier uploads are still in flight
      let settledFlag = false
      const observed = upload(engine, 'host', localDir, '/remote/out', true).then(
        value => ({ ok: true as const, error: undefined as unknown, value }),
        (error: unknown) => ({ ok: false as const, error, value: undefined }),
      )
      void observed.then(() => { settledFlag = true })
      await waitForCondition(() => started.length === 4)
      gates[0]!.resolve()
      await failureSeen.promise
      await yieldTurns(3)
      const settledWhileDraining = settledFlag
      const activeWhileDraining = state.activePut
      for (const index of [1, 2, 3]) gates[index]!.resolve()
      const result = await observed
      await yieldTurns(3)

      // Then no file after index 4 starts, started uploads drain and the original error is thrown once
      expect(settledWhileDraining).toBe(false)
      expect(activeWhileDraining).toBe(3)
      expect(result.ok).toBe(false)
      expect(result.error).toBe(boom)
      expect(started).toEqual(expectedDsts.slice(0, 5))
      expect(state.putStartOrder).toEqual(expectedDsts.slice(0, 5))
      expect(state.activePut).toBe(0)
      expect(state.maxActivePut).toBeLessThanOrEqual(4)
      expect(state.endCalls).toBe(1)
      expect(unhandled).toEqual([])
    } finally {
      process.removeListener('unhandledRejection', onUnhandled)
    }
  })

  it('operator passes remote fileSize and explicit concurrency to fastGet without extra stat round trips', async () => {
    // Given a 100000-byte remote file and explicit sftpConcurrency values of 7 and 1
    const root = makeTempDir()
    const remoteBytes = Buffer.from(Array.from({ length: 100_000 }, (_, i) => i % 251))
    const remotePath = '/remote/blob.bin'
    const { sftp, state } = createFakeSftp({ initialFiles: { [remotePath]: remoteBytes }, initialDirs: ['/', '/remote'] })

    // When download runs with concurrency 7 and then with concurrency 1
    const out7 = join(root, 'out7', 'blob.bin')
    const out1 = join(root, 'out1', 'blob.bin')
    const result7 = await download(engineWithSftp(sftp, 7), 'host', remotePath, out7)
    const result1 = await download(engineWithSftp(sftp, 1), 'host', remotePath, out1)

    // Then fastGet receives fileSize and exact concurrency, chunkSize stays default and stat runs once per download
    expect(result7).toEqual({ bytes: 100_000 })
    expect(result1).toEqual({ bytes: 100_000 })
    expect(readFileSync(out7)).toEqual(remoteBytes)
    expect(readFileSync(out1)).toEqual(remoteBytes)
    expect(state.getOptions).toHaveLength(2)
    expect(state.getOptions[0]?.concurrency).toBe(7)
    expect(state.getOptions[0]?.fileSize).toBe(100_000)
    expect(state.getOptions[1]?.concurrency).toBe(1)
    expect(state.getOptions[1]?.fileSize).toBe(100_000)
    expect(Object.keys(state.getOptions[0] ?? {}).sort()).toEqual(['concurrency', 'fileSize', 'step'])
    expect(state.getInternalFstat).toBe(0)
    expect(state.statPaths).toEqual([remotePath, remotePath])
    expect(state.endCalls).toBe(2)
  })

  it('operator clamps sftpConcurrency into 1..256, preserves explicit 1 and defaults non-finite values to 64', async () => {
    // Given single-file uploads configured with valid, small, out-of-range and non-finite concurrency values
    const root = makeTempDir()
    const src = join(root, 'single.bin')
    writeFileSync(src, 'hello')
    const inputs = [1, 3, 0, -5, 2.7, Number.NaN, Number.POSITIVE_INFINITY, 10_000]
    const { sftp, state } = createFakeSftp({ initialDirs: ['/', '/remote'] })
    const outcomes: Array<{ bytes: number; files: number }> = []

    // When each configured concurrency value is passed through upload to fastPut
    for (const concurrency of inputs) {
      outcomes.push(await upload(engineWithSftp(sftp, concurrency), 'host', src, '/remote/out.bin', false))
    }

    // Then 1 stays 1, invalid numbers normalize safely and only concurrency plus step are passed to ssh2
    expect(DEFAULTS.sftpConcurrency).toBe(64)
    expect(inputs.map((_, index) => state.putOptions[index]?.concurrency)).toEqual([1, 3, 1, 1, 2, 64, 64, 256])
    expect(state.putOptions.map(opts => Object.keys(opts).sort())).toEqual(inputs.map(() => ['concurrency', 'step']))
    expect(outcomes).toEqual(inputs.map(() => ({ bytes: 5, files: 1 })))
  })
})
