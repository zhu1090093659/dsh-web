/**
 * Streaming SSH exec over the shared connection pool.
 * Supports stdin piping (to avoid shell-length and quoting hazards), incremental
 * stdout/stderr streaming, idle + hard timeouts, hard byte caps, and abort teardown.
 */

import type { ClientChannel } from 'ssh2'
import { withClient, type PoolEngine } from './connection-pool.ts'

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
  error?: string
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
          ): StreamExecResult => ({
            success: !timedOut && !aborted && code === 0 && error === undefined,
            exitCode: code,
            timedOut,
            cancelled: aborted,
            stdout: collectStdout ? Buffer.concat(outChunks, outBytes) : Buffer.alloc(0),
            stderr: Buffer.concat(errChunks, errBytes).toString('utf8'),
            durationMs: Date.now() - started,
            truncated,
            ...(error !== undefined ? { error } : {}),
          })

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
              const next = appendBounded(errChunks, errBytes, maxStderrBytes, buf)
              errBytes = next.bytes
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
