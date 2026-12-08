/**
 * Log bytes stay in memory and travel through the published summary as exact
 * `[baseOffset, endOffset)` windows; truncation makes the next publish continue
 * from the previous end instead of dropping bytes.
 */

export const LOG_WINDOW_BUDGET_BYTES = 8 * 1024

export const PUBLISH_LOG_BUDGET_BYTES = 32 * 1024

/**
 * The published-summary budget stays below the board payload ceiling so hosts,
 * defaults and runs still fit beside log windows.
 */
export const PUBLISH_BODY_LIMIT_BYTES = 48 * 1024

export interface SshLogWindow {
  runId: string
  baseOffset: number
  endOffset: number
  text: string
  truncated?: boolean
  hasMore?: boolean
}

interface WindowState {
  runId: string
  base: number
  end: number
  text: string
  truncated: boolean
  cursor: number
}

export function byteLength(text: string): number {
  return new TextEncoder().encode(text).length
}

/**
 * Cut to a UTF-8 byte budget without splitting a character.
 */
export function takeWithinBudget(text: string, budget: number): { text: string; bytes: number } {
  const encoder = new TextEncoder()
  const total = encoder.encode(text).length
  if (total <= budget) return { text, bytes: total }
  let bytes = 0
  let index = 0
  for (const character of text) {
    const size = encoder.encode(character).length
    if (bytes + size > budget) break
    bytes += size
    index += character.length
  }
  return { text: text.slice(0, index), bytes }
}

export function sliceFromByte(text: string, from: number): string {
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

export interface SshLogDelivery {
  logs: Record<string, SshLogWindow>
  delivered: string[]
}

export class SshLogWindows {
  private readonly states = new Map<string, WindowState>()
  private readonly perCardBudget: number
  private readonly perPublishBudget: number

  constructor(perCardBudget = LOG_WINDOW_BUDGET_BYTES, perPublishBudget = PUBLISH_LOG_BUDGET_BYTES) {
    this.perCardBudget = Math.max(256, perCardBudget)
    this.perPublishBudget = Math.max(this.perCardBudget, perPublishBudget)
  }

  clear(): void {
    this.states.clear()
  }

  remove(taskId: string): void {
    this.states.delete(taskId)
  }

  /**
   * Adopting an already-followed run is a no-op so polls cannot reset the recorded
   * offset; an explicit replay requests bytes from zero.
   */
  adopt(taskId: string, runId: string, startOffset: number): void {
    const existing = this.states.get(taskId)
    if (existing !== undefined && existing.runId === runId) return
    this.states.set(taskId, {
      runId,
      base: startOffset,
      end: startOffset,
      text: '',
      truncated: false,
      cursor: startOffset,
    })
  }

  cursor(taskId: string, runId: string): number | undefined {
    const state = this.states.get(taskId)
    return state !== undefined && state.runId === runId ? state.cursor : undefined
  }

  push(taskId: string, runId: string, from: number, text: string, remoteBytes?: number): void {
    const current = this.states.get(taskId)
    if (current === undefined || current.runId !== runId) {
      this.states.set(taskId, { runId, base: from, end: from, text: '', truncated: false, cursor: from })
    }
    const state = this.states.get(taskId)
    if (state === undefined) return
    // Overlapping poll and refresh reads must not duplicate buffered bytes.
    let effectiveFrom = from
    let effectiveText = text
    if (effectiveFrom < state.end) {
      const overlap = state.end - effectiveFrom
      effectiveText = sliceFromByte(effectiveText, overlap)
      effectiveFrom = state.end
    }
    const incomingBytes = byteLength(effectiveText)
    const remaining = this.perCardBudget - byteLength(state.text)
    if (remaining <= 0) {
      // A full pending window is reread from the same cursor on the next poll.
      state.cursor = state.end
      state.truncated = incomingBytes > 0 || (remoteBytes !== undefined && remoteBytes > state.end)
      return
    }
    const taken = takeWithinBudget(effectiveText, remaining)
    if (taken.text !== '') {
      state.text += taken.text
      state.end = state.base + byteLength(state.text)
    }
    state.cursor = Math.max(state.cursor, effectiveFrom + taken.bytes)
    // Truncation makes the next read continue at this window's end.
    state.truncated = taken.bytes < incomingBytes || (remoteBytes !== undefined && remoteBytes > state.end)
  }

  replay(taskId: string, runId: string, from: number, text: string, hasMore = false): void {
    const taken = takeWithinBudget(text, this.perCardBudget)
    const truncated = hasMore || taken.bytes < byteLength(text)
    this.states.set(taskId, {
      runId,
      base: from,
      end: from + taken.bytes,
      text: taken.text,
      truncated,
      cursor: from + taken.bytes,
    })
  }

  pending(): number {
    let count = 0
    for (const state of this.states.values()) {
      if (state.text !== '' || state.truncated) count += 1
    }
    return count
  }

  /**
   * A card whose window misses one publish keeps it; stable iteration drains the
   * backlog without losing bytes.
   */
  take(): SshLogDelivery {
    const logs: Record<string, SshLogWindow> = {}
    const delivered: string[] = []
    let used = 0
    for (const [taskId, state] of this.states) {
      if (state.text === '' && !state.truncated) continue
      const window: SshLogWindow = {
        runId: state.runId,
        baseOffset: state.base,
        endOffset: state.end,
        text: state.text,
        ...(state.truncated ? { truncated: true, hasMore: true } : {}),
      }
      const size = byteLength(JSON.stringify({ [taskId]: window }))
      if (used + size > this.perPublishBudget && delivered.length > 0) continue
      logs[taskId] = window
      delivered.push(taskId)
      used += size
    }
    return { logs, delivered }
  }

  markDelivered(taskIds: readonly string[]): void {
    for (const taskId of taskIds) {
      const state = this.states.get(taskId)
      if (state === undefined) continue
      state.base = state.end
      state.text = ''
      // Trailing unread bytes keep the window open for the next publish.
      state.truncated = state.cursor > state.end
    }
  }
}
