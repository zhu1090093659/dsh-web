

import type { SpendDisplay } from './spend.ts'


export interface UsageTokenTotals {

  inputTokens: number

  outputTokens: number

  cacheReadTokens: number

  cacheWriteTokens: number

  reasoningTokens: number

  calls: number

  cost: number
}


export function emptyTotals(): UsageTokenTotals {
  return { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, calls: 0, cost: 0 }
}


export function addTotals(left: UsageTokenTotals, right: Readonly<UsageTokenTotals>): UsageTokenTotals {
  left.inputTokens += right.inputTokens
  left.outputTokens += right.outputTokens
  left.cacheReadTokens += right.cacheReadTokens
  left.cacheWriteTokens += right.cacheWriteTokens
  left.reasoningTokens += right.reasoningTokens
  left.calls += right.calls
  left.cost += right.cost
  return left
}


export interface UsageLedgerDocument {
  version: 1

  days: Record<string, Record<string, Record<string, UsageTokenTotals>>>
}


export interface UsageProviderSummary {
  provider: string
  totals: UsageTokenTotals

  models: Array<{ model: string; totals: UsageTokenTotals }>
}


export interface UsageDaySummary {
  date: string
  totals: UsageTokenTotals
}

export interface UsageDayPoint { date: string; totals: UsageTokenTotals }


export interface UsageDayView {

  date: string
  totals: UsageTokenTotals

  providers: UsageProviderSummary[]
}


export interface UsageDayResponse {
  ok: true
  day: UsageDayView
}


export interface BalanceView {

  currency: string

  totalBalance: string

  updatedAt: number
}


export interface PlanWindowView {

  key: string

  name?: string

  percent?: number

  resetsAt?: string
}


export interface PlanView {

  planName?: string
  windows: PlanWindowView[]
  updatedAt: number
}


export type CredentialKind = 'api-key' | 'env' | 'oauth' | 'none'


export interface UsageWindowSummary {
  from: string
  to: string
  totals: UsageTokenTotals
  providers: UsageProviderSummary[]
}

export interface UsageWindowView {
  from: string
  to: string
  totals: UsageTokenTotals
  providers: UsageProviderSummary[]
  daily: UsageDayPoint[]
}


export interface ObservedSpendView {

  cny: number

  since: number
}


export interface ProviderSnapshotView {

  provider: string

  displayName: string
  credential: CredentialKind

  supported: boolean

  balanceSupported?: boolean

  planSupported?: boolean
  balance?: BalanceView
  plan?: PlanView

  error?: string
  updatedAt?: number
}


export interface UsageOverviewView {
  updatedAt: number

  display?: SpendDisplay
  providers: ProviderSnapshotView[]

  current: {
    provider?: string
    model?: string

    source: 'live' | 'default'

    displayName?: string

    today?: UsageTokenTotals
  }
  usage: {
    today: UsageDayView

    days: UsageDaySummary[]

    availableDays?: string[]

    range?: UsageWindowSummary

    all?: UsageWindowSummary

    window?: UsageWindowView

    observedSpend?: ObservedSpendView
  }
}


export interface ProviderSnapshotState extends ProviderSnapshotView {

  balanceError?: string

  planError?: string
}
