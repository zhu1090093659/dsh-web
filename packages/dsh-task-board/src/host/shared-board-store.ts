import { existsSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, closeSync, writeFileSync, chmodSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { dirname, join } from 'node:path'
import {
  SHARED_BOARD_DIR_NAME,
  SHARED_BOARD_FILE_NAME,
  mergeSharedTasks,
  parseSharedBoardFile,
  renderSharedBoardFile,
  type SharedTaskEntry,
} from '../core/shared-board.ts'
import type { TaskRecord } from '../core/tasks.ts'

export function sharedBoardFilePath(projectDir: string): string {
  return join(projectDir, SHARED_BOARD_DIR_NAME, SHARED_BOARD_FILE_NAME)
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}

function fileStamp(file: string): string {
  try {
    const st = statSync(file)
    return `${String(st.mtimeMs)}:${String(st.size)}`
  } catch {
    return ''
  }
}

export class SharedBoardCoordinator {
  readonly file: string
  private readonly now: () => number
  private readonly warn: (message: string) => void
  private initialized = false
  private broken = false
  private lastStamp: string | undefined
  private lastWrittenText = ''
  private fileIds = new Set<string>()
  private readonly hiddenIds = new Set<string>()

  constructor(projectDir: string, options: { now?: () => number; warn?: (message: string) => void } = {}) {
    this.file = sharedBoardFilePath(projectDir)
    this.now = options.now ?? Date.now
    this.warn = options.warn ?? ((message: string) => { console.warn(message) })
  }

  isBroken(): boolean {
    return this.broken
  }

  hiddenTaskIds(): ReadonlySet<string> {
    return this.hiddenIds
  }

  private visibleTasks(tasks: readonly TaskRecord[]): TaskRecord[] {
    return tasks.filter(task => task.archivedAt === undefined && !this.hiddenIds.has(task.id))
  }

  sync(
    readLocal: () => readonly TaskRecord[],
    commitMerge: (tasks: readonly TaskRecord[]) => readonly TaskRecord[],
  ): void {
    const projectDir = dirname(dirname(this.file))
    if (!isDirectory(projectDir)) return
    const stamp = fileStamp(this.file)
    const firstRun = !this.initialized
    if (!this.initialized || stamp !== this.lastStamp) {
      this.initialized = true
      if (stamp !== '') {
        let raw: string
        try {
          raw = readFileSync(this.file, 'utf8')
        } catch {
          return
        }
        const parsed = parseSharedBoardFile(raw)
        if (!parsed.ok) {
          if (!this.broken) this.warn(`[dsh-task-board] shared board file ${this.file} is invalid JSON or has conflicts; leaving it unread and unwritten until fixed`)
          this.broken = true
          this.lastStamp = stamp
          return
        }
        this.broken = false
        const merged = mergeSharedTasks(readLocal(), parsed.tasks, this.now())
        const present = new Set(merged.presentIds)
        for (const id of this.fileIds) {
          if (!present.has(id)) this.hiddenIds.add(id)
        }
        for (const id of present) this.hiddenIds.delete(id)
        const committed = merged.changed ? commitMerge(merged.tasks) : readLocal()
        this.fileIds = present
        this.lastStamp = stamp
        this.lastWrittenText = renderSharedBoardFile(this.visibleTasks(committed))
        return
      }
      this.broken = false
      for (const id of this.fileIds) this.hiddenIds.add(id)
      this.fileIds = new Set()
      this.lastStamp = ''
      this.lastWrittenText = firstRun ? '' : renderSharedBoardFile(this.visibleTasks(readLocal()))
      this.flushLocalChanges(readLocal)
      return
    }
    this.flushLocalChanges(readLocal)
  }

  private flushLocalChanges(readLocal: () => readonly TaskRecord[]): void {
    if (this.broken) return
    const projectDir = dirname(dirname(this.file))
    if (!isDirectory(projectDir)) return
    const visible = this.visibleTasks(readLocal())
    const nextText = renderSharedBoardFile(visible)
    if (nextText === this.lastWrittenText) return
    if (visible.length === 0) {
      if (this.lastStamp !== undefined && this.lastStamp !== '' && existsSync(this.file)) {
        try { unlinkSync(this.file) } catch { return }
      }
      this.lastStamp = ''
      this.lastWrittenText = nextText
      this.fileIds = new Set()
      return
    }
    const tmp = `${this.file}.tmp-${String(process.pid)}-${randomUUID().slice(0, 8)}`
    let fd: number | undefined
    try {
      mkdirSync(dirname(this.file), { recursive: true })
      fd = openSync(tmp, 'w', 0o600)
      writeFileSync(fd, nextText, { encoding: 'utf8' })
      closeSync(fd)
      fd = undefined
      try { chmodSync(tmp, 0o600) } catch {}
      renameSync(tmp, this.file)
    } catch {
      if (fd !== undefined) { try { closeSync(fd) } catch {} }
      try { if (existsSync(tmp)) unlinkSync(tmp) } catch {}
      return
    }
    this.lastWrittenText = nextText
    this.lastStamp = fileStamp(this.file)
    this.fileIds = new Set(visible.map(task => task.id))
  }
}

export type { SharedTaskEntry }
