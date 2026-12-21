import { createHash } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createPrng } from '../../../shared/testing/pbt.ts'
import type { SshEngine, StreamExecResult } from '../src/engine.ts'
import type { ExecChannel } from '../src/engine/stream-exec.ts'
import { ENVELOPE_PREFIX } from '../src/remote-projects/remote-scripts.ts'
import { RemoteProbeWorker } from '../src/remote-projects/worker.ts'

const DAY_MS = 24 * 60 * 60 * 1000

interface RemoteFile {
  content: string
  mode: number
  mtimeMs: number
}

type CacheFault = 'intact' | 'crash' | 'garbage' | 'bad-envelope' | 'hang'

interface FakeChannelRecord {
  channel: ExecChannel
  kind: 'cache' | 'temp'
  scriptPath: string
  closeCalls: number
  writes: string[]
  exitCode: number | null
}

function okExec(stdout: string, exitCode = 0) {
  return {
    success: exitCode === 0,
    exitCode,
    timedOut: false,
    cancelled: false,
    stdout,
    stderr: exitCode === 0 ? '' : 'remote exit ' + String(exitCode),
    durationMs: 1,
    truncated: false,
  }
}

function okStream(stdout: string): StreamExecResult {
  return {
    success: true,
    exitCode: 0,
    timedOut: false,
    cancelled: false,
    stdout: Buffer.from(stdout, 'utf8'),
    stderr: '',
    durationMs: 1,
    truncated: false,
  }
}

function unquoteShell(raw: string): string {
  const value = raw.trim()
  if (value.startsWith("'") && value.endsWith("'")) return value.slice(1, -1).split("'\\''").join("'")
  return value
}

function expandDshExpr(expr: string, dshHome: string): string {
  return expr.split('${DSH_HOME:-$HOME/.dsh}').join(dshHome)
}

interface SimChannel extends FakeChannelRecord {
  remoteExit: (code: number | null) => void
  pushData: (buf: Buffer) => void
}

class FakeCacheEngine {
  readonly remoteHome = '/remote-user-home'
  dshHomeEnv: string | undefined
  readonly files = new Map<string, RemoteFile>()
  readonly channels: SimChannel[] = []
  readonly execCommands: string[] = []
  readonly streamCommands: string[] = []
  readonly openCommands: string[] = []
  readonly cleanedFiles: string[] = []
  cacheFault: CacheFault = 'intact'
  uploadedScript = ''
  nowMs = 1_700_000_000_000
  private tempSeq = 0

  constructor(dshHomeEnv?: string) {
    this.dshHomeEnv = dshHomeEnv
  }

  get dshHome(): string {
    return this.dshHomeEnv ?? this.remoteHome + '/.dsh'
  }

  cachePathForScript(script: string): string {
    const hash = createHash('sha256').update(script, 'utf8').digest('hex').slice(0, 32)
    return this.dshHome + '/.dsh-ssh-worker-' + hash + '.js'
  }

  async exec(_alias: string, command: string): Promise<ReturnType<typeof okExec>> {
    this.execCommands.push(command)
    if (command.startsWith('mktemp ')) {
      this.tempSeq += 1
      const path = '/tmp/dsh-ssh-worker.' + String(this.tempSeq).padStart(6, '0')
      this.files.set(path, { content: '', mode: 0o600, mtimeMs: this.nowMs })
      return okExec(path + '\n')
    }
    if (command.startsWith('rm -f -- ')) {
      this.files.delete(unquoteShell(command.slice('rm -f -- '.length)))
      return okExec('')
    }
    if (command.startsWith('sh -c ')) return this.runInstallShell(unquoteShell(command.slice('sh -c '.length)))
    throw new Error('unexpected exec command: ' + command)
  }

  async execStream(_alias: string, command: string, options?: { stdin?: string | Buffer }): Promise<StreamExecResult> {
    this.streamCommands.push(command)
    if (!command.startsWith('cat > ')) throw new Error('unexpected execStream command: ' + command)
    const path = unquoteShell(command.slice('cat > '.length))
    const content = String(options?.stdin ?? '')
    this.files.set(path, { content, mode: 0o600, mtimeMs: this.nowMs })
    this.uploadedScript = content
    return okStream('')
  }

  private runInstallShell(inner: string): ReturnType<typeof okExec> {
    const srcMatch = inner.match(/cat '([^'"]*)' > "\$t"/)
    const nameMatch = inner.match(/f="\$d\/([^"]+)"/)
    if (srcMatch?.[1] === undefined || nameMatch?.[1] === undefined) return okExec('', 2)
    const source = this.files.get(unquoteShell(srcMatch[1]))
    if (source === undefined) return okExec('', 1)
    const dest = this.dshHome + '/' + nameMatch[1]
    this.files.set(dest, { content: source.content, mode: 0o600, mtimeMs: this.nowMs })
    for (const [key, meta] of [...this.files.entries()]) {
      const base = key.slice(key.lastIndexOf('/') + 1)
      if (key.startsWith(this.dshHome + '/.dsh-ssh-worker-') && key !== dest
        && base.endsWith('.js') && !base.includes('-tmp-')
        && this.nowMs - meta.mtimeMs > DAY_MS) {
        this.files.delete(key)
        this.cleanedFiles.push(key)
      }
    }
    return okExec('')
  }

  async openExecChannel(_alias: string, command: string): Promise<ExecChannel> {
    this.openCommands.push(command)
    const inner = command.startsWith('sh -c ') ? unquoteShell(command.slice('sh -c '.length)) : command
    if (inner.includes('DSH_SSH_WORKER_CACHE=1')) {
      const pathMatch = inner.match(/p="([^"]+)"/)
      const sizeMatch = inner.match(/= "(\d+)" \] \|\| exit 86/)
      const path = expandDshExpr(pathMatch?.[1] ?? '', this.dshHome)
      const expectedSize = Number(sizeMatch?.[1] ?? -1)
      const rec = this.makeChannel('cache', path)
      const entry = this.files.get(path)
      if (entry === undefined || Buffer.byteLength(entry.content, 'utf8') !== expectedSize) {
        queueMicrotask(() => rec.remoteExit(86))
      } else {
        queueMicrotask(() => { if (!rec.channel.closed) this.runCacheNode(entry.content, rec) })
      }
      return rec.channel
    }
    const tempMatch = inner.match(/exec node ('(?:[^']|'\\'')*')/)
    const tempPath = tempMatch?.[1] === undefined ? '' : unquoteShell(tempMatch[1])
    const rec = this.makeChannel('temp', tempPath)
    queueMicrotask(() => { if (!rec.channel.closed) rec.pushData(Buffer.from(ENVELOPE_PREFIX + 'ready:raw:{}\n')) })
    return rec.channel
  }

  private runCacheNode(content: string, rec: SimChannel): void {
    if (content === this.uploadedScript && this.cacheFault === 'intact') {
      rec.pushData(Buffer.from(ENVELOPE_PREFIX + 'ready:raw:{"ready":true,"version":1}\n'))
      return
    }
    const fault: CacheFault = this.cacheFault === 'intact' ? 'crash' : this.cacheFault
    if (fault === 'crash') {
      rec.remoteExit(1)
      return
    }
    if (fault === 'garbage') {
      rec.pushData(Buffer.from('partial-banner-no-newline'))
      rec.remoteExit(1)
      return
    }
    if (fault === 'bad-envelope') {
      rec.pushData(Buffer.from(ENVELOPE_PREFIX + 'oops:raw:{broken\n' + ENVELOPE_PREFIX + '999:raw:{"ignored":true}\n'))
      rec.remoteExit(0)
      return
    }
    rec.pushData(Buffer.from('partial-hang-banner'))
  }

  private makeChannel(kind: 'cache' | 'temp', scriptPath: string): SimChannel {
    const dataListeners = new Set<(chunk: Buffer) => void>()
    const errorListeners = new Set<(error: Error) => void>()
    const closeListeners = new Set<(code: number | null) => void>()
    const earlyData: Buffer[] = []
    let closed = false
    const pushData = (buf: Buffer): void => {
      if (closed) return
      if (dataListeners.size === 0) { earlyData.push(buf); return }
      for (const cb of [...dataListeners]) cb(buf)
    }
    const rec: SimChannel = {
      kind,
      scriptPath,
      closeCalls: 0,
      writes: [],
      exitCode: null,
      pushData,
      remoteExit: (code: number | null) => {
        if (closed) return
        closed = true
        rec.exitCode = code
        if (kind === 'temp') this.files.delete(scriptPath)
        for (const cb of [...closeListeners]) cb(code)
      },
      channel: {
        write: (data: string | Buffer) => {
          rec.writes.push(data.toString())
          if (closed) return false
          for (const line of data.toString().split('\n')) {
            if (!line.trim()) continue
            const req = JSON.parse(line) as { id: number; op: string; input: unknown }
            queueMicrotask(() => pushData(Buffer.from(ENVELOPE_PREFIX + String(req.id)
              + ':raw:' + JSON.stringify({ op: req.op, echo: req.input }) + '\n')))
          }
          return true
        },
        end: () => { rec.remoteExit(0) },
        close: () => { rec.closeCalls += 1; rec.remoteExit(0) },
        get closed() { return closed },
        onData: (cb: (chunk: Buffer) => void) => {
          dataListeners.add(cb)
          for (const chunk of earlyData.splice(0)) cb(chunk)
        },
        onStderr: () => undefined,
        onError: (cb: (error: Error) => void) => { errorListeners.add(cb) },
        onClose: (cb: (code: number | null) => void) => {
          closeListeners.add(cb)
          if (closed) queueMicrotask(() => { if (closeListeners.has(cb)) cb(rec.exitCode) })
        },
      },
    }
    this.channels.push(rec)
    return rec
  }
}

function corruptSameBytes(text: string): string {
  const buf = Buffer.from(text, 'utf8')
  for (let i = 0; i < 200; i += 1) {
    if (buf[i] !== undefined && buf[i]! >= 0x61 && buf[i]! <= 0x7a) {
      buf[i] = 0x30
      break
    }
  }
  return buf.toString('utf8')
}

const SCENARIOS = ['missing', 'size-smaller', 'size-larger', 'corrupt-crash', 'corrupt-garbage', 'corrupt-bad-envelope', 'corrupt-hang', 'intact'] as const

describe('remote worker content-hash cache startup', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('operator first start installs 0600 hash cache and next start opens one cached channel with zero exec or upload', async () => {
    // Given a fresh remote with no cached worker script and DSH_HOME expanded by remote shell
    const engine = new FakeCacheEngine()
    const w1 = new RemoteProbeWorker(engine as unknown as SshEngine, 'host-a')
    let w2: RemoteProbeWorker | undefined
    try {
      // When starting cold, running a probe, disposing, and starting a second worker instance
      const r1 = await w1.request('probe', { tag: 'first' }, 30_000)
      const cachePath = engine.cachePathForScript(engine.uploadedScript)
      const cached = engine.files.get(cachePath)
      w1.dispose()
      const tempLeft = [...engine.files.keys()].filter(k => k.startsWith('/tmp/dsh-ssh-worker.'))
      const execBefore = engine.execCommands.length
      const streamBefore = engine.streamCommands.length
      const openBefore = engine.openCommands.length
      w2 = new RemoteProbeWorker(engine as unknown as SshEngine, 'host-a')
      const r2 = await w2.request('probe', { tag: 'second' }, 30_000)

      // Then cold start wrote 0600 cache content, and second start used one channel with no exec or upload
      expect(r1).toEqual({ op: 'probe', echo: { tag: 'first' } })
      expect(cached?.mode).toBe(0o600)
      expect(cached?.content).toBe(engine.uploadedScript)
      expect(cachePath.startsWith(engine.remoteHome + '/.dsh/.dsh-ssh-worker-')).toBe(true)
      expect(engine.execCommands.filter(c => c.startsWith('mktemp '))).toHaveLength(1)
      expect(tempLeft).toEqual([])
      expect(engine.execCommands.length - execBefore).toBe(0)
      expect(engine.streamCommands.length - streamBefore).toBe(0)
      expect(engine.openCommands.length - openBefore).toBe(1)
      expect(engine.openCommands[openBefore]).toContain('DSH_SSH_WORKER_CACHE=1')
      expect(r2).toEqual({ op: 'probe', echo: { tag: 'second' } })
      expect(engine.files.get(cachePath)?.content).toBe(engine.uploadedScript)
      expect(w2.alive).toBe(true)
    } finally {
      w1.dispose()
      w2?.dispose()
    }
  })

  it('operator randomized missing tampered or corrupt cache startups fall back cleanly without losing or hanging requests', async () => {
    // Given 100 seeded trials over missing, size-mismatched, corrupt-frame, and hanging cache states
    const rng = createPrng(0x50434232)
    const counts = new Map<string, number>()
    let resolvedRequests = 0
    try {
      for (let trial = 0; trial < 100; trial += 1) {
        const scenario = trial < SCENARIOS.length ? SCENARIOS[trial]! : rng.pick(SCENARIOS)
        counts.set(scenario, (counts.get(scenario) ?? 0) + 1)
        const engine = new FakeCacheEngine(trial % 2 === 0 ? undefined : '/remote-custom-dsh')
        const warm = new RemoteProbeWorker(engine as unknown as SshEngine, 'host-pbt')
        await warm.request('probe', { warm: trial }, 30_000)
        warm.dispose()
        const script = engine.uploadedScript
        const cachePath = engine.cachePathForScript(script)
        const entry = engine.files.get(cachePath)!
        engine.cacheFault = 'intact'
        if (scenario === 'missing') {
          engine.files.delete(cachePath)
        } else if (scenario === 'size-smaller') {
          entry.content = entry.content.slice(0, entry.content.length - rng.int(10, 200))
        } else if (scenario === 'size-larger') {
          entry.content = entry.content + '\n// tampered trailing bytes\n'
        } else if (scenario !== 'intact') {
          entry.content = corruptSameBytes(entry.content)
          engine.cacheFault = scenario === 'corrupt-crash' ? 'crash'
            : scenario === 'corrupt-garbage' ? 'garbage'
              : scenario === 'corrupt-bad-envelope' ? 'bad-envelope' : 'hang'
        }
        const execBefore = engine.execCommands.length
        const streamBefore = engine.streamCommands.length
        const channelsBefore = engine.channels.length
        const worker = new RemoteProbeWorker(engine as unknown as SshEngine, 'host-pbt')
        const inputs = [0, 1, 2].map(seq => ({ trial, seq, scenario }))
        try {
          // When concurrent requests trigger startup against the perturbed cache
          if (scenario === 'corrupt-hang') vi.useFakeTimers()
          const reqs = inputs.map(input => worker.request('probe', input, 30_000))
          if (scenario === 'corrupt-hang') await vi.advanceTimersByTimeAsync(4_100)
          const results = await Promise.all(reqs)

          // Then requests resolve with exact payloads, broken channels close, and cache self-heals
          expect(results).toEqual(inputs.map(input => ({ op: 'probe', echo: input })))
          expect(worker.alive).toBe(true)
          const opened = engine.channels.slice(channelsBefore)
          if (scenario === 'intact') {
            expect(opened.map(rec => rec.kind)).toEqual(['cache'])
            expect(engine.execCommands.length - execBefore).toBe(0)
            expect(engine.streamCommands.length - streamBefore).toBe(0)
          } else {
            expect(opened.length).toBeGreaterThanOrEqual(2)
            expect(opened[0]?.kind).toBe('cache')
            expect(opened[0]?.channel.closed).toBe(true)
            expect(opened.some(rec => rec.kind === 'temp')).toBe(true)
            expect(engine.execCommands.slice(execBefore).filter(c => c.startsWith('mktemp '))).toHaveLength(1)
            expect(engine.streamCommands.length - streamBefore).toBe(1)
            expect(engine.files.get(cachePath)?.content).toBe(script)
            expect(engine.files.get(cachePath)?.mode).toBe(0o600)
          }
          resolvedRequests += results.length
        } finally {
          worker.dispose()
          vi.useRealTimers()
        }
        expect(engine.channels.filter(rec => !rec.channel.closed)).toEqual([])
      }
    } finally {
      vi.useRealTimers()
    }
    expect(resolvedRequests).toBe(300)
    expect([...counts.keys()].sort()).toEqual([...SCENARIOS].sort())
  })

  it('operator repeated dispose and remote-exit restart cycles leak no channels and only mktemp files self-delete', async () => {
    // Given an installed cache and decoy remote files of varying age and prefix
    const engine = new FakeCacheEngine('/remote-model-dsh')
    const warm = new RemoteProbeWorker(engine as unknown as SshEngine, 'host-cycle')
    await warm.request('probe', { warm: true }, 30_000)
    warm.dispose()
    const script = engine.uploadedScript
    const cachePath = engine.cachePathForScript(script)
    const staleOther = engine.dshHome + '/.dsh-ssh-worker-' + 'a'.repeat(32) + '.js'
    const freshOther = engine.dshHome + '/.dsh-ssh-worker-' + 'b'.repeat(32) + '.js'
    const keepFile = engine.dshHome + '/.dsh-ssh-keep.txt'
    engine.files.set(staleOther, { content: 'old', mode: 0o600, mtimeMs: engine.nowMs - DAY_MS - 5000 })
    engine.files.set(freshOther, { content: 'new', mode: 0o600, mtimeMs: engine.nowMs })
    engine.files.set(keepFile, { content: 'keep', mode: 0o600, mtimeMs: engine.nowMs - 5 * DAY_MS })
    engine.files.set(cachePath, { content: script, mode: 0o600, mtimeMs: engine.nowMs - 2 * DAY_MS })
    engine.files.delete(cachePath)
    const channelsBefore = engine.channels.length
    let firstInstallChecked = false
    try {
      // When workers are repeatedly disposed or hit remote exits and restarted on cache hits
      for (let cycle = 0; cycle < 24; cycle += 1) {
        const worker = new RemoteProbeWorker(engine as unknown as SshEngine, 'host-cycle')
        const first = await worker.request('probe', { cycle, phase: 'first' }, 30_000)
        if (cycle % 2 === 1) {
          const last = engine.channels[engine.channels.length - 1]!
          last.remoteExit(0)
          const second = await worker.request('probe', { cycle, phase: 'second' }, 30_000)
          expect(second).toEqual({ op: 'probe', echo: { cycle, phase: 'second' } })
        }
        expect(first).toEqual({ op: 'probe', echo: { cycle, phase: 'first' } })
        worker.dispose()
        // Then no channel stays open and mktemp files vanish while cache and non-stale decoys remain
        expect(engine.channels.filter(rec => !rec.channel.closed)).toEqual([])
        expect(worker.alive).toBe(false)
        expect([...engine.files.keys()].filter(k => k.startsWith('/tmp/dsh-ssh-worker.'))).toEqual([])
        expect(engine.files.get(cachePath)?.content).toBe(script)
        expect(engine.files.get(cachePath)?.mode).toBe(0o600)
        expect(engine.files.has(freshOther)).toBe(true)
        expect(engine.files.has(keepFile)).toBe(true)
        if (!firstInstallChecked) {
          expect(engine.files.has(staleOther)).toBe(false)
          expect(engine.cleanedFiles).toContain(staleOther)
          firstInstallChecked = true
        }
      }
    } finally {
      engine.channels.forEach(rec => rec.channel.close())
    }
    const spawned = engine.channels.slice(channelsBefore)
    expect(spawned.length).toBeGreaterThan(24)
    expect(spawned.some(rec => rec.kind === 'cache')).toBe(true)
    expect(spawned.filter(rec => rec.kind === 'temp')).toHaveLength(1)
    expect(engine.cleanedFiles).not.toContain(freshOther)
  })

  it('operator concurrent first requests share one spawn and dispose during hung cache start skips upload fallback', async () => {
    // Given a remote with cold cache and concurrent callers arriving together
    const engine = new FakeCacheEngine()
    const cold = new RemoteProbeWorker(engine as unknown as SshEngine, 'host-conc')
    try {
      // When sixteen requests start concurrently on a cold cache
      const inputs = Array.from({ length: 16 }, (_, i) => ({ i, label: 'batch-' + String(i) }))
      const results = await Promise.all(inputs.map(input => cold.request('probe', input, 30_000)))
      cold.dispose()
      // Then one temp upload and one channel served all sixteen payloads
      expect(results).toEqual(inputs.map(input => ({ op: 'probe', echo: input })))
      expect(engine.execCommands.filter(c => c.startsWith('mktemp '))).toHaveLength(1)
      expect(engine.streamCommands).toHaveLength(1)
      expect(engine.openCommands).toHaveLength(1)

      // When a second instance hangs on cache ready and is disposed before the fast-path timeout
      engine.cacheFault = 'hang'
      vi.useFakeTimers()
      const execBefore = engine.execCommands.length
      const openBefore = engine.openCommands.length
      const worker2 = new RemoteProbeWorker(engine as unknown as SshEngine, 'host-conc')
      try {
        const tracked = worker2.request('probe', { late: true }, 30_000).then(
          value => ({ ok: true as const, value }),
          (error: unknown) => ({ ok: false as const, message: error instanceof Error ? error.message : String(error) }),
        )
        await vi.advanceTimersByTimeAsync(0)
        worker2.dispose()
        await vi.advanceTimersByTimeAsync(5_000)
        const outcome = await tracked

        // Then dispose rejects cleanly without starting a fallback mktemp upload or leaking channels
        expect(outcome.ok).toBe(false)
        if (!outcome.ok) expect(outcome.message).toContain('disposed')
        expect(engine.execCommands.length - execBefore).toBe(0)
        expect(engine.openCommands.length - openBefore).toBe(1)
        expect(engine.channels.filter(rec => !rec.channel.closed)).toEqual([])
      } finally {
        worker2.dispose()
        vi.useRealTimers()
      }
    } finally {
      cold.dispose()
    }
  })
})
