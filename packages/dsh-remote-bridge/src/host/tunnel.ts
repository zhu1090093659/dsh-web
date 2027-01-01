
import { existsSync } from 'node:fs'
import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { createInterface } from 'node:readline'
import { bin, build_options, ConnectionHandler, install, TryCloudflareHandler, type OutputHandler, type Tunnel } from 'cloudflared'
import { createTunnelChildGuard, tunnelChildRecordFile, type TunnelChildGuard, type TunnelChildProcess } from './tunnel-orphan.ts'

export type TunnelPhase = 'stopped' | 'starting' | 'running' | 'failed'

export type TunnelTarget =
  | { kind: 'quick'; targetUrl: string; originHostHeader?: string }
  | { kind: 'named'; token: string; publicUrl: string }

function sameTarget(left: TunnelTarget | undefined, right: TunnelTarget): boolean {
  if (left === undefined) return false
  return JSON.stringify(left) === JSON.stringify(right)
}

interface NamedTunnelProcess {
  on(event: 'connected', listener: () => void): unknown
  on(event: 'exit', listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown
  on(event: 'error', listener: (value: Error) => void): unknown
  off(event: string, listener: (...args: any[]) => void): unknown
  stop(): boolean
  readonly process?: TunnelChildProcess
}

export function namedTunnelHandle(inner: NamedTunnelProcess, publicUrl: string): TunnelHandle {
  const handle = new EventEmitter() as unknown as TunnelHandle & {
    emit(event: string, ...args: any[]): boolean
  }
  let registered = false
  const onConnected = (): void => {
    if (registered) return
    registered = true
    handle.emit('url', publicUrl)
  }
  const onExit = (code: number | null, signal: NodeJS.Signals | null): void => {
    handle.emit('exit', code, signal)
  }
  const onError = (value: Error): void => {
    handle.emit('error', value)
  }
  inner.on('connected', onConnected)
  inner.on('exit', onExit)
  inner.on('error', onError)
  if (inner.process !== undefined) handle.process = inner.process
  handle.stop = (): boolean => {
    inner.off('connected', onConnected)
    inner.off('exit', onExit)
    inner.off('error', onError)
    return inner.stop()
  }
  return handle
}

export interface TunnelInfo {
  phase: TunnelPhase
  url?: string
  error?: string
}

export interface TunnelHandle {
  on(event: string, listener: (...args: any[]) => void): unknown
  off(event: string, listener: (...args: any[]) => void): unknown
  stop(): boolean
  process?: TunnelChildProcess
}

// The readiness probe resolves instead of rejecting so a local defect cannot restart a healthy tunnel.
export async function probeTunnelUrl(url: string, timeoutMs: number): Promise<boolean> {
  const controller = new AbortController()
  const timer = setTimeout(() => { controller.abort() }, timeoutMs)
  try {
    const response = await fetch(url, {
      method: 'GET',
      redirect: 'manual',
      cache: 'no-store',
      signal: controller.signal,
    })
    // Drain the response body so the connection is reusable instead of half-read.
    await response.body?.cancel().catch(() => undefined)
    return response.status < 500
  } catch {
    return false
  } finally {
    clearTimeout(timer)
  }
}

async function defaultProbe(url: string, timeoutMs: number): Promise<boolean> {
  return await probeTunnelUrl(url, timeoutMs)
}

export interface TunnelManagerOptions {
  factory?: (target: TunnelTarget) => TunnelHandle
  ensureBinary?: () => Promise<void>
  urlTimeoutMs?: number
  restartBaseMs?: number
  restartMaxMs?: number
  timer?: { setTimeout(fn: () => void, ms: number): unknown; clearTimeout(t: unknown): void }
  probe?: (url: string, timeoutMs: number) => Promise<boolean>
  healthCheckIntervalMs?: number
  healthCheckFailures?: number
  probeTimeoutMs?: number
  orphan?: TunnelChildGuard
}

const BINARY_PROBE_TIMEOUT_MS = 10_000
type Launch = (executable: string, args: string[], options: SpawnOptions) => ChildProcess

// Validate execution, not existence, because the staged payload can contain a wrong-architecture binary.
export function binaryRuns(executable: string, launch: Launch = spawn): Promise<boolean> {
  return new Promise((resolvePromise) => {
    const child = launch(executable, ['--version'], { stdio: 'ignore', windowsHide: true })
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      resolvePromise(false)
    }, BINARY_PROBE_TIMEOUT_MS)
    child.once('error', () => { clearTimeout(timer); resolvePromise(false) })
    child.once('exit', (code) => { clearTimeout(timer); resolvePromise(code === 0) })
  })
}

export interface BinaryReadinessSeams {
  exists?: (path: string) => boolean
  runs?: (executable: string) => Promise<boolean>
  install?: (path: string) => Promise<unknown>
}

export function createBinaryReadiness(executable: string, seams: BinaryReadinessSeams = {}): () => Promise<void> {
  const exists = seams.exists ?? existsSync
  const runs = seams.runs ?? binaryRuns
  const installBinary = seams.install ?? install
  const validated = new Set<string>()
  let installs = 0
  let lastFailure: Error | undefined
  return async () => {
    if (validated.has(executable)) return
    // Do not redownload the platform archive after a wrong-architecture payload.
    if (installs >= MAX_BINARY_INSTALL_ATTEMPTS && lastFailure !== undefined) throw lastFailure
    if (exists(executable) && await runs(executable)) {
      validated.add(executable)
      return
    }
    installs += 1
    try {
      await installBinary(executable)
      if (!(await runs(executable))) {
        throw new Error(`the cloudflared binary at ${executable} still does not run after the reinstall`)
      }
    } catch (error) {
      lastFailure = error instanceof Error ? error : new Error(String(error))
      throw lastFailure
    }
    validated.add(executable)
  }
}


export const MAX_BINARY_INSTALL_ATTEMPTS = 3


export const DEFAULT_HEALTH_CHECK_INTERVAL_MS = 60_000

export const DEFAULT_HEALTH_CHECK_FAILURES = 2

export const DEFAULT_PROBE_TIMEOUT_MS = 10_000


const defaultBinaryReadiness = createBinaryReadiness(bin)


async function defaultEnsureBinary(): Promise<void> {
  await defaultBinaryReadiness()
}


const SHARED_TUNNEL_FLAGS = { '--no-autoupdate': true, '--protocol': 'http2' } as const








export function quickTunnelFlags(originHostHeader?: string): Record<string, string | boolean> {
  return originHostHeader === undefined
    ? { ...SHARED_TUNNEL_FLAGS }
    : { ...SHARED_TUNNEL_FLAGS, '--http-host-header': originHostHeader }
}

// Pass the named-tunnel token through TUNNEL_TOKEN, never argv, so local process listings cannot expose it.









export function namedTunnelArgs(): string[] {
  return ['tunnel', '--no-autoupdate', '--protocol', 'http2', 'run']
}










export function withTunnelTokenEnv<T>(token: string, spawnTunnel: () => T): T {
  const previous = process.env.TUNNEL_TOKEN
  process.env.TUNNEL_TOKEN = token
  try {
    return spawnTunnel()
  } finally {
    if (previous === undefined) delete process.env.TUNNEL_TOKEN
    else process.env.TUNNEL_TOKEN = previous
  }
}


// cloudflared's Tunnel constructor spawns immediately and has no spawn options. Only
// supply its public output handlers with the addHandler/emit surface they consume.
function spawnTunnel(args: string[], launch: Launch): TunnelHandle & NamedTunnelProcess {
  const child = launch(bin, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
  const events = new EventEmitter()
  const handlers: OutputHandler[] = []
  const output = {
    addHandler(handler: OutputHandler) { handlers.push(handler) },
    emit: events.emit.bind(events),
  } as Tunnel
  new TryCloudflareHandler(output)
  new ConnectionHandler(output)
  let stopped = false
  const onError = (error: Error): void => { if (!stopped) events.emit('error', error) }
  for (const stream of [child.stdout, child.stderr]) {
    if (stream === null) continue
    if (process.env.VERBOSE) stream.pipe(stream === child.stdout ? process.stdout : process.stderr)
    createInterface({ input: stream }).on('error', onError).on('line', line => {
      if (stopped) return
      try {
        for (const handler of handlers) handler(line, output)
      } catch (error) {
        onError(error instanceof Error ? error : new Error(String(error)))
      }
    })
  }
  child.on('error', onError)
  child.on('exit', (code, signal) => { if (!stopped) events.emit('exit', code, signal) })
  return Object.assign(events, {
    process: child,
    stop() {
      stopped = true
      return child.kill('SIGINT')
    },
  })
}

export function createTunnelHandle(target: TunnelTarget, launch: Launch = spawn): TunnelHandle {
  if (target.kind === 'quick') {
    const flags = build_options(quickTunnelFlags(target.originHostHeader))
    return spawnTunnel(['tunnel', '--url', target.targetUrl, ...flags], launch)
  }
  const inner = withTunnelTokenEnv(target.token, () => spawnTunnel(namedTunnelArgs(), launch))
  return namedTunnelHandle(inner, target.publicUrl)
}


const nodeTimer = { setTimeout, clearTimeout }





export class TunnelManager {
  private readonly factory: (target: TunnelTarget) => TunnelHandle
  private readonly ensureBinary: () => Promise<void>
  private readonly urlTimeoutMs: number
  private readonly restartBaseMs: number
  private readonly restartMaxMs: number
  private readonly timer: { setTimeout(fn: () => void, ms: number): unknown; clearTimeout(t: unknown): void }
  private readonly probe: (url: string, timeoutMs: number) => Promise<boolean>
  private readonly healthCheckIntervalMs: number
  private readonly healthCheckFailures: number
  private readonly probeTimeoutMs: number
  private readonly orphan: TunnelChildGuard

  private phase: TunnelPhase = 'stopped'
  private url: string | undefined
  private error: string | undefined
  private target: TunnelTarget | undefined
  private handle: TunnelHandle | undefined
  private urlTimer: unknown | undefined
  private restartTimer: unknown | undefined
  private healthTimer: unknown | undefined
  private healthFailures = 0
  private attempts = 0


  private recordedChild = false
  // Ignore a stale binary-readiness result so an earlier start cannot spawn after a stop/start cycle.

  private generation = 0
  private stopping = false
  private readonly urlListeners = new Set<(url: string) => void>()
  private readonly phaseListeners = new Set<(info: TunnelInfo) => void>()




  constructor(options: TunnelManagerOptions = {}) {
    this.factory = options.factory ?? createTunnelHandle
    this.ensureBinary = options.ensureBinary ?? defaultEnsureBinary
    this.urlTimeoutMs = options.urlTimeoutMs ?? 30_000
    this.restartBaseMs = options.restartBaseMs ?? 5_000
    this.restartMaxMs = options.restartMaxMs ?? 60_000
    this.timer = options.timer ?? nodeTimer
    this.probe = options.probe ?? defaultProbe
    this.healthCheckIntervalMs = options.healthCheckIntervalMs ?? DEFAULT_HEALTH_CHECK_INTERVAL_MS
    this.healthCheckFailures = options.healthCheckFailures ?? DEFAULT_HEALTH_CHECK_FAILURES
    this.probeTimeoutMs = options.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS
    this.orphan = options.orphan ?? createTunnelChildGuard()
  }


  get info(): TunnelInfo {
    return {
      phase: this.phase,
      ...(this.url !== undefined ? { url: this.url } : {}),
      ...(this.error !== undefined ? { error: this.error } : {}),
    }
  }











  start(target: TunnelTarget | string): void {
    const resolved: TunnelTarget = typeof target === 'string' ? { kind: 'quick', targetUrl: target } : target
    if (sameTarget(this.target, resolved) && (this.phase === 'starting' || this.phase === 'running')) return
    this.teardown()
    this.stopping = false
    this.target = resolved
    this.attempts = 0
    this.generation += 1
    this.attempt()
  }


  stop(): void {
    this.teardown()
    this.stopping = false
    this.target = undefined
    this.setPhase('stopped')
  }


  dispose(): void {
    this.stop()
  }


  onUrl(listener: (url: string) => void): () => void {
    this.urlListeners.add(listener)
    return () => { this.urlListeners.delete(listener) }
  }


  onPhase(listener: (info: TunnelInfo) => void): () => void {
    this.phaseListeners.add(listener)
    return () => { this.phaseListeners.delete(listener) }
  }

  private attempt(): void {
    if (this.stopping || this.target === undefined) return
    const gen = this.generation
    this.setPhase('starting')
    this.handle = undefined
    this.url = undefined
    this.error = undefined
    void this.ensureBinary().then(async () => {



      await this.reapLeftoverChild()
      if (this.stopping || this.target === undefined || gen !== this.generation) return
      const handle = this.factory(this.target)
      this.handle = handle


      this.recordedChild = this.orphan.record(handle.process)
      this.urlTimer = this.timer.setTimeout(() => {
        // Kill and retry with backoff when the tunnel never reports a URL.
        this.fail('timed out waiting for the tunnel URL')
      }, this.urlTimeoutMs)
      handle.on('url', (value: string) => {
        if (this.handle !== handle) return
        this.handleUrl(value)
      })
      handle.on('exit', () => {
        if (this.handle !== handle) return
        this.handleExit()
      })
      handle.on('error', (value: unknown) => {


        if (this.handle !== handle || this.phase !== 'starting') return
        this.error = value instanceof Error ? value.message : String(value)
      })
    }).catch((value: unknown) => {

      if (this.stopping || this.target === undefined || gen !== this.generation) return
      const message = value instanceof Error ? value.message : String(value)
      this.fail(`could not obtain the cloudflared binary: ${message}`)
    })
  }

  private handleUrl(value: string): void {
    if (this.urlTimer !== undefined) {
      this.timer.clearTimeout(this.urlTimer)
      this.urlTimer = undefined
    }
    this.url = value
    this.error = undefined
    this.attempts = 0
    this.setPhase('running')


    this.startHealthWatch(value)
    for (const listener of this.urlListeners) {
      try {
        listener(value)
      } catch {
        // Subscriber failures must not break the emit loop.
      }
    }
  }

  // Restart after bounded consecutive probe failures because cloudflared can outlive its edge registration.









  private startHealthWatch(url: string): void {
    this.stopHealthWatch()


    if (this.stopping || this.phase !== 'running') return
    if (this.healthCheckIntervalMs <= 0 || this.healthCheckFailures <= 0) return
    this.healthFailures = 0
    const schedule = (): void => {
      this.healthTimer = this.timer.setTimeout(() => {
        this.healthTimer = undefined
        void this.healthCheck(url)
      }, this.healthCheckIntervalMs)
    }
    schedule()
  }


  private async healthCheck(url: string): Promise<void> {



    if (this.stopping || this.phase !== 'running' || this.url !== url) return
    let alive = false
    try {
      alive = await this.probe(url, this.probeTimeoutMs)
    } catch {
      alive = false
    }
    if (this.stopping || this.phase !== 'running' || this.url !== url) return
    if (alive) {
      this.healthFailures = 0
    } else {
      this.healthFailures += 1
      if (this.healthFailures >= this.healthCheckFailures) {
        this.fail('the tunnel stopped answering on its public URL')
        return
      }
    }
    this.healthTimer = this.timer.setTimeout(() => {
      this.healthTimer = undefined
      void this.healthCheck(url)
    }, this.healthCheckIntervalMs)
  }


  private stopHealthWatch(): void {
    if (this.healthTimer !== undefined) {
      this.timer.clearTimeout(this.healthTimer)
      this.healthTimer = undefined
    }
    this.healthFailures = 0
  }

  private handleExit(): void {


    if (this.stopping) return
    this.fail('the tunnel process exited unexpectedly')
  }

  private fail(message: string): void {
    if (this.stopping) return
    this.url = undefined
    this.error = message
    this.stopHandle()
    if (this.urlTimer !== undefined) {
      this.timer.clearTimeout(this.urlTimer)
      this.urlTimer = undefined
    }
    this.stopHealthWatch()
    this.setPhase('failed')
    this.attempts += 1
    const delay = Math.min(this.restartBaseMs * 2 ** (this.attempts - 1), this.restartMaxMs)
    this.restartTimer = this.timer.setTimeout(() => {
      this.restartTimer = undefined
      this.attempt()
    }, delay)
  }





  private async reapLeftoverChild(): Promise<void> {
    try {
      await this.orphan.reap()
    } catch (error) {
      console.warn(`remote-bridge: could not clear a leftover tunnel child (${error instanceof Error ? error.message : String(error)})`)
    }
  }






  private stopHandle(): void {
    if (this.handle === undefined) return
    const handle = this.handle
    this.handle = undefined
    try {
      handle.stop()
    } finally {
      // Clear only this manager's crash record; a sibling host may still own the file.

      if (this.recordedChild) {
        this.recordedChild = false
        this.orphan.clear()
      }
    }
  }


  private teardown(): void {
    this.stopping = true
    this.stopHealthWatch()
    if (this.urlTimer !== undefined) {
      this.timer.clearTimeout(this.urlTimer)
      this.urlTimer = undefined
    }
    if (this.restartTimer !== undefined) {
      this.timer.clearTimeout(this.restartTimer)
      this.restartTimer = undefined
    }
    this.stopHandle()
  }

  private setPhase(phase: TunnelPhase): void {
    this.phase = phase
    const info = this.info
    for (const listener of this.phaseListeners) {
      try {
        listener(info)
      } catch {
        // Subscriber failures must not break the emit loop.
      }
    }
  }
}
export const DEFAULT_TUNNEL_COPIES = 2
export const MAX_TUNNEL_COPIES = 3

export function tunnelCopies(value: string | undefined): number {
  const parsed = value === undefined ? Number.NaN : Number.parseInt(value, 10)
  return Number.isFinite(parsed) ? Math.min(MAX_TUNNEL_COPIES, Math.max(1, parsed)) : DEFAULT_TUNNEL_COPIES
}

// A pool is used only for quick tunnels. Named tunnels remain a single process because
// their public hostname and token are one administrative identity.
export class TunnelPool {
  readonly managers: TunnelManager[]

  constructor(copies: number = DEFAULT_TUNNEL_COPIES, options: TunnelManagerOptions = {}) {
    const count = Math.min(MAX_TUNNEL_COPIES, Math.max(1, Math.trunc(copies)))
    this.managers = Array.from({ length: count }, (_, index) => {
      const managerOptions = { ...options }
      if (options.orphan === undefined && index > 0) {
        // A sibling must never overwrite or reap another quick-tunnel child record.
        managerOptions.orphan = createTunnelChildGuard({ file: tunnelChildRecordFile() + '.' + String(index) })
      }
      return new TunnelManager(managerOptions)
    })
  }

  get info(): TunnelInfo { return this.managers[0]!.info }

  get origins(): string[] {
    return [...new Set(this.managers
      .map(manager => manager.info)
      .filter(info => info.phase === 'running' && info.url !== undefined)
      .map(info => info.url!))]
  }

  start(target: TunnelTarget | string): void {
    const resolved: TunnelTarget = typeof target === 'string' ? { kind: 'quick', targetUrl: target } : target
    if (resolved.kind === 'quick') {
      for (const manager of this.managers) manager.start(resolved)
      return
    }
    for (const manager of this.managers.slice(1)) manager.stop()
    this.managers[0]!.start(resolved)
  }

  stop(): void { for (const manager of this.managers) manager.stop() }

  dispose(): void { for (const manager of this.managers) manager.dispose() }

  onUrl(listener: (url: string) => void): () => void {
    const stops = this.managers.map(manager => manager.onUrl(listener))
    return () => { for (const stop of stops) stop() }
  }

  onPhase(listener: (info: TunnelInfo) => void): () => void {
    const stops = this.managers.map(manager => manager.onPhase(() => listener(this.info)))
    return () => { for (const stop of stops) stop() }
  }
}

