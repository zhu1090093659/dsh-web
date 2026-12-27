import type { ProviderSnapshotView, UsageOverviewView } from '../core/types.ts'
import { parseKimiCodeSubscriptionStatus, subscriptionLabelsOrDefault } from '../core/subscription-hub.ts'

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
    authenticated?: boolean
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

export async function mergeKimiCodeSubscription(
  snapshot: UsageOverviewView,
  load: KimiCodeStatusLoader,
): Promise<UsageOverviewView> {
  const route = snapshot.providers.find((provider) => provider.provider === 'kimi-code')
  if (route === undefined) return snapshot
  try {
    const { value } = await load()
    const reading = parseKimiCodeSubscriptionStatus(value as unknown as Record<string, unknown>, subscriptionLabelsOrDefault())
    if (reading === undefined) return snapshot
    const provider: ProviderSnapshotView = {
      ...route,
      credential: reading.credential,
      supported: true,
      planSupported: reading.planSupported,
      updatedAt: reading.updatedAt,
    }
    if (reading.plan !== undefined) provider.plan = reading.plan
    else delete provider.plan
    if (reading.balance !== undefined) provider.balance = reading.balance
    if (reading.error !== undefined) provider.error = reading.error
    else delete provider.error
    return { ...snapshot, providers: snapshot.providers.map((entry) => entry.provider === 'kimi-code' ? provider : entry) }
  } catch {
    return snapshot
  }
}
