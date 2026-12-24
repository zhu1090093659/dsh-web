import type { PlanWindowView, ProviderSnapshotView, UsageOverviewView } from '../core/types.ts'

interface KimiCodeWindow {
  id: string
  label: string
  usedPercent: number
  resetsAt: number | null
}

export interface KimiCodeStatusResponse {
  ok: true
  value: {
    hasCredentials: boolean
    activeAccountId?: string
    accounts?: Array<{ id: string; authKind?: string }>
    quotaError?: string | null
    quota: {
      planName: string | null
      fetchedAt: number
      windows: KimiCodeWindow[]
    } | null
  }
}

export type KimiCodeStatusLoader = () => Promise<KimiCodeStatusResponse>

function planWindow(window: KimiCodeWindow): PlanWindowView {
  const key = window.id === 'limit_5h' || window.id === 'limit5h'
    ? '5h'
    : window.id === 'limit_7d' || window.id === 'limit7d'
      ? 'week'
      : window.id === 'limit_month_total' || window.id === 'monthTotal'
        ? 'monthMembership'
        : window.id === 'limit_month_code' || window.id === 'monthCode'
          ? 'monthCode'
          : window.id
  const reset = window.resetsAt === null ? undefined : new Date(window.resetsAt)
  return {
    key,
    ...(!['5h', 'week', 'month', 'monthMembership', 'monthCode'].includes(key) ? { name: window.label } : {}),
    ...(Number.isFinite(window.usedPercent) ? { percent: Math.max(0, Math.min(100, window.usedPercent)) } : {}),
    ...(reset !== undefined && !Number.isNaN(reset.getTime()) ? { resetsAt: reset.toISOString() } : {}),
  }
}

export async function mergeKimiCodeSubscription(
  snapshot: UsageOverviewView,
  load: KimiCodeStatusLoader,
): Promise<UsageOverviewView> {
  const route = snapshot.providers.find((provider) => provider.provider === 'kimi-code')
  if (route === undefined) return snapshot
  try {
    const { value } = await load()
    if (value.hasCredentials !== true) return snapshot
    const activeAccount = value.accounts?.find((account) => account.id === value.activeAccountId)
    const provider: ProviderSnapshotView = {
      ...route,
      credential: activeAccount?.authKind === 'api-key' ? 'api-key' : 'oauth',
      supported: true,
      planSupported: true,
      updatedAt: value.quota?.fetchedAt ?? Date.now(),
      ...(value.quota !== null
        ? { plan: { planName: value.quota.planName ?? undefined, windows: value.quota.windows.map(planWindow), updatedAt: value.quota.fetchedAt } }
        : {}),
      ...(typeof value.quotaError === 'string' && value.quotaError !== '' ? { error: value.quotaError } : {}),
    }
    return { ...snapshot, providers: snapshot.providers.map((entry) => entry.provider === 'kimi-code' ? provider : entry) }
  } catch {
    return snapshot
  }
}
