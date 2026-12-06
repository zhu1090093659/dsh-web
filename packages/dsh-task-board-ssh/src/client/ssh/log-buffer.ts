/**
 * Byte-offset increments become lines without re-reading prior text. Duplicate frames
 * are ignored, gaps are flagged without dropping shown lines, and fixed row height keeps
 * virtualization arithmetic-only.
 */

export interface SshLogFrame {
  runId?: string
  baseOffset: number
  endOffset: number
  text: string
  truncated?: boolean
  hasMore?: boolean
}

/**
 * Drop UTF-8 bytes without splitting a multi-byte code point.
 */
function sliceTextFromByte(text: string, from: number): string {
  if (from <= 0) return text
  const encoder = new TextEncoder()
  let bytes = 0
  let index = 0
  while (index < text.length) {
    const code = text.codePointAt(index) ?? 0
    const character = String.fromCodePoint(code)
    const size = encoder.encode(character).length
    if (bytes + size > from) break
    bytes += size
    index += character.length
  }
  return text.slice(index)
}

export interface SshLogSnapshot {
  runId?: string
  count: number
  truncated: boolean
  start: number
  end: number
}

export interface LogViewport {
  scrollTop: number
  height: number
  rowHeight: number
  overscan: number
}

export interface LogWindow {
  start: number
  end: number
  offsetY: number
  totalHeight: number
  total: number
}

export class SshLogBuffer {
  private run: string | undefined
  private startOffset = 0
  private endOffset = 0
  private rows: string[] = []
  private tail: string | undefined
  private gap = false

  get count(): number {
    return this.tail === undefined ? this.rows.length : this.rows.length + 1
  }

  append(frame: SshLogFrame): boolean {
    if (frame.runId !== undefined && this.run !== undefined && frame.runId !== this.run) {
      this.reset(frame.runId)
    } else if (frame.runId !== undefined && this.run === undefined) {
      this.run = frame.runId
    }
    if (frame.text.length === 0) return false
    if (frame.endOffset <= this.endOffset) return false
    let incoming = frame.text
    if (this.count === 0 && frame.baseOffset > 0) this.gap = true
    else if (this.endOffset > 0 && frame.baseOffset > this.endOffset) this.gap = true
    else if (this.endOffset > 0 && frame.baseOffset < this.endOffset) {
      incoming = sliceTextFromByte(incoming, this.endOffset - frame.baseOffset)
      if (incoming.length === 0) return false
    }
    // Only a legacy frame without `hasMore` marks earlier output as missing.
    if (frame.truncated === true && frame.hasMore !== true) this.gap = true
    this.startOffset = this.count === 0 ? frame.baseOffset : Math.min(this.startOffset, frame.baseOffset)
    this.endOffset = frame.endOffset
    const combined = (this.tail ?? '') + incoming
    let from = 0
    for (;;) {
      const newline = combined.indexOf('\n', from)
      if (newline === -1) break
      this.rows.push(combined.slice(from, newline))
      from = newline + 1
    }
    this.tail = from < combined.length ? combined.slice(from) : undefined
    return true
  }

  lineAt(index: number): string {
    if (index < this.rows.length) return this.rows[index] as string
    if (index === this.rows.length && this.tail !== undefined) return this.tail
    return ''
  }

  toLines(): string[] {
    return this.tail === undefined ? [...this.rows] : [...this.rows, this.tail]
  }

  reset(runId?: string): void {
    this.run = runId
    this.startOffset = 0
    this.endOffset = 0
    this.rows = []
    this.tail = undefined
    this.gap = false
  }

  snapshot(): SshLogSnapshot {
    const snapshot: SshLogSnapshot = {
      count: this.count,
      truncated: this.gap,
      start: this.startOffset,
      end: this.endOffset,
    }
    if (this.run !== undefined) snapshot.runId = this.run
    return snapshot
  }
}

/**
 * Fixed row height makes the mounted window pure arithmetic with no layout reads.
 */
export function visibleLogWindow(total: number, viewport: LogViewport): LogWindow {
  const rowHeight = viewport.rowHeight > 0 ? viewport.rowHeight : 1
  const overscan = viewport.overscan > 0 ? viewport.overscan : 0
  const totalHeight = total * rowHeight
  if (total <= 0) return { start: 0, end: 0, offsetY: 0, totalHeight, total }
  const maxScroll = Math.max(0, totalHeight - Math.max(0, viewport.height))
  const scrollTop = Math.min(Math.max(0, viewport.scrollTop), maxScroll)
  const first = Math.floor(scrollTop / rowHeight)
  const visible = Math.max(1, Math.ceil(Math.max(0, viewport.height) / rowHeight))
  const start = Math.max(0, Math.min(total - 1, first - overscan))
  const end = Math.min(total, first + visible + overscan)
  return { start, end, offsetY: start * rowHeight, totalHeight, total }
}
