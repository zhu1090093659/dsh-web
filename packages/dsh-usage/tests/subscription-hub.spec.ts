import { beforeEach, describe, expect, it } from 'vitest'
import type { UsageOverviewView } from '../src/core/types.ts'
import {
  SUBSCRIPTION_LINE_SPECS,
  type SubscriptionLabels,
} from '../src/core/subscription-hub.ts'
import {
  mergeSubscriptionHubOverview,
  resetSubscriptionHubBridgeForTest,
} from '../src/client/subscription-hub.ts'

const NOW = 1_788_000_000_000
const HUB_PATH = '/api/dsh-chatgpt-subscription/hub/overview'

const LABELS: SubscriptionLabels = {
  genericQuota: 'Quota',
  bucketPersonal: 'Personal',
  bucketAddon: 'Add-on',
  bucketOrg: 'Org',
  bucketSota: 'SOTA',
  creditBucketTemplate: 'Credits {n}',
  durationText: (minutes) => minutes === 300 ? '5 hours' : minutes === 10080 ? 'Weekly' : minutes === 43200 ? 'Monthly' : `${String(minutes ?? 0)}m`,
}

function specFor(providerId: string) {
  const found = SUBSCRIPTION_LINE_SPECS.find((spec) => spec.providerId === providerId)
  if (found === undefined) throw new Error(`Missing spec ${providerId}`)
  return found
}

function baseSnapshot(providerIds: string[]): UsageOverviewView {
  return {
    updatedAt: NOW,
    providers: providerIds.map((id) => ({
      provider: id,
      displayName: `Route ${id}`,
      credential: 'none',
      supported: false,
    })),
    current: { source: 'default' },
    usage: {
      today: {
        date: '2026-12-27',
        totals: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, calls: 0, cost: 0 },
        providers: [],
      },
      days: [],
    },
  }
}

function hubBody(entries: Array<{ id: string; providerId: string; enabled?: boolean; authenticated?: boolean; accountCount?: number }>) {
  return {
    ok: true,
    value: {
      providers: entries.map((entry) => ({
        id: entry.id,
        providerId: entry.providerId,
        canToggle: true,
        enabled: entry.enabled !== false,
        authenticated: entry.authenticated ?? true,
        accountCount: entry.accountCount ?? 1,
        enabledModelCount: 1,
        totalModelCount: 1,
      })),
    },
  }
}

function makeFetch(handler: (path: string, method: string) => unknown | Promise<unknown>) {
  const calls: Array<{ path: string; method: string }> = []
  const fetchFn = (async (input: unknown, init?: { method?: string }) => {
    const path = String(input)
    const method = init?.method ?? 'GET'
    calls.push({ path, method })
    const result = await handler(path, method) as { __status?: number; value?: unknown } | unknown
    if (typeof result === 'object' && result !== null && '__status' in result) {
      const tagged = result as { __status: number; body?: unknown }
      return new Response(JSON.stringify(tagged.body ?? { ok: false, error: `HTTP ${tagged.__status}` }), {
        status: tagged.__status,
        headers: { 'content-type': 'application/json' },
      })
    }
    return new Response(JSON.stringify(result), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }) as unknown as typeof fetch
  return { fetchFn, calls }
}

describe('subscription hub quota normalizers', () => {
  it('user with Codex buckets sees windows and dollar credits with second-based timestamps', () => {
    // Given a Codex status payload with primary/secondary windows and credits
    const status = {
      authenticated: true,
      account: { planType: 'pro' },
      quota: {
        state: 'ready',
        fetchedAt: 1_788_000_000,
        buckets: [{
          id: 'codex',
          name: 'Codex',
          planType: 'pro',
          windows: [],
          primary: { usedPercent: 12, windowDurationMins: 300, resetsAt: 1_788_018_000 },
          secondary: { usedPercent: 34, windowDurationMins: 10080, resetsAt: 1_788_604_800 },
        }],
        credits: { hasCredits: true, unlimited: false, balance: '$12.50' },
      },
    }
    // When the Codex status is normalized
    const reading = specFor('codex-chatgpt').parse(status, {}, LABELS, NOW)
    // Then windows convert to local ISO resets and credits become a USD balance
    expect(reading).toMatchObject({
      plan: {
        planName: 'pro',
        updatedAt: NOW,
        windows: [
          { key: '5h', percent: 12, resetsAt: new Date(1_788_018_000_000).toISOString() },
          { key: 'week', percent: 34, resetsAt: new Date(1_788_604_800_000).toISOString() },
        ],
      },
      balance: { currency: 'USD', totalBalance: '12.50' },
    })
  })

  it('user with extra Codex buckets sees non-primary bucket labels without colliding with 5h', () => {
    // Given Codex and review buckets each carrying a 5-hour window
    const status = {
      authenticated: true,
      quota: {
        state: 'ready',
        fetchedAt: 1_788_000_000,
        buckets: [
          { id: 'codex', name: 'Codex', windows: [{ usedPercent: 10, windowDurationMins: 300, resetsAt: 1_788_018_000 }] },
          { id: 'review', name: 'Code Review', windows: [{ usedPercent: 20, windowDurationMins: 300, resetsAt: 1_788_018_000 }] },
        ],
      },
    }
    // When the status is normalized
    const reading = specFor('codex-chatgpt').parse(status, {}, LABELS, NOW)
    // Then the extra bucket window carries a distinct key and composite label
    expect(reading?.plan?.windows).toEqual([
      { key: '5h', percent: 10, resetsAt: new Date(1_788_018_000_000).toISOString() },
      { key: 'codex-bucket-review-0', name: 'Code Review · 5 hours', percent: 20, resetsAt: new Date(1_788_018_000_000).toISOString() },
    ])
  })

  it('user with Claude quota sees 5h, weekly and named Sonnet weekly windows from mixed fields', () => {
    // Given Claude windows reporting percent, remaining percent and fraction
    const status = {
      authenticated: true,
      account: { subscriptionType: 'max' },
      quota: {
        fetchedAt: NOW,
        windows: [
          { id: 'five_hour', label: '5-hour', windowMinutes: 300, usedPercent: 25, resetsAt: '2026-12-27T10:00:00.000Z' },
          { id: 'seven_day', label: 'Weekly', windowMinutes: 10080, remainingPercent: 70, resetsAt: '2027-01-03T10:00:00.000Z' },
          { id: 'seven_day_sonnet', label: 'Sonnet weekly', windowMinutes: 10080, usedFraction: 0.4, resetsAt: '2027-01-03T10:00:00.000Z' },
        ],
      },
    }
    // When the Claude status is normalized
    const reading = specFor('claude-subscription').parse(status, {}, LABELS, NOW)
    // Then each window keeps its own label and used percent
    expect(reading).toMatchObject({
      plan: {
        planName: 'max',
        windows: [
          { key: '5h', percent: 25, resetsAt: '2026-12-27T10:00:00.000Z' },
          { key: 'week', percent: 30, resetsAt: '2027-01-03T10:00:00.000Z' },
          { key: 'claude-seven_day_sonnet', name: 'Sonnet weekly', percent: 40 },
        ],
      },
    })
  })

  it('user with Kimi booster wallet gets windows and wallet balance in account currency', () => {
    // Given a Kimi quota carrying extraUsage balance cents
    const status = {
      hasCredentials: true,
      accounts: [{ id: 'a1', authKind: 'api-key' }],
      activeAccountId: 'a1',
      quota: {
        planName: 'Allegro',
        fetchedAt: NOW,
        windows: [{ id: 'limit_5h', label: '5-hour', usedPercent: 12.5, resetsAt: NOW + 1000 }],
        extraUsage: { balanceCents: 1299, currency: 'CNY' },
      },
    }
    // When the Kimi status is normalized
    const reading = specFor('kimi-code').parse(status, {}, LABELS, NOW)
    // Then the wallet balance converts cents to yuan and window stays 5h
    expect(reading).toMatchObject({
      credential: 'api-key',
      plan: { planName: 'Allegro', windows: [{ key: '5h', percent: 12.5 }] },
      balance: { currency: 'CNY', totalBalance: '12.99' },
      balanceSupported: true,
    })
  })

  it('user with MiniMax quota sees remaining percentages inverted and unlimited rows skipped', () => {
    // Given MiniMax windows with remainingPercent and an unlimited entry
    const status = {
      authenticated: true,
      quota: {
        label: 'Plus',
        fetchedAtMs: NOW - 5000,
        windows: [
          { key: 'interval', remainingPercent: 80, resetsAtMs: NOW + 60_000 },
          { key: 'weekly', remainingPercent: 55, resetsAtMs: NOW + 120_000 },
          { key: 'interval', unlimited: true, remainingPercent: 100 },
        ],
      },
    }
    // When the MiniMax status is normalized
    const reading = specFor('minimax-code').parse(status, {}, LABELS, NOW)
    // Then used percentages are derived from remaining percentages
    expect(reading).toMatchObject({
      plan: {
        planName: 'Plus',
        windows: [
          { key: '5h', percent: 20 },
          { key: 'week', percent: 45 },
        ],
      },
    })
  })

  it('user with Command Code gets usage windows or billing meters as fallback', () => {
    // Given Command Code status with meter fractions only
    const status = {
      authenticated: true,
      quota: {
        planName: 'Pro',
        fetchedAt: NOW,
        windows: [],
        meters: [{ id: 'credits', label: 'Monthly credits', usedFraction: 0.25, resetsAt: NOW + 5000 }],
      },
    }
    // When normalized
    const reading = specFor('command-code').parse(status, {}, LABELS, NOW)
    // Then meters become labelled bars
    expect(reading?.plan).toMatchObject({
      planName: 'Pro',
      windows: [{ key: 'command-meter-credits', name: 'Monthly credits', percent: 25 }],
    })
  })

  it('user with GLM Coding Plan gets 5h, weekly and monthly windows', () => {
    // Given GLM keys five-hour, weekly and monthly
    const status = {
      authenticated: true,
      quota: {
        planLevel: 'Pro',
        fetchedAt: NOW,
        windows: [
          { key: 'five-hour', usedPercent: 11, resetsAt: NOW + 1000 },
          { key: 'weekly', usedPercent: 22, resetsAt: NOW + 2000 },
          { key: 'monthly', usedPercent: 33, resetsAt: NOW + 3000 },
        ],
      },
    }
    // When normalized
    const reading = specFor('glm-coding-plan').parse(status, {}, LABELS, NOW)
    // Then keys map to dsh-usage named window keys
    expect(reading?.plan?.windows.map((w) => [w.key, w.percent])).toEqual([['5h', 11], ['week', 22], ['month', 33]])
  })

  it('user with Step Code windowed or credit bucket plans gets usable bars in both generations', () => {
    // Given windowed and credit-generation Step statuses
    // When both payloads are normalized
    const windowed = specFor('step-code').parse({
      authenticated: true,
      quota: { kind: 'windowed', planName: 'StepPro', fetchedAt: NOW, windows: [{ key: 'five-hour', usedPercent: 18, resetsAt: null }], creditBuckets: [] },
    }, {}, LABELS, NOW)
    const credit = specFor('step-code').parse({
      authenticated: true,
      quota: { kind: 'credit', planName: 'StepCredits', fetchedAt: NOW, windows: [], creditBuckets: [{ total: 1000, remaining: 750, resetsAt: NOW + 9999 }] },
    }, {}, LABELS, NOW)
    // Then each generation produces non-fabricated bars
    expect(windowed?.plan).toMatchObject({ planName: 'StepPro', windows: [{ key: '5h', percent: 18 }] })
    expect(credit?.plan).toMatchObject({ planName: 'StepCredits', windows: [{ key: 'step-credit-bucket-0', name: 'Credits 1', percent: 25 }] })
  })

  it('user with Cline Pass accounts gets the active account usage windows', () => {
    // Given two Cline usage accounts with pool activeAccountId pointing at the second
    const status = {
      authenticated: true,
      pool: { activeAccountId: 'acct-2' },
      usage: {
        fetchedAt: NOW,
        accounts: [
          { accountId: 'acct-1', alias: 'first', ok: true, fetchedAt: NOW - 10, windows: [{ type: 'five_hour', label: '5h', percentUsed: 90, resetsAt: '2026-12-27T09:00:00Z' }] },
          { accountId: 'acct-2', alias: 'second', ok: true, fetchedAt: NOW - 5, windows: [{ type: 'weekly', label: 'Weekly', percentUsed: 15, resetsAt: '2027-01-01T00:00:00Z' }] },
        ],
      },
    }
    // When normalized
    const reading = specFor('cline-pass').parse(status, {}, LABELS, NOW)
    // Then the active account window is shown
    expect(reading?.plan?.windows).toEqual([{ key: 'week', percent: 15, resetsAt: '2027-01-01T00:00:00.000Z' }])
  })

  it('user with Qoder buckets gets labelled credit buckets and expiry reset', () => {
    // Given Qoder personal and org buckets
    const status = {
      authenticated: true,
      quota: {
        fetchedAt: NOW,
        expiresAt: NOW + 50_000,
        buckets: [
          { kind: 'personal', total: 2000, used: 500, remaining: 1500, unit: 'credits' },
          { kind: 'org', total: 4000, used: 1000, remaining: 3000, unit: 'credits' },
        ],
      },
    }
    // When normalized
    const reading = specFor('qoder').parse(status, {}, LABELS, NOW)
    // Then labels come from the localized bucket names
    expect(reading?.plan?.windows).toEqual([
      { key: 'qoder-bucket-personal', name: 'Personal', percent: 25, resetsAt: new Date(NOW + 50_000).toISOString() },
      { key: 'qoder-bucket-org', name: 'Org', percent: 25, resetsAt: new Date(NOW + 50_000).toISOString() },
    ])
  })

  it('user with OpenDesign gets coding plan windows and clean USD wallet balance', () => {
    // Given an OpenDesign wallet balance string carrying a dollar sign and credit strings
    const status = {
      authenticated: true,
      pool: { activeAccountId: 'od-1' },
      usage: {
        fetchedAt: NOW,
        accounts: [{
          accountId: 'od-1',
          ok: true,
          balanceUsd: '$23.40',
          error: '',
          fetchedAt: NOW,
          billing: { plan: 'pro' },
          codingPlan: {
            tier: 'pro',
            error: '',
            windows: [{ durationSeconds: 18000, limitCredits: '1000', remainingCredits: '800', resetsAt: '2026-12-27T12:00:00Z' }],
          },
        }],
      },
    }
    // When normalized
    const reading = specFor('opendesign').parse(status, {}, LABELS, NOW)
    // Then balance drops the leading dollar sign so the view formats one symbol
    expect(reading).toMatchObject({
      balance: { currency: 'USD', totalBalance: '23.40' },
      plan: { planName: 'pro', windows: [{ key: '5h', percent: 20 }] },
    })
  })

  it('user with WorkBuddy meters or cycle credits gets bars and package plan name', () => {
    // Given WorkBuddy status with meters and packageName
    // When meter and credit-only payloads are normalized
    const withMeters = specFor('workbuddy-subscription').parse({
      authenticated: true,
      quota: { packageName: 'Pro Plan', fetchedAt: NOW, remainingCredits: 300, meters: [{ id: 'm1', label: 'Cycle', remainingFraction: 0.6, resetsAt: NOW + 1000 }] },
    }, {}, LABELS, NOW)
    const fallbackCycle = specFor('workbuddy-subscription').parse({
      authenticated: true,
      quota: { packageName: 'Credit Pack', fetchedAt: NOW, totalCredits: 1000, remainingCredits: 400, meters: [], cycleEndsAt: NOW + 2000 },
    }, {}, LABELS, NOW)
    // Then meter bars and cycle fallback use used share
    expect(withMeters?.plan).toMatchObject({ planName: 'Pro Plan', windows: [{ name: 'Cycle', percent: 40 }] })
    expect(fallbackCycle?.plan).toMatchObject({ planName: 'Credit Pack', windows: [{ key: 'workbuddy-cycle-credits', percent: 60 }] })
  })

  it('user with MOSBRIDGE gets used bar from remainingPercent and USD balance from quota units', () => {
    // Given RelayOne token quota in raw units
    const status = {
      authenticated: true,
      quota: { state: 'ready', remainingPercent: 40, totalAvailable: 25_000_000, quotaPerUnit: 500_000, expiresAt: NOW + 600_000, fetchedAt: NOW },
    }
    // When normalized
    const reading = specFor('relayone').parse(status, {}, LABELS, NOW)
    // Then bar shows used share and balance converts quota units to dollars
    expect(reading).toMatchObject({
      credential: 'api-key',
      plan: { windows: [{ key: 'relayone-quota', name: 'Quota', percent: 60 }] },
      balance: { currency: 'USD', totalBalance: '50' },
    })
  })

  it('user with OpenCode Go accounts gets active account windows and plan badge', () => {
    // Given two OpenCode Go accounts where activeAccountId selects the second
    const status = {
      authenticated: true,
      activeAccountId: 'go-2',
      accounts: [
        { id: 'go-1', quota: { windows: [{ label: '5h', windowDurationMins: 300, usedPercent: 80, resetsAt: NOW + 1000 }] } },
        { id: 'go-2', planName: 'Go Plus', quota: { windows: [{ label: 'weekly', windowDurationMins: 10080, usedPercent: 5, resetsAt: NOW + 2000 }] } },
      ],
    }
    // When normalized
    const reading = specFor('opencode-go').parse(status, {}, LABELS, NOW)
    // Then only the active account quota is used
    expect(reading?.plan).toMatchObject({ planName: 'Go Plus', windows: [{ key: 'week', percent: 5 }] })
  })

  it('user with control-plane token plan quotas maps session, weekly and monthly levels', () => {
    // Given a SingleKeyQuotaBaseDto payload shared by Ark, TokenHub and Alibaba
    const status = { authenticated: true, accessKeyConfigured: true }
    const quota = {
      tier: 'Coding Pro',
      checkedAt: NOW,
      windows: [
        { level: 'monthly', label: 'monthly', usedPercent: 30, resetsAt: NOW + 3000 },
        { level: 'session', label: 'session', usedPercent: 10, resetsAt: NOW + 1000 },
        { level: 'weekly', label: 'weekly', usedPercent: 20, resetsAt: NOW + 2000 },
      ],
    }
    // When normalized by the shared parser
    const reading = specFor('volcengine-ark').parse(status, { quota }, LABELS, NOW)
    // Then windows are ordered by duration and keyed to named windows
    expect(reading?.plan).toMatchObject({
      planName: 'Coding Pro',
      windows: [{ key: '5h', percent: 10 }, { key: 'week', percent: 20 }, { key: 'month', percent: 30 }],
    })
  })

  it('user with Copilot measured entitlement snapshots gets quota windows', () => {
    // Given Copilot account summary with quota windows
    const status = {
      activeAccountId: 'gh-1',
      accounts: [{ id: 'gh-1', planLabel: 'Copilot Pro', quota: { fetchedAt: NOW, windows: [{ label: 'Premium requests', usedPercent: 62.5, windowDurationMins: null, resetsAt: NOW + 86400_000 }] } }],
    }
    // When normalized
    const reading = specFor('copilot').parse(status, {}, LABELS, NOW)
    // Then windows keep label and plan label
    expect(reading?.plan).toMatchObject({ planName: 'Copilot Pro', windows: [{ name: 'Premium requests', percent: 62.5 }] })
  })

  it('user with Grok subscription gets quota bar from fresh CLI proxy payload and skips API key mode', () => {
    // Given a Grok subscription status and a fresh GrokQuotaDto
    const status = { authenticated: true, quotaSupported: true, authMode: 'subscription', quota: { usedPercent: 10, fetchedAt: NOW - 1000 } }
    const fresh = { usedPercent: 37, plan: 'SuperGrok', resetsAt: NOW + 50000, fetchedAt: NOW }
    // When normalized with a fresh quota override and in API key mode
    const reading = specFor('grok').parse(status, { grokQuota: fresh }, LABELS, NOW)
    const apiKey = specFor('grok').parse({ ...status, authMode: 'api-key' }, { grokQuota: fresh }, LABELS, NOW)
    // Then fresh percent wins and API key mode is excluded
    expect(reading?.plan).toMatchObject({ planName: 'SuperGrok', windows: [{ key: 'grok-subscription-quota', percent: 37 }] })
    expect(apiKey).toBeUndefined()
  })

  it('user with CodeArts points windows gets active account plan and bars', () => {
    // Given CodeArts account quota in PoolAccountQuotaDto shape
    const status = {
      authenticated: true,
      activeAccountId: 'ca-1',
      accounts: [{ id: 'ca-1', planName: 'CodeArts Pro', quota: { fetchedAt: NOW, windows: [{ label: 'Monthly credits', usedPercent: 41, windowDurationMins: null, resetsAt: NOW + 99_000 }] } }],
    }
    // When normalized
    const reading = specFor('codearts').parse(status, {}, LABELS, NOW)
    // Then window label is preserved
    expect(reading?.plan).toMatchObject({ planName: 'CodeArts Pro', windows: [{ name: 'Monthly credits', percent: 41 }] })
  })

  it('user with AWS Quick pool buckets sees session and monthly used percentages from remaining share', () => {
    // Given a desktop lane with session and monthly remaining percentages
    const status = {
      accounts: [{ id: 'desktop', name: 'Quick Desktop', kind: 'desktop', quotaCheckedAt: NOW, quota: { session: { used: 20, limit: 100, remainingPercent: 80, resetsAt: NOW + 1000 }, monthly: { used: 25, limit: 100, remainingPercent: 75, resetsAt: NOW + 2000 } } }],
    }
    // When normalized
    const reading = specFor('aws-quick').parse(status, {}, LABELS, NOW)
    // Then remaining percentages convert to used percentages on named keys
    expect(reading?.plan?.windows).toEqual([
      { key: '5h', percent: 20, resetsAt: new Date(NOW + 1000).toISOString() },
      { key: 'month', percent: 25, resetsAt: new Date(NOW + 2000).toISOString() },
    ])
  })
})

describe('subscription hub client bridge', () => {
  beforeEach(() => {
    resetSubscriptionHubBridgeForTest()
  })

  it('user without candidate provider routes triggers zero network requests', async () => {
    // Given an overview containing only non-subscription routes
    const original = baseSnapshot(['deepseek-official'])
    const fake = makeFetch(() => { throw new Error('unexpected network call') })
    // When merged
    const merged = await mergeSubscriptionHubOverview(original, { fetchFn: fake.fetchFn, now: () => NOW, labels: LABELS })
    // Then original object and zero requests are preserved
    expect(merged).toBe(original)
    expect(fake.calls).toEqual([])
  })

  it('user without subscription plugin sees unchanged overview and hub miss is cooled down', async () => {
    // Given a hub route returning 401 or 404
    const original = baseSnapshot(['kimi-code'])
    const fake = makeFetch((path) => path === HUB_PATH ? { __status: 404, body: { ok: false, error: 'Not Found' } } : { ok: true })
    // When polling twice within the cooldown window
    const first = await mergeSubscriptionHubOverview(original, { fetchFn: fake.fetchFn, now: () => NOW, labels: LABELS })
    const second = await mergeSubscriptionHubOverview(original, { fetchFn: fake.fetchFn, now: () => NOW + 60_000, labels: LABELS })
    // Then overview stays identical and only one hub probe was sent
    expect(first).toBe(original)
    expect(second).toBe(original)
    expect(fake.calls).toEqual([{ path: HUB_PATH, method: 'GET' }])
  })

  it('user only gets enabled and signed-in hub lines merged while disabled or signed-out routes stay untouched', async () => {
    // Given Kimi enabled and signed in, GLM disabled, Codex enabled but signed out
    const original = baseSnapshot(['kimi-code', 'glm-coding-plan', 'codex-chatgpt'])
    const fake = makeFetch((path) => {
      if (path === HUB_PATH) {
        return hubBody([
          { id: 'kimi-code', providerId: 'kimi-code', enabled: true, authenticated: true },
          { id: 'glm-coding-plan', providerId: 'glm-coding-plan', enabled: false, authenticated: true },
          { id: 'chatgpt', providerId: 'codex-chatgpt', enabled: true, authenticated: false, accountCount: 0 },
        ])
      }
      if (path === '/kimi-code/api/status') {
        return { ok: true, value: { hasCredentials: true, quota: { planName: 'Allegro', fetchedAt: NOW, windows: [{ id: 'limit_5h', label: '5h', usedPercent: 7, resetsAt: null }] } } }
      }
      throw new Error(`Unexpected path ${path}`)
    })
    // When merged
    const merged = await mergeSubscriptionHubOverview(original, { fetchFn: fake.fetchFn, now: () => NOW, labels: LABELS })
    // Then only Kimi is marked supported with its plan and calls stay scoped
    const byId = Object.fromEntries(merged.providers.map((p) => [p.provider, p]))
    expect(byId['kimi-code']).toMatchObject({ supported: true, credential: 'oauth', plan: { windows: [{ key: '5h', percent: 7 }] } })
    expect(byId['glm-coding-plan']?.supported).toBe(false)
    expect(byId['codex-chatgpt']?.supported).toBe(false)
    expect(fake.calls.map((c) => c.path).sort()).toEqual([HUB_PATH, '/kimi-code/api/status'].sort())
  })

  it('user manual refresh calls sibling refresh routes and reads fresh status directly', async () => {
    // Given a fresh Kimi quota payload returned by POST /quota
    const original = baseSnapshot(['kimi-code'])
    const fake = makeFetch((path, method) => {
      if (path === HUB_PATH) return hubBody([{ id: 'kimi-code', providerId: 'kimi-code' }])
      if (path === '/kimi-code/api/quota' && method === 'POST') {
        return { ok: true, value: { hasCredentials: true, quota: { planName: 'Allegro', fetchedAt: NOW + 1000, windows: [{ id: 'limit_5h', label: '5h', usedPercent: 42, resetsAt: null }] } } }
      }
      if (path === '/kimi-code/api/status') {
        return { ok: true, value: { hasCredentials: true, quota: { planName: 'Allegro', fetchedAt: NOW, windows: [{ id: 'limit_5h', label: '5h', usedPercent: 1, resetsAt: null }] } } }
      }
      throw new Error(`Unexpected ${method} ${path}`)
    })
    // When manual refresh merge runs
    const merged = await mergeSubscriptionHubOverview(original, { refresh: true, fetchFn: fake.fetchFn, now: () => NOW, labels: LABELS })
    // Then percent comes from the forced refresh response and status GET is not duplicated
    expect(merged.providers[0]?.plan?.windows[0]?.percent).toBe(42)
    expect(fake.calls.map((c) => `${c.method} ${c.path}`)).toEqual([`GET ${HUB_PATH}`, 'POST /kimi-code/api/quota'])
  })

  it('user manual refresh on Codex tolerates throttled quota refresh and falls back to status', async () => {
    // Given Codex quota refresh returning 429 while status still has cached windows
    const original = baseSnapshot(['codex-chatgpt'])
    const fake = makeFetch((path, method) => {
      if (path === HUB_PATH) return hubBody([{ id: 'chatgpt', providerId: 'codex-chatgpt' }])
      if (path === '/api/dsh-chatgpt-subscription/quota/refresh' && method === 'POST') return { __status: 429, body: { ok: false, error: { message: 'Retry-After' } } }
      if (path === '/api/dsh-chatgpt-subscription/status') {
        return { ok: true, value: { authenticated: true, quota: { state: 'stale', fetchedAt: NOW - 5000, buckets: [{ id: 'codex', name: 'Codex', windows: [{ usedPercent: 55, windowDurationMins: 300, resetsAt: null }], primary: null, secondary: null }], error: { message: 'rate limited' } } } }
      }
      throw new Error(`Unexpected ${method} ${path}`)
    })
    // When manual refresh runs
    const merged = await mergeSubscriptionHubOverview(original, { refresh: true, fetchFn: fake.fetchFn, now: () => NOW, labels: LABELS })
    // Then cached Codex windows and error annotation are shown rather than failing the card
    expect(merged.providers[0]).toMatchObject({ supported: true, plan: { windows: [{ key: '5h', percent: 55 }] }, error: 'rate limited' })
  })

  it('user with unconfigured Ark AccessKey never calls the uncached control-plane quota endpoint', async () => {
    // Given Ark enabled and signed in but without AccessKey configured
    const original = baseSnapshot(['volcengine-ark'])
    const fake = makeFetch((path) => {
      if (path === HUB_PATH) return hubBody([{ id: 'volcengine-ark', providerId: 'volcengine-ark' }])
      if (path === '/volcengine-ark/api/status') return { ok: true, value: { authenticated: true, accessKeyConfigured: false } }
      if (path === '/volcengine-ark/api/quota') throw new Error('must not read control plane without AccessKey')
      throw new Error(`Unexpected ${path}`)
    })
    // When merged
    const merged = await mergeSubscriptionHubOverview(original, { fetchFn: fake.fetchFn, now: () => NOW, labels: LABELS })
    // Then route stays untouched and only status plus hub were requested
    expect(merged).toBe(original)
    expect(fake.calls.map((c) => c.path).sort()).toEqual([HUB_PATH, '/volcengine-ark/api/status'].sort())
  })

  it('user with configured Ark AccessKey reuses cached control-plane quota across polls until TTL expires', async () => {
    // Given Ark with AccessKey configured
    const original = baseSnapshot(['volcengine-ark'])
    let quotaReads = 0
    const fake = makeFetch((path) => {
      if (path === HUB_PATH) return hubBody([{ id: 'volcengine-ark', providerId: 'volcengine-ark' }])
      if (path === '/volcengine-ark/api/status') return { ok: true, value: { authenticated: true, accessKeyConfigured: true } }
      if (path === '/volcengine-ark/api/quota') {
        quotaReads += 1
        return { ok: true, value: { tier: 'Pro', checkedAt: NOW + quotaReads * 1000, windows: [{ level: 'session', label: '5h', usedPercent: quotaReads * 10, resetsAt: null }] } }
      }
      throw new Error(`Unexpected ${path}`)
    })
    // When two polls within TTL and a forced refresh run
    const first = await mergeSubscriptionHubOverview(original, { fetchFn: fake.fetchFn, now: () => NOW, labels: LABELS })
    const second = await mergeSubscriptionHubOverview(original, { fetchFn: fake.fetchFn, now: () => NOW + 60_000, labels: LABELS })
    const forced = await mergeSubscriptionHubOverview(original, { refresh: true, fetchFn: fake.fetchFn, now: () => NOW + 120_000, labels: LABELS })
    // Then automatic polls share the cached control-plane reading and manual refresh bypasses it
    expect(first.providers[0]?.plan?.windows[0]?.percent).toBe(10)
    expect(second.providers[0]?.plan?.windows[0]?.percent).toBe(10)
    expect(forced.providers[0]?.plan?.windows[0]?.percent).toBe(20)
  })

  it('user concurrent polls share an in-flight control-plane quota read', async () => {
    // Given two overlapping overview polls for TokenHub with SecretKey configured
    const original = baseSnapshot(['tencent-tokenhub'])
    let releaseQuota: ((value: unknown) => void) | undefined
    let markStarted: (() => void) | undefined
    const started = new Promise<void>((resolve) => { markStarted = resolve })
    let quotaReads = 0
    const fake = makeFetch(async (path) => {
      if (path === HUB_PATH) return hubBody([{ id: 'tencent-tokenhub', providerId: 'tencent-tokenhub' }])
      if (path === '/tencent-tokenhub/api/status') return { ok: true, value: { authenticated: true, secretKeyConfigured: true } }
      if (path === '/tencent-tokenhub/api/quota') {
        quotaReads += 1
        markStarted?.()
        return await new Promise((resolve) => { releaseQuota = resolve })
      }
      return null
    })
    // When the second poll joins while the first quota read is in flight
    const p1 = mergeSubscriptionHubOverview(original, { fetchFn: fake.fetchFn, now: () => NOW, labels: LABELS })
    await started
    const p2 = mergeSubscriptionHubOverview(original, { fetchFn: fake.fetchFn, now: () => NOW, labels: LABELS })
    releaseQuota?.({ ok: true, value: { tier: 'Ent', checkedAt: NOW, windows: [{ level: 'weekly', label: 'w', usedPercent: 15, resetsAt: null }] } })
    const [r1, r2] = await Promise.all([p1, p2])
    // Then only one control-plane request was issued and both callers get data
    expect(quotaReads).toBe(1)
    expect(r1.providers[0]?.plan?.windows[0]?.percent).toBe(15)
    expect(r2.providers[0]?.plan?.windows[0]?.percent).toBe(15)
  })

  it('user with OpenDesign empty usage cache warms once and reuses warmed status on later polls', async () => {
    // Given OpenDesign status whose wallet cache starts empty then is populated
    const original = baseSnapshot(['opendesign'])
    let warmed = false
    const fake = makeFetch((path, method) => {
      if (path === HUB_PATH) return hubBody([{ id: 'opendesign', providerId: 'opendesign' }])
      if (path === '/opendesign/api/usage' && method === 'POST') {
        warmed = true
        return { ok: true, value: { usage: { fetchedAt: NOW, accounts: [] }, status: { authenticated: true, usage: { fetchedAt: NOW, accounts: [{ accountId: '1', ok: true, balanceUsd: '8.50', fetchedAt: NOW, error: '' }] } } } }
      }
      if (path === '/opendesign/api/status') {
        return {
          ok: true,
          value: warmed
            ? { authenticated: true, usage: { fetchedAt: NOW, accounts: [{ accountId: '1', ok: true, balanceUsd: '8.50', fetchedAt: NOW, error: '' }] } }
            : { authenticated: true, usage: null },
        }
      }
      throw new Error(`Unexpected ${method} ${path}`)
    })
    // When merged
    const merged = await mergeSubscriptionHubOverview(original, { fetchFn: fake.fetchFn, now: () => NOW, labels: LABELS })
    // Then warm-up POST ran once and balance is surfaced
    expect(merged.providers[0]?.balance).toMatchObject({ currency: 'USD', totalBalance: '8.50' })
    expect(fake.calls.map((c) => `${c.method} ${c.path}`)).toEqual([`GET ${HUB_PATH}`, 'GET /opendesign/api/status', 'POST /opendesign/api/usage', 'GET /opendesign/api/status'])
  })

  it('user manual refresh on Grok uses the fresh quota endpoint payload directly', async () => {
    // Given Grok refresh endpoint returning GrokQuotaDto while status cache is stale
    const original = baseSnapshot(['grok'])
    const fake = makeFetch((path, method) => {
      if (path === HUB_PATH) return hubBody([{ id: 'grok', providerId: 'grok' }])
      if (path === '/grok/api/quota' && method === 'GET') return { ok: true, value: { usedPercent: 64, plan: 'SuperGrok', resetsAt: NOW + 9000, fetchedAt: NOW } }
      if (path === '/grok/api/status') return { ok: true, value: { authenticated: true, quotaSupported: true, authMode: 'subscription', quota: { usedPercent: 5, fetchedAt: NOW - 9999 } } }
      throw new Error(`Unexpected ${method} ${path}`)
    })
    // When manual refresh runs
    const merged = await mergeSubscriptionHubOverview(original, { refresh: true, fetchFn: fake.fetchFn, now: () => NOW, labels: LABELS })
    // Then fresh 64 percent wins over cached 5 percent
    expect(merged.providers[0]?.plan?.windows[0]?.percent).toBe(64)
  })
})

describe('subscription hub registry coverage', () => {
  it('user registry lists exactly the twenty quota-capable routes with truthful credential gates', () => {
    // Given the exported subscription line specification table
    const expectedIds = [
      'alibaba-token-plan', 'aws-quick', 'claude-subscription', 'cline-pass', 'codearts', 'codex-chatgpt',
      'command-code', 'copilot', 'glm-coding-plan', 'grok', 'kimi-code', 'minimax-code', 'opencode-go',
      'opendesign', 'qoder', 'relayone', 'step-code', 'tencent-tokenhub', 'volcengine-ark', 'workbuddy-subscription',
    ].sort()
    // When provider IDs and control-plane gates are inspected
    const actualIds = SUBSCRIPTION_LINE_SPECS.map((spec) => spec.providerId).sort()
    const atp = specFor('alibaba-token-plan')
    const th = specFor('tencent-tokenhub')
    const ark = specFor('volcengine-ark')
    // Then the table has exactly those 20 unique routes and respects deployment/key flags
    expect(actualIds).toEqual(expectedIds)
    expect(atp.shouldFetchQuota?.({ accessKeyConfigured: true, quotaReadable: false })).toBe(false)
    expect(atp.shouldFetchQuota?.({ accessKeyConfigured: true, quotaReadable: true })).toBe(true)
    expect(th.shouldFetchQuota?.({ secretKeyConfigured: true })).toBe(true)
    expect(ark.shouldFetchQuota?.({ accessKeyConfigured: false })).toBe(false)
  })
})
