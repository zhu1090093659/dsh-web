import { describe, expect, it, vi } from 'vitest'
import { mergeKimiCodeSubscription } from '../src/client/kimi-code.ts'
import type { UsageOverviewView } from '../src/core/types.ts'

function snapshot(): UsageOverviewView {
  return {
    updatedAt: 1,
    providers: [{
      provider: 'kimi-code',
      displayName: 'Kimi Code',
      credential: 'none',
      supported: true,
      planSupported: true,
    }],
    current: { source: 'default' },
    usage: { today: { date: '2026-08-29', totals: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, calls: 0, cost: 0 }, providers: [] }, days: [] },
  }
}

describe('Kimi Code subscription overview integration', () => {
  it('user with a signed-in route sees normalized quota windows', async () => {
    // Given a signed-in account with the three window shapes returned by Kimi Code
    const load = vi.fn(async () => ({
      ok: true as const,
      value: {
        hasCredentials: true,
        activeAccountId: 'account-1',
        accounts: [{ id: 'account-1', authKind: 'api-key' }],
        quota: {
          planName: 'Allegretto',
          fetchedAt: 1_788_000_000_000,
          windows: [
            { id: 'limit_5h', label: '5-hour', usedPercent: 12.5, resetsAt: 1_788_000_100_000 },
            { id: 'limit_month_total', label: 'Monthly (membership)', usedPercent: 45, resetsAt: null },
            { id: 'limit_month_code', label: 'Monthly (Kimi Code)', usedPercent: 101, resetsAt: null },
          ],
        },
      },
    }))

    // When the subscription status is merged into the overview
    const merged = await mergeKimiCodeSubscription(snapshot(), load)

    // Then the route becomes configured and every window keeps its own meaning
    expect(merged.providers[0]).toMatchObject({
      credential: 'api-key',
      updatedAt: 1_788_000_000_000,
      plan: {
        planName: 'Allegretto',
        updatedAt: 1_788_000_000_000,
        windows: [
          { key: '5h', percent: 12.5, resetsAt: new Date(1_788_000_100_000).toISOString() },
          { key: 'monthMembership', percent: 45 },
          { key: 'monthCode', percent: 100 },
        ],
      },
    })
  })

  it('user with a configured account sees its quota error without a quota fact', async () => {
    // Given a configured account whose latest quota read failed
    const merged = await mergeKimiCodeSubscription(snapshot(), async () => ({
      ok: true,
      value: { hasCredentials: true, quota: null, quotaError: 'quota unavailable' },
    }))
    // When the status has no quota fact but carries the failure
    // Then the account stays visible beside that honest failure
    expect(merged.providers[0]).toMatchObject({ credential: 'oauth', error: 'quota unavailable' })
    expect(merged.providers[0]?.plan).toBeUndefined()
  })

  it('user without an available subscription keeps the original overview', async () => {
    // Given unrelated, signed-out and unavailable subscription states
    const original = snapshot()
    const withoutRoute = { ...original, providers: [] }
    const unusedLoad = vi.fn()
    // When each status is merged
    await expect(mergeKimiCodeSubscription(withoutRoute, unusedLoad)).resolves.toBe(withoutRoute)
    expect(unusedLoad).not.toHaveBeenCalled()

    await expect(mergeKimiCodeSubscription(original, async () => ({ ok: true, value: { hasCredentials: false, quota: null } }))).resolves.toBe(original)
    // Then no state fabricates a credential or disturbs the existing overview
    await expect(mergeKimiCodeSubscription(original, async () => { throw new Error('not installed') })).resolves.toBe(original)
  })
})
