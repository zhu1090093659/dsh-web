
export interface TtlMemoOptions<T> {
  ttlMs: number
  load: () => T
  now?: () => number
}

export class TtlMemo<T> {
  private readonly ttlMs: number
  private readonly load: () => T
  private readonly now: () => number
  private entry: { at: number; value: T } | undefined
  private loadCount = 0

  constructor(options: TtlMemoOptions<T>) {
    this.ttlMs = options.ttlMs
    this.load = options.load
    this.now = options.now ?? (() => Date.now())
  }

  get(): T {
    const at = this.now()
    const entry = this.entry
    if (entry !== undefined && at - entry.at < this.ttlMs && at >= entry.at) return entry.value
    const value = this.load()
    this.loadCount += 1
    this.entry = { at, value }
    return value
  }

  invalidate(): void {
    this.entry = undefined
  }

  get loads(): number {
    return this.loadCount
  }
}
