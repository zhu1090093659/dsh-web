/** @vitest-environment jsdom */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type { ComponentProps } from 'react'
import type { ConfigForm, ConfigFormSnapshot } from '@deepseek-ai/dsh-client-ui-settings/client'
import { SECTION_POLL_MS, UsageSectionCard, formatTokens, type UsageSettings } from '../src/client/UsageSectionCard.tsx'
import { UsageSettingsCardController, type UsageSettingsCardFace } from '../src/client/usage-settings-card.ts'
import { type UsageStoreInstance, type UsageUiState } from '../src/client/usage-store.ts'
import { calendarDateKeys, shiftDateKey } from '../src/core/period.ts'
import { addTotals, emptyTotals, type ProviderSnapshotView, type UsageDayView, type UsageOverviewView, type UsageTokenTotals, type UsageWindowView } from '../src/core/types.ts'
import { localDateKey } from '../src/core/ledger.ts'
import { zh } from '../src/client/locales.ts'

function todayStr(): string {
  return localDateKey(Date.now())
}

function memoryStorage(): Storage {
  const data = new Map<string, string>()
  return {
    get length() { return data.size },
    key: (index: number) => [...data.keys()][index] ?? null,
    getItem: (key: string) => data.get(String(key)) ?? null,
    setItem: (key: string, value: string) => { data.set(String(key), String(value)) },
    removeItem: (key: string) => { data.delete(String(key)) },
    clear: () => { data.clear() },
  }
}

function installStorage(storage: Storage = memoryStorage()): Storage {
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: storage })
  Object.defineProperty(window, 'localStorage', { configurable: true, value: storage })
  return storage
}

afterEach(() => {
  cleanup()
  restoreCanvasMocks()
  vi.unstubAllGlobals()
  vi.useRealTimers()
  document.documentElement.lang = ''
})

const voucherTexts: string[] = []
const voucherCtx = {
  textAlign: '',
  textBaseline: '',
  font: '',
  fillStyle: '',
  drawImage: () => {},
  measureText: () => ({ width: 40 }),
  fillText: (text: string) => { voucherTexts.push(text) },
}

class StubImage {
  naturalWidth = 800
  naturalHeight = 400
  onload: (() => void) | null = null
  onerror: (() => void) | null = null
  set src(_value: string) { queueMicrotask(() => this.onload?.()) }
}

let restoreCanvasMocks: () => void = () => {}

beforeEach(() => {
  installStorage()
  voucherTexts.length = 0
  document.documentElement.lang = 'zh-CN'
  vi.stubGlobal('Image', StubImage)
  const originalGetContext = HTMLCanvasElement.prototype.getContext
  const originalToBlob = HTMLCanvasElement.prototype.toBlob
  HTMLCanvasElement.prototype.getContext = (() => voucherCtx) as unknown as typeof HTMLCanvasElement.prototype.getContext
  HTMLCanvasElement.prototype.toBlob = ((cb: BlobCallback) => { cb(new Blob(['png'], { type: 'image/png' })) }) as typeof HTMLCanvasElement.prototype.toBlob
  restoreCanvasMocks = () => {
    HTMLCanvasElement.prototype.getContext = originalGetContext
    HTMLCanvasElement.prototype.toBlob = originalToBlob
  }
  vi.stubGlobal('fetch', vi.fn(async () => ({
    ok: true,
    json: async () => ({ show: false, remainingMs: 0 }),
  })))
})

function provider(row: Partial<ProviderSnapshotView> & Pick<ProviderSnapshotView, 'provider'>): ProviderSnapshotView {
  return { displayName: row.provider, credential: 'none', supported: true, ...row }
}

function makeWindow(range: { from: string; to: string }, totalsByDate: Record<string, UsageTokenTotals> = {}, providers: UsageWindowView['providers'] = []): UsageWindowView {
  const daily = calendarDateKeys(range.from, range.to).map((date) => ({ date, totals: { ...emptyTotals(), ...(totalsByDate[date] ?? emptyTotals()) } }))
  const totals = emptyTotals()
  for (const row of daily) addTotals(totals, row.totals)
  return { from: range.from, to: range.to, totals, providers, daily }
}

function overview(providers: ProviderSnapshotView[] = []): UsageOverviewView {
  const today = todayStr()
  return {
    updatedAt: 1_700_000_000_000,
    display: { currency: 'CNY', cnyPerUsd: 7.2 },
    providers,
    current: { provider: 'deepseek', model: 'deepseek-chat', source: 'live' },
    usage: {
      today: { date: today, totals: emptyTotals(), providers: [] },
      days: [{ date: today, totals: emptyTotals() }],
      availableDays: [today],
      range: { from: today, to: today, totals: emptyTotals(), providers: [] },
    },
  }
}

function liveStore(initial: UsageUiState): { store: UsageStoreInstance; publish: (next: UsageUiState) => void } {
  let held = initial
  let listeners: Array<() => void> = []
  const store = {
    subscribe: (listener: () => void) => {
      listeners.push(listener)
      return () => { listeners = listeners.filter((entry) => entry !== listener) }
    },
    getSnapshot: () => held,
  } as unknown as UsageStoreInstance
  return {
    store,
    publish: (next) => {
      held = next
      for (const listener of [...listeners]) listener()
    },
  }
}

function fakeStore(state: UsageUiState): UsageStoreInstance {
  return liveStore(state).store
}

function cardOf(form: ConfigForm<UsageSettings>): UsageSettingsCardFace {
  return new UsageSettingsCardController(form).inject()
}

function fakeForm(policy: {
  value?: UsageSettings
  writable?: boolean
  answer?: (field: string, value: unknown) => boolean | Promise<boolean>
} = {}): { form: ConfigForm<UsageSettings>; writes: Array<[string, unknown]>; publish: (patch: UsageSettings) => void } {
  const writes: Array<[string, unknown]> = []
  let listeners: Array<() => void> = []
  const snapshot = (current: UsageSettings, user?: UsageSettings): ConfigFormSnapshot<UsageSettings> => ({
    status: 'ready',
    value: current,
    base: undefined,
    user,
    revision: 1,
    writable: policy.writable ?? true,
  })
  let held = snapshot(policy.value ?? {})
  const form = {
    getSnapshot: () => held,
    subscribe: (listener: () => void) => {
      listeners.push(listener)
      return () => { listeners = listeners.filter((candidate) => candidate !== listener) }
    },
    set: () => Promise.resolve(false),
    unset: () => Promise.resolve(false),
    mutate: async (ops: ReadonlyArray<{ op: 'set' | 'unset'; path: readonly string[]; value?: unknown }>) => {
      for (const op of ops) writes.push([op.path[0] ?? '', op.value])
      const answers = await Promise.all(ops.map((op) => policy.answer?.(op.path[0] ?? '', op.value) ?? true))
      if (!answers.every(Boolean)) return false
      fold(Object.fromEntries(ops.map((op) => [op.path[0] ?? '', op.value])))
      return true
    },
  }
  const fold = (patch: UsageSettings): void => {
    held = snapshot({ ...held.value, ...patch }, { ...(held.user as UsageSettings | undefined), ...patch })
    for (const listener of [...listeners]) listener()
  }
  return {
    form: form as unknown as ConfigForm<UsageSettings>,
    writes,
    publish: (patch) => {
      held = snapshot({ ...held.value, ...patch }, held.user as UsageSettings | undefined)
      for (const listener of [...listeners]) listener()
    },
  }
}

const settings = fakeForm().form

function dayStub(day: Partial<UsageDayView> = {}): (date: string) => Promise<UsageDayView> {
  return async (date: string) => ({ date, totals: emptyTotals(), providers: [], ...day })
}

function cardProps(snapshot: UsageOverviewView | null, loadDay: (date: string) => Promise<UsageDayView> = dayStub()): ComponentProps<typeof UsageSectionCard> {
  return {
    store: fakeStore({ snapshot, status: snapshot === null ? 'loading' : 'ready', error: null }),
    poll: () => {},
    refresh: () => {},
    loadDay,
    settingsCard: cardOf(settings),
    close: () => {},
  }
}

const mixed = [
  provider({ provider: 'deepseek', displayName: 'DeepSeek', credential: 'env', balanceSupported: true, balance: { currency: 'CNY', totalBalance: '42.00', updatedAt: 1_700_000_000_000 } }),
  provider({ provider: 'deepseek-account', displayName: 'DeepSeek Account', credential: 'oauth', balanceSupported: true, balance: { currency: 'USD', totalBalance: '9.50', updatedAt: 1_700_000_000_000 } }),
  provider({ provider: 'kimi-coding', displayName: 'Kimi For Coding', credential: 'api-key', planSupported: true, balanceSupported: false, plan: { windows: [{ key: '5h', percent: 12.5 }], updatedAt: 1_700_000_000_000 } }),
  provider({ provider: 'zenmux', displayName: 'ZenMux', balanceSupported: false }),
  provider({ provider: 'unconfigured', displayName: 'NoCred', credential: 'none', balanceSupported: true }),
]

describe('UsageSectionCard overview shell', () => {
  it('user sees only the overview and Token 银行 tabs and overview blocks ordered quota before KPI before trend', async () => {
    // Given a snapshot with configured plan and balance providers
    render(<UsageSectionCard {...cardProps(overview(mixed))} />)
    // When multi-day period is selected after the single-day default
    expect(document.querySelector('[data-dsh-part="trend-card"]')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '近 7 天' }))
    await waitFor(() => { expect(document.querySelector('[data-dsh-part="trend-card"]')).not.toBe(null) })
    const tabs = screen.getAllByRole('tab').map((tab) => tab.textContent)
    const planCard = document.querySelector('[data-dsh-part="plan-card"]')
    const kpi = document.querySelector('[data-dsh-part="today-card"]')
    const trend = document.querySelector('[data-dsh-part="trend-card"]')
    const providersSection = screen.getByRole('region', { name: '提供方' })
    const modelsSection = screen.getByRole('region', { name: '模型' })
    // Then there are two tabs, no plans tab, and blocks follow Magpie overview order
    expect(tabs).toEqual(['概览', 'Token 银行'])
    expect(screen.queryByRole('tab', { name: '个人套餐' })).toBeNull()
    expect(document.querySelector('[data-dsh-part="header"]')).not.toBe(null)
    expect(screen.queryByRole('tab', { name: '用量' })).toBeNull()
    expect(planCard !== null && kpi !== null && (planCard.compareDocumentPosition(kpi) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0).toBe(true)
    expect(kpi !== null && trend !== null && (kpi.compareDocumentPosition(trend) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0).toBe(true)
    expect(trend !== null && (trend.compareDocumentPosition(providersSection) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0).toBe(true)
    expect(providersSection.compareDocumentPosition(modelsSection) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0)
    expect(screen.queryByText(zh['usage.footer.scopeNote'])).toBeNull()
    const scopeHelp = screen.getByRole('button', { name: `? ${zh['usage.breakdown.providers']}` })
    expect(scopeHelp.parentElement?.closest('button')).toBeNull()
    fireEvent.click(scopeHelp)
    expect(screen.getByRole('tooltip').textContent).toBe(zh['usage.footer.scopeNote'])
    expect(screen.getByRole('tooltip').textContent).toContain('DeepSeek')
    fireEvent.click(scopeHelp)
    expect(screen.queryByRole('tooltip')).toBeNull()
  })

  it('user navigates tabs with arrow keys and associates each tab with its tabpanel', () => {
    // Given the two-tab bar rendered with overview selected
    render(<UsageSectionCard {...cardProps(overview(mixed))} />)
    const overviewTab = screen.getByRole('tab', { name: '概览' })
    // When the user presses ArrowRight on the selected tab
    fireEvent.keyDown(overviewTab, { key: 'ArrowRight' })
    // Then Token 银行 becomes selected and its labelled tabpanel is shown
    const bankTab = screen.getByRole('tab', { name: 'Token 银行' })
    expect(bankTab.getAttribute('aria-selected')).toBe('true')
    expect(overviewTab.getAttribute('aria-selected')).toBe('false')
    expect(screen.getByRole('tabpanel').getAttribute('aria-labelledby')).toBe(bankTab.id)
  })

  it('user sees formatTokens unchanged for compact counts and sub-thousand values', () => {
    // Given representative token counts across magnitude boundaries
    const values = [0, -5, 999, 1000, 1234, 50_000, 1_234_567, 1_500_000_000, Number.NaN]
    // When formatted with the exported helper
    const rendered = values.map(formatTokens)
    // Then the legacy compact strings are preserved
    expect(rendered).toEqual(['0', '0', '999', '1k', '1.23k', '50k', '1.23M', '1.5B', '0'])
  })
})

describe('UsageSectionCard quota section', () => {
  it('user sees only relevant quota cards, distinct wallet source tags and no empty balance row on plan-only cards', () => {
    // Given plan-only, account balance, API balance, unsupported and uncredentialed providers
    render(<UsageSectionCard {...cardProps(overview(mixed))} />)
    // When the overview renders its quota section
    const cards = Array.from(document.querySelectorAll('[data-dsh-part="plan-card"]')) as HTMLElement[]
    // Then irrelevant providers are filtered out and balances carry their wallet source labels
    expect(cards).toHaveLength(3)
    expect(screen.getByText('¥42.00').textContent).toBe('¥42.00')
    expect(screen.getByText('$9.50').textContent).toBe('$9.50')
    expect(screen.getByText('登录账户').textContent).toBe('登录账户')
    expect(screen.getByText('API 凭据').textContent).toBe('API 凭据')
    expect(screen.queryByText('ZenMux')).toBeNull()
    expect(screen.queryByText('NoCred')).toBeNull()
    const kimiCard = cards.find((card) => card.textContent?.includes('Kimi For Coding')) as HTMLElement
    expect(kimiCard.querySelector('[data-dsh-part="provider-row"]')).toBeNull()
    expect(within(kimiCard).getByText('5 小时').textContent).toBe('5 小时')
  })

  it('user sees provider errors inside that provider card rather than one concatenated line', () => {
    // Given two configured providers whose probes both fail
    const failing = [
      provider({ provider: 'openai-codex', displayName: 'Codex', credential: 'oauth', planSupported: true, error: 'HTTP 401' }),
      provider({ provider: 'kimi-coding', displayName: 'Kimi', credential: 'api-key', planSupported: true, error: 'HTTP 403' }),
    ]
    render(<UsageSectionCard {...cardProps(overview(failing))} />)
    // When the quota cards render
    const cards = Array.from(document.querySelectorAll('[data-dsh-part="plan-card"]')) as HTMLElement[]
    // Then each error lives inside its own provider card and no separator joins them
    expect(cards).toHaveLength(2)
    expect(within(cards[0] as HTMLElement).getByText('查询失败：HTTP 401').textContent).toBe('查询失败：HTTP 401')
    expect(within(cards[1] as HTMLElement).getByText('查询失败：HTTP 403').textContent).toBe('查询失败：HTTP 403')
    expect(screen.queryByText(/401；/)).toBeNull()
  })

  it('user sees the dictionary label for Codex in a non-Chinese locale on its quota card', () => {
    // Given a configured Codex plan carrying a legacy Chinese host label
    document.documentElement.lang = 'ru'
    const codex = provider({
      provider: 'openai-codex',
      displayName: 'legacy label',
      credential: 'oauth',
      planSupported: true,
      plan: { windows: [{ key: '5h', percent: 12.5 }], updatedAt: 1 },
    })
    render(<UsageSectionCard {...cardProps(overview([codex]))} />)
    // When the overview renders
    const names = screen.getAllByText('Codex (ChatGPT)').map((el) => el.textContent)
    // Then the dictionary name replaces the legacy label without rendering raw plan keys
    expect(names).toHaveLength(1)
    expect(screen.queryByText('legacy label')).toBeNull()
    expect(screen.queryByText(/usage\.plan\.windows\./)).toBeNull()
  })

  it('user sees one concise empty card when no provider exposes quota or balance data', () => {
    // Given an unconfigured catalog only
    render(<UsageSectionCard {...cardProps(overview([provider({ provider: 'zenmux', displayName: 'ZenMux', balanceSupported: true })]))} />)
    // When the quota section renders
    // Then a single concise empty message appears instead of long legacy hints
    expect(screen.getByText('暂无已配置的套餐或余额数据').textContent).toBe('暂无已配置的套餐或余额数据')
    expect(document.querySelectorAll('[data-dsh-part="plan-card"]')).toHaveLength(0)
  })
})

describe('UsageSectionCard period and drill', () => {
  function periodSnapshot(): { snapshot: UsageOverviewView; calls: Array<{ from: string; to: string }>; loadWindow: (range: { from: string; to: string }) => Promise<UsageWindowView> } {
    const today = todayStr()
    const snapshot = overview([
      provider({ provider: 'deepseek', displayName: 'DeepSeek', credential: 'env', balanceSupported: true, balance: { currency: 'CNY', totalBalance: '10.00', updatedAt: 1 } }),
    ])
    const days = calendarDateKeys(shiftDateKey(today, -39), today)
    const totalsByDate: Record<string, UsageTokenTotals> = {}
    for (const [index, date] of days.entries()) totalsByDate[date] = { ...emptyTotals(), inputTokens: (index + 1) * 100, outputTokens: 50, calls: index + 1, cost: index === days.length - 1 ? 1.5 : 0.2 }
    snapshot.usage.today = { date: today, totals: totalsByDate[today] ?? emptyTotals(), providers: [{ provider: 'deepseek', totals: totalsByDate[today] ?? emptyTotals(), models: [] }] }
    snapshot.usage.days = days.map((date) => ({ date, totals: totalsByDate[date] ?? emptyTotals() }))
    snapshot.usage.availableDays = days
    const calls: Array<{ from: string; to: string }> = []
    const loadWindow = async (range: { from: string; to: string }): Promise<UsageWindowView> => {
      calls.push(range)
      const dates = calendarDateKeys(range.from, range.to)
      const view = makeWindow(range, totalsByDate, dates.length > 0 ? [{ provider: 'deepseek', totals: { ...emptyTotals(), inputTokens: dates.length * 100, calls: dates.length }, models: [{ model: 'deepseek-chat', totals: { ...emptyTotals(), inputTokens: dates.length * 100, calls: dates.length } }] }] : [])
      return view
    }
    return { snapshot, calls, loadWindow }
  }

  it('user switches 7d, 30d and all presets to matching calendar windows and linked KPIs', async () => {
    // Given an overview with forty days of ledger totals
    const { snapshot, calls, loadWindow } = periodSnapshot()
    const today = todayStr()
    render(<UsageSectionCard {...cardProps(snapshot)} loadWindow={loadWindow} />)
    // When the user clicks the 7d, 30d and all presets in turn
    fireEvent.click(screen.getByRole('button', { name: '近 7 天' }))
    await waitFor(() => { expect(calls.at(-1)).toEqual({ from: shiftDateKey(today, -6), to: today }) })
    fireEvent.click(screen.getByRole('button', { name: '近 30 天' }))
    await waitFor(() => { expect(calls.at(-1)).toEqual({ from: shiftDateKey(today, -29), to: today }) })
    fireEvent.click(screen.getByRole('button', { name: '全部' }))
    await waitFor(() => { expect(calls.at(-1)).toEqual({ from: shiftDateKey(today, -39), to: today }) })
    // Then KPI totals update to each loaded window and all preset stays highlighted
    const expectedTotal = Array.from({ length: 40 }, (_, i) => (i + 1) * 100 + 50).reduce((a, b) => a + b, 0)
    const kpi = document.querySelector('[data-dsh-part="today-card"]') as HTMLElement
    await waitFor(() => { expect(within(kpi).getByText(formatTokens(expectedTotal)).textContent).toBe(formatTokens(expectedTotal)) })
    expect(expectedTotal).toBe(84_000)
    expect(screen.getByRole('button', { name: '全部' }).getAttribute('aria-pressed')).toBe('true')
    expect(screen.getByRole('button', { name: '近 7 天' }).getAttribute('aria-pressed')).toBe('false')
  })

  it('user drills a trend bar into that single day and returns to today via the today preset', async () => {
    // Given a 7-day window loaded with daily bars
    const { snapshot, calls, loadWindow } = periodSnapshot()
    const today = todayStr()
    const targetDay = shiftDateKey(today, -2)
    render(<UsageSectionCard {...cardProps(snapshot)} loadWindow={loadWindow} />)
    fireEvent.click(screen.getByRole('button', { name: '近 7 天' }))
    await waitFor(() => { expect(document.querySelectorAll('[data-dsh-part="usage-chart"] button[data-date]')).toHaveLength(7) })
    // When the user clicks the bar three days ago
    const bar = document.querySelector(`[data-dsh-part="usage-chart"] button[data-date="${targetDay}"]`) as HTMLButtonElement
    fireEvent.click(bar)
    // Then the window reloads that single day and a focused single-day view without a redundant one-bar chart appears, and KPIs match that day
    await waitFor(() => { expect(calls.at(-1)).toEqual({ from: targetDay, to: targetDay }) })
    expect(document.querySelector('[data-dsh-part="trend-card"]')).toBeNull()
    expect(screen.getByRole('button', { name: '自定义' }).textContent).toBe(targetDay.slice(5))
    expect(screen.getByRole('button', { name: '今日' }).getAttribute('aria-pressed')).toBe('false')
    const targetTokens = snapshot.usage.days.find((row) => row.date === targetDay)?.totals.inputTokens ?? 0
    const kpi = document.querySelector('[data-dsh-part="today-card"]') as HTMLElement
    await waitFor(() => { expect(within(kpi).getByText(formatTokens(targetTokens + 50)).textContent).toBe(formatTokens(targetTokens + 50)) })
    // When the user clicks today preset
    fireEvent.click(screen.getByRole('button', { name: '今日' }))
    // Then today single-day window loads again and today preset is highlighted
    await waitFor(() => { expect(calls.at(-1)).toEqual({ from: today, to: today }) })
    expect(screen.getByRole('button', { name: '今日' }).getAttribute('aria-pressed')).toBe('true')
  })

  it('user sees linked providers and models breakdowns for the selected window', async () => {
    // Given a window loader returning distinct provider and model rows for 7d
    const today = todayStr()
    const snapshot = overview([])
    snapshot.usage.availableDays = [shiftDateKey(today, -6), today]
    const loadWindow = async (range: { from: string; to: string }): Promise<UsageWindowView> => {
      const isWeek = range.from !== today
      const rows = isWeek
        ? [
          { provider: 'kimi-coding', totals: { ...emptyTotals(), inputTokens: 5000, calls: 12, cost: 2 }, models: [{ model: 'kimi-k2', totals: { ...emptyTotals(), inputTokens: 5000, calls: 12 } }] },
          { provider: 'deepseek', totals: { ...emptyTotals(), inputTokens: 2000, calls: 4, cost: 0.4 }, models: [{ model: 'deepseek-chat', totals: { ...emptyTotals(), inputTokens: 2000, calls: 4 } }] },
        ]
        : [{ provider: 'deepseek', totals: { ...emptyTotals(), inputTokens: 300, calls: 1 }, models: [{ model: 'deepseek-chat', totals: { ...emptyTotals(), inputTokens: 300, calls: 1 } }] }]
      const view = makeWindow(range, {}, rows)
      const totals = emptyTotals()
      for (const row of rows) addTotals(totals, row.totals)
      return { ...view, totals }
    }
    render(<UsageSectionCard {...cardProps(snapshot)} loadWindow={loadWindow} />)
    // When the user switches to 近 7 天
    fireEvent.click(screen.getByRole('button', { name: '近 7 天' }))
    // Then provider and model sections both show the 7d rows
    await waitFor(() => { expect(screen.getByText('kimi-k2').textContent).toBe('kimi-k2') })
    expect(document.querySelector('[data-provider="kimi-coding"]')?.textContent).toContain('5k')
    expect(screen.getByText('deepseek-chat').textContent).toBe('deepseek-chat')
  })
})

describe('Token 银行 tab', () => {
  it('user sees the empty state when the ledger holds no usage', () => {
    // Given an overview whose ledger holds no usage
    render(<UsageSectionCard {...cardProps(overview([]))} />)
    // When the user opens Token 银行
    fireEvent.click(screen.getByRole('tab', { name: 'Token 银行' }))
    // Then the bank reports missing usage, offers all-retained and today options and hides save
    expect(screen.getByText('暂无用量数据').textContent).toBe('暂无用量数据')
    expect(screen.queryByRole('button', { name: '保存图片' })).toBeNull()
    const select = screen.getByLabelText('查看日期') as HTMLSelectElement
    expect(Array.from(select.options).map((option) => option.textContent)).toEqual(['全部保留期', '今日'])
  })

  it('user gets the voucher minted from whole-ledger rows with official-only spend and no share without canShare', () => {
    // Given a whole-ledger aggregate of official and relay rows
    const snapshot = overview([])
    snapshot.usage.all = {
      from: '2025-12-01',
      to: todayStr(),
      totals: emptyTotals(),
      providers: [
        { provider: 'deepseek', totals: { ...emptyTotals(), inputTokens: 1_000_000, outputTokens: 234_567, calls: 12, cost: 3.5 }, models: [] },
        { provider: 'kimi-coding', totals: { ...emptyTotals(), inputTokens: 999_999, calls: 5, cost: 9.99 }, models: [] },
      ],
    }
    render(<UsageSectionCard {...cardProps(snapshot)} />)
    // When the user opens Token 银行
    fireEvent.click(screen.getByRole('tab', { name: 'Token 银行' }))
    // Then minted tokens include all providers while spend counts only the DeepSeek official route
    expect(screen.getByText('累计铸造 2 鲸元（2.23M tokens）').textContent).toBe('累计铸造 2 鲸元（2.23M tokens）')
    expect(screen.getByText('消费估算：约 ¥3.50').textContent).toBe('消费估算：约 ¥3.50')
    expect(screen.getByText('17 次调用').textContent).toBe('17 次调用')
    expect(screen.getByText(`统计窗口 2025-12-01 ~ ${todayStr()}`).textContent).toContain('2025-12-01')
    expect(screen.getByRole('button', { name: '保存图片' }).textContent).toBe('保存图片')
    expect(screen.queryByRole('button', { name: '分享' })).toBeNull()
    expect(document.querySelector('[data-dsh-part="bank-card"]')).not.toBe(null)
    expect(document.querySelector('[data-dsh-part="voucher-preview"]')).not.toBe(null)
  })

  it('user opens the voucher rule hint from the bank card title while minted facts stay inline', () => {
    // Given a whole-ledger aggregate that can mint a voucher
    const snapshot = overview([])
    snapshot.usage.all = {
      from: '2025-12-01',
      to: todayStr(),
      totals: emptyTotals(),
      providers: [
        { provider: 'deepseek', totals: { ...emptyTotals(), inputTokens: 1_000_000, outputTokens: 234_567, calls: 12, cost: 3.5 }, models: [] },
        { provider: 'kimi-coding', totals: { ...emptyTotals(), inputTokens: 999_999, calls: 5, cost: 9.99 }, models: [] },
      ],
    }
    // When the user opens Token 银行
    render(<UsageSectionCard {...cardProps(snapshot)} />)
    fireEvent.click(screen.getByRole('tab', { name: 'Token 银行' }))
    // Then the rule lives behind the title ? and minted facts stay inline
    expect(screen.queryByText(zh['usage.bank.hint'])).toBeNull()
    expect(screen.getByText('累计铸造 2 鲸元（2.23M tokens）').textContent).toBe('累计铸造 2 鲸元（2.23M tokens）')
    const bankCard = document.querySelector('[data-dsh-part="bank-card"]') as HTMLElement
    expect(bankCard.textContent?.includes(zh['usage.bank.hint'])).toBe(false)
    const help = screen.getByRole('button', { name: `? ${zh['usage.bank.title']}` })
    expect(help.parentElement?.closest('button')).toBeNull()
    fireEvent.click(help)
    expect(screen.getByRole('tooltip').textContent).toBe(zh['usage.bank.hint'])
    fireEvent.click(help)
    expect(screen.queryByRole('tooltip')).toBeNull()
  })

  it('user sees the official balance watch preferred over the fold-time estimate for the spend line', () => {
    // Given an official row and an observed balance spend of 12.50 yuan
    const snapshot = overview([])
    snapshot.usage.all = {
      from: '2026-01-01',
      to: '2026-01-01',
      totals: emptyTotals(),
      providers: [{ provider: 'deepseek', totals: { ...emptyTotals(), inputTokens: 50_000, calls: 2, cost: 0.1 }, models: [] }],
    }
    snapshot.usage.observedSpend = { cny: 12.5, since: new Date(2026, 0, 2, 12).getTime() }
    render(<UsageSectionCard {...cardProps(snapshot)} />)
    // When the user opens Token 银行
    fireEvent.click(screen.getByRole('tab', { name: 'Token 银行' }))
    // Then the spend line reports observed spend and omits the estimate
    expect(screen.getByText('官方余额实测花费 ¥12.50（自 2026-01-02 起）').textContent).toContain('¥12.50')
    expect(screen.queryByText(/消费估算/)).toBeNull()
  })

  it('user falls back to the 30-day range when an older host serves no all aggregate', () => {
    // Given only the 30-day range aggregate on the host snapshot
    const snapshot = overview([])
    snapshot.usage.range = {
      from: '2026-01-01',
      to: '2026-01-01',
      totals: emptyTotals(),
      providers: [{ provider: 'deepseek-official', totals: { ...emptyTotals(), inputTokens: 5000, calls: 2, cost: 0.01 }, models: [] }],
    }
    render(<UsageSectionCard {...cardProps(snapshot)} />)
    // When the user opens Token 银行
    fireEvent.click(screen.getByRole('tab', { name: 'Token 银行' }))
    // Then the voucher uses that range window
    expect(screen.getByText('统计窗口 2026-01-01 ~ 2026-01-01').textContent).toBe('统计窗口 2026-01-01 ~ 2026-01-01')
    expect(screen.getByRole('button', { name: '保存图片' }).textContent).toBe('保存图片')
  })

  it('user mints the voucher from one picked bank day and resets to all retained days when that day ages out', async () => {
    // Given a whole-ledger total and one recorded past day worth one whale yuan
    const today = todayStr()
    const older = shiftDateKey(today, -1)
    const snapshot = overview([])
    snapshot.usage.today = { date: today, totals: emptyTotals(), providers: [] }
    snapshot.usage.availableDays = [older, today]
    snapshot.usage.all = {
      from: shiftDateKey(today, -30),
      to: today,
      totals: emptyTotals(),
      providers: [{ provider: 'deepseek', totals: { ...emptyTotals(), inputTokens: 5_000_000, calls: 40 }, models: [] }],
    }
    snapshot.usage.observedSpend = { cny: 9.9, since: new Date(2025, 11, 1, 12).getTime() }
    const loadDay = async (date: string): Promise<UsageDayView> => ({
      date,
      totals: { ...emptyTotals(), inputTokens: 1_000_000, calls: 4, cost: 1.25 },
      providers: [{ provider: 'deepseek', totals: { ...emptyTotals(), inputTokens: 1_000_000, calls: 4, cost: 1.25 }, models: [] }],
    })
    const held = liveStore({ snapshot, status: 'ready', error: null })
    render(<UsageSectionCard {...cardProps(snapshot, loadDay)} store={held.store} />)
    fireEvent.click(screen.getByRole('tab', { name: 'Token 银行' }))
    // When the user picks the older day
    await act(async () => {
      fireEvent.change(screen.getByLabelText('查看日期'), { target: { value: older } })
    })
    // Then the voucher mints that single day and drops the cumulative observed spend
    expect(screen.getByText(`统计窗口 ${older} ~ ${older}`).textContent).toBe(`统计窗口 ${older} ~ ${older}`)
    expect(screen.getByText('累计铸造 1 鲸元（1M tokens）').textContent).toBe('累计铸造 1 鲸元（1M tokens）')
    expect(screen.getByText('消费估算：约 ¥1.25').textContent).toBe('消费估算：约 ¥1.25')
    expect(screen.queryByText(/官方余额实测花费/)).toBeNull()
    // When retention prunes that day and a new snapshot arrives
    const pruned = overview([])
    pruned.usage.today = snapshot.usage.today
    pruned.usage.availableDays = [today]
    pruned.usage.all = snapshot.usage.all
    act(() => { held.publish({ snapshot: pruned, status: 'ready', error: null }) })
    // Then the bank select falls back to the all-retained option and the cumulative window
    expect((screen.getByLabelText('查看日期') as HTMLSelectElement).value).toBe('all')
    expect(screen.getByText(`统计窗口 ${pruned.usage.all?.from} ~ ${today}`).textContent).toContain(pruned.usage.all?.from ?? '')
  })

  it('user sees a failed bank day load as its own error instead of a stale voucher', async () => {
    // Given a host whose day endpoint rejects
    const today = todayStr()
    const older = shiftDateKey(today, -1)
    const snapshot = overview([])
    snapshot.usage.availableDays = [older, today]
    const failing = async (): Promise<UsageDayView> => { throw new Error('usage day failed: 500') }
    render(<UsageSectionCard {...cardProps(snapshot, failing)} />)
    fireEvent.click(screen.getByRole('tab', { name: 'Token 银行' }))
    // When the user selects that day
    await act(async () => {
      fireEvent.change(screen.getByLabelText('查看日期'), { target: { value: older } })
    })
    // Then the bank card shows the day error and hides minted totals
    expect(await screen.findByText('该日用量加载失败：usage day failed: 500')).not.toBe(null)
    expect(screen.queryByText(/累计铸造/)).toBeNull()
  })

  it('user draws the voucher canvas and downloads a PNG when saving', async () => {
    // Given a host with one whale yuan of usage and canvas drawing tracked
    const snapshot = overview([])
    snapshot.usage.all = {
      from: '2026-01-01',
      to: '2026-01-02',
      totals: emptyTotals(),
      providers: [{ provider: 'deepseek', totals: { ...emptyTotals(), inputTokens: 1_200_000, calls: 6, cost: 2 }, models: [] }],
    }
    const downloads: string[] = []
    const originalAnchorClick = HTMLAnchorElement.prototype.click
    HTMLAnchorElement.prototype.click = function click(this: HTMLAnchorElement) { downloads.push(this.download) }
    URL.createObjectURL = () => 'blob:voucher-test'
    URL.revokeObjectURL = () => {}
    try {
      render(<UsageSectionCard {...cardProps(snapshot)} />)
      fireEvent.click(screen.getByRole('tab', { name: 'Token 银行' }))
      const canvas = document.querySelector('[data-dsh-part="voucher-preview"] canvas') as HTMLCanvasElement
      // When art decodes and the user clicks save image
      await waitFor(() => { expect(canvas.width).toBe(800) })
      fireEvent.click(screen.getByRole('button', { name: '保存图片' }))
      // Then canvas drew denomination and serial lines and save produced a dated PNG download
      expect(voucherTexts[0]).toBe('1')
      expect(voucherTexts.some((line) => line.startsWith('NO.') && line.includes('2026-01-01'))).toBe(true)
      expect(downloads).toEqual(['dsh-whale-voucher-2026-01-02.png'])
      expect(screen.queryByText(/票券生成失败/)).toBeNull()
    } finally {
      HTMLAnchorElement.prototype.click = originalAnchorClick
    }
  })
})

function trendSnapshot(count: number, currentId: string): UsageOverviewView {
  const snapshot = overview([])
  const today = todayStr()
  const rows = Array.from({ length: count }, (_, index) => {
    const total = (count - index) * 1000
    return {
      provider: `provider-${index + 1}`,
      totals: { ...emptyTotals(), inputTokens: total, calls: count - index },
      models: [{ model: `model-${index + 1}`, totals: { ...emptyTotals(), inputTokens: total, calls: count - index } }],
    }
  })
  snapshot.usage.today = { date: today, totals: { ...emptyTotals(), inputTokens: 36_000, calls: count }, providers: rows }
  snapshot.current = { provider: currentId, model: '', source: 'live' }
  return snapshot
}

describe('provider breakdown compact list', () => {
  it('user sees the top five providers plus an out-of-top current provider and expands all on demand', () => {
    // Given eight providers where current provider ranks eighth
    const snapshot = trendSnapshot(8, 'provider-8')
    render(<UsageSectionCard {...cardProps(snapshot)} />)
    const list = document.querySelector('[data-dsh-part="provider-list"]') as HTMLElement
    const idsOf = (): Array<string | null> => Array.from(list.querySelectorAll('[data-dsh-part="provider-row"]')).map((el) => el.getAttribute('data-provider'))
    // When the compact list renders
    // Then top five and current are shown in source order without models inline
    expect(idsOf()).toEqual(['provider-1', 'provider-2', 'provider-3', 'provider-4', 'provider-5', 'provider-8'])
    expect(within(list).getByText('当前').textContent).toBe('当前')
    const showAll = screen.getByRole('button', { name: '查看全部 8 个提供方' })
    expect(showAll.getAttribute('aria-expanded')).toBe('false')
    // When the user expands and collapses
    fireEvent.click(showAll)
    expect(idsOf()).toHaveLength(8)
    const collapse = screen.getByRole('button', { name: '收起' })
    expect(collapse.getAttribute('aria-expanded')).toBe('true')
    fireEvent.click(collapse)
    expect(idsOf()).toEqual(['provider-1', 'provider-2', 'provider-3', 'provider-4', 'provider-5', 'provider-8'])
  })

  it('user sees no redundant show-all control when a sixth current provider already fills the compact list', () => {
    // Given six providers where current provider ranks sixth
    render(<UsageSectionCard {...cardProps(trendSnapshot(6, 'provider-6'))} />)
    // When the provider list renders
    const rows = document.querySelectorAll('[data-dsh-part="provider-list"] [data-dsh-part="provider-row"]')
    // Then all six appear and no expand-all button is offered
    expect(rows).toHaveLength(6)
    expect(screen.queryByRole('button', { name: /查看全部.*个提供方/ })).toBeNull()
  })
})

describe('UsageSectionCard partner banner', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      json: async () => ({ show: true, remainingMs: 120_000 }),
    })))
  })

  it('user sees a sponsor-labeled banner above the tab list after the host confirms a campaign', async () => {
    // Given a host confirming an active campaign
    render(<UsageSectionCard {...cardProps(overview(mixed))} />)
    // When the campaign check resolves
    expect(screen.queryByRole('complementary', { name: '赞助商' })).toBeNull()
    const banner = await screen.findByRole('complementary', { name: '赞助商' })
    // Then the banner sits before the tablist and carries sponsored links
    const tablist = screen.getByRole('tablist')
    expect(banner.compareDocumentPosition(tablist) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0)
    expect(within(banner).getAllByRole('link')).toHaveLength(3)
  })

  it('user switching between overview and bank tabs keeps the same partner banner mounted', async () => {
    // Given the partner banner rendered on overview
    render(<UsageSectionCard {...cardProps(overview(mixed))} />)
    const initialBanner = await screen.findByRole('complementary', { name: '赞助商' })
    // When switching to Token 银行 and back to 概览
    fireEvent.click(screen.getByRole('tab', { name: 'Token 银行' }))
    const bankBanner = screen.getByRole('complementary', { name: '赞助商' })
    fireEvent.click(screen.getByRole('tab', { name: '概览' }))
    const overviewBanner = screen.getByRole('complementary', { name: '赞助商' })
    // Then the same banner DOM node persists across both switches
    expect(bankBanner).toBe(initialBanner)
    expect(overviewBanner).toBe(initialBanner)
  })

  it('user disabling the plugin stops seeing the partner banner until re-enabled', async () => {
    // Given an enabled usage section with the banner visible
    const live = fakeForm({ value: { enabled: true } })
    render(<UsageSectionCard {...cardProps(overview(mixed))} settingsCard={cardOf(live.form)} />)
    await screen.findAllByRole('complementary', { name: '赞助商' })
    // When the host toggles enabled off and on
    act(() => { live.publish({ enabled: false }) })
    const hidden = screen.queryByRole('complementary', { name: '赞助商' })
    act(() => { live.publish({ enabled: true }) })
    // Then banner hides while disabled and returns when enabled
    expect(hidden).toBeNull()
    expect(await screen.findAllByRole('complementary', { name: '赞助商' })).toHaveLength(1)
  })

  it('user stops seeing an active banner when a later review fails', async () => {
    // Given a visible banner whose next campaign review returns 503
    vi.useFakeTimers()
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce({ ok: true, json: async () => ({ show: true, remainingMs: 120_000 }) })
      .mockResolvedValue({ ok: false, status: 503, json: async () => ({}) }))
    render(<UsageSectionCard {...cardProps(overview(mixed))} />)
    await act(async () => { await Promise.resolve(); await Promise.resolve() })
    expect(screen.getByRole('complementary', { name: '赞助商' }).getAttribute('aria-label')).toBe('赞助商')
    // When one review period elapses and fails
    await act(async () => { vi.advanceTimersByTime(60_000); await Promise.resolve(); await Promise.resolve() })
    // Then the banner unmounts rather than staying visible past failed authorization
    expect(screen.queryByRole('complementary', { name: '赞助商' })).toBeNull()
  })
})

describe('UsageSectionCard disabled and failed states', () => {
  it('user sees polling stopped and the header switch while the plugin is disabled', () => {
    // Given plugin enabled setting false
    const fired: number[] = []
    const live = fakeForm({ value: { enabled: false } })
    render(<UsageSectionCard {...cardProps(overview(mixed))} poll={() => fired.push(1)} settingsCard={cardOf(live.form)} />)
    // When the card renders
    // Then polling stays idle, switch is off and no tabs render
    expect(fired).toEqual([])
    expect(screen.getByRole('switch', { name: '使用统计' }).getAttribute('aria-checked')).toBe('false')
    expect(screen.queryByRole('tablist')).toBeNull()
  })

  it('user resumes polling once the Host reports the plugin enabled again', () => {
    // Given a disabled section that has never polled
    const fired: number[] = []
    const live = fakeForm({ value: { enabled: false } })
    render(<UsageSectionCard {...cardProps(overview(mixed))} poll={() => fired.push(Date.now())} settingsCard={cardOf(live.form)} />)
    expect(fired).toEqual([])
    // When the form publishes enabled true
    act(() => { live.publish({ enabled: true }) })
    // Then one immediate poll fires and the overview tabs mount
    expect(fired).toHaveLength(1)
    expect(screen.getByRole('tablist')).not.toBe(null)
  })

  it('user sees a friendly first-load error card whose retry button reloads the overview', () => {
    // Given initial load failed with no snapshot
    let polls = 0
    const held = liveStore({ snapshot: null, status: 'error', error: 'usage failed: 500' })
    const snap = overview(mixed)
    render(<UsageSectionCard {...cardProps(snap)} store={held.store} poll={() => { polls += 1; if (polls > 1) held.publish({ snapshot: snap, status: 'ready', error: null }) }} />)
    // When the initial error card renders and user clicks retry
    expect(screen.getByText('加载失败：usage failed: 500').textContent).toContain('500')
    expect(screen.getByRole('button', { name: '重试' }).textContent).toBe('重试')
    fireEvent.click(screen.getByRole('button', { name: '重试' }))
    // Then retry polls again and overview content mounts
    expect(polls).toBeGreaterThanOrEqual(2)
    expect(document.querySelector('[data-dsh-part="today-card"]')).not.toBe(null)
  })

  it('user keeps settings controls and KPI content mounted when a later poll fails', () => {
    // Given an already loaded snapshot that transitions into an error state
    const snap = overview(mixed)
    snap.usage.today = { date: todayStr(), totals: { ...emptyTotals(), inputTokens: 2500, calls: 3 }, providers: [] }
    const held = liveStore({ snapshot: snap, status: 'ready', error: null })
    render(<UsageSectionCard {...cardProps(snap)} store={held.store} />)
    // When a poll failure is published
    act(() => { held.publish({ snapshot: snap, status: 'error', error: 'network down' }) })
    // Then inline status line reports the error while KPIs and settings stay on screen
    const statusLine = screen.getByRole('status')
    expect(statusLine.textContent).toContain('加载失败：network down')
    expect(statusLine.querySelectorAll('button')).toHaveLength(1)
    expect(document.querySelector('[data-dsh-part="provider-list"]')).not.toBe(null)
    expect(screen.getByLabelText('轮询间隔（秒）')).not.toBe(null)
  })
})

describe('UsageSectionCard settings writes', () => {
  it('user surfaces a Host-refused write as a failed save without flipping the switch', async () => {
    // Given the host refuses settings writes
    const live = fakeForm({ value: { enabled: true }, answer: () => false })
    render(<UsageSectionCard {...cardProps(overview(mixed))} settingsCard={cardOf(live.form)} />)
    // When the user toggles the switch
    fireEvent.click(screen.getByRole('switch', { name: '使用统计' }))
    await waitFor(() => { expect(screen.getByText(/没有保存成功/).textContent).toContain('没有保存成功') })
    // Then failed save text appears and switch stays enabled
    expect(live.writes).toEqual([['enabled', false]])
    expect(screen.getByRole('switch', { name: '使用统计' }).getAttribute('aria-checked')).toBe('true')
  })

  it('user surfaces a rejecting settings transport with its own message', async () => {
    // Given a rejecting settings bridge
    const live = fakeForm({ value: { enabled: true }, answer: () => Promise.reject(new Error('settings bridge unreachable')) })
    render(<UsageSectionCard {...cardProps(overview(mixed))} settingsCard={cardOf(live.form)} />)
    // When the user toggles the switch
    fireEvent.click(screen.getByRole('switch', { name: '使用统计' }))
    // Then failure reason names the bridge error
    await waitFor(() => { expect(screen.getByText(/没有保存成功.*settings bridge unreachable/).textContent).toContain('settings bridge unreachable') })
  })

  it('user sees no failure notice for an accepted write', async () => {
    // Given an accepting settings bridge
    const live = fakeForm({ value: { enabled: true } })
    render(<UsageSectionCard {...cardProps(overview(mixed))} settingsCard={cardOf(live.form)} />)
    // When the user toggles the switch
    fireEvent.click(screen.getByRole('switch', { name: '使用统计' }))
    await waitFor(() => { expect(live.writes).toEqual([['enabled', false]]) })
    // Then the write is recorded without failure notice
    expect(screen.queryByText(/没有保存成功/)).toBeNull()
  })

  it('user writes the typed poll interval on Enter and keeps out-of-range drafts off the wire', async () => {
    // Given a default settings form
    const live = fakeForm()
    render(<UsageSectionCard {...cardProps(overview(mixed))} settingsCard={cardOf(live.form)} />)
    const interval = screen.getByLabelText('轮询间隔（秒）')
    // When the user commits a valid then an invalid interval
    fireEvent.change(interval, { target: { value: '120' } })
    fireEvent.keyDown(interval, { key: 'Enter' })
    await waitFor(() => { expect(live.writes).toEqual([['pollIntervalSec', 120]]) })
    fireEvent.change(interval, { target: { value: '10' } })
    fireEvent.keyDown(interval, { key: 'Enter' })
    await act(async () => { await Promise.resolve() })
    // Then only the valid value reached the wire
    expect(live.writes).toEqual([['pollIntervalSec', 120]])
  })

  it('user switching the display currency writes currency and custom rate and ignores zero rate', async () => {
    // Given spend currency starts at default CNY without a rate field
    const live = fakeForm()
    render(<UsageSectionCard {...cardProps(overview(mixed))} settingsCard={cardOf(live.form)} />)
    expect(screen.queryByLabelText('汇率')).toBeNull()
    // When the user selects USD and types a rate
    fireEvent.click(screen.getByRole('button', { name: 'USD' }))
    await waitFor(() => { expect(live.writes).toEqual([['spendCurrency', 'USD']]) })
    const rate = screen.getByLabelText('汇率')
    fireEvent.change(rate, { target: { value: '7.15' } })
    fireEvent.keyDown(rate, { key: 'Enter' })
    await waitFor(() => { expect(live.writes).toEqual([['spendCurrency', 'USD'], ['cnyPerUsd', 7.15]]) })
    fireEvent.change(screen.getByLabelText('汇率'), { target: { value: '0' } })
    fireEvent.keyDown(screen.getByLabelText('汇率'), { key: 'Enter' })
    await act(async () => { await Promise.resolve() })
    // Then invalid zero rate never writes to the host
    expect(live.writes).toEqual([['spendCurrency', 'USD'], ['cnyPerUsd', 7.15]])
  })
})

describe('peak marker and polling cadence', () => {
  it('user reads compact peak and off-peak tags with boundary hints in the cost block', () => {
    // Given Friday peak and Saturday off-peak clocks
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-08-28T02:00:00Z'))
    const view = render(<UsageSectionCard {...cardProps(overview(mixed))} />)
    // When rendered inside the peak window
    const peakLine = document.querySelector('[data-dsh-part="peak-status"]') as HTMLElement
    // Then compact tag and boundary text show
    expect(peakLine.getAttribute('data-peak')).toBe('on')
    expect(peakLine.textContent).toBe('高峰')
    expect(peakLine.parentElement?.textContent).toContain('结束')
    // When the clock moves to Saturday off-peak and remounts
    view.unmount()
    vi.setSystemTime(new Date('2026-08-29T02:00:00Z'))
    render(<UsageSectionCard {...cardProps(overview(mixed))} />)
    const offLine = document.querySelector('[data-dsh-part="peak-status"]') as HTMLElement
    expect(offLine.getAttribute('data-peak')).toBe('off')
    expect(offLine.textContent).toBe('空闲')
    expect(offLine.parentElement?.textContent).toContain('进入高峰')
  })

  it('user gets one overview refresh per minute while the section is visible', () => {
    // Given fake time at the start of a day and an enabled section
    vi.useFakeTimers()
    const start = new Date('2026-01-01T00:00:00Z').getTime()
    vi.setSystemTime(start)
    const fired: number[] = []
    const live = fakeForm({ value: { enabled: true } })
    // When the section stays open just short of one minute and then crosses it
    render(<UsageSectionCard {...cardProps(overview(mixed))} poll={() => { fired.push(Date.now()) }} settingsCard={cardOf(live.form)} />)
    expect(SECTION_POLL_MS).toBe(60_000)
    expect(fired).toEqual([start])
    act(() => { vi.advanceTimersByTime(59_999) })
    expect(fired).toEqual([start])
    act(() => { vi.advanceTimersByTime(1) })
    // Then polling fires again on the 60-second cadence
    expect(fired).toEqual([start, start + 60_000])
  })
})
