import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-host-webserver'
import type { SettingsNamespace } from '@deepseek-ai/dsh-settings'
import z from '@deepseek-ai/schemastery'
import { mountOnce } from './mount-once.ts'
import { UsageService, UsageSpendBridge, type UsageServiceOptions } from './host/usage-service.ts'
import type { DshUsageServiceFace } from './core/spend-budget.ts'
import { captureConnection } from './host/connection-trust.ts'
import { DEFAULT_CNY_PER_USD, resolveSpendDisplay, type SpendDisplay } from './core/spend.ts'
import { makeUsageApplyRoute, makeUsageDayRoute, makeUsageNotesRoute, makeUsageOverviewRoute, makeUsagePartnerRoute, makeUsageRefreshRoute, makeUsageUpdateRoute } from './host/routes.ts'
import { UsageUpdateCoordinator } from './host/update-service.ts'
import { createUsageReleaseNotesLoader } from './host/update-notes.ts'
import { UsageUpdateRunner } from './host/update-runner.ts'

declare module '@deepseek-ai/cordis' {
  interface Events {
    /**
     * Loader event shape declared locally so it merges without a package dependency.
     * @mode emit
     */
    'loader/volatile-update'(paths: readonly (readonly string[])[]): void
  }
}

export const name = 'dsh-usage'
export const inject = ['webServer']

export const USAGE_SETTINGS_NAMESPACE = 'dsh-usage' as SettingsNamespace

export const DSH_USAGE_SERVICE = 'dshUsage' as const

export type { DshUsageServiceFace } from './core/spend-budget.ts'


interface ConfigRef<T> {

  get(): T | undefined
}


type ConfigField<T> = ConfigRef<T> | T | undefined


export interface UsageConfigFields {
  enabled?: ConfigField<boolean>

  pollIntervalSec?: ConfigField<number>

  retainDays?: ConfigField<number>

  spendCurrency?: ConfigField<'CNY' | 'USD'>

  cnyPerUsd?: ConfigField<number>
}

// Leave the schema inferred: volatile parsed output is a reference while accepted input is a plain value.
export const Config = z.object({
  enabled: z.boolean().default(true).volatile(),
  pollIntervalSec: z.number().min(30).max(3600).default(60).volatile(),
  retainDays: z.number().min(7).max(730).default(180).volatile(),

  spendCurrency: z.union(['CNY', 'USD'] as const).default('CNY').volatile(),
  cnyPerUsd: z.number().min(0.01).max(1000).default(DEFAULT_CNY_PER_USD).volatile(),
})

export interface ResolvedConfig extends UsageServiceOptions {
  enabled: boolean

  display: SpendDisplay
}


function readConfigField<T>(field: ConfigField<T>): T | undefined {
  if (field === undefined) return undefined
  if (typeof field === 'object' && field !== null && typeof (field as ConfigRef<T>).get === 'function') {
    return (field as ConfigRef<T>).get()
  }
  return field as T
}


function readNumber(field: ConfigField<number>, fallback: number): number {
  const value = readConfigField(field)
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}


export function resolveConfig(config?: UsageConfigFields): ResolvedConfig {
  return {
    enabled: readConfigField(config?.enabled) ?? true,
    pollIntervalSec: readNumber(config?.pollIntervalSec, 60),
    retainDays: readNumber(config?.retainDays, 180),
    display: resolveSpendDisplay({
      currency: readConfigField(config?.spendCurrency),
      cnyPerUsd: readNumber(config?.cnyPerUsd, DEFAULT_CNY_PER_USD),
    }),
  }
}

// A successor activation waits for its predecessor's final ledger flush before loading the ledger.
let pendingStop: Promise<unknown> | undefined


function provideBudgetService(ctx: Context, face: DshUsageServiceFace): () => void {
  try {
    const provide = (ctx as { provide?: unknown }).provide
    if (typeof provide === 'function') {
      const dispose = (provide as (name: string, value: unknown) => (() => void) | undefined).call(ctx, DSH_USAGE_SERVICE, face)
      if (typeof dispose === 'function') return dispose
    }
  } catch {

  }
  try {
    const holder = ctx as unknown as Record<string | symbol, unknown>
    const services = (holder[Symbol.for('cordis.services')] ?? holder['reflect']) as { provide?: (name: string, value: unknown) => () => void } | undefined
    if (typeof services?.provide === 'function') return services.provide(DSH_USAGE_SERVICE, face)
  } catch {

  }
  return () => undefined
}

export const apply = mountOnce('@linxin666/dsh-usage', (ctx: Context, config?: UsageConfigFields): void => {
  const bridge = new UsageSpendBridge()
  let live = true
  let service: UsageService | undefined
  let disposeRoutes: (() => void) | undefined
  const connection = captureConnection(ctx, 'dsh-usage: connection trust')

  let queued = false


  const mountRoutes = (next: UsageService): (() => void) => {
    const updateCoordinator = new UsageUpdateCoordinator({ ctx })
    const updateRunner = new UsageUpdateRunner({ ctx })
    const notesLoader = createUsageReleaseNotesLoader()
    const disposers = [
      makeUsageOverviewRoute(ctx, next, connection),
      makeUsageDayRoute(ctx, next, connection),
      makeUsageRefreshRoute(ctx, next, connection),
      makeUsagePartnerRoute(ctx, connection),
      makeUsageUpdateRoute(ctx, connection, async () => {
        const view = await updateCoordinator.getView()
        const job = await updateRunner.getActiveSummary()
        return { ...view, job }
      }),
      makeUsageNotesRoute(ctx, connection, async () => {
        const view = await updateCoordinator.getView()
        return notesLoader(view.current, view.latest)
      }),
      makeUsageApplyRoute(ctx, connection, updateRunner, () => updateCoordinator.resolveApplyTarget()),
    ]
      .map((route) => ctx.webServer.register(route))
    return () => {
      for (const dispose of disposers) {
        try {
          dispose()
        } catch {

        }
      }
      updateCoordinator.dispose()
    }
  }


  const launch = (): void => {
    queued = false
    if (!live || service !== undefined) return
    const value = resolveConfig(config)
    if (!value.enabled) return
    const next = new UsageService(ctx, value)
    service = next
    bridge.attach(next)
    next.start()
    disposeRoutes = mountRoutes(next)
  }


  const stop = (): void => {
    bridge.attach(undefined)
    disposeRoutes?.()
    disposeRoutes = undefined
    const stopping = service?.stop()
    service = undefined
    if (stopping !== undefined) pendingStop = (pendingStop ?? Promise.resolve()).then(() => stopping)
  }


  const rearm = (): void => {
    const value = resolveConfig(config)
    if (!value.enabled) {
      queued = false
      stop()
      return
    }
    if (service !== undefined) {

      service.applyOptions(value)
      return
    }
    if (queued) return
    if (pendingStop === undefined) {

      launch()
      return
    }
    // Queue behind predecessors so their writes land before this instance loads; launch re-reads settings, so a queued disable still wins.
    queued = true
    pendingStop = pendingStop.then(launch, launch).then(() => undefined)
  }


  ctx.on('loader/volatile-update', () => { rearm() })

  ctx.effect(() => {
    const disposeService = provideBudgetService(ctx, bridge)
    return () => {
      disposeService()
      bridge.dispose()
    }
  }, 'dsh-usage: budget query service')

  ctx.effect(() => {
    rearm()
    return () => {
      live = false
      queued = false
      stop()
    }
  }, 'dsh-usage: runtime')
})
