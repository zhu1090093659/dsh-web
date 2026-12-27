import type { ProviderSnapshotView, UsageOverviewView } from '../core/types.ts'
import {
  SUBSCRIPTION_HUB_OVERVIEW_PATH,
  SUBSCRIPTION_LINE_SPECS,
  parseHubOverview,
  type SubscriptionLabels,
  type SubscriptionLineSpec,
  type SubscriptionParseExtra,
  type SubscriptionReading,
  type HubSummaryEntry,
} from '../core/subscription-hub.ts'
import { t } from './locales.ts'

export const SUBSCRIPTION_HUB_MISS_COOLDOWN_MS = 5 * 60_000
export const SUBSCRIPTION_WARMUP_INTERVAL_MS = 5 * 60_000
export const SUBSCRIPTION_QUOTA_CACHE_MS = 5 * 60_000
export const SUBSCRIPTION_MAX_CONCURRENCY = 4

const HUB_TIMEOUT_MS = 8_000
const LINE_TIMEOUT_MS = 20_000

type Row = Record<string, unknown>

export interface SubscriptionBridgeOptions {
  refresh?: boolean
  fetchFn?: typeof fetch
  now?: () => number
  labels?: SubscriptionLabels
}

let hubUnavailableUntil = 0
const lastWarmupAt = new Map<string, number>()
const warmupInFlight = new Map<string, Promise<void>>()
const quotaCache = new Map<string, { at: number; value: unknown }>()
const quotaInFlight = new Map<string, Promise<unknown>>()

export function resetSubscriptionHubBridgeForTest(): void {
  hubUnavailableUntil = 0
  lastWarmupAt.clear()
  warmupInFlight.clear()
  quotaCache.clear()
  quotaInFlight.clear()
}

function isRecord(value: unknown): value is Row {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function errorTextOf(body: unknown): string | undefined {
  if (!isRecord(body)) return undefined
  if (typeof body.error === 'string' && body.error.trim() !== '') return body.error.trim()
  if (isRecord(body.error) && typeof body.error.message === 'string' && body.error.message.trim() !== '') return body.error.message.trim()
  if (typeof body.message === 'string' && body.message.trim() !== '') return body.message.trim()
  return undefined
}

function unwrapEnvelope(body: unknown): { ok: boolean; value: unknown; error?: string } {
  if (!isRecord(body)) return { ok: false, value: undefined }
  if (typeof body.ok === 'boolean') {
    const error = errorTextOf(body)
    return { ok: body.ok, value: body.value, ...(error !== undefined ? { error } : {}) }
  }
  return { ok: true, value: body }
}

async function fetchJson(fetchFn: typeof fetch, path: string, method: 'GET' | 'POST', timeoutMs: number): Promise<{ ok: boolean; status: number; body: unknown }> {
  const response = await fetchFn(path, {
    method,
    credentials: 'same-origin',
    ...(method === 'POST' ? { headers: { 'content-type': 'application/json' }, body: '{}' } : {}),
    signal: AbortSignal.timeout(timeoutMs),
  })
  const body: unknown = await response.json().catch(() => undefined)
  return { ok: response.ok, status: response.status, body }
}

async function readStatus(fetchFn: typeof fetch, spec: SubscriptionLineSpec): Promise<Row | undefined> {
  try {
    const { ok, body } = await fetchJson(fetchFn, spec.statusPath, 'GET', LINE_TIMEOUT_MS)
    if (!ok) return undefined
    const env = unwrapEnvelope(body)
    if (!env.ok) return undefined
    return isRecord(env.value) ? env.value : undefined
  } catch {
    return undefined
  }
}

function statusFromActionBody(body: unknown): Row | undefined {
  const env = unwrapEnvelope(body)
  if (!env.ok || !isRecord(env.value)) return undefined
  if (isRecord(env.value.status)) return env.value.status
  if ('quota' in env.value || 'usage' in env.value || 'accounts' in env.value) return env.value
  return undefined
}

async function runWarmup(spec: SubscriptionLineSpec, fetchFn: typeof fetch, nowFn: () => number): Promise<void> {
  const warmup = spec.warmup
  if (warmup === undefined) return
  const existing = warmupInFlight.get(spec.providerId)
  if (existing !== undefined) return existing
  const last = lastWarmupAt.get(spec.providerId) ?? 0
  if (nowFn() - last < SUBSCRIPTION_WARMUP_INTERVAL_MS) return
  lastWarmupAt.set(spec.providerId, nowFn())
  const run: Promise<void> = (async () => {
    try {
      await fetchJson(fetchFn, warmup.path, warmup.method, LINE_TIMEOUT_MS)
    } catch {
    }
  })().finally(() => {
    if (warmupInFlight.get(spec.providerId) === run) warmupInFlight.delete(spec.providerId)
  })
  warmupInFlight.set(spec.providerId, run)
  return run
}

async function readControlQuota(spec: SubscriptionLineSpec, fetchFn: typeof fetch, nowFn: () => number, refresh: boolean): Promise<unknown> {
  const existing = quotaInFlight.get(spec.providerId)
  if (existing !== undefined) await existing.catch(() => undefined)
  const cached = quotaCache.get(spec.providerId)
  if (!refresh && cached !== undefined && nowFn() - cached.at < SUBSCRIPTION_QUOTA_CACHE_MS) return cached.value
  const run: Promise<unknown> = (async () => {
    try {
      const { ok, status, body } = await fetchJson(fetchFn, spec.quotaPath!, 'GET', LINE_TIMEOUT_MS)
      if (!ok) throw new Error(`HTTP ${String(status)}`)
      const env = unwrapEnvelope(body)
      if (!env.ok) throw new Error(env.error ?? 'quota read failed')
      const value = env.value === undefined ? null : env.value
      quotaCache.set(spec.providerId, { at: nowFn(), value })
      return value
    } catch (error) {
      if (cached !== undefined) return cached.value
      throw error
    }
  })().finally(() => {
    if (quotaInFlight.get(spec.providerId) === run) quotaInFlight.delete(spec.providerId)
  })
  quotaInFlight.set(spec.providerId, run)
  return run
}

function subscriptionLabels(): SubscriptionLabels {
  return {
    genericQuota: t('usage.quota.title'),
    bucketPersonal: t('usage.subscription.bucket.personal'),
    bucketAddon: t('usage.subscription.bucket.addon'),
    bucketOrg: t('usage.subscription.bucket.org'),
    bucketSota: t('usage.subscription.bucket.sota'),
    creditBucketTemplate: t('usage.subscription.creditBucket'),
    durationText: (minutes) => {
      if (minutes === undefined || !Number.isFinite(minutes) || minutes <= 0) return t('usage.plan.windows.generic')
      if (minutes === 300) return t('usage.plan.windows.5h')
      if (minutes === 10080) return t('usage.plan.windows.week')
      if (minutes >= 40320 && minutes <= 44640) return t('usage.plan.windows.month')
      if (minutes % 1440 === 0) return t('usage.plan.windows.day', { n: Math.round(minutes / 1440) })
      if (minutes % 60 === 0) return t('usage.plan.windows.hour', { n: Math.round(minutes / 60) })
      return t('usage.plan.windows.generic')
    },
  }
}

function matchHubEntry(spec: SubscriptionLineSpec, entries: readonly HubSummaryEntry[]): HubSummaryEntry | undefined {
  return entries.find((entry) => entry.providerId === spec.providerId) ?? entries.find((entry) => spec.hubIds.includes(entry.id))
}

async function readLineReading(
  spec: SubscriptionLineSpec,
  refresh: boolean,
  fetchFn: typeof fetch,
  nowFn: () => number,
  labels: SubscriptionLabels,
): Promise<SubscriptionReading | undefined> {
  let status: Row | undefined
  let extra: SubscriptionParseExtra = {}
  if (refresh && spec.refresh !== undefined) {
    try {
      const outcome = await fetchJson(fetchFn, spec.refresh.path, spec.refresh.method, LINE_TIMEOUT_MS)
      if (spec.providerId === 'grok') {
        const env = unwrapEnvelope(outcome.body)
        if (env.ok && isRecord(env.value)) extra = { grokQuota: env.value }
      }
      status = outcome.ok ? statusFromActionBody(outcome.body) : undefined
    } catch {
      status = undefined
    }
    status = status ?? (await readStatus(fetchFn, spec))
  } else {
    status = await readStatus(fetchFn, spec)
    if (status !== undefined && !refresh && spec.warmup !== undefined && spec.warmup.needs(status)) {
      await runWarmup(spec, fetchFn, nowFn)
      status = (await readStatus(fetchFn, spec)) ?? status
    }
  }
  if (status === undefined) return undefined
  if (spec.quotaPath !== undefined) {
    if (spec.shouldFetchQuota !== undefined && !spec.shouldFetchQuota(status)) return undefined
    const quotaValue = await readControlQuota(spec, fetchFn, nowFn, refresh)
    extra = { ...extra, quota: quotaValue }
  }
  return spec.parse(status, extra, labels, nowFn())
}

function mergedProvider(route: ProviderSnapshotView, reading: SubscriptionReading): ProviderSnapshotView {
  const next: ProviderSnapshotView = {
    ...route,
    credential: reading.credential,
    supported: true,
    planSupported: reading.planSupported,
    updatedAt: reading.updatedAt,
  }
  if (reading.plan !== undefined) next.plan = reading.plan
  else delete next.plan
  if (reading.balance !== undefined) next.balance = reading.balance
  else delete next.balance
  if (reading.balanceSupported !== undefined) next.balanceSupported = reading.balanceSupported
  else delete next.balanceSupported
  if (reading.error !== undefined) next.error = reading.error
  else delete next.error
  return next
}

export async function mergeSubscriptionHubOverview(
  snapshot: UsageOverviewView,
  options: SubscriptionBridgeOptions = {},
): Promise<UsageOverviewView> {
  const fetchFn = options.fetchFn ?? fetch
  const nowFn = options.now ?? Date.now
  const refresh = options.refresh === true
  const present = new Set(snapshot.providers.map((provider) => provider.provider))
  const candidates = SUBSCRIPTION_LINE_SPECS.filter((spec) => present.has(spec.providerId))
  if (candidates.length === 0) return snapshot
  if (!refresh && nowFn() < hubUnavailableUntil) return snapshot

  let hubEntries: HubSummaryEntry[] | undefined
  try {
    const { ok, body } = await fetchJson(fetchFn, SUBSCRIPTION_HUB_OVERVIEW_PATH, 'GET', HUB_TIMEOUT_MS)
    if (ok) hubEntries = parseHubOverview(body)
  } catch {
    hubEntries = undefined
  }
  if (hubEntries === undefined) {
    hubUnavailableUntil = nowFn() + SUBSCRIPTION_HUB_MISS_COOLDOWN_MS
    return snapshot
  }
  hubUnavailableUntil = 0

  const tasks: Array<{ spec: SubscriptionLineSpec; route: ProviderSnapshotView }> = []
  for (const spec of candidates) {
    const entry = matchHubEntry(spec, hubEntries)
    if (entry === undefined || !entry.enabled) continue
    if (!entry.authenticated && entry.accountCount <= 0) continue
    const route = snapshot.providers.find((provider) => provider.provider === spec.providerId)
      ?? snapshot.providers.find((provider) => provider.provider === entry.providerId)
    if (route !== undefined) tasks.push({ spec, route })
  }
  if (tasks.length === 0) return snapshot

  const labels = options.labels ?? subscriptionLabels()
  const updates = new Map<string, SubscriptionReading>()
  let cursor = 0
  const worker = async (): Promise<void> => {
    while (cursor < tasks.length) {
      const task = tasks[cursor++]!
      try {
        const reading = await readLineReading(task.spec, refresh, fetchFn, nowFn, labels)
        if (reading !== undefined) updates.set(task.route.provider, reading)
      } catch {
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(SUBSCRIPTION_MAX_CONCURRENCY, tasks.length) }, () => worker()))
  if (updates.size === 0) return snapshot

  const providers = snapshot.providers
    .map((route) => {
      const reading = updates.get(route.provider)
      return reading !== undefined ? mergedProvider(route, reading) : route
    })
    .sort((a, b) => Number(b.supported) - Number(a.supported) || a.displayName.localeCompare(b.displayName))
  return { ...snapshot, providers }
}
