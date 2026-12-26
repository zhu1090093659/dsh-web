

import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type { ConfigForm } from '@deepseek-ai/dsh-client-ui-settings/client'

import type {} from '@deepseek-ai/dsh-client-locale/client'

import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import type {} from '@deepseek-ai/dsh-client-ui-slots/client'

import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import { createUsageStore, type UsageStoreInstance } from './usage-store.ts'
import { UsageSectionCard, type UsageSectionFace, type UsageSettings } from './UsageSectionCard.tsx'
import { mountUsageFootCard } from './foot-card-mount.tsx'
import { NS, en, zh } from './locales.ts'
import { installUsageSection, openIntegratedUsageSettings } from './section-integration.ts'
import { createServedEntryForm } from './settings-entry-form.ts'
import { UsageSettingsCardController } from './usage-settings-card.ts'
import { addTotals, emptyTotals, type UsageDayResponse, type UsageDayView, type UsageOverviewView, type UsageProviderSummary, type UsageTokenTotals, type UsageWindowView } from '../core/types.ts'
import { calendarDateKeys, clampDateKeyRange, MAX_WINDOW_DAYS } from '../core/period.ts'
import { singleFlight } from './visible-polling.ts'
import { mergeKimiCodeSubscription, type KimiCodeStatusResponse } from './kimi-code.ts'


interface UsageHttpApi {
  overview(): Promise<UsageOverviewView>

  day(date: string): Promise<UsageDayView>
  refresh(): Promise<UsageOverviewView>
}


const USAGE_FETCH_TIMEOUT_MS = 20_000

async function usageFetch<T>(path: string, method: 'GET' | 'POST', signal?: AbortSignal): Promise<T> {
  const timeout = AbortSignal.timeout(USAGE_FETCH_TIMEOUT_MS)
  const response = await fetch(path, {
    ...(method === 'POST' ? { method: 'POST' } : {}),
    signal: signal === undefined ? timeout : AbortSignal.any([timeout, signal])
  })
  if (!response.ok) throw new Error('usage ' + path + ' failed: ' + response.status)
  return (await response.json()) as T
}

const withKimiCodeSubscription = async (snapshot: UsageOverviewView): Promise<UsageOverviewView> =>
  await mergeKimiCodeSubscription(snapshot, () => usageFetch<KimiCodeStatusResponse>('/kimi-code/api/status', 'GET'))

const requestOverview = singleFlight(async () => await withKimiCodeSubscription(await usageFetch<UsageOverviewView>('api/dsh-usage/overview', 'GET')))

const usageApi: UsageHttpApi = {

  overview: requestOverview,
  day: async (date: string) => (await usageFetch<UsageDayResponse>('api/dsh-usage/day?date=' + encodeURIComponent(date), 'GET')).day,
  refresh: async () => await withKimiCodeSubscription(await usageFetch<UsageOverviewView>('api/dsh-usage/refresh', 'POST')),
}

async function fallbackWindow(
  snapshot: UsageOverviewView,
  range: { from: string; to: string },
  loadDay: (date: string) => Promise<UsageDayView>,
): Promise<UsageWindowView> {
  const todayKey = snapshot.usage.today.date
  const clamped = clampDateKeyRange(range.from, range.to, todayKey, MAX_WINDOW_DAYS)
  const dates = calendarDateKeys(clamped.from, clamped.to, MAX_WINDOW_DAYS)
  const totalsByDate = new Map<string, UsageTokenTotals>()
  for (const day of snapshot.usage.days) totalsByDate.set(day.date, day.totals)
  totalsByDate.set(todayKey, snapshot.usage.today.totals)
  const daily = dates.map((date) => ({ date, totals: addTotals(emptyTotals(), totalsByDate.get(date) ?? emptyTotals()) }))
  const totals = emptyTotals()
  for (const row of daily) addTotals(totals, row.totals)
  let providers: UsageProviderSummary[]
  if (clamped.from === clamped.to && clamped.from === todayKey) providers = snapshot.usage.today.providers
  else if (clamped.from === clamped.to) providers = (await loadDay(clamped.from)).providers
  else if (snapshot.usage.range !== undefined && snapshot.usage.range.from === clamped.from && snapshot.usage.range.to === clamped.to) providers = snapshot.usage.range.providers
  else if (snapshot.usage.all !== undefined && snapshot.usage.all.from === clamped.from && snapshot.usage.all.to === clamped.to) providers = snapshot.usage.all.providers
  else providers = snapshot.usage.range?.providers ?? []
  return { from: clamped.from, to: clamped.to, totals, providers, daily }
}


const USAGE_SETTINGS_NS = 'dsh-usage'


const AGGREGATE_ENTRY_ID = 'web-ui-usage'


const USAGE_ENTRY_IDS: readonly string[] = [AGGREGATE_ENTRY_ID, 'usage', USAGE_SETTINGS_NS]


const SECTION_ORDER = 151


export const inject = ['slots', 'locale', 'connection', 'configForms', 'remote']

export type { UsageSectionProps, UsageSectionFace } from './UsageSectionCard.tsx'
export type { UsageUiState } from './usage-store.ts'
export type { UsageSettings }


export interface UsageSettingsBindSpec<T> {

  namespace: string

  decode?: (section: unknown) => T | undefined
}

declare module '@deepseek-ai/cordis' {
  interface Context {

    webUiSettings?: { bind<S>(spec: UsageSettingsBindSpec<S>): ConfigForm<S> }
  }
}


export function apply(ctx: ClientContext): void {
  ctx.effect(() => {
    try {
      return ctx.locale.register(NS, { zh, en })
    } catch {
      return () => {}
    }
  }, 'dsh-usage: dictionaries')


  const binder = ctx.get('webUiSettings')
  const settingsForm = binder !== undefined
    ? binder.bind<UsageSettings>({ namespace: USAGE_SETTINGS_NS })
    : createServedEntryForm<UsageSettings>({ forms: ctx.configForms, entryIds: USAGE_ENTRY_IDS })


  const store: UsageStoreInstance = createUsageStore().create()

  let pollSeq = 0
  const poll = (): void => {
    const seq = pollSeq + 1
    pollSeq = seq
    usageApi.overview().then((snapshot) => {
      if (seq !== pollSeq) return
      store.actions.setSnapshot(snapshot)
    }, (error: unknown) => {
      if (seq !== pollSeq) return

      store.actions.setState('error', error instanceof Error ? error.message : String(error))
    })
  }

  let refreshInFlight: Promise<void> | undefined
  const refreshAsync = (): Promise<void> => {
    if (refreshInFlight !== undefined) return refreshInFlight
    const seq = pollSeq + 1
    pollSeq = seq
    const run = async (): Promise<void> => {
      try {
        const snapshot = await usageApi.refresh()
        if (seq === pollSeq) store.actions.setSnapshot(snapshot)
      } catch (error) {
        if (seq === pollSeq) store.actions.setState('error', error instanceof Error ? error.message : String(error))
      }
    }
    const task = run().finally(() => {
      if (refreshInFlight === task) refreshInFlight = undefined
    })
    refreshInFlight = task
    return task
  }

  const refresh = (): void => { void refreshAsync() }


  const loadDay = (date: string): Promise<UsageDayView> => usageApi.day(date)

  const loadWindow = async (range: { from: string; to: string }, signal?: AbortSignal): Promise<UsageWindowView> => {
    const query = 'api/dsh-usage/overview?from=' + encodeURIComponent(range.from) + '&to=' + encodeURIComponent(range.to)
    const snapshot = await usageFetch<UsageOverviewView>(query, 'GET', signal)
    if (snapshot.usage.window !== undefined) return snapshot.usage.window
    return fallbackWindow(snapshot, range, loadDay)
  }


  const settingsCard = new UsageSettingsCardController(settingsForm)
  ctx.effect(() => () => { settingsCard.dispose() }, 'dsh-usage: settings card')
  const settingsCardFace = settingsCard.inject()

  const face = (): UsageSectionFace => ({ store, poll, refresh, loadDay, settingsCard: settingsCardFace, ...{ loadWindow, refreshAsync } })


  const disposeFootCard = mountUsageFootCard({
    store,
    poll,
    settings: settingsForm,
    onOpen: () => { openIntegratedUsageSettings(ctx) },
    locale: ctx.locale,
  })
  ctx.effect(() => () => {
    try {
      disposeFootCard()
    } catch {

    }
  }, 'dsh-usage: sidebar foot card')

  ctx.effect(() => installUsageSection(ctx, {
    order: SECTION_ORDER,
    label: () => ctx.locale.bind(NS)('usage.title'),
    locale: NS,
    inject: face,
    component: UsageSectionCard,
  }), 'dsh-usage: settings page')
}
