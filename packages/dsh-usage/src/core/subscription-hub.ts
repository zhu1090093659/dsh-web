import type { BalanceView, CredentialKind, PlanWindowView, PlanView } from './types.ts'

export const SUBSCRIPTION_HUB_OVERVIEW_PATH = '/api/dsh-chatgpt-subscription/hub/overview'

export interface HubSummaryEntry {
  id: string
  providerId: string
  enabled: boolean
  authenticated: boolean
  accountCount: number
}

export interface SubscriptionLabels {
  genericQuota: string
  bucketPersonal: string
  bucketAddon: string
  bucketOrg: string
  bucketSota: string
  creditBucketTemplate: string
  durationText(minutes: number | undefined): string
}

export interface SubscriptionReading {
  credential: CredentialKind
  plan?: PlanView
  balance?: BalanceView
  planSupported: boolean
  balanceSupported?: boolean
  error?: string
  updatedAt: number
}

export interface SubscriptionParseExtra {
  quota?: unknown
  grokQuota?: unknown
}

export interface SubscriptionLineSpec {
  providerId: string
  hubIds: readonly string[]
  statusPath: string
  refresh?: { method: 'GET' | 'POST'; path: string }
  warmup?: { method: 'POST'; path: string; needs(status: Record<string, unknown>): boolean }
  quotaPath?: string
  shouldFetchQuota?: (status: Record<string, unknown>) => boolean
  defaultCredential: 'api-key' | 'oauth'
  parse(status: Record<string, unknown>, extra: SubscriptionParseExtra, labels: SubscriptionLabels, nowMs: number): SubscriptionReading | undefined
}

type Row = Record<string, unknown>

function asRow(value: unknown): Row | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Row : undefined
}

function rowsOf(value: unknown): Row[] {
  return Array.isArray(value) ? value.map(asRow).filter((row): row is Row => row !== undefined) : []
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
}

function num(value: unknown): number | undefined {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value)
    return Number.isFinite(parsed) ? parsed : undefined
  }
  return undefined
}

function clampPercent(value: number): number {
  return Math.max(0, Math.min(100, value))
}

function toMs(value: unknown): number | undefined {
  const direct = num(value)
  if (direct !== undefined) {
    if (direct <= 0) return undefined
    return Math.round(direct < 1e11 ? direct * 1000 : direct)
  }
  const iso = str(value)
  if (iso === undefined) return undefined
  const parsed = Date.parse(iso)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined
}

function toIso(value: unknown): string | undefined {
  const ms = toMs(value)
  if (ms === undefined) return undefined
  const date = new Date(ms)
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString()
}

const SELF_LABELLED_KEYS = new Set(['5h', 'week', 'month', 'monthMembership', 'monthCode'])

function windowKeyForMinutes(minutes: number | undefined): string | undefined {
  if (minutes === undefined || !Number.isFinite(minutes) || minutes <= 0) return undefined
  if (minutes === 300) return '5h'
  if (minutes === 10080) return 'week'
  if (minutes >= 40320 && minutes <= 44640) return 'month'
  if (minutes % 1440 === 0) return `${Math.round(minutes / 1440)}_day`
  if (minutes % 60 === 0) return `${Math.round(minutes / 60)}_hour`
  return undefined
}

function isSelfLabelled(key: string): boolean {
  return SELF_LABELLED_KEYS.has(key) || /^\d+_(?:hour|day)$/.test(key)
}

function durationMinutesOf(window: Row): number | undefined {
  return num(window.windowDurationMins) ?? num(window.windowMinutes)
}

function makeWindow(input: {
  minutes?: number
  key?: string
  fallbackKey?: string
  label?: string
  fallbackLabel?: string
  percent: number | undefined
  resetsAt?: unknown
}): PlanWindowView | undefined {
  if (input.percent === undefined || !Number.isFinite(input.percent)) return undefined
  const standardKey = windowKeyForMinutes(input.minutes)
  const key = input.key ?? standardKey ?? input.fallbackKey ?? 'window'
  const resetsAt = input.resetsAt !== undefined ? toIso(input.resetsAt) : undefined
  const name = input.label ?? input.fallbackLabel
  return {
    key,
    ...(!isSelfLabelled(key) && name !== undefined ? { name } : {}),
    percent: clampPercent(input.percent),
    ...(resetsAt !== undefined ? { resetsAt } : {}),
  }
}

function compactWindows(windows: Array<PlanWindowView | undefined>): PlanWindowView[] {
  return windows.filter((window): window is PlanWindowView => window !== undefined)
}

function planOf(windows: PlanWindowView[], planName: string | undefined, updatedAt: number): PlanView | undefined {
  if (windows.length === 0) return undefined
  return { ...(planName !== undefined ? { planName } : {}), windows, updatedAt }
}

function pickActiveAccount(status: Row, fallbackPool = false): Row | undefined {
  const accounts = rowsOf(status.accounts)
  const pool = fallbackPool ? asRow(status.pool) : undefined
  const activeId = str(status.activeAccountId) ?? str(pool?.activeAccountId) ?? str(status.selectedAccountId)
  return accounts.find((account) => activeId !== undefined && str(account.id) === activeId)
    ?? accounts.find((account) => account.isPrimary === true || account.primary === true)
    ?? accounts[0]
}

function credentialOf(status: Row, fallback: 'api-key' | 'oauth'): 'api-key' | 'oauth' {
  const account = pickActiveAccount(status, true)
  const kind = str(account?.authKind) ?? str(account?.authMode) ?? str(status.authKind) ?? str(status.authMode)
  if (kind === 'api-key' || kind === 'apikey') return 'api-key'
  if (kind === 'oauth' || kind === 'device-oauth') return 'oauth'
  return fallback
}

function signedOut(status: Row): boolean {
  return status.authenticated === false && status.hasCredentials !== true
}

function firstText(...values: unknown[]): string | undefined {
  for (const value of values) {
    const found = str(value)
    if (found !== undefined) return found
  }
  return undefined
}

export function parseHubOverview(body: unknown): HubSummaryEntry[] | undefined {
  const root = asRow(body)
  if (root === undefined || root.ok !== true) return undefined
  const value = asRow(root.value)
  if (value === undefined || !Array.isArray(value.providers)) return undefined
  const entries: HubSummaryEntry[] = []
  for (const row of rowsOf(value.providers)) {
    const id = str(row.id)
    const providerId = str(row.providerId)
    if (id === undefined || providerId === undefined) continue
    entries.push({
      id,
      providerId,
      enabled: row.enabled !== false,
      authenticated: row.authenticated === true,
      accountCount: num(row.accountCount) ?? 0,
    })
  }
  return entries
}

export function parseKimiCodeSubscriptionStatus(status: unknown, labels: SubscriptionLabels, nowMs = Date.now()): SubscriptionReading | undefined {
  const root = asRow(status)
  if (root === undefined || root.hasCredentials !== true && root.authenticated !== true) return undefined
  const activeAccount = pickActiveAccount(root)
  const credential: 'api-key' | 'oauth' = str(activeAccount?.authKind) === 'api-key' ? 'api-key' : 'oauth'
  const quota = asRow(root.quota)
  const error = str(root.quotaError)
  const updatedAt = quota !== undefined ? toMs(quota.fetchedAt) ?? nowMs : nowMs
  if (quota === undefined) {
    return {
      credential,
      planSupported: true,
      ...(error !== undefined ? { error } : {}),
      updatedAt,
    }
  }
  const windows = compactWindows(rowsOf(quota.windows).map((window, index) => {
    const id = str(window.id) ?? ''
    const key = id === 'limit_5h' || id === 'limit5h' ? '5h'
      : id === 'limit_7d' || id === 'limit7d' ? 'week'
        : id === 'limit_month_total' || id === 'monthTotal' ? 'monthMembership'
          : id === 'limit_month_code' || id === 'monthCode' ? 'monthCode'
            : windowKeyForMinutes(num(window.windowDurationMins)) ?? (id !== '' ? id : `kimi-window-${index}`)
    const fraction = num(window.usedFraction)
    const percent = num(window.usedPercent) ?? (fraction !== undefined ? fraction * 100 : undefined)
    const resetsAt = toIso(window.resetsAt)
    return {
      key,
      ...(!SELF_LABELLED_KEYS.has(key) ? { name: str(window.label) } : {}),
      ...(percent !== undefined ? { percent: clampPercent(percent) } : {}),
      ...(resetsAt !== undefined ? { resetsAt } : {}),
    } as PlanWindowView
  }))
  const planName = firstText(quota.planName, asRow(quota.account)?.planName)
  const extra = asRow(quota.extraUsage)
  const balanceCents = num(extra?.balanceCents)
  const balance: BalanceView | undefined = balanceCents !== undefined
    ? { currency: (str(extra?.currency) ?? 'CNY').toUpperCase(), totalBalance: (balanceCents / 100).toFixed(2), updatedAt }
    : undefined
  const plan = planOf(windows, planName, updatedAt)
  const reading: SubscriptionReading = {
    credential,
    planSupported: true,
    ...(plan !== undefined ? { plan } : {}),
    ...(balance !== undefined ? { balance, balanceSupported: true } : {}),
    ...(error !== undefined ? { error } : {}),
    updatedAt,
  }
  return reading
}

function parseCodex(status: Row, _extra: SubscriptionParseExtra, labels: SubscriptionLabels, nowMs: number): SubscriptionReading | undefined {
  const quota = asRow(status.quota)
  if (signedOut(status) || quota === undefined || quota.state === 'signed-out') return undefined
  const updatedAt = toMs(quota.fetchedAt) ?? nowMs
  const buckets = rowsOf(quota.buckets)
  const primaryIndex = buckets.findIndex((bucket) => str(bucket.id) === 'codex' || str(bucket.name)?.toLowerCase() === 'codex')
  const ordered = primaryIndex > 0 ? [buckets[primaryIndex]!, ...buckets.filter((_, i) => i !== primaryIndex)] : buckets
  const windows: PlanWindowView[] = []
  for (let bucketIndex = 0; bucketIndex < ordered.length; bucketIndex++) {
    const bucket = ordered[bucketIndex]!
    const stated = rowsOf(bucket.windows)
    const source = stated.length > 0
      ? stated
      : [asRow(bucket.primary), asRow(bucket.secondary)].filter((row): row is Row => row !== undefined)
    const sorted = [...source].sort((a, b) => (num(a.windowDurationMins) ?? Infinity) - (num(b.windowDurationMins) ?? Infinity))
    for (let i = 0; i < sorted.length; i++) {
      const win = sorted[i]!
      const mins = num(win.windowDurationMins)
      const extraBucket = bucketIndex > 0
      const bucketName = firstText(bucket.name, bucket.id) ?? ''
      const window = makeWindow({
        minutes: mins,
        ...(extraBucket ? { key: `codex-bucket-${str(bucket.id) ?? bucketIndex}-${i}` } : {}),
        fallbackKey: `codex-window-${bucketIndex}-${i}`,
        ...(extraBucket && bucketName !== '' ? { fallbackLabel: `${bucketName} · ${labels.durationText(mins)}` } : {}),
        percent: num(win.usedPercent),
        ...(win.resetsAt !== undefined ? { resetsAt: win.resetsAt } : {}),
      })
      if (window !== undefined && !windows.some((existing) => !extraBucket && existing.key === window.key && existing.percent === window.percent && existing.resetsAt === window.resetsAt)) {
        windows.push(window)
      }
    }
  }
  const credits = asRow(quota.credits)
  const rawBalance = str(credits?.balance)
  const updatedBalance = credits?.unlimited !== true && rawBalance !== undefined ? rawBalance.replace(/^\$/, '') : undefined
  const planName = firstText(ordered[0]?.planType, asRow(status.account)?.planType)
  const error = firstText(asRow(quota.error)?.message, status.quotaError)
  const plan = planOf(windows, planName, updatedAt)
  return {
    credential: credentialOf(status, 'oauth'),
    planSupported: true,
    ...(plan !== undefined ? { plan } : {}),
    ...(updatedBalance !== undefined ? { balance: { currency: 'USD', totalBalance: updatedBalance, updatedAt }, balanceSupported: true } : {}),
    ...(error !== undefined ? { error } : {}),
    updatedAt,
  }
}

function parseClaude(status: Row, _extra: SubscriptionParseExtra, labels: SubscriptionLabels, nowMs: number): SubscriptionReading | undefined {
  if (signedOut(status)) return undefined
  const quota = asRow(status.quota)
  const updatedAt = toMs(quota?.fetchedAt) ?? toMs(quota?.observedAt) ?? toMs(status.lastFetchedAt) ?? nowMs
  const namedMinutes: Record<string, number> = { five_hour: 300, '5h': 300, seven_day: 10080, weekly: 10080, week: 10080, '7d': 10080, daily: 1440, monthly: 43200 }
  const windows = quota === undefined ? [] : compactWindows(rowsOf(quota.windows).map((win, index) => {
    const id = str(win.id) ?? ''
    const mins = num(win.windowMinutes) ?? namedMinutes[id.toLowerCase()]
    const remaining = num(win.remainingPercent)
    const fraction = num(win.usedFraction)
    const used = num(win.usedPercent) ?? (remaining !== undefined ? 100 - remaining : undefined) ?? (fraction !== undefined ? fraction * 100 : undefined)
    const key = id === 'five_hour' || id === 'limit_5h' ? '5h' : id === 'seven_day' ? 'week' : `claude-${id !== '' ? id : index}`
    return makeWindow({
      ...(mins !== undefined ? { minutes: mins } : {}),
      key,
      ...(str(win.label) !== undefined ? { label: str(win.label) } : {}),
      fallbackLabel: labels.durationText(mins),
      percent: used,
      ...(win.resetsAt !== undefined && win.resetsAt !== null ? { resetsAt: win.resetsAt } : {}),
    })
  }))
  const plan = planOf(windows, str(asRow(status.account)?.subscriptionType), updatedAt)
  return {
    credential: credentialOf(status, 'oauth'),
    planSupported: true,
    ...(plan !== undefined ? { plan } : {}),
    ...(str(status.quotaError) !== undefined ? { error: str(status.quotaError) } : {}),
    updatedAt,
  }
}

function parseMinimaxCode(status: Row, _extra: SubscriptionParseExtra, _labels: SubscriptionLabels, nowMs: number): SubscriptionReading | undefined {
  if (signedOut(status)) return undefined
  const quota = asRow(status.quota)
  const updatedAt = toMs(quota?.fetchedAtMs) ?? nowMs
  const stated = quota !== undefined ? rowsOf(quota.windows) : []
  const windows = compactWindows(stated.filter((win) => win.unlimited !== true && (str(win.key) === 'interval' || str(win.key) === 'weekly')).map((win) => {
    const key = str(win.key) === 'weekly' ? 'week' : '5h'
    const remaining = num(win.remainingPercent)
    const used = num(win.usedPercent) ?? (remaining !== undefined ? 100 - remaining : undefined)
    return makeWindow({ key, fallbackKey: key, percent: used, ...(win.resetsAtMs !== undefined ? { resetsAt: win.resetsAtMs } : {}) })
  }))
  if (windows.length === 0 && quota !== undefined) {
    const headline = makeWindow({ key: '5h', fallbackKey: '5h', percent: num(quota.usedPercent), ...(quota.resetsAtMs !== undefined ? { resetsAt: quota.resetsAtMs } : {}) })
    if (headline !== undefined) windows.push(headline)
  }
  const plan = planOf(windows, str(quota?.label), updatedAt)
  const unavailable = str(status.quotaError)
  return {
    credential: credentialOf(status, 'oauth'),
    planSupported: true,
    ...(plan !== undefined ? { plan } : {}),
    ...(unavailable !== undefined ? { error: unavailable } : {}),
    updatedAt,
  }
}

function parseCommandCode(status: Row, _extra: SubscriptionParseExtra, labels: SubscriptionLabels, nowMs: number): SubscriptionReading | undefined {
  if (signedOut(status)) return undefined
  const quota = asRow(status.quota)
  const updatedAt = toMs(quota?.fetchedAt) ?? toMs(status.lastFetchedAt) ?? nowMs
  let windows = quota === undefined ? [] : compactWindows(rowsOf(quota.windows).map((win, index) => makeWindow({
    ...(num(win.windowDurationMins) !== undefined ? { minutes: num(win.windowDurationMins) } : {}),
    fallbackKey: `command-window-${str(win.id) ?? index}`,
    ...(str(win.label) !== undefined ? { label: str(win.label) } : {}),
    fallbackLabel: labels.durationText(num(win.windowDurationMins)),
    percent: num(win.usedPercent),
    ...(win.resetsAt !== undefined && win.resetsAt !== null ? { resetsAt: win.resetsAt } : {}),
  })))
  if (windows.length === 0 && quota !== undefined) {
    windows = compactWindows(rowsOf(quota.meters).map((meter, index) => {
      const usedFraction = num(meter.usedFraction)
      const remainingFraction = num(meter.remainingFraction)
      const percent = usedFraction !== undefined ? usedFraction * 100 : remainingFraction !== undefined ? (1 - remainingFraction) * 100 : undefined
      return makeWindow({
        fallbackKey: `command-meter-${str(meter.id) ?? index}`,
        ...(str(meter.label) !== undefined ? { label: str(meter.label) } : {}),
        percent,
        ...(meter.resetsAt !== undefined && meter.resetsAt !== null ? { resetsAt: meter.resetsAt } : {}),
      })
    }))
  }
  const planName = firstText(quota?.planName, asRow(quota?.account)?.planLabel, asRow(status.account)?.planLabel)
  const plan = planOf(windows, planName, updatedAt)
  const error = str(status.quotaError)
  return {
    credential: credentialOf(status, 'oauth'),
    planSupported: true,
    ...(plan !== undefined ? { plan } : {}),
    ...(error !== undefined ? { error } : {}),
    updatedAt,
  }
}

function parseGlmCodingPlan(status: Row, _extra: SubscriptionParseExtra, _labels: SubscriptionLabels, nowMs: number): SubscriptionReading | undefined {
  if (signedOut(status)) return undefined
  const quota = asRow(status.quota)
  const updatedAt = toMs(quota?.fetchedAt) ?? nowMs
  const keyMap: Record<string, string> = { 'five-hour': '5h', '5h': '5h', weekly: 'week', week: 'week', monthly: 'month', month: 'month' }
  const windows = quota === undefined ? [] : compactWindows(rowsOf(quota.windows).map((win, index) => {
    const rawKey = str(win.key) ?? ''
    const key = keyMap[rawKey] ?? (rawKey !== '' ? rawKey : `glm-window-${index}`)
    return makeWindow({
      key,
      fallbackKey: `glm-window-${index}`,
      percent: num(win.usedPercent),
      ...(win.resetsAt !== undefined && win.resetsAt !== null ? { resetsAt: win.resetsAt } : {}),
    })
  }))
  const plan = planOf(windows, firstText(quota?.planName, quota?.planLevel), updatedAt)
  const error = str(status.quotaError)
  return {
    credential: credentialOf(status, 'oauth'),
    planSupported: true,
    ...(plan !== undefined ? { plan } : {}),
    ...(error !== undefined ? { error } : {}),
    updatedAt,
  }
}

function parseStepCode(status: Row, _extra: SubscriptionParseExtra, labels: SubscriptionLabels, nowMs: number): SubscriptionReading | undefined {
  if (signedOut(status)) return undefined
  const quota = asRow(status.quota)
  const updatedAt = toMs(quota?.fetchedAt) ?? nowMs
  const kind = str(quota?.kind)
  let windows: PlanWindowView[] = []
  if (quota !== undefined && kind !== 'credit') {
    const keyMap: Record<string, string> = { 'five-hour': '5h', '5h': '5h', weekly: 'week', week: 'week', credit: 'month', monthly: 'month' }
    windows = compactWindows(rowsOf(quota.windows).map((win, index) => {
      const rawKey = str(win.key) ?? ''
      const key = keyMap[rawKey] ?? (rawKey !== '' ? rawKey : `step-window-${index}`)
      return makeWindow({
        key,
        fallbackKey: `step-window-${index}`,
        percent: num(win.usedPercent),
        ...(win.resetsAt !== undefined && win.resetsAt !== null ? { resetsAt: win.resetsAt } : {}),
      })
    }))
  }
  if (windows.length === 0 && quota !== undefined) {
    windows = compactWindows(rowsOf(quota.creditBuckets).map((bucket, index) => {
      const total = num(bucket.total)
      const remaining = num(bucket.remaining)
      const percent = total !== undefined && total > 0 && remaining !== undefined ? (total - remaining) / total * 100 : undefined
      return makeWindow({
        fallbackKey: `step-credit-bucket-${index}`,
        label: labels.creditBucketTemplate.replace('{n}', String(index + 1)),
        percent,
        ...(bucket.resetsAt !== undefined && bucket.resetsAt !== null ? { resetsAt: bucket.resetsAt } : {}),
      })
    }))
  }
  const plan = planOf(windows, str(quota?.planName), updatedAt)
  const error = str(status.quotaError)
  return {
    credential: credentialOf(status, 'oauth'),
    planSupported: true,
    ...(plan !== undefined ? { plan } : {}),
    ...(error !== undefined ? { error } : {}),
    updatedAt,
  }
}

function parseClinePass(status: Row, _extra: SubscriptionParseExtra, _labels: SubscriptionLabels, nowMs: number): SubscriptionReading | undefined {
  const usage = asRow(status.usage)
  const readings = rowsOf(usage?.accounts)
  const poolAccounts = rowsOf(asRow(status.pool)?.accounts)
  if (readings.length === 0 && poolAccounts.length === 0) return undefined
  const activeId = firstText(asRow(status.pool)?.activeAccountId, status.activeAccountId)
  const reading = readings.find((entry) => activeId !== undefined && str(entry.accountId) === activeId && entry.ok !== false)
    ?? readings.find((entry) => entry.ok !== false && rowsOf(entry.windows).length > 0)
    ?? readings[0]
  const namedMinutes: Record<string, number> = { five_hour: 300, interval: 300, '5h': 300, daily: 1440, weekly: 10080, week: 10080, '7d': 10080, monthly: 43200, month: 43200 }
  const windows = reading === undefined ? [] : compactWindows(rowsOf(reading.windows).map((win, index) => {
    const type = str(win.type) ?? ''
    const mins = namedMinutes[type.toLowerCase()]
    return makeWindow({
      ...(mins !== undefined ? { minutes: mins } : {}),
      fallbackKey: `cline-window-${index}`,
      ...(str(win.label) !== undefined ? { label: str(win.label) } : {}),
      percent: num(win.percentUsed),
      ...(win.resetsAt !== undefined && win.resetsAt !== null ? { resetsAt: win.resetsAt } : {}),
    })
  }))
  const error = firstText(status.quotaError, reading?.error)
  const updatedAt = toMs(reading?.fetchedAt) ?? toMs(usage?.fetchedAt) ?? nowMs
  const plan = planOf(windows, undefined, updatedAt)
  return {
    credential: credentialOf(status, 'api-key'),
    planSupported: true,
    ...(plan !== undefined ? { plan } : {}),
    ...(error !== undefined ? { error } : {}),
    updatedAt,
  }
}

function parseQoder(status: Row, _extra: SubscriptionParseExtra, labels: SubscriptionLabels, nowMs: number): SubscriptionReading | undefined {
  if (signedOut(status)) return undefined
  const quota = asRow(status.quota)
  const updatedAt = toMs(quota?.fetchedAt) ?? nowMs
  const windows = compactWindows(rowsOf(quota?.buckets).map((bucket, index) => {
    const total = num(bucket.total)
    const remaining = num(bucket.remaining)
    const used = num(bucket.used) ?? (total !== undefined && remaining !== undefined ? total - remaining : undefined)
    if (total === undefined || total <= 0 || used === undefined) return undefined
    const kind = str(bucket.kind) ?? ''
    const label = kind === 'personal' ? labels.bucketPersonal
      : kind === 'add-on' ? labels.bucketAddon
        : kind === 'org' ? labels.bucketOrg
          : kind === 'sota' ? labels.bucketSota
            : kind !== '' ? kind : labels.genericQuota
    const expiresAt = bucket.expiresAt ?? bucket.expiresAtMs ?? quota?.expiresAt
    return makeWindow({
      fallbackKey: `qoder-bucket-${kind !== '' ? kind : index}`,
      label,
      percent: (used / total) * 100,
      ...(expiresAt !== undefined && expiresAt !== null ? { resetsAt: expiresAt } : {}),
    })
  }))
  const error = str(status.quotaError)
  const plan = planOf(windows, undefined, updatedAt)
  return {
    credential: credentialOf(status, 'oauth'),
    planSupported: true,
    ...(plan !== undefined ? { plan } : {}),
    ...(error !== undefined ? { error } : {}),
    updatedAt,
  }
}

function parseOpenDesign(status: Row, _extra: SubscriptionParseExtra, labels: SubscriptionLabels, nowMs: number): SubscriptionReading | undefined {
  const usage = asRow(status.usage)
  const accounts = rowsOf(usage?.accounts)
  const poolAccounts = rowsOf(asRow(status.pool)?.accounts)
  if (accounts.length === 0 && poolAccounts.length === 0) return undefined
  const activeId = firstText(asRow(status.pool)?.activeAccountId, status.activeAccountId)
  const readable = accounts.filter((entry) => entry.ok !== false)
  const reading = readable.find((entry) => activeId !== undefined && str(entry.accountId) === activeId && str(entry.balanceUsd) !== undefined)
    ?? readable.find((entry) => str(entry.balanceUsd) !== undefined)
    ?? readable[0]
    ?? accounts[0]
  const codingPlan = asRow(reading?.codingPlan)
  const planError = str(codingPlan?.error)
  const planReadable = codingPlan !== undefined && (planError === undefined || planError === '')
  const windows = planReadable ? compactWindows(rowsOf(codingPlan.windows).map((win, index) => {
    const limit = num(win.limitCredits)
    const remaining = num(win.remainingCredits)
    const seconds = num(win.durationSeconds)
    const minutes = seconds !== undefined && seconds > 0 ? Math.round(seconds / 60) : undefined
    if (limit === undefined || limit <= 0 || remaining === undefined) return undefined
    return makeWindow({
      ...(minutes !== undefined ? { minutes } : {}),
      fallbackKey: `opendesign-window-${index}`,
      fallbackLabel: labels.durationText(minutes),
      percent: ((limit - remaining) / limit) * 100,
      ...(win.resetsAt !== undefined && win.resetsAt !== null ? { resetsAt: win.resetsAt } : {}),
    })
  })) : []
  const updatedAt = toMs(reading?.fetchedAt) ?? toMs(usage?.fetchedAt) ?? nowMs
  const rawUsd = str(reading?.balanceUsd)
  const usd = rawUsd !== undefined ? rawUsd.replace(/^\$/, '').trim() : undefined
  const balance: BalanceView | undefined = usd !== undefined && usd !== '' ? { currency: 'USD', totalBalance: usd, updatedAt } : undefined
  const planName = firstText(codingPlan?.tier, asRow(reading?.billing)?.plan)
  const error = firstText(status.quotaError, reading?.error, windows.length === 0 ? codingPlan?.error : undefined)
  const plan = planOf(windows, planName, updatedAt)
  return {
    credential: credentialOf(status, 'oauth'),
    planSupported: true,
    ...(plan !== undefined ? { plan } : {}),
    ...(balance !== undefined ? { balance, balanceSupported: true } : {}),
    ...(error !== undefined ? { error } : {}),
    updatedAt,
  }
}

function parseWorkBuddy(status: Row, _extra: SubscriptionParseExtra, labels: SubscriptionLabels, nowMs: number): SubscriptionReading | undefined {
  if (signedOut(status)) return undefined
  const quota = asRow(status.quota)
  const updatedAt = toMs(quota?.fetchedAt) ?? toMs(status.lastFetchedAt) ?? nowMs
  let windows = compactWindows(rowsOf(quota?.meters).map((meter, index) => {
    const usedFraction = num(meter.usedFraction)
    const remainingFraction = num(meter.remainingFraction)
    const percent = usedFraction !== undefined ? usedFraction * 100 : remainingFraction !== undefined ? (1 - remainingFraction) * 100 : undefined
    return makeWindow({
      fallbackKey: `workbuddy-meter-${str(meter.id) ?? index}`,
      ...(str(meter.label) !== undefined ? { label: str(meter.label) } : {}),
      percent,
      ...(meter.resetsAt !== undefined && meter.resetsAt !== null ? { resetsAt: meter.resetsAt } : {}),
    })
  }))
  if (windows.length === 0 && quota !== undefined) {
    const total = num(quota.totalCredits)
    const remaining = num(quota.remainingCredits)
    const cycleWindow = makeWindow({
      fallbackKey: 'workbuddy-cycle-credits',
      label: labels.genericQuota,
      percent: total !== undefined && total > 0 && remaining !== undefined ? (total - remaining) / total * 100 : undefined,
      ...(quota.cycleEndsAt !== undefined && quota.cycleEndsAt !== null ? { resetsAt: quota.cycleEndsAt } : {}),
    })
    if (cycleWindow !== undefined) windows = [cycleWindow]
  }
  const plan = planOf(windows, str(quota?.packageName), updatedAt)
  const error = str(status.quotaError)
  return {
    credential: credentialOf(status, 'oauth'),
    planSupported: true,
    ...(plan !== undefined ? { plan } : {}),
    ...(error !== undefined ? { error } : {}),
    updatedAt,
  }
}

function parseRelayOne(status: Row, _extra: SubscriptionParseExtra, labels: SubscriptionLabels, nowMs: number): SubscriptionReading | undefined {
  if (signedOut(status)) return undefined
  const quota = asRow(status.quota)
  if (quota === undefined) return undefined
  const state = str(quota.state)
  const unlimited = state === 'unlimited' || (state === 'stale' && quota.fetchedAt != null && quota.totalAvailable === null)
  if (unlimited) return undefined
  const updatedAt = toMs(quota.fetchedAt) ?? nowMs
  const remainingPercent = num(quota.remainingPercent)
  const totalGranted = num(quota.totalGranted)
  const totalUsed = num(quota.totalUsed)
  const percent = remainingPercent !== undefined ? 100 - remainingPercent
    : totalGranted !== undefined && totalGranted > 0 && totalUsed !== undefined ? (totalUsed / totalGranted) * 100 : undefined
  const windows = compactWindows([makeWindow({
    fallbackKey: 'relayone-quota',
    label: labels.genericQuota,
    percent,
    ...(quota.expiresAt !== undefined && quota.expiresAt !== null ? { resetsAt: quota.expiresAt } : {}),
  })])
  const available = num(quota.totalAvailable)
  const perUnit = num(quota.quotaPerUnit)
  let balance: BalanceView | undefined
  if (available !== undefined && perUnit !== undefined && perUnit > 0) {
    const usd = available / perUnit
    const digits = Math.abs(usd) >= 100 ? 2 : Math.abs(usd) >= 1 ? 3 : 4
    const formatted = usd.toFixed(digits).replace(/\.?0+$/, '')
    balance = { currency: 'USD', totalBalance: formatted, updatedAt }
  }
  const error = str(quota.error)
  const plan = planOf(windows, undefined, updatedAt)
  return {
    credential: 'api-key',
    planSupported: windows.length > 0,
    ...(plan !== undefined ? { plan } : {}),
    ...(balance !== undefined ? { balance, balanceSupported: true } : {}),
    ...(error !== undefined ? { error } : {}),
    updatedAt,
  }
}

function openCodeGoActive(status: Row): Row | undefined {
  const accounts = rowsOf(status.accounts)
  const activeId = str(status.activeAccountId)
  return accounts.find((account) => activeId !== undefined && str(account.id) === activeId)
    ?? accounts.find((account) => account.isPrimary === true)
    ?? accounts[0]
}

function hasOpenCodeGoWindows(status: Row): boolean {
  const quota = asRow(openCodeGoActive(status)?.quota)
  return rowsOf(quota?.windows).length > 0
}

function parseOpenCodeGo(status: Row, _extra: SubscriptionParseExtra, labels: SubscriptionLabels, nowMs: number): SubscriptionReading | undefined {
  if (signedOut(status)) return undefined
  const account = openCodeGoActive(status)
  const quota = asRow(account?.quota)
  const updatedAt = toMs(quota?.fetchedAt) ?? nowMs
  const windows = compactWindows(rowsOf(quota?.windows).map((win, index) => {
    const mins = num(win.windowDurationMins)
    return makeWindow({
      ...(mins !== undefined ? { minutes: mins } : {}),
      fallbackKey: `opencode-go-window-${index}`,
      ...(str(win.label) !== undefined ? { label: str(win.label) } : {}),
      fallbackLabel: labels.durationText(mins),
      percent: num(win.usedPercent),
      ...(win.resetsAt !== undefined && win.resetsAt !== null ? { resetsAt: win.resetsAt } : {}),
    })
  }))
  const plan = planOf(windows, str(account?.planName), updatedAt)
  const error = str(status.quotaError)
  return {
    credential: 'api-key',
    planSupported: true,
    ...(plan !== undefined ? { plan } : {}),
    ...(error !== undefined ? { error } : {}),
    updatedAt,
  }
}

function parseSingleKeyPlanQuota(status: Row, extra: SubscriptionParseExtra, _labels: SubscriptionLabels, nowMs: number): SubscriptionReading | undefined {
  if (signedOut(status)) return undefined
  const quota = asRow(extra.quota)
  if (quota === undefined) return undefined
  const updatedAt = toMs(quota.checkedAt) ?? nowMs
  const levelOrder: Record<string, number> = { session: 0, weekly: 1, monthly: 2 }
  const keyMap: Record<string, string> = { session: '5h', weekly: 'week', monthly: 'month' }
  const rows = rowsOf(quota.windows).map((win, index) => ({ win, index }))
  rows.sort((a, b) => (levelOrder[str(a.win.level) ?? ''] ?? 3) - (levelOrder[str(b.win.level) ?? ''] ?? 3) || a.index - b.index)
  const windows = compactWindows(rows.map(({ win, index }) => {
    const level = str(win.level) ?? ''
    const key = keyMap[level] ?? (windowKeyForMinutes(num(win.durationMinutes)) ?? `sk-window-${index}`)
    return makeWindow({
      key,
      fallbackKey: `sk-window-${index}`,
      ...(str(win.label) !== undefined ? { label: str(win.label) } : {}),
      percent: num(win.usedPercent),
      ...(win.resetsAt !== undefined && win.resetsAt !== null ? { resetsAt: win.resetsAt } : {}),
    })
  }))
  const plan = planOf(windows, str(quota.tier), updatedAt)
  const error = str(quota.error)
  return {
    credential: 'api-key',
    planSupported: true,
    ...(plan !== undefined ? { plan } : {}),
    ...(error !== undefined ? { error } : {}),
    updatedAt,
  }
}

function parseCopilot(status: Row, _extra: SubscriptionParseExtra, labels: SubscriptionLabels, nowMs: number): SubscriptionReading | undefined {
  const account = pickActiveAccount(status)
  if (account === undefined) return undefined
  const quota = asRow(account.quota)
  const updatedAt = toMs(quota?.fetchedAt) ?? nowMs
  const windows = compactWindows(rowsOf(quota?.windows).map((win, index) => {
    const mins = durationMinutesOf(win)
    return makeWindow({
      ...(mins !== undefined ? { minutes: mins } : {}),
      fallbackKey: `copilot-window-${index}`,
      ...(str(win.label) !== undefined ? { label: str(win.label) } : {}),
      fallbackLabel: labels.durationText(mins),
      percent: num(win.usedPercent),
      ...(win.resetsAt !== undefined && win.resetsAt !== null ? { resetsAt: win.resetsAt } : {}),
    })
  }))
  const plan = planOf(windows, str(account.planLabel), updatedAt)
  const error = str(status.quotaError)
  return {
    credential: 'oauth',
    planSupported: true,
    ...(plan !== undefined ? { plan } : {}),
    ...(error !== undefined ? { error } : {}),
    updatedAt,
  }
}

function parseGrok(status: Row, extra: SubscriptionParseExtra, labels: SubscriptionLabels, nowMs: number): SubscriptionReading | undefined {
  if (status.quotaSupported === false || status.authMode === 'api-key') return undefined
  const quota = asRow(extra.grokQuota) ?? asRow(status.quota)
  if (quota === undefined) return undefined
  const percent = num(quota.usedPercent)
  if (percent === undefined) return undefined
  const updatedAt = toMs(quota.fetchedAt) ?? nowMs
  const window = makeWindow({
    fallbackKey: 'grok-subscription-quota',
    label: labels.genericQuota,
    percent,
    ...(quota.resetsAt !== undefined && quota.resetsAt !== null ? { resetsAt: quota.resetsAt } : {}),
  })
  const windows = window !== undefined ? [window] : []
  const plan = planOf(windows, str(quota.plan), updatedAt)
  return {
    credential: 'oauth',
    planSupported: true,
    ...(plan !== undefined ? { plan } : {}),
    updatedAt,
  }
}

function parseCodeArts(status: Row, _extra: SubscriptionParseExtra, labels: SubscriptionLabels, nowMs: number): SubscriptionReading | undefined {
  if (signedOut(status)) return undefined
  const active = pickActiveAccount(status)
  const quota = asRow(active?.quota) ?? asRow(status.quota)
  const updatedAt = toMs(quota?.fetchedAt) ?? nowMs
  const windows = compactWindows(rowsOf(quota?.windows).map((win, index) => {
    const mins = durationMinutesOf(win)
    return makeWindow({
      ...(mins !== undefined ? { minutes: mins } : {}),
      fallbackKey: `codearts-window-${index}`,
      label: str(win.label) ?? labels.creditBucketTemplate.replace('{n}', String(index + 1)),
      fallbackLabel: labels.durationText(mins),
      percent: num(win.usedPercent),
      ...(win.resetsAt !== undefined && win.resetsAt !== null ? { resetsAt: win.resetsAt } : {}),
    })
  }))
  const plan = planOf(windows, str(active?.planName), updatedAt)
  const error = str(status.quotaError)
  return {
    credential: credentialOf(status, 'oauth'),
    planSupported: true,
    ...(plan !== undefined ? { plan } : {}),
    ...(error !== undefined ? { error } : {}),
    updatedAt,
  }
}

function awsBucketWindow(bucket: unknown, key: string, fallbackKey: string, label: string | undefined, nowMs: number): PlanWindowView | undefined {
  const row = asRow(bucket)
  if (row === undefined) return undefined
  const remaining = num(row.remainingPercent)
  const used = num(row.used)
  const limit = num(row.limit)
  const remainingPct = remaining ?? (used !== undefined && limit !== undefined && limit > 0 ? (1 - used / limit) * 100 : undefined)
  if (remainingPct === undefined) return undefined
  const resetsAt = row.resetsAt ?? (num(row.resumeInMinutes) !== undefined ? nowMs + num(row.resumeInMinutes)! * 60_000 : undefined)
  return makeWindow({
    key,
    fallbackKey,
    ...(label !== undefined ? { label } : {}),
    percent: 100 - remainingPct,
    ...(resetsAt !== undefined ? { resetsAt } : {}),
  })
}

function parseAwsQuick(status: Row, _extra: SubscriptionParseExtra, labels: SubscriptionLabels, nowMs: number): SubscriptionReading | undefined {
  const accounts = rowsOf(status.accounts)
  const withQuota = accounts
    .filter((account) => asRow(account.quota) !== undefined)
    .sort((a, b) => (a.kind === 'desktop' ? 0 : 1) - (b.kind === 'desktop' ? 0 : 1))
  if (withQuota.length === 0) return undefined
  const multi = withQuota.length > 1
  const windows: PlanWindowView[] = []
  let measuredAt: number | undefined
  for (const account of withQuota) {
    const quota = asRow(account.quota)!
    const checkedAt = toMs(account.quotaCheckedAt)
    if (checkedAt !== undefined) measuredAt = Math.max(measuredAt ?? 0, checkedAt)
    const name = str(account.name) ?? str(account.accountName) ?? str(account.id) ?? ''
    const sessionKey = multi ? `aws-session-${str(account.id) ?? windows.length}` : '5h'
    const monthKey = multi ? `aws-monthly-${str(account.id) ?? windows.length}` : 'month'
    const session = awsBucketWindow(
      quota.session,
      sessionKey,
      sessionKey,
      multi ? `${name} · ${labels.durationText(300)}` : undefined,
      nowMs,
    )
    const monthly = awsBucketWindow(
      quota.monthly,
      monthKey,
      monthKey,
      multi ? `${name} · ${labels.durationText(43200)}` : undefined,
      nowMs,
    )
    if (session !== undefined) windows.push(session)
    if (monthly !== undefined) windows.push(monthly)
  }
  const updatedAt = measuredAt ?? nowMs
  const plan = planOf(windows, undefined, updatedAt)
  return {
    credential: 'oauth',
    planSupported: true,
    ...(plan !== undefined ? { plan } : {}),
    updatedAt,
  }
}

const NAMED_WINDOW_DURATION_FALLBACK = (minutes: number | undefined): string => minutes !== undefined ? `${Math.round(minutes)} min` : ''

const DEFAULT_LABELS: SubscriptionLabels = {
  genericQuota: 'Quota',
  bucketPersonal: 'Personal',
  bucketAddon: 'Add-on',
  bucketOrg: 'Organization',
  bucketSota: 'SOTA',
  creditBucketTemplate: 'Credit allowance {n}',
  durationText: NAMED_WINDOW_DURATION_FALLBACK,
}

export function subscriptionLabelsOrDefault(labels?: SubscriptionLabels): SubscriptionLabels {
  return labels ?? DEFAULT_LABELS
}

export const SUBSCRIPTION_LINE_SPECS: readonly SubscriptionLineSpec[] = [
  {
    providerId: 'codex-chatgpt',
    hubIds: ['chatgpt', 'codex-chatgpt'],
    statusPath: '/api/dsh-chatgpt-subscription/status',
    refresh: { method: 'POST', path: '/api/dsh-chatgpt-subscription/quota/refresh' },
    defaultCredential: 'oauth',
    parse: parseCodex,
  },
  {
    providerId: 'claude-subscription',
    hubIds: ['claude', 'claude-subscription'],
    statusPath: '/claude/api/status',
    refresh: { method: 'POST', path: '/claude/api/quota' },
    defaultCredential: 'oauth',
    parse: parseClaude,
  },
  {
    providerId: 'kimi-code',
    hubIds: ['kimi-code'],
    statusPath: '/kimi-code/api/status',
    refresh: { method: 'POST', path: '/kimi-code/api/quota' },
    defaultCredential: 'oauth',
    parse: (status, _extra, labels, nowMs) => parseKimiCodeSubscriptionStatus(status, labels, nowMs),
  },
  {
    providerId: 'minimax-code',
    hubIds: ['minimax-code'],
    statusPath: '/minimax-code/api/quota',
    refresh: { method: 'POST', path: '/minimax-code/api/quota' },
    defaultCredential: 'oauth',
    parse: parseMinimaxCode,
  },
  {
    providerId: 'command-code',
    hubIds: ['command-code'],
    statusPath: '/command-code/api/status',
    refresh: { method: 'POST', path: '/command-code/api/quota' },
    defaultCredential: 'oauth',
    parse: parseCommandCode,
  },
  {
    providerId: 'glm-coding-plan',
    hubIds: ['glm-coding-plan'],
    statusPath: '/glm-coding-plan/api/status',
    refresh: { method: 'POST', path: '/glm-coding-plan/api/quota' },
    defaultCredential: 'oauth',
    parse: parseGlmCodingPlan,
  },
  {
    providerId: 'step-code',
    hubIds: ['step-code'],
    statusPath: '/step-code/api/status',
    refresh: { method: 'POST', path: '/step-code/api/quota' },
    defaultCredential: 'oauth',
    parse: parseStepCode,
  },
  {
    providerId: 'cline-pass',
    hubIds: ['cline-pass'],
    statusPath: '/cline-pass/api/status',
    refresh: { method: 'POST', path: '/cline-pass/api/usage' },
    warmup: {
      method: 'POST',
      path: '/cline-pass/api/usage',
      needs: (status) => {
        const usage = asRow(status.usage)
        return usage === undefined || rowsOf(usage.accounts).length === 0
      },
    },
    defaultCredential: 'api-key',
    parse: parseClinePass,
  },
  {
    providerId: 'qoder',
    hubIds: ['qoder'],
    statusPath: '/qoder/api/status',
    refresh: { method: 'POST', path: '/qoder/api/quota' },
    defaultCredential: 'oauth',
    parse: parseQoder,
  },
  {
    providerId: 'opendesign',
    hubIds: ['opendesign'],
    statusPath: '/opendesign/api/status',
    refresh: { method: 'POST', path: '/opendesign/api/usage' },
    warmup: {
      method: 'POST',
      path: '/opendesign/api/usage',
      needs: (status) => {
        const usage = asRow(status.usage)
        return usage === undefined || rowsOf(usage.accounts).length === 0
      },
    },
    defaultCredential: 'oauth',
    parse: parseOpenDesign,
  },
  {
    providerId: 'workbuddy-subscription',
    hubIds: ['workbuddy', 'workbuddy-subscription'],
    statusPath: '/workbuddy/api/status',
    refresh: { method: 'POST', path: '/workbuddy/api/quota' },
    defaultCredential: 'oauth',
    parse: parseWorkBuddy,
  },
  {
    providerId: 'relayone',
    hubIds: ['relayone'],
    statusPath: '/relayone/api/status',
    refresh: { method: 'POST', path: '/relayone/api/catalog/refresh' },
    defaultCredential: 'api-key',
    parse: parseRelayOne,
  },
  {
    providerId: 'opencode-go',
    hubIds: ['opencode-go'],
    statusPath: '/opencode-go/api/status',
    refresh: { method: 'POST', path: '/opencode-go/api/quota/refresh' },
    warmup: {
      method: 'POST',
      path: '/opencode-go/api/quota/refresh',
      needs: (status) => !hasOpenCodeGoWindows(status),
    },
    defaultCredential: 'api-key',
    parse: parseOpenCodeGo,
  },
  {
    providerId: 'volcengine-ark',
    hubIds: ['volcengine-ark'],
    statusPath: '/volcengine-ark/api/status',
    quotaPath: '/volcengine-ark/api/quota',
    shouldFetchQuota: (status) => status.accessKeyConfigured === true,
    defaultCredential: 'api-key',
    parse: parseSingleKeyPlanQuota,
  },
  {
    providerId: 'tencent-tokenhub',
    hubIds: ['tencent-tokenhub'],
    statusPath: '/tencent-tokenhub/api/status',
    quotaPath: '/tencent-tokenhub/api/quota',
    shouldFetchQuota: (status) => status.secretKeyConfigured === true,
    defaultCredential: 'api-key',
    parse: parseSingleKeyPlanQuota,
  },
  {
    providerId: 'alibaba-token-plan',
    hubIds: ['alibaba-token-plan'],
    statusPath: '/alibaba-token-plan/api/status',
    quotaPath: '/alibaba-token-plan/api/quota',
    shouldFetchQuota: (status) => status.accessKeyConfigured === true && status.quotaReadable !== false,
    defaultCredential: 'api-key',
    parse: parseSingleKeyPlanQuota,
  },
  {
    providerId: 'copilot',
    hubIds: ['copilot'],
    statusPath: '/copilot/api/status',
    refresh: { method: 'POST', path: '/copilot/api/accounts/refresh' },
    defaultCredential: 'oauth',
    parse: parseCopilot,
  },
  {
    providerId: 'grok',
    hubIds: ['grok'],
    statusPath: '/grok/api/status',
    refresh: { method: 'GET', path: '/grok/api/quota' },
    defaultCredential: 'oauth',
    parse: parseGrok,
  },
  {
    providerId: 'codearts',
    hubIds: ['codearts'],
    statusPath: '/codearts/api/status',
    refresh: { method: 'POST', path: '/codearts/api/quota/refresh' },
    defaultCredential: 'oauth',
    parse: parseCodeArts,
  },
  {
    providerId: 'aws-quick',
    hubIds: ['aws-quick'],
    statusPath: '/aws-quick/api/status',
    refresh: { method: 'POST', path: '/aws-quick/api/refresh' },
    defaultCredential: 'oauth',
    parse: parseAwsQuick,
  },
]
