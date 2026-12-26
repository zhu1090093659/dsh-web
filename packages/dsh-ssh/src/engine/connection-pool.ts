




import { existsSync, readFileSync } from 'node:fs'
import type { Duplex } from 'node:stream'
import { StringDecoder } from 'node:string_decoder'
import { Client, type ConnectConfig } from 'ssh2'
import type { ExecResult, SshHostEntry } from '../protocol.ts'
import { expandHome, normalizeAgentPath, type HostStore } from '../store.ts'
import { startProxyCommand, type ProxyTarget } from './proxy-command.ts'


export interface EngineOptions {

  idleTimeoutMs?: number
  /** Ceiling for TCP connect, key exchange, and authentication; passed to ssh2 readyTimeout. */
  connectTimeoutMs?: number

  keepaliveIntervalMs?: number
  /** Cap captured stdout/stderr bytes per exec. */
  maxOutputBytes?: number

  defaultExecTimeoutMs?: number

  defaultMaxWorkers?: number

  sftpConcurrency?: number
}

/** Default pre-ready ceiling; PAM/LDAP authentication can exceed shorter limits. */
export const DEFAULT_CONNECT_TIMEOUT_MS = 30_000


export const DEFAULTS: Required<EngineOptions> = {
  idleTimeoutMs: 30 * 60_000,
  connectTimeoutMs: DEFAULT_CONNECT_TIMEOUT_MS,
  keepaliveIntervalMs: 15_000,
  maxOutputBytes: 2 * 1024 * 1024,
  defaultExecTimeoutMs: 60_000,
  defaultMaxWorkers: 8,
  sftpConcurrency: 64,
}


export interface PoolRecord {
  client: Client

  hops: Client[]
  idleAt: number
  /** Pinned connections are never swept. */
  pinned: boolean
  broken: boolean
  /** Running operations that block idle sweeping. */
  inFlight: number
}





export interface PoolEngine {
  readonly store: HostStore
  readonly opts: Required<EngineOptions>
  readonly pool: Map<string, PoolRecord>
  readonly acquireQueue: Map<string, Promise<PoolRecord>>
}


export function buildConnectConfig(entry: SshHostEntry, sock: ConnectConfig['sock'] | undefined, opts: Required<EngineOptions>): ConnectConfig {
  const config: ConnectConfig = {
    host: entry.host,
    port: entry.port,
    username: entry.user,
    readyTimeout: opts.connectTimeoutMs,
    keepaliveInterval: opts.keepaliveIntervalMs,
    keepaliveCountMax: 3,
    tryKeyboard: true,
  }
  if (sock !== undefined) config.sock = sock
  if (entry.auth.kind === 'password') {
    config.password = entry.auth.password
  } else if (entry.auth.kind === 'agent') {
    const agentPath = resolveAgentPath(entry.auth.agentPath)
    if (agentPath === undefined) {
      throw new Error('ssh-agent is not available: set SSH_AUTH_SOCK or configure an agent path (use \'pageant\' for PuTTY Pageant on Windows)')
    }
    config.agent = agentPath
  } else {
    if (entry.auth.privateKey !== undefined) {
      config.privateKey = entry.auth.privateKey
    } else {
      const keyPath = entry.auth.keyPath === undefined ? undefined : expandHome(entry.auth.keyPath)
      if (keyPath === undefined || !existsSync(keyPath)) {
        throw new Error('private key not found: ' + (entry.auth.keyPath ?? '(unset)'))
      }
      config.privateKey = readFileSync(keyPath, 'utf8')
    }
    if (entry.auth.passphrase !== undefined && entry.auth.passphrase !== '') {
      config.passphrase = entry.auth.passphrase
    }
  }
  // Forwarding only brokers local-agent signatures for the remote; it never changes host authentication.
  if (entry.forwardAgent === true) {
    // Reuse the authentication endpoint so forwarding and auth use the same local agent.
    const agentPath = typeof config.agent === 'string'
      ? config.agent
      : resolveForwardAgentPath(entry.auth.agentPath)
    if (agentPath === undefined) {
      // Refuse before ssh2 so the error names the host and the missing endpoint.
      throw new Error('agent forwarding is enabled for this host but no ssh-agent endpoint is available: '
        + 'set SSH_AUTH_SOCK, start Pageant on Windows, or configure an agent path')
    }
    config.agent = agentPath
    config.agentForward = true
  }
  return config
}

/** Native Windows OpenSSH agent pipe; ssh2 accepts it as a real endpoint, while `pageant` remains explicit. */
export const WINDOWS_AGENT_PIPE = '\\\\.\\pipe\\openssh-ssh-agent'


export function resolveAgentPath(agentPath?: string): string | undefined {
  const explicit = normalizeAgentPath(agentPath)
  if (explicit !== undefined) return explicit
  const sock = process.env.SSH_AUTH_SOCK
  if (sock !== undefined && sock !== '') return sock
  if (process.platform === 'win32') return WINDOWS_AGENT_PIPE
  return undefined
}

/**
 * Resolve forwarding through the configured path, SSH_AUTH_SOCK, then the
 * Windows OpenSSH pipe. Sharing authentication resolution keeps signing and
 * auth on one agent.
 */
export function resolveForwardAgentPath(agentPath?: string): string | undefined {
  return resolveAgentPath(agentPath)
}


export type KeyboardInteractiveHandler = (
  name: string,
  instructions: string,
  instructionsLang: string,
  prompts: Array<{ prompt: string; echo: boolean }>,
  finish: (responses: string[]) => void,
) => void

/** Name the stalled phase because ssh2 reports one generic pre-ready timeout. */
export function readyTimeoutMessage(timeoutMs: number | undefined, handshakeComplete: boolean): string {
  const budget = typeof timeoutMs === 'number' && timeoutMs > 0 ? ' after ' + timeoutMs + ' ms' : ''
  const hint = ' - raise the dsh-ssh connectTimeoutMs setting if this host is slow'
  return handshakeComplete
    ? 'SSH authentication timed out' + budget + ': TCP connect and key exchange completed, but the server did not finish authenticating the user' + hint
    : 'SSH connection timed out' + budget + ' before key exchange completed: TCP connect or the SSH key exchange did not finish' + hint
}

/** Match ssh2's stable timeout level rather than its reused message text. */
export function isReadyTimeout(error: Error): boolean {
  return (error as Error & { level?: unknown }).level === 'client-timeout'
}


export function connectClient(config: ConnectConfig, onKeyboardInteractive?: KeyboardInteractiveHandler): Promise<Client> {
  return new Promise((resolve, reject) => {
    const client = new Client()
    let settled = false
    // Key-exchange completion is ssh2's only public boundary before user authentication.
    let handshakeComplete = false
    const fail = (error: unknown): void => {
      if (settled) return
      settled = true
      // Destroy a caller-supplied jump or ProxyCommand transport when its client fails, or its child process leaks.
      const sock = config.sock
      if (sock !== undefined && typeof (sock as { destroy?: unknown }).destroy === 'function') {
        try { (sock as { destroy: () => void }).destroy() } catch { /* already closed */ }
      }
      try { client.destroy() } catch { /* already closed */ }
      const cause = error instanceof Error ? error : new Error(String(error))
      reject(isReadyTimeout(cause) ? new Error(readyTimeoutMessage(config.readyTimeout, handshakeComplete)) : cause)
    }
    const onPreReadyClose = (): void => {
      fail(new Error('SSH connection closed before ready'))
    }
    client.once('handshake', () => {
      handshakeComplete = true
    })
    client.once('ready', () => {
      if (settled) return
      settled = true
      client.removeListener?.('close', onPreReadyClose)
      resolve(client)
    })
    // ssh2 may emit only `close` after the banner; settle instead of hanging.
    client.once('close', onPreReadyClose)
    client.on('keyboard-interactive', (name, instructions, instructionsLang, prompts, finish) => {
      if (onKeyboardInteractive !== undefined) {
        onKeyboardInteractive(name, instructions, instructionsLang, prompts.map(p => ({ prompt: p.prompt, echo: Boolean(p.echo) })), finish)
        return
      }
      // Fall back to PAM-style password prompts when every prompt asks for the configured password.
      if (config.password !== undefined && prompts.length > 0 && prompts.every(p => /password/i.test(p.prompt))) {
        finish(prompts.map(() => config.password as string))
        return
      }
      fail(new Error('Authentication failed (keyboard-interactive): ' + (prompts.map(p => p.prompt.trim()).join(', ') || 'unsupported interactive challenge')))
    })
    // Keep an error listener after settlement so a later ssh2 error cannot become unhandled.
    client.on('error', fail)
    try {
      client.connect(config)
      if (typeof client.setNoDelay === 'function') client.setNoDelay(true)
    } catch (error) {
      fail(error)
    }
  })
}

/** Truncate to a UTF-8 byte budget without splitting a code point. */
function sliceUtf8ToBytes(text: string, maxBytes: number): string {
  if (maxBytes <= 0 || text === '') return ''
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text
  let bytes = 0
  let end = 0
  for (const char of text) {
    const code = char.codePointAt(0)!
    const charBytes = code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4
    if (bytes + charBytes > maxBytes) break
    bytes += charBytes
    end += char.length
  }
  return text.slice(0, end)
}


function appendDecodedOutput(target: { text: string; truncated: boolean; bytes?: number }, decoded: string, maxBytes: number): void {
  if (target.truncated || decoded === '') return
  const usedBytes = target.bytes ?? Buffer.byteLength(target.text, 'utf8')
  const decodedBytes = Buffer.byteLength(decoded, 'utf8')
  if (usedBytes + decodedBytes > maxBytes) {
    const cut = sliceUtf8ToBytes(decoded, maxBytes - usedBytes)
    target.text += cut + '…[output truncated]'
    target.bytes = maxBytes
    target.truncated = true
    return
  }
  target.text += decoded
  target.bytes = usedBytes + decodedBytes
}


export function appendOutput(target: { text: string; truncated: boolean; bytes?: number }, chunk: Buffer, maxBytes: number, decoder?: StringDecoder): void {
  if (target.truncated) return
  const decoded = decoder !== undefined ? decoder.write(chunk) : chunk.toString('utf8')
  appendDecodedOutput(target, decoded, maxBytes)
}


function proxyTargetOf(entry: SshHostEntry): ProxyTarget {
  return { host: entry.host, port: entry.port, user: entry.user, alias: entry.alias }
}

/** Parse `[user@]host[:port]`; IPv6 literals must be bracketed. */
export function parseJumpSpec(spec: string): { host: string; port?: number; user?: string } | undefined {
  const trimmed = spec.trim()
  if (trimmed === '') return undefined
  const at = trimmed.lastIndexOf('@')
  const user = at >= 0 ? trimmed.slice(0, at) : undefined
  const rest = at >= 0 ? trimmed.slice(at + 1) : trimmed
  if (rest === '') return undefined
  let host = rest
  let portText: string | undefined
  if (rest.startsWith('[')) {
    const end = rest.indexOf(']')
    if (end < 0) return undefined
    host = rest.slice(1, end)
    const tail = rest.slice(end + 1)
    if (tail.startsWith(':')) portText = tail.slice(1)
    else if (tail !== '') return undefined
  } else {
    const colon = rest.indexOf(':')
    if (colon >= 0) {
      host = rest.slice(0, colon)
      portText = rest.slice(colon + 1)
    }
  }
  if (host === '' || /\s/.test(host)) return undefined
  if (user !== undefined && /\s/.test(user)) return undefined
  let port: number | undefined
  if (portText !== undefined) {
    if (!/^\d+$/.test(portText)) return undefined
    port = Number(portText)
    if (!Number.isInteger(port) || port < 1 || port > 65535) return undefined
  }
  return {
    host,
    ...(port !== undefined ? { port } : {}),
    ...(user !== undefined && user !== '' ? { user } : {}),
  }
}

/**
 * Resolve an alias through its stored entry and any other value as an ad-hoc
 * address using the target's credentials. Address hops never inherit the
 * target's agent-forwarding opt-in.
 */
export function resolveHop(engine: PoolEngine, entry: SshHostEntry, spec: string): SshHostEntry {
  const configured = engine.store.find(spec)
  if (configured !== undefined) return configured
  const parsed = parseJumpSpec(spec)
  if (parsed === undefined) {
    throw new Error('proxyJump \'' + spec + '\' is neither a configured alias nor a [user@]host[:port] address')
  }
  const now = Date.now()
  return {
    alias: spec,
    host: parsed.host,
    port: parsed.port ?? 22,
    user: parsed.user ?? process.env.USER ?? entry.user,
    auth: entry.auth,
    proxyJump: [],
    tags: [],
    createdAt: now,
    updatedAt: now,
  }
}

/**
 * Connect each jump in order, then the target. A ProxyCommand transports its
 * own host, so seed the chain from the target or first hop that declares one.
 */
export async function connectChain(
  engine: PoolEngine,
  entry: SshHostEntry,
  onKeyboardInteractive?: KeyboardInteractiveHandler,
): Promise<{ client: Client; hops: Client[] }> {
  const hops: Client[] = []
  const chain = entry.proxyJump
  // A hand-edited store may carry both transports; refuse instead of silently choosing one.
  if (chain.length > 0 && entry.proxyCommand !== undefined) {
    throw new Error('entry \'' + entry.alias + '\' declares both proxyCommand and proxyJump — pick one transport per host')
  }

  const transports: Duplex[] = []
  const startTransport = (owner: SshHostEntry): ConnectConfig['sock'] => {
    const { stream } = startProxyCommand(owner.proxyCommand as string, proxyTargetOf(owner))
    transports.push(stream)
    return stream
  }
  let sock: ConnectConfig['sock'] = entry.proxyCommand !== undefined ? startTransport(entry) : undefined
  try {
    for (let index = 0; index < chain.length; index += 1) {
      const spec = chain[index]
      const hop = resolveHop(engine, entry, spec)
      if (index > 0 && hop.proxyCommand !== undefined) {
        throw new Error('proxyJump hop \'' + spec + '\' declares a proxyCommand, which is only supported on the first hop')
      }
      const hopSock = index === 0 && hop.proxyCommand !== undefined ? startTransport(hop) : sock
      let hopClient: Client
      try {
        hopClient = await connectClient(buildConnectConfig(hop, hopSock, engine.opts), onKeyboardInteractive)
      } catch (error) {
        // Name the failing hop so the error remains diagnosable without store access.
        throw new Error('proxyJump hop \'' + spec + '\' (' + hop.user + '@' + hop.host + ':' + hop.port + '): '
          + (error instanceof Error ? error.message : String(error)), { cause: error })
      }
      hops.push(hopClient)
      const next = index + 1 < chain.length ? resolveHop(engine, entry, chain[index + 1]) : undefined
      const nextHost = next !== undefined ? next.host : entry.host
      const nextPort = next !== undefined ? next.port : entry.port
      sock = await new Promise<ConnectConfig['sock']>((resolve, reject) => {
        hopClient.forwardOut('127.0.0.1', 0, nextHost, nextPort, (error, stream) => {
          if (error !== undefined) {
            reject(new Error('proxyJump hop \'' + spec + '\' could not forward to ' + nextHost + ':' + nextPort + ': ' + error.message))
          } else {
            resolve(stream)
          }
        })
      })
    }
  } catch (error) {
    // Close every connected hop and proxy transport when any later chain step fails.
    for (const client of hops) client.end()
    for (const stream of transports) {
      try { stream.destroy() } catch { /* already closed */ }
    }
    throw error
  }
  let target: Client | undefined
  try {
    target = await connectClient(buildConnectConfig(entry, sock, engine.opts), onKeyboardInteractive)
    return { client: target, hops }
  } catch (error) {
    for (const client of hops) client.end()
    for (const stream of transports) {
      try { stream.destroy() } catch { /* already closed */ }
    }
    // Destroy a leaked target reference defensively; a second destroy is harmless.
    if (target !== undefined) {
      try { target.destroy() } catch { /* already destroyed */ }
    }
    throw error
  }
}

interface PoolLifecycle {
  disposed: boolean
  generations: Map<string, number>
}

const poolLifecycles = new WeakMap<PoolEngine, PoolLifecycle>()

function lifecycleOf(engine: PoolEngine): PoolLifecycle {
  let state = poolLifecycles.get(engine)
  if (state === undefined) {
    state = { disposed: false, generations: new Map() }
    poolLifecycles.set(engine, state)
  }
  return state
}

/** Prevent an in-flight acquire under stale config from entering the pool after completion. */
export function invalidateAlias(engine: PoolEngine, alias: string): void {
  const state = lifecycleOf(engine)
  state.generations.set(alias, (state.generations.get(alias) ?? 0) + 1)
  engine.acquireQueue.delete(alias)
}

/** Make in-flight acquires tear down instead of entering a disposed pool. */
export function markPoolDisposed(engine: PoolEngine): void {
  const state = lifecycleOf(engine)
  state.disposed = true
  engine.acquireQueue.clear()
}

/** Connect or reuse the pooled chain without pinning it. */
export async function acquire(engine: PoolEngine, alias: string): Promise<PoolRecord> {
  const state = lifecycleOf(engine)
  if (state.disposed) throw new Error('ssh engine has been disposed')
  const pending = engine.acquireQueue.get(alias)
  if (pending !== undefined) return pending
  const task = doAcquire(engine, alias)
  engine.acquireQueue.set(alias, task)
  try {
    return await task
  } finally {
    if (engine.acquireQueue.get(alias) === task) engine.acquireQueue.delete(alias)
  }
}

async function doAcquire(engine: PoolEngine, alias: string): Promise<PoolRecord> {
  const state = lifecycleOf(engine)
  if (state.disposed) throw new Error('ssh engine has been disposed')
  const gen = state.generations.get(alias) ?? 0
  const entry = engine.store.find(alias)
  if (entry === undefined) throw new Error('alias \'' + alias + '\' not found — add it first')
  const { client, hops } = await connectChain(engine, entry)
  const record: PoolRecord = { client, hops, idleAt: Date.now(), pinned: false, broken: false, inFlight: 0 }
  if (state.disposed || (state.generations.get(alias) ?? 0) !== gen) {
    endRecordChain(record)
    throw new Error(state.disposed
      ? 'ssh engine disposed while connecting \'' + alias + '\''
      : 'host \'' + alias + '\' configuration changed while connecting')
  }
  const markBroken = (): void => { record.broken = true }
  const onTargetClosed = (): void => {
    record.broken = true
    for (const hop of record.hops) {
      try { hop.end() } catch { /* already closed */ }
    }
  }
  client.on('error', markBroken)
  client.on('close', onTargetClosed)
  for (const hop of hops) {
    hop.on('error', markBroken)
    hop.on('close', markBroken)
  }
  engine.pool.set(alias, record)
  return record
}

/** Tear down only when the supplied record still owns the alias; a concurrent acquire may have replaced it. */
export function disposeRecord(engine: PoolEngine, alias: string, record?: PoolRecord): void {
  const current = engine.pool.get(alias)
  if (record !== undefined && current !== record) return
  if (current === undefined) return
  engine.pool.delete(alias)
  endRecordChain(current)
}


export function endRecordChain(record: PoolRecord): void {
  try { record.client.end() } catch { /* already closed */ }
  for (const hop of record.hops) {
    try { hop.end() } catch { /* already closed */ }
  }
}

/** Close idle connections while preserving pinned and in-flight records. */
export function sweepPool(engine: PoolEngine): void {
  const cutoff = Date.now() - engine.opts.idleTimeoutMs
  for (const [alias, record] of engine.pool) {
    if (!record.pinned && record.inFlight === 0 && record.idleAt < cutoff) {
      disposeRecord(engine, alias, record)
    }
  }
}

/** Read abort state through a call so TypeScript cannot narrow it across await. */
function isAborted(signal?: AbortSignal): boolean {
  return signal?.aborted === true
}

/** Race a promise against abort without leaving an unhandled rejection. */
function waitWithSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (signal === undefined) return promise
  if (signal.aborted) {
    promise.catch(() => undefined)
    return Promise.reject(new Error('command cancelled by the caller'))
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      promise.catch(() => undefined)
      reject(new Error('command cancelled by the caller'))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (error) => {
        signal.removeEventListener('abort', onAbort)
        reject(error)
      },
    )
  })
}





export async function withClient<T>(engine: PoolEngine, alias: string, fn: (client: Client) => Promise<T>, attempts = 3, signal?: AbortSignal): Promise<T> {
  let lastError: unknown
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    if (isAborted(signal)) {
      throw new Error('command cancelled by the caller')
    }
    let record = engine.pool.get(alias)
    if (record === undefined || record.broken) {
      if (record !== undefined) disposeRecord(engine, alias, record)
      record = await waitWithSignal(acquire(engine, alias), signal)
    }
    record.idleAt = Date.now()
    record.inFlight += 1
    try {
      const result = await fn(record.client)
      record.idleAt = Date.now()
      return result
    } catch (error) {
      lastError = error
      // Never replay a cancelled command: it may not be idempotent.
      if (isAborted(signal)) throw error
      // Retry only a connection that broke mid-flight; reconnecting may replay a non-idempotent command.
      if (!record.broken) throw error
      disposeRecord(engine, alias, record)
    } finally {
      record.inFlight -= 1
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError))
}


export async function execCommand(engine: PoolEngine, alias: string, command: string, timeoutMs?: number, signal?: AbortSignal): Promise<ExecResult> {
  const started = Date.now()
  const cancelledResult = (): ExecResult => ({
    success: false,
    exitCode: null,
    timedOut: false,
    stdout: '',
    stderr: '',
    durationMs: Date.now() - started,
    error: 'command cancelled by the caller',
  })
  if (isAborted(signal)) return cancelledResult()
  const budget = timeoutMs !== undefined && timeoutMs > 0 ? timeoutMs : engine.opts.defaultExecTimeoutMs
  try {
    return await withClient(engine, alias, async (client) => {
      return await new Promise<ExecResult>((resolve, reject) => {
        // Abort closes the captured channel cooperatively and settles without entering the reconnect path.
        let aborted = signal !== undefined && signal.aborted
        let settled = false
        const stdout = { text: '', truncated: false, bytes: 0 }
        const stderr = { text: '', truncated: false, bytes: 0 }
        const stdoutDecoder = new StringDecoder('utf8')
        const stderrDecoder = new StringDecoder('utf8')
        const flushDecoders = (): void => {
          const outTail = stdoutDecoder.end()
          if (outTail !== '') appendDecodedOutput(stdout, outTail, engine.opts.maxOutputBytes)
          const errTail = stderrDecoder.end()
          if (errTail !== '') appendDecodedOutput(stderr, errTail, engine.opts.maxOutputBytes)
        }
        let timer: ReturnType<typeof setTimeout> | undefined
        let kill = (): void => { /* channel not open yet */ }

        const cancelledResult = (): ExecResult => ({
          success: false,
          exitCode: null,
          timedOut: false,
          stdout: stdout.text,
          stderr: stderr.text,
          durationMs: Date.now() - started,
          error: 'command cancelled by the caller',
        })
        const settleCancelled = (): void => {
          if (settled) return
          settled = true
          if (timer !== undefined) clearTimeout(timer)
          signal?.removeEventListener('abort', onAbort)
          flushDecoders()
          resolve(cancelledResult())
        }
        const onAbort = (): void => {
          aborted = true
          kill()
          // Settle on the cancellation deadline even when a half-open peer never acknowledges channel close.
          settleCancelled()
        }
        if (aborted) {
          settleCancelled()
          return
        }
        if (signal !== undefined) signal.addEventListener('abort', onAbort, { once: true })
        client.exec(command, (error, stream) => {
          if (error !== undefined) {
            signal?.removeEventListener('abort', onAbort)
            if (aborted) {
              settleCancelled()
              return
            }
            reject(error)
            return
          }
          kill = (): void => {
            try { stream.signal('KILL') } catch { /* channel gone */ }
            try { stream.close() } catch { /* channel gone */ }
          }
          // Abort may fire while the channel is still opening.
          if (aborted) {
            kill()
            settleCancelled()
            return
          }
          let timedOut = false
          const finish = (): void => {
            if (settled) return
            settled = true
            if (timer !== undefined) clearTimeout(timer)
            signal?.removeEventListener('abort', onAbort)
            flushDecoders()
            resolve({
              success: false,
              exitCode: null,
              timedOut,
              stdout: stdout.text,
              stderr: stderr.text,
              durationMs: Date.now() - started,
              error: timedOut ? 'command timed out after ' + budget + ' ms' : undefined,
              ...(stdout.truncated || stderr.truncated ? { truncated: true } : {}),
            })
          }
          timer = setTimeout(() => {
            timedOut = true
            try { stream.signal('KILL') } catch { /* channel gone */ }
            try { stream.close() } catch { /* channel gone */ }
            // Settle on the hard deadline even when the peer never acknowledges channel close.
            finish()
          }, budget)
          stream.on('data', (chunk: Buffer) => appendOutput(stdout, chunk, engine.opts.maxOutputBytes, stdoutDecoder))
          stream.stderr.on('data', (chunk: Buffer) => appendOutput(stderr, chunk, engine.opts.maxOutputBytes, stderrDecoder))
          stream.on('close', (code: number | null) => {
            if (settled) return
            settled = true
            if (timer !== undefined) clearTimeout(timer)
            signal?.removeEventListener('abort', onAbort)
            flushDecoders()
            // Report cancellation distinctly so withClient cannot reconnect and replay the stopped command.
            if (aborted) {
              resolve(cancelledResult())
              return
            }
            if (typeof code !== 'number' && !timedOut) {
              // A channel close without exit status means the link broke; reject so withClient can retry.
              reject(new Error('ssh: connection lost mid-flight (channel closed without an exit status)'))
              return
            }
            resolve({
              success: code === 0,
              exitCode: code,
              timedOut,
              stdout: stdout.text,
              stderr: stderr.text,
              durationMs: Date.now() - started,
              ...(stdout.truncated || stderr.truncated ? { truncated: true } : {}),
            })
          })
          stream.on('error', (streamError: Error) => {
            if (settled) return
            settled = true
            if (timer !== undefined) clearTimeout(timer)
            signal?.removeEventListener('abort', onAbort)
            flushDecoders()
            if (aborted) {
              resolve(cancelledResult())
              return
            }
            reject(streamError)
          })
        })
      })
    }, undefined, signal)
  } catch (error) {
    if (isAborted(signal)) return cancelledResult()
    throw error
  }
}
