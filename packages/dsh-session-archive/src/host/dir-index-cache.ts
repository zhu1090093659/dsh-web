
import type { SessionDirIndex } from './session-files.ts'
import { TtlMemo } from './ttl-memo.ts'

export interface DirIndexCacheOptions {
  ttlMs: number
  scan: () => SessionDirIndex
  now?: () => number
}

export class DirIndexCache {
  private readonly memo: TtlMemo<SessionDirIndex>

  constructor(options: DirIndexCacheOptions) {
    this.memo = new TtlMemo({ ttlMs: options.ttlMs, load: options.scan, now: options.now })
  }

  get(): SessionDirIndex {
    return this.memo.get()
  }

  invalidate(): void {
    this.memo.invalidate()
  }

  get scans(): number {
    return this.memo.loads
  }
}
