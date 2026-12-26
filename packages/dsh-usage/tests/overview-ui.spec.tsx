/** @vitest-environment jsdom */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type { ComponentProps } from 'react'
import type { ConfigForm } from '@deepseek-ai/dsh-client-ui-settings/client'
import { UsageSectionCard, type UsageSettings } from '../src/client/UsageSectionCard.tsx'
import { UsageSettingsCardController, type UsageSettingsCardFace } from '../src/client/usage-settings-card.ts'
import { type UsageStoreInstance, type UsageUiState } from '../src/client/usage-store.ts'
import { USAGE_AUTO_REFRESH_KEY, USAGE_BREAKDOWN_SORT_KEY, USAGE_PERIOD_STORAGE_KEY, USAGE_QUOTA_LAYOUT_KEY, USAGE_QUOTA_MODE_KEY, calendarDateKeys, planPace, shiftDateKey } from '../src/core/period.ts'
import { addTotals, emptyTotals, type PlanWindowView, type ProviderSnapshotView, type UsageDayView, type UsageOverviewView, type UsageTokenTotals, type UsageWindowView } from '../src/core/types.ts'
import { localDateKey } from '../src/core/ledger.ts'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.useRealTimers()
  document.documentElement.lang = ''
})

beforeEach(() => {
  installStorage()
  document.documentElement.lang = 'zh-CN'
  vi.stubGlobal('fetch', vi.fn(async () => ({
    ok: true,
    json: async () => ({ show: false, remainingMs: 0 }),
  })))
})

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

async function flush(): Promise<void> {
  await act(async () => {
    for (let i = 0; i < 8; i += 1) await Promise.resolve()
  })
}

function provider(row: Partial<ProviderSnapshotView> & Pick<ProviderSnapshotView, 'provider'>): ProviderSnapshotView {
  return { displayName: row.provider, credential: 'none', supported: true, ...row }
}

function totals(partial: Partial<UsageTokenTotals> = {}): UsageTokenTotals {
  return { ...emptyTotals(), ...partial }
}

function makeWindow(range: { from: string; to: string }, totalsByDate: Record<string, UsageTokenTotals> = {}, providers: UsageWindowView['providers'] = []): UsageWindowView {
  const daily = calendarDateKeys(range.from, range.to).map((date) => ({ date, totals: totalsByDate[date] ?? emptyTotals() }))
  const summed = emptyTotals()
  for (const row of daily) addTotals(summed, row.totals)
  return { from: range.from, to: range.to, totals: providers.length > 0 && daily.every((d) => d.totals.calls === 0) ? providers.reduce((acc, p) => addTotals(acc, p.totals), emptyTotals()) : summed, providers, daily }
}

function overview(providers: ProviderSnapshotView[] = []): UsageOverviewView {
  const today = localDateKey(Date.now())
  return {
    updatedAt: 1_700_000_000_000,
    display: { currency: 'CNY', cnyPerUsd: 7.2 },
    providers,
    current: { provider: 'deepseek', model: 'deepseek-chat', source: 'live' },
    usage: {
      today: { date: today, totals: emptyTotals(), providers: [] },
      days: [],
      availableDays: [today],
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

function cardOf(form: ConfigForm<UsageSettings>): UsageSettingsCardFace {
  return new UsageSettingsCardController(form).inject()
}

const settingsForm: ConfigForm<UsageSettings> = {
  getSnapshot: () => ({ status: 'ready', value: {}, base: undefined, user: undefined, revision: 1, writable: true }),
  subscribe: () => () => {},
  set: () => Promise.resolve(false),
  unset: () => Promise.resolve(false),
  mutate: () => Promise.resolve(false),
} as unknown as ConfigForm<UsageSettings>

function cardProps(snapshot: UsageOverviewView | null, extra: Partial<ComponentProps<typeof UsageSectionCard>> = {}): ComponentProps<typeof UsageSectionCard> {
  return {
    store: liveStore({ snapshot, status: snapshot === null ? 'loading' : 'ready', error: null }).store,
    poll: () => {},
    refresh: () => {},
    loadDay: async (date: string): Promise<UsageDayView> => ({ date, totals: emptyTotals(), providers: [] }),
    settingsCard: cardOf(settingsForm),
    close: () => {},
    ...extra,
  }
}

function lastWindowCall(calls: Array<{ from: string; to: string }>): { from: string; to: string } {
  const last = calls.at(-1)
  if (last === undefined) throw new Error('loadWindow has not been called yet')
  return last
}

describe('overview loading and error resilience', () => {
  it('user sees a fixed-height skeleton with a busy status while the initial snapshot loads', () => {
    // Given store has no snapshot and is loading
    render(<UsageSectionCard {...cardProps(null)} />)
    // When the card renders before any overview arrives
    // Then skeleton blocks carry one busy status and tabs remain available
    const status = screen.getByRole('status', { name: '正在读取用量…' })
    expect(status.getAttribute('aria-busy')).toBe('true')
    expect(screen.getByText('正在读取用量…').textContent).toBe('正在读取用量…')
    expect(document.querySelectorAll('[data-dsh-part="today-card"]')).toHaveLength(0)
    expect(screen.getAllByRole('tab')).toHaveLength(2)
  })

  it('user keeps KPI and trend visible during a later poll error and retry re-polls and reloads window', async () => {
    // Given a loaded snapshot with real usage
    const snap = overview([provider({ provider: 'deepseek', displayName: 'DeepSeek', credential: 'env' })])
    const today = localDateKey(Date.now())
    snap.usage.today = { date: today, totals: totals({ inputTokens: 12_000, outputTokens: 500, calls: 8 }), providers: [] }
    const held = liveStore({ snapshot: snap, status: 'ready', error: null })
    let polls = 0
    const windowCalls: Array<{ from: string; to: string }> = []
    const loadWindow = async (range: { from: string; to: string }): Promise<UsageWindowView> => {
      windowCalls.push(range)
      return makeWindow(range, { [today]: totals({ inputTokens: 12_000, outputTokens: 500, calls: 8 }) })
    }
    render(<UsageSectionCard {...cardProps(snap, { store: held.store, loadWindow, poll: () => { polls += 1 } })} />)
    await flush()
    // When a subsequent poll fails
    act(() => { held.publish({ snapshot: snap, status: 'error', error: 'upstream 502' }) })
    // Then inline status appears while KPI and trend stay mounted
    expect(screen.getByRole('status').textContent).toContain('加载失败：upstream 502')
    expect(document.querySelector('[data-dsh-part="today-card"]')).not.toBe(null)
    expect(document.querySelector('[data-dsh-part="provider-list"]')).not.toBe(null)
    const pollsBefore = polls
    const windowsBefore = windowCalls.length
    // When the user clicks retry on the inline banner
    fireEvent.click(screen.getByRole('button', { name: '重试' }))
    await flush()
    // Then poll and window reload both run again
    expect(polls).toBeGreaterThan(pollsBefore)
    expect(windowCalls.length).toBeGreaterThan(windowsBefore)
  })

  it('user sees KPI zeros and breakdown empty hints on single day and trend empty hint on multi-day while quota stays visible', async () => {
    // Given a plan provider whose selected window has no usage
    const today = localDateKey(Date.now())
    const p = provider({ provider: 'kimi-coding', displayName: 'Kimi', credential: 'api-key', planSupported: true, plan: { windows: [{ key: 'week', percent: 10 }], updatedAt: 1 } })
    const snap = overview([p])
    snap.usage.today = { date: today, totals: emptyTotals(), providers: [] }
    render(<UsageSectionCard {...cardProps(snap, { loadWindow: async (range: { from: string; to: string }) => makeWindow(range) })} />)
    // When overview renders today with zero usage
    // Then quota remains visible while KPI and both breakdowns show empty or zero states and single-day trend stays hidden
    expect(document.querySelector('[data-dsh-part="plan-card"]')?.textContent).toContain('每周')
    const kpi = document.querySelector('[data-dsh-part="today-card"]') as HTMLElement
    expect(kpi.querySelector('[data-kpi="total"]')?.textContent).toContain('0')
    expect(document.querySelector('[data-dsh-part="trend-card"]')).toBeNull()
    expect(screen.getByRole('region', { name: '提供方' }).textContent).toContain('该周期内没有用量记录')
    expect(screen.getByRole('region', { name: '模型' }).textContent).toContain('该周期内没有用量记录')
    // When multi-day period is selected
    fireEvent.click(screen.getByRole('button', { name: '近 7 天' }))
    // Then the multi-day trend card reports its empty state
    await waitFor(() => { expect(document.querySelector('[data-dsh-part="trend-card"]')?.textContent).toContain('该周期内没有用量记录') })
    expect(document.querySelector('[data-dsh-part="usage-chart"]')).toBeNull()
  })

  it('user ignores stale window responses after switching periods quickly', async () => {
    // Given a deferred loadWindow that records signals for each call
    const today = localDateKey(Date.now())
    const snap = overview([])
    const pending: Array<{ range: { from: string; to: string }; signal?: AbortSignal; resolve: (view: UsageWindowView) => void }> = []
    const loadWindow = (range: { from: string; to: string }, signal?: AbortSignal): Promise<UsageWindowView> => new Promise((resolve) => {
      pending.push({ range, signal, resolve })
    })
    render(<UsageSectionCard {...cardProps(snap, { loadWindow })} />)
    await flush()
    expect(pending).toHaveLength(1)
    // When switching to 7d before the first request settles
    fireEvent.click(screen.getByRole('button', { name: '近 7 天' }))
    await flush()
    expect(pending).toHaveLength(2)
    expect(pending[0]?.signal?.aborted).toBe(true)
    const weekRange = lastWindowCall(pending.map((entry) => entry.range))
    // And the stale request resolves after the newer one with different totals
    pending[1]?.resolve(makeWindow(weekRange, Object.fromEntries(calendarDateKeys(weekRange.from, weekRange.to).map((d) => [d, totals({ inputTokens: 1000, calls: 1 })]))))
    pending[0]?.resolve(makeWindow({ from: today, to: today }, { [today]: totals({ inputTokens: 999_999, calls: 99 }) }))
    await flush()
    // Then the 7d result wins and stale 999,999 input never overwrites it
    const totalCell = document.querySelector('[data-kpi="total"]') as HTMLElement
    expect(within(totalCell).getByText('7k').textContent).toBe('7k')
    expect(totalCell.textContent).not.toContain('1M')
  })

  it('user renders defaults when localStorage access throws', () => {
    // Given hostile storage whose methods throw
    installStorage({
      length: 0,
      key: () => null,
      getItem: () => { throw new Error('denied') },
      setItem: () => { throw new Error('denied') },
      removeItem: () => { throw new Error('denied') },
      clear: () => { throw new Error('denied') },
    })
    const snap = overview([provider({ provider: 'kimi-coding', displayName: 'Kimi', credential: 'api-key', planSupported: true, plan: { windows: [{ key: '5h', percent: 20 }], updatedAt: 1 } })])
    // When the overview mounts and user toggles quota mode
    render(<UsageSectionCard {...cardProps(snap)} />)
    fireEvent.click(within(screen.getByRole('group', { name: '已用 / 剩余' })).getByRole('button', { name: '剩余' }))
    // Then UI still responds without throwing
    expect(screen.getByText('剩余 80%').textContent).toBe('剩余 80%')
  })
})

describe('RangeCalendar interactions', () => {

  it('user picks two calendar days back-to-back before re-render and commits sorted range', async () => {
    // Given June 15 clock and an open calendar moved to May 2026
    vi.useFakeTimers()
    vi.setSystemTime(new Date(2026, 5, 15, 12, 0, 0).getTime())
    const calls: Array<{ from: string; to: string }> = []
    const loadWindow = async (range: { from: string; to: string }): Promise<UsageWindowView> => { calls.push(range); return makeWindow(range) }
    render(<UsageSectionCard {...cardProps(overview([]), { loadWindow })} />)
    await flush()
    fireEvent.click(screen.getByRole('button', { name: '自定义' }))
    const dialog = screen.getByRole('dialog', { name: '选择日期范围' })
    fireEvent.click(within(dialog).getByRole('button', { name: '上个月' }))
    const day10 = within(dialog).getByRole('button', { name: '2026-05-10' }) as HTMLButtonElement
    const day05 = within(dialog).getByRole('button', { name: '2026-05-05' }) as HTMLButtonElement
    // When both day buttons are clicked synchronously inside one act batch
    act(() => {
      day10.click()
      day05.click()
    })
    // Then the ordered closed range commits and closes the dialog without dropping the first click
    await flush()
    expect(calls.at(-1)).toEqual({ from: '2026-05-05', to: '2026-05-10' })
    expect(screen.queryByRole('dialog', { name: '选择日期范围' })).toBeNull()
  })

  it('user sees remaining percentage precise near full quota instead of rounding to 100%', () => {
    // Given a plan window with 0.3% used
    const p = provider({ provider: 'kimi-coding', displayName: 'Kimi', credential: 'api-key', planSupported: true, plan: { windows: [{ key: '5h', percent: 0.3 }], updatedAt: 1 } })
    render(<UsageSectionCard {...cardProps(overview([p]))} />)
    // When switching the quota display to remaining
    fireEvent.click(within(screen.getByRole('group', { name: '已用 / 剩余' })).getByRole('button', { name: '剩余' }))
    // Then the remaining label reads 99.7% rather than rounding up to 100%
    expect(screen.getByText('剩余 99.7%').textContent).toBe('剩余 99.7%')
  })

  it('user opens the calendar dialog with month bounds and future dates disabled', async () => {
    // Given fixed local clock on June 15 2026
    vi.useFakeTimers()
    vi.setSystemTime(new Date(2026, 5, 15, 12, 0, 0).getTime())
    const snap = overview([])
    const calls: Array<{ from: string; to: string }> = []
    const loadWindow = async (range: { from: string; to: string }): Promise<UsageWindowView> => { calls.push(range); return makeWindow(range) }
    render(<UsageSectionCard {...cardProps(snap, { loadWindow })} />)
    await flush()
    // When the user opens the custom range dialog
    const trigger = screen.getByRole('button', { name: '自定义' })
    fireEvent.click(trigger)
    const dialog = screen.getByRole('dialog', { name: '选择日期范围' })
    // Then dialog focuses inside, next month is disabled, June 15 enabled and June 16 disabled
    expect(dialog.contains(document.activeElement)).toBe(true)
    expect((within(dialog).getByRole('button', { name: '下个月' }) as HTMLButtonElement).disabled).toBe(true)
    expect((within(dialog).getByRole('button', { name: '2026-06-15' }) as HTMLButtonElement).disabled).toBe(false)
    const future = within(dialog).getByRole('button', { name: '2026-06-16' }) as HTMLButtonElement
    expect(future.disabled).toBe(true)
    expect(future.getAttribute('aria-disabled')).toBe('true')
    expect(dialog.textContent).toContain('2026-06')
    // When navigating to previous month and back
    fireEvent.click(within(dialog).getByRole('button', { name: '上个月' }))
    expect(dialog.textContent).toContain('2026-05')
    expect((within(dialog).getByRole('button', { name: '下个月' }) as HTMLButtonElement).disabled).toBe(false)
    fireEvent.click(within(dialog).getByRole('button', { name: '下个月' }))
    expect(dialog.textContent).toContain('2026-06')
  })

  it('user commits yesterday, month and last month quick ranges and closes the popover', async () => {
    // Given fixed June 15 2026 clock
    vi.useFakeTimers()
    vi.setSystemTime(new Date(2026, 5, 15, 12, 0, 0).getTime())
    const calls: Array<{ from: string; to: string }> = []
    const loadWindow = async (range: { from: string; to: string }): Promise<UsageWindowView> => { calls.push(range); return makeWindow(range) }
    render(<UsageSectionCard {...cardProps(overview([]), { loadWindow })} />)
    await flush()
    // When picking each quick preset in turn
    fireEvent.click(screen.getByRole('button', { name: '自定义' }))
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '昨天' }))
    await flush()
    // Then yesterday is a single day and popover is unmounted
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(lastWindowCall(calls)).toEqual({ from: '2026-06-14', to: '2026-06-14' })
    expect(localStorage.getItem(USAGE_PERIOD_STORAGE_KEY)).toContain('2026-06-14')
    // When picking this month
    fireEvent.click(screen.getByRole('button', { name: '自定义' }))
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '本月' }))
    await flush()
    // Then month range runs from first of month to today
    expect(lastWindowCall(calls)).toEqual({ from: '2026-06-01', to: '2026-06-15' })
    // When picking last month
    fireEvent.click(screen.getByRole('button', { name: '自定义' }))
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '上月' }))
    await flush()
    // Then last month spans May 1 through May 31
    expect(lastWindowCall(calls)).toEqual({ from: '2026-05-01', to: '2026-05-31' })
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('user selects start and end days, swaps reversed clicks, and double-clicks one day for a single day', async () => {
    // Given fixed June 15 2026 clock
    vi.useFakeTimers()
    vi.setSystemTime(new Date(2026, 5, 15, 12, 0, 0).getTime())
    const calls: Array<{ from: string; to: string }> = []
    const loadWindow = async (range: { from: string; to: string }): Promise<UsageWindowView> => { calls.push(range); return makeWindow(range) }
    render(<UsageSectionCard {...cardProps(overview([]), { loadWindow })} />)
    await flush()
    // When clicking start day first
    fireEvent.click(screen.getByRole('button', { name: '自定义' }))
    const dialog = screen.getByRole('dialog')
    fireEvent.click(within(dialog).getByRole('button', { name: '2026-06-03' }))
    // Then popover stays open with hint and anchor highlight
    expect(screen.getByRole('dialog')).not.toBe(null)
    expect(dialog.textContent).toContain('点选开始与结束日期，未来日期不可选')
    // When clicking the end day
    fireEvent.click(within(dialog).getByRole('button', { name: '2026-06-10' }))
    await flush()
    // Then range commits, persists and shows compact label
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(lastWindowCall(calls)).toEqual({ from: '2026-06-03', to: '2026-06-10' })
    expect(screen.getByRole('button', { name: '自定义' }).textContent).toBe('06-03~06-10')
    // When clicking end earlier than start
    fireEvent.click(screen.getByRole('button', { name: '自定义' }))
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '2026-06-12' }))
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '2026-06-04' }))
    await flush()
    // Then endpoints swap into ascending order
    expect(lastWindowCall(calls)).toEqual({ from: '2026-06-04', to: '2026-06-12' })
    // When clicking the same day twice
    fireEvent.click(screen.getByRole('button', { name: '自定义' }))
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '2026-06-08' }))
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '2026-06-08' }))
    await flush()
    // Then single-day range submits
    expect(lastWindowCall(calls)).toEqual({ from: '2026-06-08', to: '2026-06-08' })
  })

  it('user dismisses calendar with Escape, outside pointerdown or a second trigger click without changing period', async () => {
    // Given fixed clock and today preset initially selected
    vi.useFakeTimers()
    vi.setSystemTime(new Date(2026, 5, 15, 12, 0, 0).getTime())
    const calls: Array<{ from: string; to: string }> = []
    const loadWindow = async (range: { from: string; to: string }): Promise<UsageWindowView> => { calls.push(range); return makeWindow(range) }
    render(<UsageSectionCard {...cardProps(overview([]), { loadWindow })} />)
    await flush()
    const initialCount = calls.length
    const customBtn = screen.getByRole('button', { name: '自定义' })
    // When opening and pressing Escape
    fireEvent.click(customBtn)
    expect(screen.getByRole('dialog')).not.toBe(null)
    fireEvent.keyDown(document.activeElement as Element, { key: 'Escape' })
    // Then dialog unmounts, focus returns to trigger and period is unchanged
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(document.activeElement).toBe(customBtn)
    expect(calls).toHaveLength(initialCount)
    // When clicking inside dialog and then outside
    fireEvent.click(customBtn)
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '2026-06-03' }))
    expect(screen.getByRole('dialog')).not.toBe(null)
    fireEvent.pointerDown(document.body)
    expect(screen.queryByRole('dialog')).toBeNull()
    // When opening and clicking the trigger again (pointerdown then click)
    fireEvent.pointerDown(customBtn)
    fireEvent.click(customBtn)
    expect(screen.getByRole('dialog')).not.toBe(null)
    fireEvent.pointerDown(customBtn)
    fireEvent.click(customBtn)
    // Then second trigger activation closes rather than reopens
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(calls).toHaveLength(initialCount)
  })
})

describe('QuotaSection controls and readings', () => {
  it('user switches used vs remaining labels, bar direction and persists choice across remount', () => {
    // Given windows with 41% and 0.4% usage
    const p = provider({ provider: 'kimi-coding', displayName: 'Kimi', credential: 'api-key', planSupported: true, plan: { windows: [{ key: 'week', percent: 41 }, { key: '5h', percent: 0.4 }], updatedAt: 1 } })
    const props = cardProps(overview([p]))
    const view = render(<UsageSectionCard {...props} />)
    // When initially rendered in used mode
    // Then 41% and sub-ten 0.4% formats appear and progressbars match used share
    expect(screen.getByText('已用 41%').textContent).toBe('已用 41%')
    expect(screen.getByText('已用 0.4%').textContent).toBe('已用 0.4%')
    const barsBefore = screen.getAllByRole('progressbar')
    expect(barsBefore[0]?.getAttribute('aria-valuenow')).toBe('41')
    // When switching to remaining
    fireEvent.click(within(screen.getByRole('group', { name: '已用 / 剩余' })).getByRole('button', { name: '剩余' }))
    // Then remaining label and bar width direction flip and mode persists
    expect(screen.getByText('剩余 59%').textContent).toBe('剩余 59%')
    expect(screen.queryByText('已用 41%')).toBeNull()
    expect(screen.getAllByRole('progressbar')[0]?.getAttribute('aria-valuenow')).toBe('59')
    expect(localStorage.getItem(USAGE_QUOTA_MODE_KEY)).toBe('remaining')
    view.unmount()
    render(<UsageSectionCard {...cardProps(overview([p]))} />)
    expect(screen.getByText('剩余 59%').textContent).toBe('剩余 59%')
  })

  it('user switches quota between cards and compact table layouts with localStorage persistence', () => {
    // Given one plan provider and one pure balance provider
    const ps = [
      provider({ provider: 'kimi-coding', displayName: 'Kimi', credential: 'api-key', planSupported: true, plan: { windows: [{ key: 'week', percent: 41 }, { key: '5h', percent: 10 }], updatedAt: 1 } }),
      provider({ provider: 'deepseek', displayName: 'DeepSeek', credential: 'env', balanceSupported: true, balance: { currency: 'CNY', totalBalance: '66.00', updatedAt: 1 } }),
    ]
    render(<UsageSectionCard {...cardProps(overview(ps))} />)
    expect(document.querySelectorAll('[data-dsh-part="plan-card"]')).toHaveLength(2)
    // When switching to table layout
    fireEvent.click(within(screen.getByRole('group', { name: '卡片 / 表格' })).getByRole('button', { name: '表格' }))
    // Then card boxes disappear, window rows and balance provider-row remain and layout is stored
    expect(document.querySelectorAll('[data-dsh-part="plan-card"]')).toHaveLength(0)
    expect(document.querySelectorAll('[data-dsh-part="plan-window"]')).toHaveLength(2)
    expect(screen.getByText('¥66.00').textContent).toBe('¥66.00')
    expect(localStorage.getItem(USAGE_QUOTA_LAYOUT_KEY)).toBe('table')
    // When switching back to cards
    fireEvent.click(within(screen.getByRole('group', { name: '卡片 / 表格' })).getByRole('button', { name: '卡片' }))
    expect(document.querySelectorAll('[data-dsh-part="plan-card"]')).toHaveLength(2)
  })

  it('user sees pace chips with real plus and minus signs, countdown units and non-leaky window labels', async () => {
    // Given fixed clock and windows with known elapsed/reset math
    vi.useFakeTimers()
    const now = new Date(2026, 5, 15, 12, 0, 0).getTime()
    vi.setSystemTime(now)
    const windows: PlanWindowView[] = [
      { key: 'week', name: 'Weekly', percent: 80, resetsAt: new Date(now + 3 * 86_400_000 + 3_600_000).toISOString() },
      { key: '5h', percent: 10, resetsAt: new Date(now + 4 * 3_600_000).toISOString() },
      { key: '2_hour', percent: 50, resetsAt: new Date(now + 30 * 60_000).toISOString() },
      { key: '14_day', percent: 5 },
      { key: 'mystery_window', name: 'Burst window', percent: 33 },
      { key: 'unnamed_x', percent: 10 },
    ]
    const p = provider({ provider: 'kimi-coding', displayName: 'Kimi', credential: 'api-key', planSupported: true, plan: { windows, updatedAt: now } })
    render(<UsageSectionCard {...cardProps(overview([p]))} />)
    await flush()
    // When the quota cards render at fixed now
    const overPace = planPace(windows[0] as PlanWindowView, now)
    // Then over-pace chip uses plus and under-pace uses U+2212 minus, countdowns use relative buckets
    expect(overPace !== undefined && overPace.over).toBe(true)
    expect(screen.getByText(`配速 +${overPace?.points ?? 0}%`).textContent).toContain('+')
    expect(screen.getByText('配速 −10%').textContent).toContain('\u2212')
    expect(screen.getByText('3 天后重置').textContent).toBe('3 天后重置')
    expect(screen.getByText('4 小时后重置').textContent).toBe('4 小时后重置')
    expect(screen.getByText('30 分钟后重置').textContent).toBe('30 分钟后重置')
    expect(screen.getByText('2 小时').textContent).toBe('2 小时')
    expect(screen.getByText('14 天').textContent).toBe('14 天')
    expect(screen.getByText('Burst window').textContent).toBe('Burst window')
    expect(screen.getByText('额度窗口').textContent).toBe('额度窗口')
    // And backend English name and raw dotted keys never leak
    expect(screen.queryByText('Weekly')).toBeNull()
    expect(screen.queryByText(/usage\.plan\.windows/)).toBeNull()
    // And progressbars expose a pace tick marker alongside fill
    const firstTrack = screen.getAllByRole('progressbar')[0] as HTMLElement
    expect(firstTrack.querySelectorAll('span')).toHaveLength(2)
  })
})

describe('toolbar refresh, auto refresh and breakdown interactions', () => {
  it('user manual refresh awaits refreshAsync, disables button while busy and reloads window afterwards', async () => {
    // Given a controllable refreshAsync promise
    let resolveRefresh: (() => void) | undefined
    let rejectRefresh: ((reason: Error) => void) | undefined
    let refreshRuns = 0
    const refreshAsync = (): Promise<void> => {
      refreshRuns += 1
      return new Promise<void>((resolve, reject) => {
        resolveRefresh = resolve
        rejectRefresh = reject
      })
    }
    const windowCalls: Array<{ from: string; to: string }> = []
    const loadWindow = async (range: { from: string; to: string }): Promise<UsageWindowView> => {
      windowCalls.push(range)
      return makeWindow(range)
    }
    render(<UsageSectionCard {...cardProps(overview([]), { refreshAsync, loadWindow })} />)
    await flush()
    const button = screen.getByRole('button', { name: '立即查询余额与套餐并刷新用量' }) as HTMLButtonElement
    expect(button.disabled).toBe(false)
    // When user clicks refresh and the probe is still pending
    fireEvent.click(button)
    expect(button.disabled).toBe(true)
    expect(button.getAttribute('aria-busy')).toBe('true')
    fireEvent.click(button)
    expect(refreshRuns).toBe(1)
    // When refreshAsync resolves
    const beforeResolveCount = windowCalls.length
    await act(async () => {
      resolveRefresh?.()
      for (let i = 0; i < 6; i += 1) await Promise.resolve()
    })
    // Then button re-enables and window reload runs
    expect(button.disabled).toBe(false)
    expect(button.getAttribute('aria-busy')).toBe('false')
    expect(windowCalls.length).toBeGreaterThan(beforeResolveCount)
    // When a second refresh rejects
    fireEvent.click(button)
    expect(button.disabled).toBe(true)
    await act(async () => {
      rejectRefresh?.(new Error('probe offline'))
      for (let i = 0; i < 6; i += 1) await Promise.resolve()
    })
    // Then rejection is swallowed cleanly and button recovers
    expect(button.disabled).toBe(false)
  })

  it('user auto-refresh select persists interval and re-reads cached window without probing upstream', async () => {
    // Given fake clock and a window loader recording re-reads
    vi.useFakeTimers()
    const now = new Date(2026, 5, 15, 12, 0, 0).getTime()
    vi.setSystemTime(now)
    let probes = 0
    let windowReads = 0
    const loadWindow = async (range: { from: string; to: string }): Promise<UsageWindowView> => {
      windowReads += 1
      return makeWindow(range)
    }
    render(<UsageSectionCard {...cardProps(overview([]), { loadWindow, poll: () => { probes += 1 } })} />)
    await flush()
    const select = screen.getByLabelText('自动刷新') as HTMLSelectElement
    expect(select.value).toBe('60')
    // When user picks 30 seconds and half a minute passes
    fireEvent.change(select, { target: { value: '30' } })
    expect(localStorage.getItem(USAGE_AUTO_REFRESH_KEY)).toBe('30')
    const readsBefore = windowReads
    const probesBefore = probes
    act(() => { vi.advanceTimersByTime(30_000) })
    await flush()
    // Then cached window re-reads at 30s without triggering an upstream poll
    expect(windowReads).toBeGreaterThan(readsBefore)
    expect(probes).toBe(probesBefore)
    // When user turns auto refresh off
    fireEvent.change(select, { target: { value: '0' } })
    const readsAtOff = windowReads
    act(() => { vi.advanceTimersByTime(60_000) })
    await flush()
    // Then visibility poll resumes after 60s but auto-refresh adds no extra interval reads beyond it
    expect(localStorage.getItem(USAGE_AUTO_REFRESH_KEY)).toBe('0')
    expect(windowReads).toBe(readsAtOff)
  })

  it('user sorts providers and models by calls or cost, persists sort and syncs both selectors', async () => {
    // Given providers whose token, call and cost leaders differ
    const today = localDateKey(Date.now())
    const rows = [
      { provider: 'alpha', totals: totals({ inputTokens: 10_000, calls: 20, cost: 0.5 }), models: [{ model: 'm-alpha', totals: totals({ inputTokens: 10_000, calls: 2 }) }] },
      { provider: 'beta', totals: totals({ inputTokens: 4_000, calls: 50, cost: 9 }), models: [{ model: 'm-beta', totals: totals({ inputTokens: 4_000, calls: 50 }) }] },
      { provider: 'gamma', totals: totals({ inputTokens: 2_000, cacheReadTokens: 1_000, calls: 10, cost: 2 }), models: [{ model: 'm-gamma', totals: totals({ inputTokens: 2_000, calls: 10 }) }] },
    ]
    const snap = overview([])
    const loadWindow = async (range: { from: string; to: string }): Promise<UsageWindowView> => makeWindow(range, { [today]: totals({ inputTokens: 16_000, calls: 62, cost: 11.5 }) }, rows)
    render(<UsageSectionCard {...cardProps(snap, { loadWindow })} />)
    await flush()
    const providerIds = (): Array<string | null> => Array.from(document.querySelectorAll('[data-dsh-part="provider-list"] [data-dsh-part="provider-row"]')).map((el) => el.getAttribute('data-provider'))
    // When initial sort is tokens
    expect(providerIds()).toEqual(['alpha', 'beta', 'gamma'])
    // When user sorts by cost
    const pSection = screen.getByRole('region', { name: '提供方' })
    const mSection = screen.getByRole('region', { name: '模型' })
    fireEvent.change(within(pSection).getByLabelText('排序方式'), { target: { value: 'cost' } })
    // Then cost leader beta comes first, both selects sync and storage persists
    expect(providerIds()).toEqual(['beta', 'gamma', 'alpha'])
    expect((within(mSection).getByLabelText('排序方式') as HTMLSelectElement).value).toBe('cost')
    expect(localStorage.getItem(USAGE_BREAKDOWN_SORT_KEY)).toBe('cost')
    // And low cache hit rate under half with at least five calls renders its hit-rate line
    expect(within(pSection).getByText(/命中率 33%/).textContent).toContain('命中率 33%')
    // When user sorts by calls
    fireEvent.change(within(mSection).getByLabelText('排序方式'), { target: { value: 'calls' } })
    expect(providerIds()).toEqual(['beta', 'alpha', 'gamma'])
    expect(localStorage.getItem(USAGE_BREAKDOWN_SORT_KEY)).toBe('calls')
  })

  it('user sees merged model breakdown with source provider names and expands beyond eight models', async () => {
    // Given ten models across two providers including a model used on both
    const today = localDateKey(Date.now())
    const pA = provider({ provider: 'deepseek', displayName: 'DeepSeek', credential: 'env' })
    const pB = provider({ provider: 'kimi-coding', displayName: 'Kimi For Coding', credential: 'api-key' })
    const snap = overview([pA, pB])
    const modelsA = Array.from({ length: 9 }, (_, i) => ({ model: `model-${i}`, totals: totals({ inputTokens: (20 - i) * 100, calls: 5 }) }))
    modelsA.push({ model: 'shared-model', totals: totals({ inputTokens: 30_000, calls: 20 }) })
    const modelsB = [{ model: 'shared-model', totals: totals({ inputTokens: 10_000, calls: 10 }) }]
    const loadWindow = async (range: { from: string; to: string }): Promise<UsageWindowView> => {
      return makeWindow(range, { [today]: totals({ inputTokens: 100_000, calls: 100 }) }, [
        { provider: 'deepseek', totals: totals({ inputTokens: 90_000, calls: 65 }), models: modelsA },
        { provider: 'kimi-coding', totals: totals({ inputTokens: 10_000, calls: 35 }), models: modelsB },
      ])
    }
    render(<UsageSectionCard {...cardProps(snap, { loadWindow })} />)
    await flush()
    const mSection = screen.getByRole('region', { name: '模型' })
    // When models render collapsed at 8 rows
    // Then 8 model rows show, shared model aggregates both providers and names both sources
    expect(mSection.querySelectorAll('[data-model]')).toHaveLength(8)
    const shared = mSection.querySelector('[data-model="shared-model"]') as HTMLElement
    expect(shared.textContent).toContain('40k')
    expect(shared.textContent).toContain('DeepSeek / Kimi For Coding')
    expect(shared.textContent).toContain('30 次调用')
    // When clicking show all models
    fireEvent.click(within(mSection).getByRole('button', { name: /查看全部 \d+ 个模型/ }))
    expect(mSection.querySelectorAll('[data-model]')).toHaveLength(10)
    fireEvent.click(within(mSection).getByRole('button', { name: '收起' }))
    expect(mSection.querySelectorAll('[data-model]')).toHaveLength(8)
  })

  it('user sees axis labels aligned one-to-one with bars using MM-DD labels', async () => {
    // Given a 30-day window
    const today = localDateKey(Date.now())
    const from = shiftDateKey(today, -29)
    const loadWindow = async (range: { from: string; to: string }): Promise<UsageWindowView> => makeWindow(range, Object.fromEntries(calendarDateKeys(range.from, range.to).map((d) => [d, totals({ inputTokens: 100, calls: 1 })])))
    render(<UsageSectionCard {...cardProps(overview([]), { loadWindow })} />)
    fireEvent.click(screen.getByRole('button', { name: '近 30 天' }))
    await waitFor(() => { expect(document.querySelectorAll('[data-dsh-part="usage-chart"] button[data-date]')).toHaveLength(30) })
    const chart = document.querySelector('[data-dsh-part="usage-chart"]') as HTMLElement
    const axis = chart.nextElementSibling as HTMLElement
    const labels = Array.from(axis.children).map((el) => el.textContent ?? '')
    // When axis renders
    // Then each bar has one matching slot and non-empty ticks are MM-DD including the last day
    expect(labels).toHaveLength(30)
    for (const label of labels) {
      if (label !== '') expect(label).toMatch(/^\d{2}-\d{2}$/)
    }
    expect(labels.at(-1)).toBe(today.slice(5))
    expect(labels[0]).toBe(from.slice(5))
  })
})
