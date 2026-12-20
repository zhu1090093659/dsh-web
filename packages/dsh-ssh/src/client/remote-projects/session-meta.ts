/**
 * Shared client cache for sidebar session metadata (git branch + device label).
 * Batches path lookups per device so listing many sessions issues one request.
 */

import type { SshApi } from '../api.ts'

export interface SessionMetaEntry {
  readonly branch: string | null | undefined
  readonly device: string | undefined
  readonly fetchedAt: number
}

const TTL_MS = 30_000
const FOCUS_TTL_MS = 5_000
const RETRY_MS = 10_000
const BATCH_LIMIT = 100
const FLUSH_DELAY_MS = 40

function entryKey(alias: string | undefined, path: string): string {
  return `${alias ?? ''}\0${path}`
}

export class SessionMetaCache {
  private readonly entries = new Map<string, SessionMetaEntry>()
  private readonly pending = new Map<string, { alias: string | undefined; paths: Set<string> }>()
  private readonly failedAt = new Map<string, number>()
  private readonly listeners = new Set<() => void>()
  private timer: ReturnType<typeof setTimeout> | null = null
  private retryTimer: ReturnType<typeof setTimeout> | null = null
  private localDevice: string | undefined
  private disposed = false

  constructor(private readonly api: Pick<SshApi, 'sessionMeta'>) {
    if (typeof window !== 'undefined') {
      window.addEventListener('focus', this.onFocus)
      document.addEventListener('visibilitychange', this.onVisibility)
    }
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  get(alias: string | undefined, path: string): SessionMetaEntry | undefined {
    return this.entries.get(entryKey(alias, path))
  }

  /** Last device label the local Host reported; undefined until a local lookup resolves. */
  localDeviceName(): string | undefined {
    return this.localDevice
  }

  request(alias: string | undefined, paths: readonly string[]): void {
    if (this.disposed) return
    const now = Date.now()
    const bucket = alias ?? ''
    for (const path of paths) {
      if (path === '') continue
      const key = entryKey(alias, path)
      const existing = this.entries.get(key)
      if (existing !== undefined && now - existing.fetchedAt < TTL_MS) continue
      const failed = this.failedAt.get(key)
      if (failed !== undefined && now - failed < RETRY_MS) continue
      let group = this.pending.get(bucket)
      if (group === undefined) {
        group = { alias, paths: new Set<string>() }
        this.pending.set(bucket, group)
      }
      group.paths.add(path)
    }
    if (this.pending.size > 0 && this.timer === null) {
      this.timer = setTimeout(() => {
        this.timer = null
        void this.flush()
      }, FLUSH_DELAY_MS)
    }
  }

  private readonly onFocus = (): void => { this.refreshFocused() }
  private readonly onVisibility = (): void => {
    if (typeof document !== 'undefined' && document.visibilityState === 'visible') this.refreshFocused()
  }

  private refreshFocused(): void {
    if (this.disposed) return
    const now = Date.now()
    for (const [key, entry] of this.entries) {
      if (now - entry.fetchedAt < FOCUS_TTL_MS) continue
      const sep = key.indexOf('\0')
      const alias = key.slice(0, sep) || undefined
      const path = key.slice(sep + 1)
      if (path !== '') this.request(alias, [path])
    }
  }

  private async flush(): Promise<void> {
    const buckets = [...this.pending.values()]
    this.pending.clear()
    for (const bucket of buckets) {
      const paths = [...bucket.paths]
      for (let start = 0; start < paths.length; start += BATCH_LIMIT) {
        const chunk = paths.slice(start, start + BATCH_LIMIT)
        try {
          const response = await this.api.sessionMeta(chunk, bucket.alias)
          if (this.disposed) return
          const fetchedAt = Date.now()
          if (bucket.alias === undefined && typeof response.device === 'string' && response.device !== '') {
            this.localDevice = response.device
          }
          for (const path of chunk) {
            const key = entryKey(bucket.alias, path)
            this.failedAt.delete(key)
            this.entries.set(key, {
              branch: response.branches[path] ?? null,
              device: bucket.alias ?? response.device,
              fetchedAt,
            })
          }
        } catch {
          const failedAt = Date.now()
          for (const path of chunk) this.failedAt.set(entryKey(bucket.alias, path), failedAt)
          this.scheduleRetry()
        }
      }
    }
    if (!this.disposed) this.notify()
  }

  private scheduleRetry(): void {
    if (this.retryTimer !== null || this.disposed) return
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null
      if (this.disposed) return
      const now = Date.now()
      for (const [key, failedAt] of [...this.failedAt]) {
        if (now - failedAt < RETRY_MS) continue
        const sep = key.indexOf('\0')
        const alias = key.slice(0, sep) || undefined
        const path = key.slice(sep + 1)
        this.failedAt.delete(key)
        this.request(alias, [path])
      }
    }, RETRY_MS + 50)
  }

  private notify(): void {
    for (const listener of [...this.listeners]) listener()
  }

  dispose(): void {
    this.disposed = true
    if (this.timer !== null) { clearTimeout(this.timer); this.timer = null }
    if (this.retryTimer !== null) { clearTimeout(this.retryTimer); this.retryTimer = null }
    if (typeof window !== 'undefined') {
      window.removeEventListener('focus', this.onFocus)
      document.removeEventListener('visibilitychange', this.onVisibility)
    }
    this.listeners.clear()
    this.pending.clear()
  }
}
