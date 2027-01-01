export interface DegradedRecord {
  plugin: string
  stage: 'import' | 'shape' | 'start'
  message: string
  reason: string
  at: string
}

import { shellState } from './state.ts'

export const DEGRADED_REASON_MAX = 500

export function failureReason(error: unknown, maxLength: number = DEGRADED_REASON_MAX): string {
  const text = error instanceof Error ? error.message : String(error)
  const line = (text.split('\n', 1)[0] ?? '').trim()
  const reason = line === '' ? 'unknown failure' : line
  return reason.length <= maxLength ? reason : reason.slice(0, maxLength - 3) + '...'
}

export function recordDegraded(plugin: string, stage: DegradedRecord['stage'], error: unknown): void {
  const message = error instanceof Error ? error.stack ?? error.message : String(error)
  const existing = shellState().degraded.get(plugin)
  if (existing !== undefined && existing.stage === stage && existing.message === message) return
  console.error(`[dsh-web-all] plugin degraded (${stage}): ${plugin}\n${message}`)
  shellState().degraded.set(plugin, { plugin, stage, message, reason: failureReason(error), at: new Date().toISOString() })
}

export function clearDegraded(plugin: string): void {
  shellState().degraded.delete(plugin)
}

export function listDegraded(): DegradedRecord[] {
  return [...shellState().degraded.values()]
}

export function _resetDegradedForTest(): void {
  shellState().degraded.clear()
}
