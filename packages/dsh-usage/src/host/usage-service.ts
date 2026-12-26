

import { mkdir, open, readFile, rename, unlink } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { credentialKey, credentialRef } from '@deepseek-ai/dsh-credentials'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import type { TokenUsage } from '@deepseek-ai/dsh-llm'
import { dshHome } from '../dsh-home.ts'
import { withIdentityEncoding } from './http.ts'
import { adapterFor, balanceAppliesToRoute, isDeepSeekProviderRoute, providerErrorMessage, resolveRouteAdapter } from '../core/adapters.ts'
import type { BalanceParse, PlanParse } from '../core/adapters.ts'
import { foldAliasRoutes } from '../core/provider-routes.ts'
import { deepseekModelSpend } from '../core/pricing.ts'
import { createLedgerDocument, deserializeLedger, foldUsage, ledgerDayKeys, localDateKey, pruneLedger, summarizeDays, totalTokens } from '../core/ledger.ts'
import type { BalanceView, CredentialKind, ObservedSpendView, PlanView, ProviderSnapshotState, ProviderSnapshotView, UsageDayView, UsageLedgerDocument, UsageOverviewView, UsageTokenTotals, UsageWindowView } from '../core/types.ts'
import { addTotals, emptyTotals } from '../core/types.ts'
import { resolveSpendDisplay, type SpendDisplay } from '../core/spend.ts'
import { calendarDateKeys, clampDateKeyRange, isValidWindowRange, MAX_WINDOW_DAYS } from '../core/period.ts'
import { appendSpendSample, deserializeSpendSamples, pruneSpendSamples, sumSpendSince, type DshUsageServiceFace, type SpendSample, type SpendTotals } from '../core/spend-budget.ts'

export type { DshUsageServiceFace } from '../core/spend-budget.ts'


export interface SpendWatch {

  accruedCny: number

  since: number

  lastBalanceCny?: number
}


interface ResolvedCredential {
  kind: CredentialKind

  key?: string

  accountId?: string
}


interface ProviderRoute {
  id: string
  displayName: string

  live: boolean
}


interface DeepSeekAccountWallet {
  readonly currency: 'CNY' | 'USD'
  readonly balance: string
}


interface DeepSeekAccountServiceLike {
  getState(): Promise<{ readonly status: 'signed-out' | 'credential-stored' }>
  getBalance(client: {
    readonly version: string
    readonly locale: string
    readonly timezoneOffsetSeconds: number
  }): Promise<
    | {
        readonly status: 'ready'
        readonly value: readonly DeepSeekAccountWallet[]
        readonly bonusWallets: readonly DeepSeekAccountWallet[]
      }
    | { readonly status: 'failed' }
    | null
  >
}


interface DeepSeekAuthServiceLike {
  authorize(request: {
    readonly consumer: string
    readonly accepts: readonly ('account' | 'api-key')[]
    readonly billing: 'auto' | 'account' | 'api-key'
    readonly route?: string
    readonly destination: { readonly path: string }
  }, signal?: AbortSignal): Promise<{
    readonly kind: 'account' | 'api-key'
    readonly endpoint: string
    readonly headers: Readonly<Record<string, string>>
  } | undefined>
}


function mergeDeepSeekAccountBalance(
  value: readonly DeepSeekAccountWallet[],
  bonusWallets: readonly DeepSeekAccountWallet[],
): { currency: string; totalBalance: string } {
  let cnyTotal = 0
  let hasCny = false
  let usdTotal = 0
  let hasUsd = false
  for (const wallet of [...value, ...bonusWallets]) {
    const amount = Number(wallet.balance)
    if (!Number.isFinite(amount)) continue
    const code = wallet.currency.toUpperCase()
    if (code === 'CNY') {
      cnyTotal += amount
      hasCny = true
    } else if (code === 'USD') {
      usdTotal += amount
      hasUsd = true
    }
  }
  if (hasCny) return { currency: 'CNY', totalBalance: cnyTotal.toFixed(2) }
  if (hasUsd) return { currency: 'USD', totalBalance: usdTotal.toFixed(2) }
  return { currency: 'CNY', totalBalance: '0.00' }
}


export interface UsageServiceOptions {
  pollIntervalSec: number
  retainDays: number

  display?: SpendDisplay
}


const PROBE_TIMEOUT_MS = 10_000


const FLUSH_DEBOUNCE_MS = 3_000


const TREND_DAYS = 30

// describe() resolves every profile schema; share one snapshot per cycle and invalidate it on a settings change.
const DESCRIPTOR_CACHE_TTL_MS = 30_000


function service<T>(ctx: Context, name: string): T | undefined {
  try {
    return (ctx as unknown as { get(name: string): unknown }).get(name) as T | undefined
  } catch {
    return undefined
  }
}

// Per-call temp files and fsync before rename keep overlapping flushes from interleaving or losing durability.
async function writeJsonAtomic(path: string, value: unknown): Promise<void> {
  const temp = `${path}.${process.pid}.${Date.now()}.tmp`
  try {
    const handle = await open(temp, 'w')
    try {
      await handle.writeFile(JSON.stringify(value, null, 1), 'utf8')
      await handle.sync()
    } finally {
      await handle.close()
    }
    await rename(temp, path)
  } catch (error) {
    await unlink(temp).catch(() => {})
    throw error
  }
}

function unwrapVolatiles(value: unknown): unknown {
  if (value === null || value === undefined) return value
  if (typeof value === 'object') {
    if (typeof (value as { get?: unknown }).get === 'function') {
      return unwrapVolatiles((value as { get(): unknown }).get())
    }
    if (Array.isArray(value)) {
      return value.map(unwrapVolatiles)
    }
    const result: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value)) {
      result[k] = unwrapVolatiles(v)
    }
    return result
  }
  return value
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function deepMerge(base: unknown, patch: unknown): unknown {
  if (!isPlainObject(base) || !isPlainObject(patch)) return patch !== undefined ? patch : base
  const result: Record<string, unknown> = { ...base }
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue
    result[key] = isPlainObject(value) && isPlainObject(result[key]) ? deepMerge(result[key], value) : value
  }
  return result
}


function readSettingsNamespace(
  ctx: Context,
  ns: string,
  descriptors: () => Array<{ ns: string; value: unknown }>,
): unknown {
  try {

    const settings = service<{ get?(ns: unknown): unknown }>(ctx, 'settings')
    if (settings !== undefined && typeof settings.get === 'function') {
      const value = settings.get(ns)
      if (value !== undefined) return unwrapVolatiles(value)
    }


    const match = descriptors().find((d) =>
      d.ns === ns
      || (ns === 'llm-pi-ai' && (d.ns === 'llm' || isPlainObject((d.value as { providers?: unknown })?.providers)))
      || (ns === 'llm-deepseek' && (d.ns === 'llm-deepseek' || d.ns === 'llm-deepseek-api-key'))
    )
    if (match !== undefined && match.value !== undefined) {
      return unwrapVolatiles(match.value)
    }


    const loader = (ctx as unknown as {
      root?: { loader?: { entries(): Iterable<{ options: { id: string; name?: string }; fiber?: { config?: unknown } }> } }
      loader?: { entries(): Iterable<{ options: { id: string; name?: string }; fiber?: { config?: unknown } }> }
    }).root?.loader
      ?? (ctx as unknown as {
        loader?: { entries(): Iterable<{ options: { id: string; name?: string }; fiber?: { config?: unknown } }> }
      }).loader
    if (loader !== undefined && typeof loader.entries === 'function') {
      for (const entry of loader.entries()) {
        const id = entry.options?.id
        const name = entry.options?.name
        if (
          id === ns
          || name === `@deepseek-ai/dsh-${ns}`
          || name?.endsWith(`/${ns}`)
          || (ns === 'llm-pi-ai' && (id === 'llm' || name === '@deepseek-ai/dsh-llm-pi-ai'))
          || (ns === 'llm-deepseek' && (id === 'llm-deepseek-api-key' || name === '@deepseek-ai/dsh-llm-deepseek-api-key'))
        ) {
          if (entry.fiber?.config !== undefined) {
            return unwrapVolatiles(entry.fiber.config)
          }
        }
      }
    }


    const editor = service<{
      configuration?(): Array<{
        entry: { options: { id: string; name?: string }; fiber?: { config?: unknown } }
        inherited: Record<string, unknown>
        override: Record<string, unknown>
      }>
    }>(ctx, 'configEditor')
    if (editor !== undefined && typeof editor.configuration === 'function') {
      const rows = editor.configuration()
      const match = rows.find((r) => {
        const id = r.entry.options.id
        const name = r.entry.options.name
        return (
          id === ns
          || name === `@deepseek-ai/dsh-${ns}`
          || name?.endsWith(`/${ns}`)
          || (ns === 'llm-pi-ai' && (id === 'llm' || name === '@deepseek-ai/dsh-llm-pi-ai'))
          || (ns === 'llm-deepseek' && (id === 'llm-deepseek-api-key' || name === '@deepseek-ai/dsh-llm-deepseek-api-key'))
        )
      })
      if (match !== undefined) {
        if (match.entry.fiber?.config !== undefined) {
          return unwrapVolatiles(match.entry.fiber.config)
        }
        return unwrapVolatiles(deepMerge(match.inherited, match.override))
      }
    }
  } catch {
    return undefined
  }
  return undefined
}

export class UsageService {
  private readonly ctx: Context
  private options: UsageServiceOptions
  private readonly persistDir: string
  private readonly ledgerPath: string
  private readonly snapshotsPath: string
  private readonly spendEventsPath: string

  private ledger: UsageLedgerDocument = createLedgerDocument()
  private readonly snapshots = new Map<string, ProviderSnapshotState>()

  private spendWatch: SpendWatch | undefined

  private spendSamples: SpendSample[] = []
  private readonly spendListeners = new Set<(sample: SpendSample) => void>()

  private readonly sessionRoutes = new WeakMap<Session, { provider: string; model: string }>()

  private current: { provider?: string; model?: string; source: 'live' | 'default' } = { source: 'default' }

  private sessionListenerDisposer: (() => void) | undefined
  private pollTimer: ReturnType<typeof setTimeout> | undefined
  private flushTimer: ReturnType<typeof setTimeout> | undefined
  private pollInFlight = false

  private pollPromise: Promise<void> | undefined

  private flushChain: Promise<void> = Promise.resolve()

  private loaded = false
  private disposed = false

  isDisposed(): boolean {
    return this.disposed
  }

  private lastPrune: { dayKey: string; retainDays: number } | undefined

  private descriptorSnapshot: { at: number; rows: Array<{ ns: string; value: unknown }> } | undefined

  private settingsDisposer: (() => void) | undefined

  constructor(ctx: Context, options: UsageServiceOptions) {
    this.ctx = ctx
    this.options = options
    this.persistDir = join(dshHome(), 'dsh-usage')
    this.ledgerPath = join(this.persistDir, 'usage-ledger.json')
    this.snapshotsPath = join(this.persistDir, 'provider-snapshots.json')
    this.spendEventsPath = join(this.persistDir, 'spend-events.json')
  }


  start(): void {
    this.sessionListenerDisposer = this.ctx.on('session/event', (session, event) => this.onSessionEvent(session, event))

    this.settingsDisposer = this.ctx.on('settings/document-updated', () => {
      this.descriptorSnapshot = undefined
    })
    void this.loadPersisted()
    this.rearmPoll(2_000)
  }


  stop(): Promise<void> {
    this.disposed = true
    if (this.pollTimer !== undefined) clearTimeout(this.pollTimer)
    if (this.flushTimer !== undefined) clearTimeout(this.flushTimer)
    this.sessionListenerDisposer?.()
    this.settingsDisposer?.()
    return this.flushLedger()
  }


  applyOptions(options: UsageServiceOptions): void {
    this.options = options
    this.pruneIfNeeded()
  }


  async refresh(): Promise<void> {
    await this.pollNow()
  }


  overview(range?: { from: string; to: string }): UsageOverviewView {
    const todayKey = localDateKey(Date.now())
    const routes = this.listProviderRoutes()
    const deepseekAccount = this.deepseekAccountService()
    const providers: ProviderSnapshotView[] = []
    for (const route of routes) {
      const baseUrl = this.routeBaseUrl(route.id)
      const adapter = resolveRouteAdapter(route.id, baseUrl)
      const accountManaged = route.id === 'deepseek-account' && deepseekAccount !== undefined
      const snapshot = this.snapshots.get(route.id)
      const error = snapshot?.balanceError ?? snapshot?.planError
      providers.push({
        provider: route.id,
        displayName: route.displayName || adapter?.displayName || (accountManaged ? 'DeepSeek Account' : route.id),
        credential: snapshot?.credential ?? 'none',
        supported: accountManaged || (adapter !== undefined && (adapter.balance !== undefined || adapter.plan !== undefined)),

        ...(accountManaged || (adapter?.balance !== undefined && balanceAppliesToRoute(adapter, baseUrl))
          ? { balanceSupported: true }
          : {}),
        ...(!accountManaged && adapter?.balance !== undefined && !balanceAppliesToRoute(adapter, baseUrl)
          ? { balanceSupported: false }
          : {}),
        ...(adapter?.plan !== undefined ? { planSupported: true } : {}),
        ...(snapshot?.balance !== undefined ? { balance: snapshot.balance } : {}),
        ...(snapshot?.plan !== undefined ? { plan: snapshot.plan } : {}),
        ...(error !== undefined ? { error } : {}),
        ...(snapshot?.updatedAt !== undefined ? { updatedAt: snapshot.updatedAt } : {}),
      })
    }
    providers.sort((a, b) => Number(b.supported) - Number(a.supported) || a.displayName.localeCompare(b.displayName))
    const allKeys = ledgerDayKeys(this.ledger)
    const days = allKeys.slice(-TREND_DAYS)
    const rangeSummary = summarizeDays(days.map((key) => this.ledger.days[key] ?? {}))
    const all = summarizeDays(allKeys.map((key) => this.ledger.days[key] ?? {}))
    let windowView: UsageWindowView | undefined
    if (range !== undefined && isValidWindowRange(range.from, range.to)) {
      const clamped = clampDateKeyRange(range.from, range.to, todayKey, MAX_WINDOW_DAYS)
      const dates = calendarDateKeys(clamped.from, clamped.to, MAX_WINDOW_DAYS)
      const dayMaps = dates.map((date) => this.ledger.days[date] ?? {})
      const summary = summarizeDays(dayMaps)
      windowView = {
        from: clamped.from,
        to: clamped.to,
        totals: summary.totals,
        providers: summary.providers,
        daily: dates.map((date, index) => ({ date, totals: summarizeDays([dayMaps[index] ?? {}]).totals })),
      }
    }
    return {
      updatedAt: Date.now(),

      display: resolveSpendDisplay(this.options.display),
      providers,
      current: this.currentView(),
      usage: {
        today: this.daySummary(todayKey),
        days: days.map((date) => {
          const summary = this.daySummary(date)
          return { date, totals: summary.totals }
        }),
        range: {
          from: days[0] ?? todayKey,
          to: days[days.length - 1] ?? todayKey,
          totals: rangeSummary.totals,
          providers: rangeSummary.providers,
        },

        availableDays: allKeys,
        all: {
          from: allKeys[0] ?? todayKey,
          to: allKeys[allKeys.length - 1] ?? todayKey,
          totals: all.totals,
          providers: all.providers,
        },
        ...(this.spendWatch !== undefined && this.spendWatch.accruedCny > 0
          ? { observedSpend: { cny: this.spendWatch.accruedCny, since: this.spendWatch.since } satisfies ObservedSpendView }
          : {}),
        ...(windowView !== undefined ? { window: windowView } : {}),
      },
    }
  }


  private currentView(): UsageOverviewView['current'] {
    const provider = this.current.provider
    if (provider === undefined) return { ...this.current }
    let snapshot = this.snapshots.get(provider)
    if (snapshot === undefined) {
      const family = adapterFor(provider)
      if (family !== undefined) {
        for (const [id, candidate] of this.snapshots) {
          if (adapterFor(id) === family) {
            snapshot = candidate
            break
          }
        }
      }
    }
    const displayName = snapshot?.displayName ?? this.routeDisplayName(provider)
    const today = this.familyUsageToday(provider)
    return {
      ...this.current,
      displayName,
      ...(today.calls > 0 && totalTokens(today) > 0 ? { today } : {}),
    }
  }


  day(dateKey: string): UsageDayView {
    return this.daySummary(dateKey)
  }

  spendSince(sinceMs: number): SpendTotals {
    return sumSpendSince(this.spendSamples, sinceMs)
  }

  onSpend(listener: (sample: SpendSample) => void): () => void {
    this.spendListeners.add(listener)
    return () => {
      this.spendListeners.delete(listener)
    }
  }


  private daySummary(dateKey: string): UsageDayView {
    const day = this.ledger.days[dateKey] ?? {}
    const { totals, providers } = summarizeDays([day])
    return { date: dateKey, totals, providers }
  }


  private familyUsageToday(provider: string): UsageTokenTotals {
    const family = adapterFor(provider)
    let merged = emptyTotals()
    for (const row of this.daySummary(localDateKey(Date.now())).providers) {
      const same = family === undefined ? row.provider === provider : adapterFor(row.provider) === family
      if (same) merged = addTotals(merged, row.totals)
    }
    return merged
  }


  private accrueDeepSeekSpend(): void {
    let balanceCny: number | undefined
    for (const [id, snapshot] of this.snapshots) {
      if (!isDeepSeekProviderRoute(id)) continue
      const balance = snapshot.balance
      if (balance === undefined || balance.currency.toUpperCase() !== 'CNY') continue
      const value = Number(balance.totalBalance)
      if (!Number.isFinite(value)) continue
      balanceCny = balanceCny === undefined ? value : Math.max(balanceCny, value)
    }
    if (balanceCny === undefined) return
    const watch = this.spendWatch ?? { accruedCny: 0, since: Date.now() }
    if (watch.lastBalanceCny !== undefined && balanceCny < watch.lastBalanceCny) {
      watch.accruedCny += watch.lastBalanceCny - balanceCny
    }
    watch.lastBalanceCny = balanceCny
    this.spendWatch = watch
  }


  private routeDisplayName(provider: string): string {
    const route = this.listProviderRoutes().find((entry) => entry.id === provider)
    return route?.displayName || resolveRouteAdapter(provider, this.routeBaseUrl(provider))?.displayName || provider
  }



  private onSessionEvent(session: Session, event: SessionEvent): void {
    try {
      if (event.type === 'request/header') {
        const config = (event.data as { header?: { config?: { provider?: string; model?: string } } }).header?.config
        if (config?.provider !== undefined) {
          this.sessionRoutes.set(session, { provider: config.provider, model: config.model ?? '' })
          this.current = { provider: config.provider, model: config.model, source: 'live' }
        }
      } else if (event.type === 'request/context') {
        const data = event.data as { provider?: string; model?: string }
        if (data.provider !== undefined) {
          this.sessionRoutes.set(session, { provider: data.provider, model: data.model ?? '' })
          this.current = { provider: data.provider, model: data.model, source: 'live' }
        }
      } else if (event.type === 'assistant/message') {
        const usage = (event.data as { usage?: TokenUsage }).usage
        if (usage === undefined) return
        const route = this.sessionRoutes.get(session)
        if (route === undefined || route.provider === '') return
        const nowMs = Date.now()
        const model = route.model || 'unknown'
        const totals = this.totalsFrom(usage, route.provider, model, nowMs)
        foldUsage(this.ledger, nowMs, route.provider, model, totals)
        const sample: SpendSample = { at: nowMs, costCny: totals.cost, tokens: totalTokens(totals), calls: totals.calls }
        this.spendSamples = appendSpendSample(this.spendSamples, sample, nowMs)
        this.scheduleFlush()
        for (const listener of [...this.spendListeners]) {
          try {
            listener(sample)
          } catch {

          }
        }
      }
    } catch {
      // A malformed event must not break the session loop.
    }
  }


  private totalsFrom(usage: TokenUsage, provider: string, model: string, atMs: number): UsageTokenTotals {
    const totals = emptyTotals()
    totals.inputTokens = usage.inputTokens
    totals.outputTokens = usage.outputTokens
    totals.cacheReadTokens = usage.cacheReadTokens ?? 0
    totals.cacheWriteTokens = usage.cacheWriteTokens ?? 0
    totals.reasoningTokens = usage.reasoningTokens ?? 0
    totals.calls = 1
    if (isDeepSeekProviderRoute(provider)) totals.cost = deepseekModelSpend(model, totals, atMs)
    return totals
  }



  private async loadPersisted(): Promise<void> {
    try {
      const [rawLedger, rawSnapshots] = await Promise.all([
        readFile(this.ledgerPath, 'utf8').catch(() => undefined),
        readFile(this.snapshotsPath, 'utf8').catch(() => undefined),
      ])
      if (rawLedger !== undefined) {
        const loaded = deserializeLedger(JSON.parse(rawLedger))

        for (const [dayKey, providers] of Object.entries(loaded.days)) {
          const atMs = new Date(dayKey + 'T12:00:00').getTime()
          for (const [provider, models] of Object.entries(providers)) {
            for (const [model, totals] of Object.entries(models)) {
              foldUsage(this.ledger, atMs, provider, model, totals)
            }
          }
        }
        pruneLedger(this.ledger, localDateKey(Date.now()), this.options.retainDays)
        this.lastPrune = { dayKey: localDateKey(Date.now()), retainDays: this.options.retainDays }
      }
      if (rawSnapshots !== undefined) {
        const parsed = JSON.parse(rawSnapshots) as { providers?: Record<string, ProviderSnapshotState>; spendWatch?: SpendWatch }
        if (typeof parsed === 'object' && parsed !== null && typeof parsed.providers === 'object' && parsed.providers !== null) {
          for (const [provider, snapshot] of Object.entries(parsed.providers)) {
            if (typeof snapshot === 'object' && snapshot !== null && typeof snapshot.provider === 'string') {
              this.snapshots.set(provider, snapshot)
            }
          }
        }

        const watch = parsed.spendWatch
        if (typeof watch === 'object' && watch !== null && typeof watch.accruedCny === 'number' && Number.isFinite(watch.accruedCny) && watch.accruedCny >= 0
          && typeof watch.since === 'number' && Number.isFinite(watch.since) && watch.since > 0) {
          this.spendWatch = {
            accruedCny: watch.accruedCny,
            since: watch.since,
            ...(typeof watch.lastBalanceCny === 'number' && Number.isFinite(watch.lastBalanceCny) ? { lastBalanceCny: watch.lastBalanceCny } : {}),
          }
        }
      }
    } catch {

    }
    try {
      const rawSpend = await readFile(this.spendEventsPath, 'utf8').catch(() => undefined)
      const loadedSpend = rawSpend === undefined ? [] : deserializeSpendSamples(JSON.parse(rawSpend))
      this.spendSamples = pruneSpendSamples([...loadedSpend, ...this.spendSamples], Date.now())
    } catch {
      this.spendSamples = pruneSpendSamples(this.spendSamples, Date.now())
    } finally {

      this.loaded = true
    }
  }

  private scheduleFlush(): void {
    if (this.flushTimer !== undefined || this.disposed) return
    this.flushTimer = setTimeout(() => {
      this.flushTimer = undefined
      void this.flushLedger()
    }, FLUSH_DEBOUNCE_MS)
  }

  // Debounce and stop-time flushes serialize so two writes never target one path concurrently.
  private flushLedger(): Promise<void> {
    const next = this.flushChain.then(() => this.writeLedgerOnce())
    this.flushChain = next.catch(() => {})
    return next
  }

  private async writeLedgerOnce(): Promise<void> {
    // Do not flush before load; the load merges into live state so folds during the read survive.
    if (!this.loaded) return
    try {
      await mkdir(dirname(this.ledgerPath), { recursive: true })
      await writeJsonAtomic(this.ledgerPath, this.ledger)
    } catch {

    }
    try {
      await writeJsonAtomic(this.spendEventsPath, { version: 1, samples: this.spendSamples })
    } catch {

    }
  }


  private pruneIfNeeded(): void {
    const todayKey = localDateKey(Date.now())
    if (this.lastPrune?.dayKey === todayKey && this.lastPrune.retainDays === this.options.retainDays) return
    const pruned = pruneLedger(this.ledger, todayKey, this.options.retainDays)
    this.lastPrune = { dayKey: todayKey, retainDays: this.options.retainDays }
    if (pruned > 0) this.scheduleFlush()
  }

  private async persistSnapshots(): Promise<void> {
    if (!this.loaded) return
    try {
      await mkdir(dirname(this.snapshotsPath), { recursive: true })
      await writeJsonAtomic(this.snapshotsPath, {
        version: 1,
        providers: Object.fromEntries(this.snapshots),
        ...(this.spendWatch !== undefined ? { spendWatch: this.spendWatch } : {}),
      })
    } catch {

    }
  }



  private rearmPoll(delayMs: number): void {
    if (this.disposed) return
    if (this.pollTimer !== undefined) clearTimeout(this.pollTimer)
    this.pollTimer = setTimeout(() => {
      this.pollTimer = undefined
      void this.pollNow().finally(() => this.rearmPoll(Math.max(30, this.options.pollIntervalSec) * 1000))
    }, delayMs)
  }


  pollNow(): Promise<void> {
    if (this.pollInFlight) return this.pollPromise ?? Promise.resolve()
    if (this.disposed) return Promise.resolve()
    this.pollInFlight = true
    const cycle = (async () => {
      try {
        this.pruneIfNeeded()
        const routes = this.listProviderRoutes()
        const seen = new Set<string>()
        const deepseekAccount = this.deepseekAccountService()
        const probeTasks: Promise<void>[] = []
        for (const route of routes) {
          seen.add(route.id)
          if (route.id === 'deepseek-account' && deepseekAccount !== undefined) {
            probeTasks.push(this.probeDeepSeekAccount(route, deepseekAccount))
            continue
          }
          const adapter = resolveRouteAdapter(route.id, this.routeBaseUrl(route.id))
          if (adapter === undefined || (adapter.balance === undefined && adapter.plan === undefined)) continue
          probeTasks.push(this.probeRoute(route, adapter))
        }
        await Promise.allSettled(probeTasks)
        if (this.disposed) return
        for (const id of [...this.snapshots.keys()]) {
          if (!seen.has(id)) this.snapshots.delete(id)
        }
        if (this.disposed) return
        this.accrueDeepSeekSpend()
        await this.persistSnapshots()
      } finally {
        this.pollInFlight = false
        this.pollPromise = undefined
      }
    })()
    this.pollPromise = cycle
    return cycle
  }


  private listProviderRoutes(): ProviderRoute[] {
    const routes = new Map<string, ProviderRoute>()
    const runtime = service<{ listProviders(): Array<{ id: string; name: string }>; listConfigurableProviders(): Array<{ provider: string; displayName: string }> }>(this.ctx, 'llm')
    if (runtime !== undefined) {
      try {
        for (const provider of runtime.listProviders()) {
          if (provider.id !== '') routes.set(provider.id, { id: provider.id, displayName: provider.name, live: true })
        }
        for (const provider of runtime.listConfigurableProviders()) {
          if (!routes.has(provider.provider)) routes.set(provider.provider, { id: provider.provider, displayName: provider.displayName, live: false })
        }
      } catch {

      }
    }
    return foldAliasRoutes([...routes.values()])
  }

  private async probeRoute(route: ProviderRoute, adapter: NonNullable<ReturnType<typeof adapterFor>>): Promise<void> {
    const previous = this.snapshots.get(route.id)
    // Prefer ctx.deepseekAuth, then fall back to credential-store/env resolution for older hosts and custom profiles.
    const deepseekAuthSpec = await this.resolveDeepSeekAuthBalanceSpec(route.id, adapter)
    const credential = deepseekAuthSpec !== undefined
      ? { kind: 'api-key' as const, key: 'deepseek-auth-managed' }
      : await this.resolveCredential(route.id)
    // A balance endpoint belongs to one origin: a reseller route reports unsupported instead of the official account's money (#1688).
    const balanceApplies = deepseekAuthSpec !== undefined
      ? true
      : balanceAppliesToRoute(adapter, this.routeBaseUrl(route.id))
    if (credential.key === undefined) {

      this.snapshots.set(route.id, {
        provider: route.id,
        displayName: route.displayName || adapter.displayName,
        credential: credential.kind,
        supported: true,
        updatedAt: Date.now(),
      })
      return
    }
    const snapshot: ProviderSnapshotState = {
      provider: route.id,
      displayName: route.displayName || adapter.displayName,
      credential: credential.kind,
      supported: true,
      ...(adapter.balance !== undefined && !balanceApplies ? { balanceSupported: false } : {}),
      updatedAt: Date.now(),
    }
    const runProbe = async (kind: 'balance' | 'plan'): Promise<BalanceView | PlanView | undefined> => {
      const half = adapter[kind]
      if (half === undefined) return undefined
      if (kind === 'balance' && !balanceApplies) return undefined
      try {
        const spec = kind === 'balance' && deepseekAuthSpec !== undefined
          ? deepseekAuthSpec
          : half.build({ apiKey: credential.key as string, ...(credential.accountId !== undefined ? { accountId: credential.accountId } : {}) })
        const response = await fetch(spec.url, withIdentityEncoding({
          headers: spec.headers,
          signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
        }))
        const body: unknown = await response.json().catch(() => undefined)
        if (!response.ok) throw new Error(providerErrorMessage(response.status, body))
        const parsed = half.parse(response.status, body)
        if (parsed === undefined) throw new Error('unrecognized response shape')
        const updatedAt = Date.now()
        if (kind === 'balance') {
          const fact = parsed as BalanceParse
          return { currency: fact.currency, totalBalance: fact.totalBalance, updatedAt }
        }
        const plan = parsed as PlanParse
        return { planName: plan.planName, windows: plan.windows, updatedAt }
      } catch (error) {

        const message = error instanceof Error ? error.message.slice(0, 200) : String(error)
        if (kind === 'balance') snapshot.balanceError = message
        else snapshot.planError = message
        return undefined
      }
    }
    const [balance, plan] = await Promise.all([runProbe('balance'), runProbe('plan')])
    if (this.disposed) return
    if (balance !== undefined) snapshot.balance = balance as BalanceView
    else if (previous?.balance !== undefined) snapshot.balance = previous.balance
    if (plan !== undefined) snapshot.plan = plan as PlanView
    else if (previous?.plan !== undefined) snapshot.plan = previous.plan
    this.snapshots.set(route.id, snapshot)
  }


  private async resolveCredential(provider: string): Promise<ResolvedCredential> {
    const credentials = service<{
      readRecord(key: unknown): Promise<{ kind: string; key?: string; env?: Record<string, string>; payload?: unknown } | undefined>
      resolve(ref: unknown): Promise<{ value: string } | undefined>
    }>(this.ctx, 'credentials')
    if (credentials === undefined) return { kind: 'none' }
    try {
      const record = await credentials.readRecord(credentialKey('llm-pi-ai', provider))
      if (record?.kind === 'api-key' && typeof record.key === 'string' && record.key !== '') {
        return { kind: 'api-key', key: record.key }
      }
      if (record?.kind === 'grant' && typeof record.payload === 'object' && record.payload !== null) {

        const payload = record.payload as Record<string, unknown>
        const access = typeof payload.access === 'string' && payload.access !== '' ? payload.access : undefined
        const accountId = typeof payload.chatgpt_account_id === 'string' && payload.chatgpt_account_id !== '' ? payload.chatgpt_account_id : undefined
        if (access !== undefined) return { kind: 'oauth', key: access, ...(accountId !== undefined ? { accountId } : {}) }
        return { kind: 'oauth' }
      }
    } catch {

    }
    try {
      const profile = this.piAiProfile(provider)
      const envName = profile?.apiKeyEnv ?? (isDeepSeekProviderRoute(provider) ? this.deepseekApiKeyEnv() : undefined)
      if (typeof envName === 'string' && envName !== '') {
        const resolved = await credentials.resolve(credentialRef(envName))
        if (resolved?.value !== undefined && resolved.value !== '') return { kind: 'env', key: resolved.value }
      }
    } catch {

    }
    return { kind: 'none' }
  }


  private readNamespace(ns: string): unknown {
    return readSettingsNamespace(this.ctx, ns, () => this.settingsDescriptors())
  }


  private settingsDescriptors(): Array<{ ns: string; value: unknown }> {
    const now = Date.now()
    const cached = this.descriptorSnapshot
    if (cached !== undefined && now - cached.at < DESCRIPTOR_CACHE_TTL_MS) return cached.rows
    const settings = service<{ describe?(options?: unknown): unknown }>(this.ctx, 'settings')
    if (settings === undefined || typeof settings.describe !== 'function') return []
    let rows: Array<{ ns: string; value: unknown }>
    try {
      const described = settings.describe({ redactSecrets: false })
      rows = Array.isArray(described) ? (described as Array<{ ns: string; value: unknown }>) : []
    } catch {
      this.descriptorSnapshot = undefined
      return []
    }
    if (rows.length === 0) return rows
    this.descriptorSnapshot = { at: now, rows }
    return rows
  }


  private piAiProfile(provider: string): { apiKeyEnv?: string; baseURL?: string } | undefined {
    const section = this.readNamespace('llm-pi-ai') as { providers?: Record<string, { apiKeyEnv?: string; baseURL?: string }> } | undefined
    return section?.providers?.[provider]
  }


  private deepseekApiKeyEnv(): string {
    const section = this.readNamespace('llm-deepseek') as { apiKeyEnv?: string } | undefined
    return section?.apiKeyEnv ?? 'DEEPSEEK_API_KEY'
  }


  private deepseekBaseUrl(): string | undefined {
    const section = this.readNamespace('llm-deepseek') as { baseURL?: string } | undefined
    return section?.baseURL
  }


  private routeBaseUrl(provider: string): string | undefined {
    return this.piAiProfile(provider)?.baseURL ?? (isDeepSeekProviderRoute(provider) ? this.deepseekBaseUrl() : undefined)
  }


  private deepseekAuthService(): DeepSeekAuthServiceLike | undefined {
    const candidate = service<DeepSeekAuthServiceLike>(this.ctx, 'deepseekAuth')
    return candidate !== undefined && typeof candidate.authorize === 'function' ? candidate : undefined
  }


  private async resolveDeepSeekAuthBalanceSpec(
    provider: string,
    adapter: NonNullable<ReturnType<typeof adapterFor>>,
  ): Promise<{ url: string; headers: Record<string, string> } | undefined> {
    if (!isDeepSeekProviderRoute(provider) || adapter.balance === undefined) return undefined

    if (!balanceAppliesToRoute(adapter, this.routeBaseUrl(provider))) return undefined
    const authService = this.deepseekAuthService()
    if (authService === undefined) return undefined
    try {
      const authorization = await authService.authorize({
        consumer: 'dsh-usage',
        accepts: ['api-key'],
        billing: 'api-key',
        route: provider,
        destination: { path: '/user/balance' },
      }, AbortSignal.timeout(PROBE_TIMEOUT_MS))
      if (authorization === undefined || authorization.kind !== 'api-key') return undefined
      if (!balanceAppliesToRoute(adapter, authorization.endpoint)) return undefined
      return {
        url: authorization.endpoint,
        headers: { ...authorization.headers, accept: 'application/json' },
      }
    } catch {
      return undefined
    }
  }


  private deepseekAccountService(): DeepSeekAccountServiceLike | undefined {
    return service<DeepSeekAccountServiceLike>(this.ctx, 'deepseekAccount')
  }

  // Read the App-managed account through the host service; never fall back to API-key endpoints or DEEPSEEK_API_KEY.
  private async probeDeepSeekAccount(route: ProviderRoute, accountService: DeepSeekAccountServiceLike): Promise<void> {
    const previous = this.snapshots.get(route.id)
    const displayName = route.displayName || 'DeepSeek Account'
    let credential: CredentialKind = previous?.credential ?? 'none'
    try {
      const state = await accountService.getState()
      if (state.status !== 'credential-stored') {
        this.snapshots.set(route.id, {
          provider: route.id,
          displayName,
          credential: 'none',
          supported: true,
          updatedAt: Date.now(),
        })
        return
      }
      credential = 'oauth'
      const offsetMin = new Date().getTimezoneOffset()
      const client = {
        version: '0.2.3',
        locale: 'zh-CN',
        timezoneOffsetSeconds: offsetMin === 0 ? 0 : -offsetMin * 60,
      }
      const outcome = await accountService.getBalance(client)
      if (outcome === null) {
        this.snapshots.set(route.id, {
          provider: route.id,
          displayName,
          credential: 'none',
          supported: true,
          updatedAt: Date.now(),
        })
        return
      }
      if (outcome.status === 'failed') {
        this.snapshots.set(route.id, {
          provider: route.id,
          displayName,
          credential: 'oauth',
          supported: true,
          ...(previous?.balance !== undefined ? { balance: previous.balance } : {}),
          balanceError: 'account balance query failed',
          updatedAt: Date.now(),
        })
        return
      }
      const now = Date.now()
      const merged = mergeDeepSeekAccountBalance(outcome.value, outcome.bonusWallets)
      this.snapshots.set(route.id, {
        provider: route.id,
        displayName,
        credential: 'oauth',
        supported: true,
        balance: { ...merged, updatedAt: now },
        updatedAt: now,
      })
    } catch (error) {
      const message = error instanceof Error ? error.message.slice(0, 200) : String(error)
      this.snapshots.set(route.id, {
        provider: route.id,
        displayName,
        credential,
        supported: true,
        ...(previous?.balance !== undefined ? { balance: previous.balance } : {}),
        balanceError: message || 'account balance query failed',
        updatedAt: Date.now(),
      })
    }
  }

}


export class UsageSpendBridge implements DshUsageServiceFace {
  private current: UsageService | undefined
  private detachCurrent: (() => void) | undefined
  private readonly listeners = new Set<(sample: SpendSample) => void>()

  attach(service: UsageService | undefined): void {
    this.detachCurrent?.()
    this.detachCurrent = undefined
    this.current = service
    if (service !== undefined) {
      this.detachCurrent = service.onSpend((sample) => {
        for (const listener of [...this.listeners]) {
          try {
            listener(sample)
          } catch {

          }
        }
      })
    }
  }

  spendSince(sinceMs: number): SpendTotals | undefined {
    return this.current === undefined || this.current.isDisposed() ? undefined : this.current.spendSince(sinceMs)
  }

  onSpend(listener: (sample: SpendSample) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  dispose(): void {
    this.attach(undefined)
    this.listeners.clear()
  }
}

