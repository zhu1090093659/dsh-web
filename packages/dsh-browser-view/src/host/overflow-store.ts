import { randomBytes } from 'node:crypto'
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  rmdirSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export const DEFAULT_KEEP_TOOL_CALLS = 3
export const DEFAULT_OVERFLOW_MAX_BYTES = 16 * 1024 * 1024

export interface OverflowGroupPlan {
  readonly key: string
  readonly bytes: number
}

export function planToolCallGroupCleanup(
  groups: readonly OverflowGroupPlan[],
  options: { keepToolCalls?: number; minClearBytes?: number } = {},
): string[] {
  const keep = Math.max(1, Math.floor(options.keepToolCalls ?? DEFAULT_KEEP_TOOL_CALLS))
  const minClear = Math.max(0, options.minClearBytes ?? 0)
  if (groups.length <= keep) return []
  const expired = groups.slice(0, groups.length - keep)
  let expiredBytes = 0
  for (const group of expired) expiredBytes += group.bytes
  if (expiredBytes < minClear) return []
  return expired.map(group => group.key)
}

export interface OverflowStoreOptions {
  readonly dir?: string
  readonly keepToolCalls?: number
  readonly minClearBytes?: number
  readonly maxFileBytes?: number
  readonly labelPrefix?: string
}

interface TrackedFile {
  readonly path: string
  readonly bytes: number
}

interface TrackedGroup {
  files: TrackedFile[]
  bytes: number
}

export interface SpillHandle {
  readonly filePath: string
  write(chunk: string | Buffer): boolean
  commit(toolCallId?: string): string | undefined
  discard(): void
}

function safeLabel(label: string): string {
  const cleaned = label.replace(/[^a-zA-Z0-9_-]/g, '-').slice(0, 48)
  return cleaned === '' ? 'output' : cleaned
}

function statSizeSafe(path: string): number {
  try {
    return statSync(path).size
  } catch {
    return 0
  }
}

export class OverflowStore {
  readonly #options: OverflowStoreOptions
  readonly #ownsDir: boolean
  readonly #groups = new Map<string, TrackedGroup>()
  readonly #files = new Set<string>()
  #dir: string | undefined
  #seq = 0
  #disposed = false
  readonly #onExit: () => void

  constructor(options: OverflowStoreOptions = {}) {
    this.#options = options
    this.#ownsDir = options.dir === undefined
    this.#dir = options.dir
    this.#onExit = (): void => { this.cleanupSync() }
    process.once('exit', this.#onExit)
  }

  get directory(): string | undefined {
    return this.#dir
  }

  get trackedFileCount(): number {
    return this.#files.size
  }

  get trackedGroupCount(): number {
    return this.#groups.size
  }

  save(toolCallId: string | undefined, label: string, content: string | Buffer): string | undefined {
    if (this.#disposed) return undefined
    const bytes = typeof content === 'string' ? Buffer.byteLength(content, 'utf8') : content.byteLength
    if (bytes > (this.#options.maxFileBytes ?? DEFAULT_OVERFLOW_MAX_BYTES)) return undefined
    const file = this.#writeNewFile(label, content)
    if (file === undefined) return undefined
    this.#track(toolCallId, file)
    this.prune()
    return this.#files.has(file.path) && existsSync(file.path) ? file.path : undefined
  }

  openSpill(label: string): SpillHandle | undefined {
    if (this.#disposed) return undefined
    const dir = this.#ensureDir()
    if (dir === undefined) return undefined
    const prefix = this.#options.labelPrefix ?? 'dsh-browser-view'
    const filePath = join(dir, safeLabel(prefix) + '-' + this.#nextSeq() + '-' + randomBytes(6).toString('hex') + '-' + safeLabel(label) + '.log')
    let fd: number | undefined
    let failed = false
    let settled = false
    const closeFd = (): void => {
      if (fd !== undefined) {
        try { closeSync(fd) } catch { /* already closed */ }
        fd = undefined
      }
    }
    const removeFile = (): void => {
      try { unlinkSync(filePath) } catch { /* missing or already removed */ }
      this.#files.delete(filePath)
    }
    return {
      filePath,
      write: (chunk: string | Buffer): boolean => {
        if (settled || failed) return false
        const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk
        if (buf.byteLength === 0) return true
        try {
          if (fd === undefined) {
            fd = openSync(filePath, 'wx', 0o600)
            this.#files.add(filePath)
          }
          writeSync(fd, buf)
          return true
        } catch {
          failed = true
          closeFd()
          removeFile()
          return false
        }
      },
      commit: (toolCallId?: string): string | undefined => {
        if (settled) return undefined
        settled = true
        closeFd()
        if (failed || !this.#files.has(filePath) || this.#disposed) {
          removeFile()
          return undefined
        }
        const size = statSizeSafe(filePath)
        if (size <= 0 || size > (this.#options.maxFileBytes ?? DEFAULT_OVERFLOW_MAX_BYTES)) {
          removeFile()
          return undefined
        }
        this.#track(toolCallId, { path: filePath, bytes: size })
        this.prune()
        return this.#files.has(filePath) && existsSync(filePath) ? filePath : undefined
      },
      discard: (): void => {
        if (settled) return
        settled = true
        closeFd()
        removeFile()
      },
    }
  }

  prune(options: { keepToolCalls?: number; minClearBytes?: number } = {}): string[] {
    const plan: OverflowGroupPlan[] = []
    for (const [key, group] of this.#groups) plan.push({ key, bytes: group.bytes })
    const expired = planToolCallGroupCleanup(plan, {
      keepToolCalls: options.keepToolCalls ?? this.#options.keepToolCalls,
      minClearBytes: options.minClearBytes ?? this.#options.minClearBytes,
    })
    for (const key of expired) {
      const group = this.#groups.get(key)
      if (group === undefined) continue
      for (const file of group.files) this.#removeTrackedFile(file.path)
      this.#groups.delete(key)
    }
    return expired
  }

  dispose(): void {
    if (this.#disposed) return
    this.#disposed = true
    process.removeListener('exit', this.#onExit)
    this.cleanupSync()
  }

  private cleanupSync(): void {
    for (const file of [...this.#files]) this.#removeTrackedFile(file)
    this.#groups.clear()
    if (this.#ownsDir && this.#dir !== undefined) {
      try { rmdirSync(this.#dir) } catch { /* directory non-empty or already removed */ }
    }
  }

  #removeTrackedFile(path: string): void {
    try { unlinkSync(path) } catch { /* already gone */ }
    this.#files.delete(path)
  }

  #nextSeq(): number {
    this.#seq += 1
    return this.#seq
  }

  #ensureDir(): string | undefined {
    try {
      if (this.#dir === undefined) {
        this.#dir = mkdtempSync(join(tmpdir(), (this.#options.labelPrefix ?? 'dsh-browser-view') + '-overflow-'))
        try { chmodSync(this.#dir, 0o700) } catch { /* non-posix platform */ }
      } else if (!existsSync(this.#dir)) {
        mkdirSync(this.#dir, { recursive: true, mode: 0o700 })
      }
      return this.#dir
    } catch {
      return undefined
    }
  }

  #writeNewFile(label: string, content: string | Buffer): TrackedFile | undefined {
    const dir = this.#ensureDir()
    if (dir === undefined) return undefined
    const prefix = this.#options.labelPrefix ?? 'dsh-browser-view'
    const path = join(dir, safeLabel(prefix) + '-' + this.#nextSeq() + '-' + randomBytes(6).toString('hex') + '-' + safeLabel(label) + '.log')
    try {
      writeFileSync(path, content, { mode: 0o600, flag: 'wx' })
      this.#files.add(path)
      const bytes = typeof content === 'string' ? Buffer.byteLength(content, 'utf8') : content.byteLength
      return { path, bytes }
    } catch {
      try { unlinkSync(path) } catch { /* partial file absent */ }
      return undefined
    }
  }

  #track(toolCallId: string | undefined, file: TrackedFile): void {
    const key = toolCallId !== undefined && toolCallId !== '' ? 'call:' + toolCallId : 'anon:' + this.#nextSeq()
    const existing = this.#groups.get(key)
    if (existing !== undefined) {
      this.#groups.delete(key)
      existing.files.push(file)
      existing.bytes += file.bytes
      this.#groups.set(key, existing)
      return
    }
    this.#groups.set(key, { files: [file], bytes: file.bytes })
  }
}

function tailUtf8(text: string, maxBytes: number): string {
  const limit = Math.max(0, Math.floor(maxBytes))
  const buf = Buffer.from(text, 'utf8')
  if (buf.byteLength <= limit) return text
  if (limit === 0) return ''
  let tail = buf.subarray(buf.byteLength - limit).toString('utf8')
  if (tail.charCodeAt(0) === 0xfffd) tail = tail.slice(1)
  return tail
}

export function tailBoundUtf8(text: string, maxBytes: number): { text: string; truncated: boolean; totalBytes: number } {
  const buf = Buffer.from(text, 'utf8')
  const limit = Math.max(0, Math.floor(maxBytes))
  if (buf.byteLength <= limit) return { text, truncated: false, totalBytes: buf.byteLength }
  return { text: tailUtf8(text, limit), truncated: true, totalBytes: buf.byteLength }
}
