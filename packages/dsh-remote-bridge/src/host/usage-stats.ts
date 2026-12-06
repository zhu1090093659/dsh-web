
import type { UsageStatsOutcome, UsageStatsTransport } from '../core/usage-stats.ts'

export const USAGE_OVERVIEW_PATH = '/api/dsh-usage/overview'
export const USAGE_DAY_PATH = '/api/dsh-usage/day'

export const USAGE_PROBE_TIMEOUT_MS = 5_000

export interface WebServerAddress {
  getOrigin?(): string
  readonly protocol?: string
  readonly port?: number
}

export interface LoopbackUsageOptions {
  readonly origin: () => string | undefined
  readonly fetch?: typeof fetch
  readonly timeoutMs?: number
  readonly log: (message: string) => void
}

export function hostWebOrigin(server: WebServerAddress | undefined): string | undefined {
  if (server === undefined) return undefined
  try {
    const origin = typeof server.getOrigin === 'function' ? server.getOrigin() : undefined
    if (typeof origin === 'string' && origin !== '') return origin
  } catch {
  }
  const port = server.port
  if (typeof port !== 'number' || !Number.isInteger(port) || port <= 0) return undefined
  return `${server.protocol === 'https:' ? 'https:' : 'http:'}//127.0.0.1:${port}`
}

export class LoopbackUsage implements UsageStatsTransport {
  readonly #options: LoopbackUsageOptions

  constructor(options: LoopbackUsageOptions) {
    this.#options = options
  }

  overview(): Promise<UsageStatsOutcome> {
    return this.#read(USAGE_OVERVIEW_PATH)
  }

  day(day: string): Promise<UsageStatsOutcome> {
    return this.#read(`${USAGE_DAY_PATH}?date=${encodeURIComponent(day)}`)
  }









  async #read(path: string): Promise<UsageStatsOutcome> {
    const origin = this.#origin()
    if (origin === undefined) return { kind: 'failed', reason: 'this host has no web server origin' }
    const call = this.#options.fetch ?? globalThis.fetch
    try {
      const response = await call(`${origin}${path}`, {
        headers: { accept: 'application/json' },
        signal: AbortSignal.timeout(this.#timeout()),
      })

      if (response.status === 404) return { kind: 'missing' }
      if (!response.ok) return { kind: 'failed', reason: `HTTP ${response.status}` }
      const body: unknown = await response.json().catch(() => undefined)
      return body === undefined ? { kind: 'failed', reason: 'unrecognized response shape' } : { kind: 'answer', body }
    } catch (error) {
      return { kind: 'failed', reason: shortReason(error) }
    }
  }


  #origin(): string | undefined {
    try {
      return this.#options.origin()
    } catch (error) {
      this.#options.log(`the host web origin could not be resolved: ${shortReason(error)}`)
      return undefined
    }
  }


  #timeout(): number {
    return this.#options.timeoutMs ?? USAGE_PROBE_TIMEOUT_MS
  }
}






function shortReason(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error)
  const line = text.split('\n')[0] ?? text
  return line.length > 120 ? `${line.slice(0, 117)}...` : line
}
