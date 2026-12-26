/**
 * Streaming SSH exec over the shared connection pool.
 * Supports stdin piping (to avoid shell-length and quoting hazards), incremental
 * stdout/stderr streaming, idle + hard timeouts, hard byte caps, and abort teardown.
 */

import type { ClientChannel } from 'ssh2'
import { withClient, type PoolEngine } from './connection-pool.ts'
import type { OverflowStore, SpillHandle } from './overflow-store.ts'

export interface StreamExecOptions {
  /** Data written to the remote command stdin before closing stdin. */
  stdin?: string | Buffer
  /** Hard wall-clock timeout in ms; 0 disables the wall timer. Default 30_000. */
  timeoutMs?: number
  /** Resets on each stdout/stderr chunk; catches stalled remote processes. Default 0 (disabled). */
  idleTimeoutMs?: number
  /** Cap buffered stdout bytes when collectStdout is true. Default 8 MiB. */
  maxStdoutBytes?: number
  /** Cap buffered stderr bytes. Default 128 KiB. */
  maxStderrBytes?: number
  /** Buffer stdout chunks into result.stdout. Set false for pure live streams. Default true. */
  collectStdout?: boolean
  /** Retry attempts for broken pooled sockets; default 1 to avoid replaying side effects. */
  attempts?: number
  signal?: AbortSignal
  onStdout?: (chunk: Buffer) => void
  onStderr?: (chunk: Buffer) => void
  overflow?: {
    store: OverflowStore
    toolCallId?: string
  }
}

export interface StreamExecResult {
  success: boolean
  exitCode: number | null
  timedOut: boolean
  cancelled: boolean
  stdout: Buffer
  stderr: string
  durationMs: number
  truncated: boolean
  stdoutOverflowPath?: string
  stderrOverflowPath?: string
  error?: string
}

export interface ExecChannel {
  write(data: string | Buffer): boolean
  end(): void
  close(): void
  readonly closed: boolean
  onData(listener: (chunk: Buffer) => void): void | (() => void)
  onStderr(listener: (chunk: Buffer) => void): void | (() => void)
  onError(listener: (error: Error) => void): void | (() => void)
  onClose(listener: (code: number | null) => void): void | (() => void)
}

export interface OpenExecChannelOptions {
  signal?: AbortSignal
}

const DEFAULT_TIMEOUT_MS = 30_000
const DEFAULT_MAX_STDOUT_BYTES = 8 * 1024 * 1024
const DEFAULT_MAX_STDERR_BYTES = 128 * 1024

function isAborted(signal?: AbortSignal): boolean {
  return signal?.aborted === true
}

function appendBounded(
  chunks: Buffer[],
  currentBytes: number,
  maxBytes: number,
  incoming: Buffer,
): { bytes: number; truncated: boolean } {
  if (incoming.length === 0) return { bytes: currentBytes, truncated: false }
  if (currentBytes >= maxBytes) return { bytes: currentBytes, truncated: true }
  const remaining = maxBytes - currentBytes
  if (incoming.length <= remaining) {
    chunks.push(incoming)
    return { bytes: currentBytes + incoming.length, truncated: false }
  }
  chunks.push(incoming.subarray(0, remaining))
  return { bytes: maxBytes, truncated: true }
}

export async function execStreamCommand(
  engine: PoolEngine,
  alias: string,
  command: string,
  options: StreamExecOptions = {},
): Promise<StreamExecResult> {
  const started = Date.now()
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const idleTimeoutMs = options.idleTimeoutMs ?? 0
  const maxStdoutBytes = options.maxStdoutBytes ?? DEFAULT_MAX_STDOUT_BYTES
  const maxStderrBytes = options.maxStderrBytes ?? DEFAULT_MAX_STDERR_BYTES
  const collectStdout = options.collectStdout ?? true
  const attempts = options.attempts ?? 1
  const signal = options.signal

  if (isAborted(signal)) {
    return {
      success: false,
      exitCode: null,
      timedOut: false,
      cancelled: true,
      stdout: Buffer.alloc(0),
      stderr: '',
      durationMs: 0,
      truncated: false,
      error: 'command cancelled by the caller',
    }
  }

  try {
    return await withClient(
      engine,
      alias,
      (client) =>
        new Promise<StreamExecResult>((resolve, reject) => {
          const outChunks: Buffer[] = []
          const errChunks: Buffer[] = []
          let outBytes = 0
          let errBytes = 0
          let stdoutSpill: SpillHandle | undefined
          let stderrSpill: SpillHandle | undefined
          let stdoutSpillFailed = false
          let stderrSpillFailed = false
          let spillsSealed = false
          let stdoutOverflowPath: string | undefined
          let stderrOverflowPath: string | undefined
          let truncated = false
          let settled = false
          let timedOut = false
          let aborted = isAborted(signal)
          let activeStream: ClientChannel | undefined
          let wallTimer: ReturnType<typeof setTimeout> | undefined
          let idleTimer: ReturnType<typeof setTimeout> | undefined

          const clearTimers = (): void => {
            if (wallTimer !== undefined) {
              clearTimeout(wallTimer)
              wallTimer = undefined
            }
            if (idleTimer !== undefined) {
              clearTimeout(idleTimer)
              idleTimer = undefined
            }
          }

          const killStream = (): void => {
            if (activeStream === undefined) return
            try { activeStream.signal('TERM') } catch { /* server may reject signals */ }
            try { activeStream.end() } catch { /* ignore */ }
            try { activeStream.close() } catch { /* ignore */ }
            try { activeStream.destroy() } catch { /* ignore */ }
          }

          const buildResult = (
            code: number | null,
            error?: string,
          ): StreamExecResult => {
            if (!spillsSealed) {
              spillsSealed = true
              const overflow = options.overflow
              if (overflow !== undefined && stdoutSpill !== undefined) {
                stdoutOverflowPath = stdoutSpill.commit(overflow.toolCallId)
                stdoutSpill = undefined
              }
              if (overflow !== undefined && stderrSpill !== undefined) {
                stderrOverflowPath = stderrSpill.commit(overflow.toolCallId)
                stderrSpill = undefined
              }
            }
            return {
              success: !timedOut && !aborted && code === 0 && error === undefined,
              exitCode: code,
              timedOut,
              cancelled: aborted,
              stdout: collectStdout ? Buffer.concat(outChunks, outBytes) : Buffer.alloc(0),
              stderr: Buffer.concat(errChunks, errBytes).toString('utf8'),
              durationMs: Date.now() - started,
              truncated,
              ...(stdoutOverflowPath !== undefined ? { stdoutOverflowPath } : {}),
              ...(stderrOverflowPath !== undefined ? { stderrOverflowPath } : {}),
              ...(error !== undefined ? { error } : {}),
            }
          }

          const settle = (result: StreamExecResult): void => {
            if (settled) return
            settled = true
            clearTimers()
            signal?.removeEventListener('abort', onAbort)
            resolve(result)
          }

          const triggerTimeout = (reason: string): void => {
            if (settled) return
            timedOut = true
            killStream()
            settle(buildResult(null, reason))
          }

          const bumpIdleTimer = (): void => {
            if (idleTimeoutMs <= 0 || settled) return
            if (idleTimer !== undefined) clearTimeout(idleTimer)
            idleTimer = setTimeout(() => {
              triggerTimeout(`remote stream idle timeout after ${idleTimeoutMs}ms`)
            }, idleTimeoutMs)
            idleTimer.unref?.()
          }

          const onAbort = (): void => {
            if (settled) return
            aborted = true
            killStream()
            settle(buildResult(null, 'command cancelled by the caller'))
          }

          if (aborted) {
            settle(buildResult(null, 'command cancelled by the caller'))
            return
          }
          signal?.addEventListener('abort', onAbort, { once: true })

          if (timeoutMs > 0) {
            wallTimer = setTimeout(() => {
              triggerTimeout(`remote command timed out after ${timeoutMs}ms`)
            }, timeoutMs)
            wallTimer.unref?.()
          }
          bumpIdleTimer()

          client.exec(command, (error, stream) => {
            if (error !== undefined) {
              clearTimers()
              signal?.removeEventListener('abort', onAbort)
              if (settled) return
              if (aborted) {
                settle(buildResult(null, 'command cancelled by the caller'))
                return
              }
              settled = true
              reject(error)
              return
            }

            activeStream = stream
            if (aborted || timedOut || settled) {
              killStream()
              return
            }

            stream.on('data', (chunk: Buffer) => {
              if (settled) return
              const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
              bumpIdleTimer()
              const overflow = options.overflow
              if (overflow !== undefined && !stdoutSpillFailed && (outBytes + buf.byteLength > maxStdoutBytes || stdoutSpill !== undefined)) {
                if (stdoutSpill === undefined) {
                  stdoutSpill = overflow.store.openSpill('stdout-' + alias)
                  if (stdoutSpill === undefined) {
                    stdoutSpillFailed = true
                  } else {
                    for (const prior of outChunks) {
                      if (!stdoutSpill.write(prior)) {
                        stdoutSpill.discard()
                        stdoutSpill = undefined
                        stdoutSpillFailed = true
                        break
                      }
                    }
                  }
                }
                if (stdoutSpill !== undefined && !stdoutSpill.write(buf)) {
                  stdoutSpill.discard()
                  stdoutSpill = undefined
                  stdoutSpillFailed = true
                }
              }
              if (collectStdout) {
                const next = appendBounded(outChunks, outBytes, maxStdoutBytes, buf)
                outBytes = next.bytes
                if (next.truncated) truncated = true
              }
              options.onStdout?.(buf)
            })

            stream.stderr.on('data', (chunk: Buffer) => {
              if (settled) return
              const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
              bumpIdleTimer()
              const overflow = options.overflow
              if (overflow !== undefined && !stderrSpillFailed && (errBytes + buf.byteLength > maxStderrBytes || stderrSpill !== undefined)) {
                if (stderrSpill === undefined) {
                  stderrSpill = overflow.store.openSpill('stderr-' + alias)
                  if (stderrSpill === undefined) {
                    stderrSpillFailed = true
                  } else {
                    for (const prior of errChunks) {
                      if (!stderrSpill.write(prior)) {
                        stderrSpill.discard()
                        stderrSpill = undefined
                        stderrSpillFailed = true
                        break
                      }
                    }
                  }
                }
                if (stderrSpill !== undefined && !stderrSpill.write(buf)) {
                  stderrSpill.discard()
                  stderrSpill = undefined
                  stderrSpillFailed = true
                }
              }
              const next = appendBounded(errChunks, errBytes, maxStderrBytes, buf)
              errBytes = next.bytes
              if (next.truncated) truncated = true
              options.onStderr?.(buf)
            })

            stream.on('close', (code: number | null) => {
              if (settled) return
              settle(buildResult(code))
            })

            stream.on('error', (streamError: Error) => {
              if (settled) return
              clearTimers()
              signal?.removeEventListener('abort', onAbort)
              if (aborted) {
                settle(buildResult(null, 'command cancelled by the caller'))
                return
              }
              settled = true
              reject(streamError)
            })

            if (options.stdin !== undefined) {
              const payload = typeof options.stdin === 'string'
                ? Buffer.from(options.stdin, 'utf8')
                : options.stdin
              stream.end(payload)
            }
          })
        }),
      attempts,
      signal,
    )
  } catch (error) {
    if (isAborted(signal)) {
      return {
        success: false,
        exitCode: null,
        timedOut: false,
        cancelled: true,
        stdout: Buffer.alloc(0),
        stderr: '',
        durationMs: Date.now() - started,
        truncated: false,
        error: 'command cancelled by the caller',
      }
    }
    throw error
  }
}

/**
 * Open a long-lived exec channel on the pooled connection. One in-flight pool slot is
 * held until the channel closes so the idle sweep cannot drop the transport underneath it.
 * Interactive commands are never replayed: the channel is opened with a single attempt.
 */
export async function openExecChannelCommand(
  engine: PoolEngine,
  alias: string,
  command: string,
  options: OpenExecChannelOptions = {},
): Promise<ExecChannel> {
  const signal = options.signal
  if (signal?.aborted) throw new Error('command cancelled by the caller')
  const OPEN_TIMEOUT_MS = 15_000
  const dataListeners = new Set<(chunk: Buffer) => void>()
  const stderrListeners = new Set<(chunk: Buffer) => void>()
  const errorListeners = new Set<(error: Error) => void>()
  const closeListeners = new Set<(code: number | null) => void>()
  let closed = false
  let opened = false
  let resolveOpen: ((channel: ExecChannel) => void) | undefined
  let rejectOpen: ((reason: Error) => void) | undefined
  let finishLifetime: (() => void) | undefined
  let innerResolve: (() => void) | undefined
  let activeStream: ClientChannel | undefined

  const openedPromise = new Promise<ExecChannel>((resolve, reject) => {
    resolveOpen = resolve
    rejectOpen = reject
  })
  const lifetime = new Promise<void>((resolve) => { finishLifetime = resolve })
  void lifetime

  const settleInner = (): void => {
    innerResolve?.()
    innerResolve = undefined
  }

  const teardownStream = (stream: ClientChannel | undefined): void => {
    if (stream === undefined) return
    try { stream.signal('TERM') } catch { /* server may reject signals */ }
    try { stream.end() } catch { /* ignore */ }
    try { stream.close() } catch { /* ignore */ }
    try { stream.destroy() } catch { /* ignore */ }
  }

  const finish = (code: number | null, error?: Error): void => {
    if (closed) return
    closed = true
    signal?.removeEventListener('abort', onAbort)
    if (!opened) {
      opened = true
      rejectOpen?.(error ?? new Error('remote channel closed before opening'))
    } else if (error !== undefined) {
      for (const listener of errorListeners) listener(error)
    }
    for (const listener of closeListeners) listener(code)
    finishLifetime?.()
  }

  const onAbort = (): void => {
    if (closed) return
    teardownStream(activeStream)
    settleInner()
    finish(null, opened ? undefined : new Error('command cancelled by the caller'))
  }

  if (signal !== undefined) {
    signal.addEventListener('abort', onAbort, { once: true })
    if (signal.aborted) onAbort()
  }

  const runner = withClient(
    engine,
    alias,
    (client) => new Promise<void>((resolve) => {
      innerResolve = resolve
      if (closed || isAborted(signal)) {
        const done = innerResolve
        innerResolve = undefined
        done()
        return
      }
      client.exec(command, (error, stream) => {
        if (error !== undefined) {
          finish(null, error)
          settleInner()
          return
        }
        if (closed || isAborted(signal)) {
          try { stream.close() } catch { /* ignore */ }
          try { stream.destroy() } catch { /* ignore */ }
          settleInner()
          return
        }
        activeStream = stream
        const channel: ExecChannel = {
          write(data) { return stream.write(data) },
          end() { try { stream.end() } catch { /* already closed */ } },
          close() {
            try { stream.signal('TERM') } catch { /* server may reject signals */ }
            try { stream.end() } catch { /* ignore */ }
            try { stream.close() } catch { /* ignore */ }
            try { stream.destroy() } catch { /* ignore */ }
          },
          get closed() { return closed },
          onData(listener) {
            dataListeners.add(listener)
            return () => { dataListeners.delete(listener) }
          },
          onStderr(listener) {
            stderrListeners.add(listener)
            return () => { stderrListeners.delete(listener) }
          },
          onError(listener) {
            errorListeners.add(listener)
            return () => { errorListeners.delete(listener) }
          },
          onClose(listener) {
            closeListeners.add(listener)
            return () => { closeListeners.delete(listener) }
          },
        }
        stream.on('data', (chunk: Buffer) => {
          if (closed) return
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
          for (const listener of dataListeners) listener(buf)
        })
        stream.stderr.on('data', (chunk: Buffer) => {
          if (closed) return
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
          for (const listener of stderrListeners) listener(buf)
        })
        stream.on('close', (code: number | null) => {
          finish(code)
          settleInner()
        })
        stream.on('error', (streamError: Error) => {
          finish(null, streamError)
          settleInner()
        })
        if (isAborted(signal)) {
          onAbort()
          return
        }
        if (!opened) {
          opened = true
          resolveOpen?.(channel)
        }
      })
    }),
    1,
    signal,
  )
  runner.catch((error: unknown) => {
    const err = error instanceof Error ? error : new Error(String(error))
    settleInner()
    finish(null, err)
  })
  let openTimer: NodeJS.Timeout | undefined
  const openTimeout = new Promise<never>((_, reject) => {
    openTimer = setTimeout(() => {
      const error = new Error('the remote session channel did not open in time')
      teardownStream(activeStream)
      settleInner()
      finish(null, error)
      reject(error)
    }, OPEN_TIMEOUT_MS)
    openTimer.unref?.()
  })
  try {
    return await Promise.race([openedPromise, openTimeout])
  } finally {
    if (openTimer !== undefined) clearTimeout(openTimer)
  }
}
