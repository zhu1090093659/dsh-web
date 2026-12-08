/** Map board verdicts to hub settlements; only succeeded runs enter review, and every other outcome is failed. */
import { EXECUTION_SUMMARY_LIMIT } from './hub-protocol.ts'
import type { ExecutionOutcome, TaskRecord } from './task-record.ts'

export interface SettleRequestBody {
  outcome: 'succeeded' | 'failed'
  summary: string
  error?: string
  /** Optional on the wire, but required here to attribute a settlement after a long run. */
  execution_attempt_id?: string
  /** Local evidence in the frozen settlement wire shape. */
  verification_evidence?: Record<string, unknown>
}

export function settleOutcome(outcome: ExecutionOutcome): 'succeeded' | 'failed' {
  return outcome === 'succeeded' ? 'succeeded' : 'failed'
}

export function clipSummary(text: string): string {
  if (text.length <= EXECUTION_SUMMARY_LIMIT) return text
  return text.slice(0, EXECUTION_SUMMARY_LIMIT - 3) + '...'
}

export function buildSettleRequest(input: {
  task: TaskRecord
  executionId: string
  outcome: ExecutionOutcome
  error?: string
  attemptId?: string
}): SettleRequestBody {
  const outcome = settleOutcome(input.outcome)
  const lines = [
    `${input.task.title} — ${outcome === 'succeeded' ? 'execution succeeded' : 'execution failed'}`,
    `attempt: ${input.executionId}`,
  ]
  if (input.error !== undefined && input.error.trim() !== '') lines.push(`reason: ${input.error.trim()}`)
  const body: SettleRequestBody = { outcome, summary: clipSummary(lines.join('\n')) }
  if (input.error !== undefined && input.error.trim() !== '') body.error = clipSummary(input.error.trim())
  if (input.attemptId !== undefined) body.execution_attempt_id = input.attemptId
  body.verification_evidence = { execution_id: input.executionId, outcome }
  return body
}