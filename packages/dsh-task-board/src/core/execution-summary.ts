/** Records the last assistant prose on the execution because frozen card content is the plan, not the run output. */
import { EXECUTION_SUMMARY_LIMIT, type ExecutionSummary } from './tasks.ts'

export interface SummaryEvent {
  type?: unknown
  seq?: unknown
  time?: unknown
  data?: unknown
}

function blockProse(block: unknown): string {
  if (typeof block !== 'object' || block === null) return ''
  const row = block as Record<string, unknown>
  return row.type === 'text' && typeof row.text === 'string' ? row.text : ''
}

function messageProse(content: unknown): string {
  if (!Array.isArray(content)) return ''
  return content.map(blockProse).filter(part => part !== '').join('\n').trim()
}

export function truncateExecutionSummary(text: string, limit = EXECUTION_SUMMARY_LIMIT): string {
  if (text.length <= limit) return text
  const notice = '[truncated ' + String(text.length - limit) + ' chars] '
  return notice.length >= limit ? text.slice(-limit) : notice + text.slice(-(limit - notice.length))
}

export function executionSummaryOf(events: readonly SummaryEvent[], startedAt: number): ExecutionSummary | undefined {
  const own = events
    .filter(event => typeof event.time !== 'number' || startedAt <= 0 || event.time >= startedAt)
    .filter(event => event.type === 'assistant/message' && typeof event.seq === 'number')
    .sort((a, b) => (a.seq as number) - (b.seq as number))
  for (let index = own.length - 1; index >= 0; index -= 1) {
    const event = own[index]
    const data = typeof event.data === 'object' && event.data !== null ? event.data as Record<string, unknown> : {}
    const message = typeof data.message === 'object' && data.message !== null ? data.message as Record<string, unknown> : {}
    const text = messageProse(message.content)
    if (text === '') continue
    return { text: truncateExecutionSummary(text), seq: event.seq as number }
  }
  return undefined
}

export function normalizeExecutionSummary(value: unknown): ExecutionSummary | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const row = value as Record<string, unknown>
  if (typeof row.text !== 'string') return undefined
  if (row.seq !== undefined && (typeof row.seq !== 'number' || !Number.isFinite(row.seq))) return undefined
  const text = row.text.trim()
  if (text === '') return undefined
  return { text: truncateExecutionSummary(text), ...(row.seq === undefined ? {} : { seq: row.seq }) }
}
