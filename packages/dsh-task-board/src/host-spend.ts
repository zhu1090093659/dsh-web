/** Reads durable family usage state instead of keeping a second in-memory spender; an unreadable ledger fails open and is reported once. */

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { dshHome } from './dsh-home.ts'

const TOKEN_FIELDS = ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens'] as const

let reportedUnmeasurable = false

export function spendDateKey(ms: number): string {
  const date = new Date(ms)
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${date.getFullYear()}-${month}-${day}`
}

export function ledgerDayTokens(day: unknown): number {
  if (typeof day !== 'object' || day === null) return 0
  let total = 0
  for (const models of Object.values(day as Record<string, unknown>)) {
    if (typeof models !== 'object' || models === null) continue
    for (const bucket of Object.values(models as Record<string, unknown>)) {
      if (typeof bucket !== 'object' || bucket === null) continue
      for (const field of TOKEN_FIELDS) {
        const value = (bucket as Record<string, unknown>)[field]
        if (typeof value === 'number' && Number.isFinite(value) && value > 0) total += value
      }
    }
  }
  return total
}

export function spendLedgerPath(): string {
  return join(dshHome(), 'dsh-usage', 'usage-ledger.json')
}

export function usedTokensToday(now: number = Date.now(), path: string = spendLedgerPath()): number | undefined {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'))
    const days = typeof parsed === 'object' && parsed !== null ? (parsed as { days?: unknown }).days : undefined
    if (typeof days !== 'object' || days === null) return undefined
    return ledgerDayTokens((days as Record<string, unknown>)[spendDateKey(now)])
  } catch (error) {
    if (!reportedUnmeasurable) {
      reportedUnmeasurable = true
      const detail = error instanceof Error ? error.message : String(error)
      console.warn(`[dsh-task-board] spend cap cannot be measured from ${path}: ${detail}; runs are not gated until that ledger is readable`)
    }
    return undefined
  }
}
