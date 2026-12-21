import { Socket } from 'node:net'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createPrng } from '../../../shared/testing/pbt.ts'
import type { SshEngine, StreamExecOptions, StreamExecResult } from '../src/engine.ts'
import type { ExecChannel } from '../src/engine/stream-exec.ts'
import { connectClient } from '../src/engine/connection-pool.ts'
import type { RemoteSessionPage, SshHostSummary } from '../src/protocol.ts'
import { RemoteProjectsConfigStore } from '../src/remote-projects/config-store.ts'
import { RemoteProjectsManager } from '../src/remote-projects/manager.ts'
import { ENVELOPE_PREFIX } from '../src/remote-projects/remote-scripts.ts'
import { RemoteProbeWorker } from '../src/remote-projects/worker.ts'
import { TestSshServer, TEST_PASSWORD, TEST_USER } from './helpers/ssh-server.ts'

const tempDirs: string[] = []

afterEach(() => {
  vi.useRealTimers()
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function okStream(stdout: Buffer | string): StreamExecResult {
  return {
    success: true,
    exitCode: 0,
    timedOut: false,
    cancelled: false,
    stdout: Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout, 'utf8'),
    stderr: '',
    durationMs: 1,
    truncated: false,
  }
}

function hostSummary(alias: string): SshHostSummary {
  return {
    alias,
    host: alias + '.lan',
    port: 22,
    user: 'operator',
    auth: 'key',
    keyReady: true,
    proxyJump: [],
    forwardAgent: false,
    tags: [],
    createdAt: 1700000000000,
    updatedAt: 1700000000000,
  }
}

interface FakeChannel {
  channel: ExecChannel
  writes: string[]
  emitData: (chunk: Buffer) => void
}

function makeFakeChannel(): FakeChannel {
  const dataListeners = new Set<(chunk: Buffer) => void>()
  const state = { closed: false }
  const box: FakeChannel = {
    writes: [],
    emitData: (chunk: Buffer) => { for (const cb of [...dataListeners]) cb(chunk) },
    channel: {
      write: (data: string | Buffer) => { box.writes.push(data.toString()); return true },
      end: () => undefined,
      close: () => { state.closed = true },
      get closed() { return state.closed },
      onData: (cb: (chunk: Buffer) => void) => { dataListeners.add(cb) },
      onStderr: () => undefined,
      onError: () => undefined,
      onClose: () => undefined,
    },
  }
  return box
}

function makeWorkerEngine() {
  const channels: FakeChannel[] = []
  let tempSeq = 0
  const engine = {
    exec: async () => {
      tempSeq += 1
      return { success: true, stdout: '/tmp/fake-worker-' + String(tempSeq) + '.cjs\n', stderr: '', exitCode: 0, durationMs: 1 }
    },
    execStream: async () => okStream(''),
    openExecChannel: async () => {
      const ch = makeFakeChannel()
      channels.push(ch)
      setImmediate(() => { ch.emitData(Buffer.from(ENVELOPE_PREFIX + 'ready:raw:{}\n')) })
      return ch.channel
    },
  }
  return { engine, channels }
}

async function flushUntil(predicate: () => boolean, maxTurns = 200): Promise<void> {
  for (let i = 0; i < maxTurns && !predicate(); i += 1) await new Promise<void>((resolve) => { setImmediate(resolve) })
}

function randomText(rng: ReturnType<typeof createPrng>, maxLen: number): string {
  const pieces = ['a', '\u4e2d', '\u{1f680}', '\u00e9', String.fromCharCode(92), '"', String.fromCharCode(39), '\n', '\t', '$', String.fromCharCode(96), ' ', '0', '9']
  const n = rng.int(0, maxLen)
  let out = ''
  for (let i = 0; i < n; i += 1) out += rng.pick(pieces)
  return out
}

function makePage(opts: { running: boolean; unchanged?: boolean; tag: string }): RemoteSessionPage {
  const unchanged = opts.unchanged === true
  return {
    alias: 'h',
    sessionId: 's1',
    fileVersion: opts.tag,
    unchanged,
    items: unchanged ? [] : [{ kind: 'user', seq: 6, time: 1, text: opts.tag }],
    earliestSeq: unchanged ? null : 6,
    latestSeq: unchanged ? 5 : 6,
    hasMoreBefore: false,
    totalItems: unchanged ? 0 : 1,
    running: opts.running,
    transport: { mode: unchanged ? 'unchanged' : 'remote-projected', compressed: false, wireBytes: 16, durationMs: 1 },
  }
}

class TrackingSocket extends Socket {
  readonly noDelayCalls: boolean[] = []
  override setNoDelay(noDelay = true): this {
    this.noDelayCalls.push(noDelay)
    return super.setNoDelay(noDelay)
  }
}

describe('transport framing, TCP_NODELAY and session read lifecycle properties', () => {
  it('operator feeding randomized chunk boundaries of mixed raw and gzip worker frames resolves each request with its exact payload', async () => {
    // Given seeded request payloads with multi-byte text, quotes, whitespace and large pads
    const rng = createPrng(0x71f00d01)
    let resolvedCount = 0
    for (let trial = 0; trial < 20; trial += 1) {
      const count = rng.int(1, 20)
      const specs = Array.from({ length: count }, (_, i) => {
        const big = trial % 4 === 0 && i === 0
        return {
          index: i,
          payload: { index: i, text: randomText(rng, 300), pad: big ? 'x'.repeat(2 * 1024 * 1024) : randomText(rng, 120) },
          gz: rng.bool(0.5),
        }
      })
      const fake = makeWorkerEngine()
      const worker = new RemoteProbeWorker(fake.engine as unknown as SshEngine, 'h')
      const requests = specs.map(s => worker.requestEnvelope('probe', { index: s.index }, 30_000))
      try {
        // When responses return shuffled with banners and blank lines across random byte splits
        await flushUntil(() => (fake.channels[0]?.writes.length ?? 0) >= count)
        const ch = fake.channels[0]
        if (ch === undefined) throw new Error('worker channel missing')
        const inbox = ch.writes.map(w => JSON.parse(w) as { id: number })
        const ordered = [...inbox]
        for (let i = ordered.length - 1; i > 0; i -= 1) {
          const j = rng.int(0, i)
          const tmp = ordered[i]!
          ordered[i] = ordered[j]!
          ordered[j] = tmp
        }
        let wire = 'Welcome to remote host\n\n'
        for (const msg of ordered) {
          const spec = specs[msg.id - 1]!
          const body = spec.gz
            ? 'gz:' + gzipSync(Buffer.from(JSON.stringify(spec.payload), 'utf8')).toString('base64')
            : 'raw:' + JSON.stringify(spec.payload)
          wire += ' \n' + ENVELOPE_PREFIX + String(msg.id) + ':' + body + '\n\n  \n'
        }
        const bytes = Buffer.from(wire, 'utf8')
        let offset = 0
        while (offset < bytes.length) {
          const step = rng.pick([1, 2, 3, 17, 257, 4096, 65536])
          ch.emitData(bytes.subarray(offset, Math.min(bytes.length, offset + step)))
          offset += step
        }
        const results = await Promise.all(requests)
        // Then each request resolves with its own payload and compression flag, keeping channel alive
        expect(results).toHaveLength(count)
        for (let i = 0; i < results.length; i += 1) {
          const idx = (results[i]!.payload as { index: number }).index
          const exp = { payload: specs[idx]!.payload, compressed: specs[idx]!.gz }
          expect(results[i]!.payload).toEqual(exp.payload)
          expect(results[i]!.compressed).toBe(exp.compressed)
          resolvedCount += 1
        }
        expect(worker.alive).toBe(true)
      } finally {
        worker.dispose()
      }
    }
    expect(resolvedCount).toBeGreaterThan(0)
  })

  it('operator sending worker lines at or over the character cap resolves at cap and closes channel over cap', async () => {
    // Given lines whose exact length before newline is at or one above the 64 MiB cap
    const cap = 64 * 1024 * 1024
    const head = ENVELOPE_PREFIX + '1:raw:{"pad":"'
    const tail = '"}'
    const lengths: number[] = []
    for (const extra of [0, 1]) {
      const fake = makeWorkerEngine()
      const worker = new RemoteProbeWorker(fake.engine as unknown as SshEngine, 'h')
      const padLen = cap - head.length - tail.length - 1 + extra
      const frame = Buffer.from(head + 'x'.repeat(padLen) + tail + '\n', 'utf8')
      try {
        // When feeding the frame in 2 MiB slices to the first in-flight request
        const req = worker.request('probe', {}, 30_000)
        const tracked = req.then(value => ({ ok: true as const, value }), (error: unknown) => ({ ok: false as const, error }))
        await flushUntil(() => (fake.channels[0]?.writes.length ?? 0) >= 1)
        const ch = fake.channels[0]
        if (ch === undefined) throw new Error('worker channel missing')
        for (let off = 0; off < frame.length; off += 2 * 1024 * 1024) {
          ch.emitData(frame.subarray(off, Math.min(frame.length, off + 2 * 1024 * 1024)))
        }
        const outcome = await tracked
        // Then exact-cap frames succeed intact and one-char-over frames close the worker channel
        if (extra === 0) {
          expect(outcome.ok).toBe(true)
          if (outcome.ok) {
            const result = outcome.value as { pad: string }
            expect(result.pad.length).toBe(padLen)
            lengths.push(result.pad.length)
          }
          expect(worker.alive).toBe(true)
        } else {
          expect(outcome.ok).toBe(false)
          if (!outcome.ok) expect(String(outcome.error)).toContain('remote worker line exceeded cap')
          expect(worker.alive).toBe(false)
        }
      } finally {
        worker.dispose()
      }
    }
    expect(lengths).toEqual([cap - head.length - tail.length - 1])
  })

  it('operator connecting through connectClient enables TCP_NODELAY on the socket during connection setup', async () => {
    // Given a local in-process SSH server and sockets recording setNoDelay calls
    const server = await TestSshServer.start()
    const clients: Array<{ end: () => void }> = []
    try {
      // When connecting repeatedly with varied readyTimeout values and running a command
      for (let i = 0; i < 4; i += 1) {
        const sock = new TrackingSocket()
        sock.connect({ host: '127.0.0.1', port: server.port })
        const client = await connectClient({
          host: '127.0.0.1',
          port: server.port,
          username: TEST_USER,
          password: TEST_PASSWORD,
          sock,
          readyTimeout: 10_000 + i * 1000,
          tryKeyboard: false,
        })
        clients.push(client)
        // Then setNoDelay(true) was applied on the underlying socket and exec still works
        expect(sock.noDelayCalls).toEqual([true])
        const out = await new Promise<string>((resolve, reject) => {
          client.exec('echo ok', (err, stream) => {
            if (err) { reject(err); return }
            let text = ''
            stream.on('data', (chunk: Buffer) => { text += chunk.toString('utf8') })
            stream.on('close', () => { resolve(text.trim()) })
          })
        })
        expect(out).toBe('ok')
      }
    } finally {
      for (const c of clients) c.end()
      await server.stop()
    }
  }, 25000)

  it('operator cancelling shared or individual session reads aborts transport only after the last consumer releases', async () => {
    // Given worker and one-shot transport paths instrumented with abort-aware deferred completions
    for (const kind of ['worker', 'execStream'] as const) {
      for (const mode of ['single-abort', 'one-of-two-aborts', 'both-of-two-abort', 'invalidate-alias'] as const) {
        for (let round = 0; round < 3; round += 1) {
          const dir = makeTempDir('dsh-ssh-refcount-')
          let transportCalls = 0
          let transportAborts = 0
          const seenSignals: Array<AbortSignal | undefined> = []
          const pendingById = new Map<number, { resolve: (page: Record<string, unknown>) => void }>()
          const basePage = makePage({ running: false, tag: 'page-' + mode + '-' + String(round) })
          const workerPayload = { ok: true, fileVersion: basePage.fileVersion, items: basePage.items, earliestSeq: 6, latestSeq: 6, hasMoreBefore: false, running: false }
          const fakeWorker = {
            dispose: () => undefined,
            requestEnvelope: (_op: string, _input: unknown, _timeoutMs: number, signal?: AbortSignal): Promise<{ payload: unknown; compressed: boolean; wireBytes: number }> => {
              transportCalls += 1
              const id = transportCalls
              seenSignals.push(signal)
              return new Promise((resolve, reject) => {
                signal?.addEventListener('abort', () => { transportAborts += 1; reject(new Error('transport aborted')) }, { once: true })
                pendingById.set(id, { resolve: (page) => { resolve({ payload: page, compressed: false, wireBytes: 10 }) } })
              })
            },
          }
          const engine: Record<string, unknown> = {
            find: (alias: string) => (alias === 'h' ? hostSummary('h') : undefined),
            list: () => [hostSummary('h')],
            exec: async () => ({ success: true, stdout: '', stderr: '' }),
          }
          if (kind === 'worker') {
            engine.openExecChannel = async () => { throw new Error('unexpected raw openExecChannel') }
          } else {
            engine.execStream = (_alias: string, _cmd: string, options?: StreamExecOptions): Promise<StreamExecResult> => {
              transportCalls += 1
              const id = transportCalls
              seenSignals.push(options?.signal)
              return new Promise<StreamExecResult>((resolve) => {
                options?.signal?.addEventListener('abort', () => {
                  transportAborts += 1
                  resolve({ ...okStream(''), success: false, exitCode: null, cancelled: true })
                }, { once: true })
                pendingById.set(id, { resolve: (page) => { resolve(okStream(ENVELOPE_PREFIX + 'raw:' + JSON.stringify(page) + '\n')) } })
              })
            }
          }
          const store = new RemoteProjectsConfigStore(join(dir, 'projects.json'), join(dir, 'cache.json'))
          const manager = new RemoteProjectsManager(engine as unknown as SshEngine, { store })
          manager.patchDeviceConfig({ alias: 'h', enabled: true, dshHome: '/remote/.dsh' })
          if (kind === 'worker') {
            ;(manager as unknown as { workers: Map<string, unknown> }).workers.set('h', fakeWorker)
          }
          try {
            // When callers attach to the same dedupe key and abort in the selected pattern
            const acA = new AbortController()
            const acB = new AbortController()
            const runA = manager.readSession({ alias: 'h', sessionId: 's1', limit: 20, signal: acA.signal })
              .then(value => ({ ok: true as const, value }), (error: unknown) => ({ ok: false as const, error }))
            const runB = mode === 'one-of-two-aborts' || mode === 'both-of-two-abort'
              ? manager.readSession({ alias: 'h', sessionId: 's1', limit: 20, signal: acB.signal })
                  .then(value => ({ ok: true as const, value }), (error: unknown) => ({ ok: false as const, error }))
              : undefined
            await flushUntil(() => transportCalls >= 1)
            if (mode === 'single-abort' || mode === 'one-of-two-aborts') {
              acA.abort()
              const a = await runA
              expect(a.ok).toBe(false)
              if (!a.ok) expect(String(a.error)).toContain('operation aborted')
            }
            if (mode === 'both-of-two-abort') {
              acA.abort()
              acB.abort()
              const a = await runA
              const b = await runB!
              expect(a.ok).toBe(false)
              expect(b.ok).toBe(false)
            }
            if (mode === 'invalidate-alias') {
              manager.invalidateAlias('h')
              const a = await runA
              expect(a.ok).toBe(false)
            }
            // Then abort reaches transport only with zero consumers left and surviving peers still get the page
            if (mode === 'one-of-two-aborts' && runB !== undefined) {
              expect(transportCalls).toBe(1)
              expect(transportAborts).toBe(0)
              expect(seenSignals[0] instanceof AbortSignal).toBe(true)
              pendingById.get(1)!.resolve(workerPayload)
              const b = await runB
              expect(b.ok).toBe(true)
              if (b.ok) {
                expect(b.value.items.map(i => i.seq)).toEqual(basePage.items.map(i => i.seq))
                expect(b.value.running).toBe(false)
              }
            } else if (mode === 'single-abort') {
              expect(transportCalls).toBe(1)
              expect(transportAborts).toBe(1)
              expect(seenSignals[0]?.aborted).toBe(true)
            } else {
              expect(transportAborts).toBe(1)
            }
          } finally {
            manager.dispose()
          }
        }
      }
    }
  })

  it('operator polling a running watch with unchanged pages and an evicted cache preserves last known running state', async () => {
    // Given a bridge-alive watch whose parsed LRU is cleared before every poll
    vi.useFakeTimers()
    const rng = createPrng(0x77a7c401)
    let totalSteps = 0
    for (let trial = 0; trial < 30; trial += 1) {
      const dir = makeTempDir('dsh-ssh-watch-')
      const script: Array<Record<string, unknown>> = [{ ok: true, fileVersion: 'v0', items: [], earliestSeq: null, latestSeq: 5, hasMoreBefore: false, running: true }]
      const steps: Array<{ unchanged: boolean; running?: boolean }> = []
      const n = rng.int(5, 20)
      for (let i = 0; i < n; i += 1) {
        const unchanged = rng.bool(0.6)
        if (unchanged) {
          script.push({ ok: true, unchanged: true, fileVersion: 'v' + String(i) })
          steps.push({ unchanged: true })
        } else {
          const running = rng.bool()
          script.push({ ok: true, fileVersion: 'v' + String(i), items: [], earliestSeq: null, latestSeq: 5, hasMoreBefore: false, running })
          steps.push({ unchanged: false, running })
        }
      }
      const fakeWorker = {
        dispose: () => undefined,
        requestEnvelope: async () => {
          const next = script.shift()
          if (next === undefined) throw new Error('script exhausted')
          return { payload: next, compressed: false, wireBytes: 20 }
        },
      }
      const engine = {
        find: (alias: string) => (alias === 'h' ? hostSummary('h') : undefined),
        list: () => [hostSummary('h')],
        openExecChannel: async () => { throw new Error('unexpected direct openExecChannel') },
      }
      const store = new RemoteProjectsConfigStore(join(dir, 'projects.json'), join(dir, 'cache.json'))
      const manager = new RemoteProjectsManager(engine as unknown as SshEngine, { store })
      ;(manager as unknown as { workers: Map<string, unknown> }).workers.set('h', fakeWorker)
      ;(manager as unknown as { snapshots: Map<string, unknown> }).snapshots.set('h', { hostTurnAvailable: true, projects: [], ungroupedSessions: [] })
      const frames: Array<{ type: string }> = []
      const watchKey = 'w-' + String(trial)
      try {
        // When starting a running watch and polling with cache misses on unchanged pages
        await manager.startWatch(watchKey, { alias: 'h', sessionId: 's1', afterSeq: 5, fileVersion: 'v0' }, f => { frames.push(f as unknown as { type: string }) })
        const entry = (manager as unknown as { watches: Map<string, { running: boolean; controller: AbortController }> }).watches.get(watchKey)
        if (entry === undefined) throw new Error('watch entry missing')
        const lru = (manager as unknown as { parsedLru: Map<string, unknown> }).parsedLru
        let running = true
        for (const step of steps) {
          lru.clear()
          const beforeFrames = frames.length
          const prevRunning = running
          const poll = (manager as unknown as { pollWatch: (e: unknown) => Promise<void> }).pollWatch.bind(manager)
          await poll(entry)
          if (step.unchanged) {
            expect(frames.length).toBe(beforeFrames)
          } else {
            running = step.running === true
            const expectedDelta = prevRunning !== running ? 1 : 0
            expect(frames.length - beforeFrames).toBe(expectedDelta)
          }
          expect(entry.running).toBe(running)
          totalSteps += 1
        }
        // Then running never drifts on unchanged cache misses and stopWatch aborts the watch controller
        expect(entry.running).toBe(running)
        manager.stopWatch(watchKey)
        expect(entry.controller.signal.aborted).toBe(true)
      } finally {
        manager.dispose()
      }
    }
    expect(totalSteps).toBeGreaterThan(200)
  })
})
