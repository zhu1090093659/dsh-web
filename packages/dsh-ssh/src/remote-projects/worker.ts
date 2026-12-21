/**
 * Per-host persistent remote worker. Keeps one `node` process alive on the SSH host
 * over a pooled exec channel so steady-state project probes and session reads avoid a
 * fresh process spawn and reuse remote header, JSON, and parsed-session caches.
 */

import { createHash } from 'node:crypto'
import { StringDecoder } from 'node:string_decoder'
import type { SshEngine } from '../engine.ts'
import type { ExecChannel } from '../engine/stream-exec.ts'
import {
  buildRemoteWorkerScript,
  decodeWorkerEnvelope,
  REMOTE_PATH_SETUP,
  shellQuote,
} from './remote-scripts.ts'

export type RemoteWorkerOp = 'probe' | 'session-read'

const START_TIMEOUT_MS = 10_000
const CACHE_START_TIMEOUT_MS = 4_000
const IDLE_TIMEOUT_MS = 5 * 60_000
const MAX_PENDING_REQUESTS = 64
const MAX_LINE_CHARS = 64 * 1024 * 1024
const SELF_UNLINK_STATEMENT = "if (typeof __filename === 'string') __wfs.unlinkSync(__filename)"
const CACHE_AWARE_UNLINK = "if (typeof __filename === 'string' && process.env.DSH_SSH_WORKER_CACHE !== '1') __wfs.unlinkSync(__filename)"

interface WorkerScriptBundle {
  script: string
  hash: string
  size: number
  fileName: string
}

let bundleCache: WorkerScriptBundle | undefined
const knownWorkerCaches = new WeakMap<SshEngine, Map<string, string>>()

function workerScriptBundle(): WorkerScriptBundle {
  if (bundleCache === undefined) {
    const script = buildRemoteWorkerScript().replace(SELF_UNLINK_STATEMENT, CACHE_AWARE_UNLINK)
    const hash = createHash('sha256').update(script, 'utf8').digest('hex').slice(0, 32)
    bundleCache = { script, hash, size: Buffer.byteLength(script, 'utf8'), fileName: `.dsh-ssh-worker-${hash}.js` }
  }
  return bundleCache
}

function buildCacheWorkerCommand(bundle: WorkerScriptBundle): string {
  const body = [
    REMOTE_PATH_SETUP,
    `p="\${DSH_HOME:-$HOME/.dsh}/${bundle.fileName}"`,
    '[ -f "$p" ] || exit 86',
    `[ "$(wc -c < "$p" | tr -d ' ')" = "${bundle.size}" ] || exit 86`,
    'export DSH_SSH_WORKER_CACHE=1',
    'exec node "$p"',
  ].join('\n')
  return `sh -c ${shellQuote(body)}`
}

function buildCacheInstallCommand(sourcePath: string, bundle: WorkerScriptBundle): string {
  const quotedSource = shellQuote(sourcePath)
  const body = [
    `d="\${DSH_HOME:-$HOME/.dsh}"; f="$d/${bundle.fileName}"; t="$d/.dsh-ssh-worker-tmp-${bundle.hash}-$$"; umask 077`,
    `mkdir -p "$d" && cat ${quotedSource} > "$t" && chmod 0600 "$t" && mv -f "$t" "$f"; ok=$?; rm -f "$t" 2>/dev/null`,
    `if [ "$ok" -eq 0 ]; then find "$d" -maxdepth 1 -type f -name '.dsh-ssh-worker-*.js' ! -name '${bundle.fileName}' -mmin +1440 -exec rm -f {} + >/dev/null 2>&1 || true; fi; exit "$ok"`,
  ].join('; ')
  return `sh -c ${shellQuote(body)}`
}

function rememberWorkerCache(engine: SshEngine, alias: string, hash: string): void {
  let byAlias = knownWorkerCaches.get(engine)
  if (byAlias === undefined) {
    byAlias = new Map()
    knownWorkerCaches.set(engine, byAlias)
  }
  byAlias.set(alias, hash)
}

export class RemoteWorkerError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'RemoteWorkerError'
  }
}

interface PendingRequest {
  resolve: (response: { payload: unknown; compressed: boolean; wireBytes: number }) => void
  reject: (error: Error) => void
}

export class RemoteProbeWorker {
  private channel: ExecChannel | undefined
  private spawning: Promise<void> | undefined
  private nextId = 1
  private readonly pending = new Map<number, PendingRequest>()
  private readonly lineParts: string[] = []
  private lineChars = 0
  private stderrTail = ''
  private decoder = new StringDecoder('utf8')
  private idleTimer: NodeJS.Timeout | undefined
  private readyResolve: (() => void) | undefined
  private readyReject: ((error: Error) => void) | undefined
  private ready: Promise<void> = Promise.resolve()
  private disposed = false

  constructor(
    private readonly engine: SshEngine,
    private readonly alias: string,
  ) {}

  get alive(): boolean {
    return this.channel !== undefined && !this.channel.closed
  }

  async request<T>(op: RemoteWorkerOp, input: unknown, timeoutMs: number, signal?: AbortSignal): Promise<T> {
    const response = await this.requestEnvelope<T>(op, input, timeoutMs, signal)
    return response.payload
  }

  async requestEnvelope<T>(
    op: RemoteWorkerOp,
    input: unknown,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<{ payload: T; compressed: boolean; wireBytes: number }> {
    if (this.disposed) throw new RemoteWorkerError('remote worker is disposed')
    if (signal?.aborted) throw new Error('operation aborted')
    if (this.pending.size >= MAX_PENDING_REQUESTS) {
      throw new RemoteWorkerError('too many pending remote worker requests')
    }
    await this.ensureChannel()
    if (this.disposed) throw new RemoteWorkerError('remote worker is disposed')
    if (this.pending.size >= MAX_PENDING_REQUESTS) {
      throw new RemoteWorkerError('too many pending remote worker requests')
    }
    const channel = this.channel
    if (channel === undefined || channel.closed) throw new RemoteWorkerError('remote worker is not connected')
    const id = this.nextId
    this.nextId += 1
    this.clearIdleTimer()
    return await new Promise<{ payload: T; compressed: boolean; wireBytes: number }>((resolve, reject) => {
      let settled = false
      const finishResolve = (response: { payload: unknown; compressed: boolean; wireBytes: number }): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
        this.pending.delete(id)
        this.scheduleIdle()
        resolve({ payload: response.payload as T, compressed: response.compressed, wireBytes: response.wireBytes })
      }
      const finishReject = (error: Error): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
        this.pending.delete(id)
        this.scheduleIdle()
        reject(error)
      }
      const onAbort = (): void => {
        finishReject(new Error('operation aborted'))
      }
      const timer = setTimeout(() => {
        finishReject(new RemoteWorkerError('remote worker timed out after ' + timeoutMs + ' ms'))
        this.closeChannel()
      }, timeoutMs > 0 ? timeoutMs : 30_000)
      timer.unref?.()
      signal?.addEventListener('abort', onAbort, { once: true })
      this.pending.set(id, { resolve: finishResolve, reject: finishReject })
      try {
        channel.write(JSON.stringify({ id, op, input }) + '\n')
      } catch (error) {
        finishReject(error instanceof Error ? error : new Error(String(error)))
      }
    })
  }

  dispose(): void {
    this.disposed = true
    this.closeChannel(new RemoteWorkerError('remote worker disposed'))
  }

  private async ensureChannel(): Promise<void> {
    if (this.channel !== undefined && !this.channel.closed) return
    if (this.spawning === undefined) {
      const task = this.spawn().finally(() => {
        if (this.spawning === task) this.spawning = undefined
      })
      this.spawning = task
    }
    await this.spawning
  }

  private async spawn(): Promise<void> {
    if (this.disposed) throw new RemoteWorkerError('remote worker is disposed')
    const bundle = workerScriptBundle()
    if (knownWorkerCaches.get(this.engine)?.get(this.alias) === bundle.hash) {
      try {
        const channel = await this.engine.openExecChannel(this.alias, buildCacheWorkerCommand(bundle))
        if (this.disposed) {
          try { channel.close() } catch { /* already closed */ }
          throw new RemoteWorkerError('remote worker is disposed')
        }
        this.attach(channel)
        await this.waitReady(channel, CACHE_START_TIMEOUT_MS)
        return
      } catch (error) {
        this.closeChannel(error instanceof Error ? error : new Error(String(error)))
        if (this.disposed) throw new RemoteWorkerError('remote worker is disposed')
        knownWorkerCaches.get(this.engine)?.delete(this.alias)
      }
    }
    await this.spawnFromTemp(bundle)
  }

  private async spawnFromTemp(bundle: WorkerScriptBundle): Promise<void> {
    const script = bundle.script
    const created = await this.engine.exec(this.alias, 'mktemp "${TMPDIR:-/tmp}/dsh-ssh-worker.XXXXXX"', 10_000)
    const path = created.success ? created.stdout.trim().split('\n').pop()?.trim() ?? '' : ''
    if (!created.success || !path.startsWith('/') || /\s/.test(path)) {
      throw new RemoteWorkerError('remote worker temp file failed: ' + (created.error ?? (created.stderr.trim() || 'mktemp failed')))
    }
    const removeRemote = (): void => {
      void this.engine.exec(this.alias, `rm -f -- ${shellQuote(path)}`, 10_000).catch(() => undefined)
    }
    try {
      const upload = await this.engine.execStream(this.alias, `cat > ${shellQuote(path)}`, {
        stdin: script,
        timeoutMs: 10_000,
        maxStdoutBytes: 64 * 1024,
        attempts: 1,
      })
      if (!upload.success) {
        throw new RemoteWorkerError('remote worker upload failed: ' + (upload.error ?? (upload.stderr.trim() || `exit ${upload.exitCode}`)))
      }
      if (!this.disposed) {
        try {
          const installed = await this.engine.exec(this.alias, buildCacheInstallCommand(path, bundle), 10_000)
          if (installed.success) rememberWorkerCache(this.engine, this.alias, bundle.hash)
        } catch { /* cache install is best-effort */ }
      }
      const command = `sh -c ${shellQuote(`${REMOTE_PATH_SETUP}\nexec node ${shellQuote(path)}`)}`
      const channel = await this.engine.openExecChannel(this.alias, command)
      if (this.disposed) {
        try { channel.close() } catch { /* already closed */ }
        removeRemote()
        throw new RemoteWorkerError('remote worker is disposed')
      }
      this.attach(channel)
      await this.waitReady(channel)
    } catch (error) {
      removeRemote()
      throw error instanceof Error ? error : new Error(String(error))
    }
  }

  private attach(channel: ExecChannel): void {
    this.channel = channel
    this.lineParts.length = 0
    this.lineChars = 0
    this.stderrTail = ''
    this.decoder = new StringDecoder('utf8')
    this.ready = new Promise<void>((resolve, reject) => {
      this.readyResolve = resolve
      this.readyReject = reject
    })
    channel.onData((chunk) => { if (this.channel === channel) this.onData(chunk) })
    channel.onStderr((chunk) => {
      if (this.channel === channel) this.stderrTail = (this.stderrTail + chunk.toString('utf8')).slice(-4096)
    })
    channel.onError((error) => {
      if (this.channel === channel) this.closeChannel(new RemoteWorkerError(this.withStderr(error.message)))
    })
    channel.onClose(() => {
      if (this.channel === channel) this.closeChannel(new RemoteWorkerError(this.withStderr('remote worker closed')))
    })
  }

  private async waitReady(channel: ExecChannel, timeoutMs = START_TIMEOUT_MS): Promise<void> {
    let timer: NodeJS.Timeout | undefined
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new RemoteWorkerError('remote worker did not become ready')), timeoutMs)
      timer.unref?.()
    })
    try {
      await Promise.race([this.ready, timeout])
    } catch (error) {
      try { channel.close() } catch { /* already closed */ }
      this.closeChannel(error instanceof Error ? error : new Error(String(error)))
      throw error
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }
  }

  private onData(chunk: Buffer): void {
    const text = this.decoder.write(chunk)
    if (this.lineChars + text.length > MAX_LINE_CHARS) {
      this.closeChannel(new RemoteWorkerError('remote worker line exceeded cap'))
      return
    }
    let start = 0
    for (;;) {
      const index = text.indexOf('\n', start)
      if (index < 0) break
      if (index > start) this.lineParts.push(text.slice(start, index))
      const line = this.lineParts.length === 0
        ? ''
        : this.lineParts.length === 1
          ? this.lineParts[0]!.trim()
          : this.lineParts.join('').trim()
      this.lineParts.length = 0
      this.lineChars = 0
      this.handleLine(line)
      start = index + 1
    }
    if (start < text.length) {
      this.lineParts.push(text.slice(start))
      this.lineChars += text.length - start
    }
  }

  private handleLine(line: string): void {
    if (line === '') return
    let decoded: ReturnType<typeof decodeWorkerEnvelope>
    try {
      decoded = decodeWorkerEnvelope(line)
    } catch {
      return
    }
    if (decoded === undefined) return
    if (decoded.id === 'ready') {
      const resolve = this.readyResolve
      this.readyResolve = undefined
      this.readyReject = undefined
      resolve?.()
      return
    }
    const id = Number(decoded.id)
    if (!Number.isInteger(id)) return
    const pending = this.pending.get(id)
    if (pending === undefined) return
    pending.resolve({ payload: decoded.payload, compressed: decoded.compressed, wireBytes: decoded.wireBytes })
  }

  private withStderr(message: string): string {
    const detail = this.stderrTail.trim()
    return detail === '' ? message : `${message}: ${detail.slice(0, 400)}`
  }

  private closeChannel(reason?: Error): void {
    const channel = this.channel
    this.channel = undefined
    this.clearIdleTimer()
    const error = reason ?? new RemoteWorkerError('remote worker closed')
    if (this.readyReject !== undefined) {
      const reject = this.readyReject
      this.readyResolve = undefined
      this.readyReject = undefined
      reject(error)
    }
    const pending = [...this.pending.values()]
    this.pending.clear()
    for (const entry of pending) entry.reject(error)
    if (channel !== undefined) {
      try { channel.close() } catch { /* already closed */ }
    }
  }

  private scheduleIdle(): void {
    if (this.disposed || this.idleTimer !== undefined) return
    this.idleTimer = setTimeout(() => {
      this.idleTimer = undefined
      if (this.pending.size === 0) this.closeChannel()
    }, IDLE_TIMEOUT_MS)
    this.idleTimer.unref?.()
  }

  private clearIdleTimer(): void {
    if (this.idleTimer !== undefined) {
      clearTimeout(this.idleTimer)
      this.idleTimer = undefined
    }
  }
}
