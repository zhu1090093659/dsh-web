export type DiscoveryResult<T> = { ok: true; value: T } | { ok: false }

export interface DiscoveryCacheOptions {
  ttlMs: number
  now?: () => number
}

/** Share one successful discovery read across callers until it expires or an invalidation lands. */
export class DiscoveryCache<T> {
  private readonly ttlMs: number
  private readonly now: () => number
  private generation = 0
  private snapshot: { value: T; expiresAt: number } | undefined
  private pending: { generation: number; promise: Promise<DiscoveryResult<T>> } | undefined

  constructor(options: DiscoveryCacheOptions) {
    this.ttlMs = options.ttlMs
    this.now = options.now ?? Date.now
  }

  invalidate(): void {
    this.generation += 1
    this.snapshot = undefined
    this.pending = undefined
  }

  async get(load: () => Promise<DiscoveryResult<T>>): Promise<T | undefined> {
    const cached = this.snapshot
    if (cached !== undefined && this.now() < cached.expiresAt) return cached.value
    let pending = this.pending
    if (pending === undefined || pending.generation !== this.generation) {
      const generation = this.generation
      const promise = (async (): Promise<DiscoveryResult<T>> => {
        try {
          return await load()
        } catch {
          return { ok: false }
        }
      })()
      pending = { generation, promise }
      this.pending = pending
      // A read that began before invalidation must not repopulate the newer generation.
      void promise.then((result) => {
        if (generation !== this.generation) return
        if (this.pending === pending) this.pending = undefined
        if (result.ok) this.snapshot = { value: result.value, expiresAt: this.now() + this.ttlMs }
      })
    }
    const result = await pending.promise
    return result.ok ? result.value : undefined
  }
}
