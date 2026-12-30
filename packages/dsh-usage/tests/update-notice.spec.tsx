/** @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { USAGE_UPDATE_ACTIVE_POLL_MS, USAGE_UPDATE_POLL_MS, USAGE_UPDATE_RECHECK_STALE_MS, USAGE_UPDATE_RETRY_POLL_MS, UsageUpdateNotice } from '../src/client/UsageUpdateNotice.tsx'
import { USAGE_UPDATE_RELOADED_JOB_KEY, canApplyFromBrowser, isBrowserLoopbackHost, isDesktopAppPage, USAGE_UPDATE_PREFETCH_POLL_MS, USAGE_UPDATE_RESTART_POLL_MS, UsageUpdateDialog } from '../src/client/UsageUpdateDialog.tsx'

const TARGET = '@linxin666/dsh-web-all'

interface FakeLocale {
  subscribe(listener: () => void): () => void
  emit(): void
}

function makeLocale(): FakeLocale {
  const listeners = new Set<() => void>()
  return {
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    emit() {
      for (const listener of listeners) listener()
    },
  }
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

function updateBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { current: '0.4.35', latest: '0.4.38', targetVersion: '0.4.38', target: TARGET, prefetch: 'ready', ...overrides }
}

function notesBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    ok: true,
    current: '0.4.35',
    latest: '0.4.38',
    categories: [
      { key: 'features', zhTitle: '新功能', enTitle: 'New features', items: [{ version: '0.4.38', zh: '中文新增条目', en: 'English feature item' }] },
      { key: 'improvements', zhTitle: '改进', enTitle: 'Improvements', items: [{ version: '0.4.37', zh: '中文优化条目', en: 'English improvement item' }] },
      { key: 'bug-fixes', zhTitle: '错误修复', enTitle: 'Bug fixes', items: [{ version: '0.4.38', zh: '中文修复条目', en: 'English fix item' }] },
      { key: 'other', zhTitle: '其他', enTitle: 'Other', items: [{ version: '0.4.37', zh: '中文其他条目', en: 'English other item' }] },
    ],
    versionCount: 2,
    versionFrom: '0.4.37',
    notices: [{ version: '0.4.38', text: '升级前请确认宿主版本' }],
    missing: [],
    truncated: false,
    ...overrides,
  }
}

type FetchHandler = (url: string, init?: RequestInit) => Promise<Response> | Response

function installFetch(handler: FetchHandler) {
  const calls: Array<{ url: string; method: string }> = []
  const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    calls.push({ url, method: init?.method ?? 'GET' })
    return handler(url, init)
  })
  vi.stubGlobal('fetch', fetchImpl)
  return { fetchImpl, calls }
}

async function flushAsync(rounds = 12): Promise<void> {
  await act(async () => {
    for (let index = 0; index < rounds; index += 1) await Promise.resolve()
  })
}

beforeEach(() => {
  window.sessionStorage.clear()
})

afterEach(() => {
  cleanup()
  window.sessionStorage.clear()
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  Reflect.deleteProperty(document, 'visibilityState')
  document.documentElement.lang = 'zh'
})

describe('UsageUpdateNotice banner', () => {
  it('user sees a button banner without any link when a compatible newer release has a registry target', async () => {
    // Given a compatible newer dsh-web release on a registry-installed family
    document.documentElement.lang = 'zh'
    const { calls } = installFetch(async () => jsonResponse(updateBody({ prefetch: 'downloading' })))
    // When the foot card mounts the notice
    const { container } = render(<UsageUpdateNotice />)
    // Then the reminder is a button with the target version and never an external link
    const button = await screen.findByRole('button', { name: '查看更新说明并更新 dsh-web v0.4.38' })
    expect(button.tagName).toBe('BUTTON')
    expect(button.textContent).toBe('dsh-web v0.4.38 可更新')
    expect(button.getAttribute('href')).toBeNull()
    expect(container.querySelector('a')).toBeNull()
    expect(calls[0]?.url).toBe('api/dsh-usage/update')
    expect(calls).toHaveLength(1)
  })

  it('user sees no banner when target is null on a link development install', async () => {
    // Given a link-installed package whose update target is null
    document.documentElement.lang = 'zh'
    const { fetchImpl } = installFetch(async () => jsonResponse(updateBody({ target: null, prefetch: 'idle' })))
    // When the notice settles
    render(<UsageUpdateNotice />)
    await waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(1))
    await flushAsync()
    // Then no banner or link renders
    expect(screen.queryByRole('button')).toBeNull()
    expect(screen.queryByRole('link')).toBeNull()
    expect(fetchImpl.mock.calls).toHaveLength(1)
  })

  it('user sees no banner when no compatible target version exists despite a higher npm latest', async () => {
    // Given an npm latest that is incompatible with this DSH runtime
    document.documentElement.lang = 'zh'
    installFetch(async () => jsonResponse(updateBody({ latest: null, targetVersion: null, target: TARGET, npmLatest: '0.4.38', prefetch: 'idle' })))
    // When the notice reads the status
    render(<UsageUpdateNotice />)
    await flushAsync()
    // Then the incompatible npm latest is never shown as updatable
    expect(screen.queryByRole('button')).toBeNull()
    expect(screen.queryByText(/可更新/)).toBeNull()
  })

  it('user sees no banner for invalid versions or failed transport', async () => {
    // Given malformed, same, older, or failing responses
    document.documentElement.lang = 'zh'
    // When each settles in a freshly mounted notice
    for (const latest of ['', 'broken', '0.4.35', '0.4.30', ' v0.5.0 ']) {
      const { fetchImpl } = installFetch(async () => jsonResponse(updateBody({ latest })))
      render(<UsageUpdateNotice />)
      await waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(1))
      await flushAsync()
      // Then none renders a banner
      expect(screen.queryByRole('button')).toBeNull()
      cleanup()
    }
    installFetch(async () => { throw new Error('offline') })
    render(<UsageUpdateNotice />)
    await flushAsync()
    expect(screen.queryByRole('button')).toBeNull()
  })

  it('user gets periodic visibility-aware rechecking with timer cleanup on unmount', async () => {
    // Given a mounted card whose one-hour tick passes while hidden
    vi.useFakeTimers()
    vi.setSystemTime(0)
    let visibility: DocumentVisibilityState = 'visible'
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => visibility })
    const { calls } = installFetch(async () => jsonResponse(updateBody({ latest: null, targetVersion: null })))
    const view = render(<UsageUpdateNotice />)
    await flushAsync()
    expect(calls).toHaveLength(1)
    expect(USAGE_UPDATE_POLL_MS).toBe(5 * 60 * 1000)
    // When visibility returns late and full intervals elapse
    visibility = 'hidden'
    act(() => { document.dispatchEvent(new Event('visibilitychange')) })
    await act(async () => { await vi.advanceTimersByTimeAsync(USAGE_UPDATE_POLL_MS + 300_000) })
    expect(calls).toHaveLength(1)
    visibility = 'visible'
    act(() => { document.dispatchEvent(new Event('visibilitychange')) })
    await flushAsync()
    expect(calls).toHaveLength(2)
    expect(vi.getTimerCount()).toBe(1)
    await act(async () => { await vi.advanceTimersByTimeAsync(USAGE_UPDATE_POLL_MS) })
    expect(calls).toHaveLength(3)
    // Then unmount cancels the next scheduled tick
    view.unmount()
    await act(async () => { await vi.advanceTimersByTimeAsync(USAGE_UPDATE_POLL_MS) })
    expect(calls).toHaveLength(3)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('user retries failed update checks after one minute instead of waiting a full poll cycle', async () => {
    // Given a host route failing once with a transport error and once with HTTP 503
    vi.useFakeTimers()
    vi.setSystemTime(1_000_000)
    document.documentElement.lang = 'zh'
    let attempt = 0
    installFetch(async () => {
      attempt += 1
      if (attempt === 1) throw new Error('offline')
      if (attempt === 2) return jsonResponse({ error: 'unavailable' }, 503)
      return jsonResponse(updateBody())
    })
    render(<UsageUpdateNotice />)
    await flushAsync()
    // When one retry interval elapses twice after the two failures
    expect(screen.queryByRole('button')).toBeNull()
    await act(async () => { await vi.advanceTimersByTimeAsync(USAGE_UPDATE_RETRY_POLL_MS) })
    await flushAsync()
    expect(screen.queryByRole('button')).toBeNull()
    await act(async () => { await vi.advanceTimersByTimeAsync(USAGE_UPDATE_RETRY_POLL_MS) })
    await flushAsync()
    // Then the third attempt surfaces the available update without waiting five minutes
    expect(USAGE_UPDATE_RETRY_POLL_MS).toBe(60 * 1000)
    expect(screen.getByRole('button', { name: '查看更新说明并更新 dsh-web v0.4.38' }).textContent).toBe('dsh-web v0.4.38 可更新')
  })

  it('user discovers a new release on desktop window focus once the last check is stale', async () => {
    // Given a visible desktop page that never fires visibilitychange and has no update at mount
    vi.useFakeTimers()
    vi.setSystemTime(1_000_000)
    document.documentElement.lang = 'zh'
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' })
    let published = false
    const { calls } = installFetch(async () => jsonResponse(published
      ? updateBody()
      : updateBody({ latest: null, targetVersion: null, prefetch: 'idle' })))
    const view = render(<UsageUpdateNotice />)
    await flushAsync()
    expect(calls).toHaveLength(1)
    expect(screen.queryByRole('button')).toBeNull()
    // When focus fires before and after the two-minute staleness threshold after release
    await act(async () => { await vi.advanceTimersByTimeAsync(USAGE_UPDATE_RECHECK_STALE_MS - 1) })
    act(() => { window.dispatchEvent(new Event('focus')) })
    await flushAsync()
    expect(calls).toHaveLength(1)
    published = true
    await act(async () => { await vi.advanceTimersByTimeAsync(2) })
    act(() => { window.dispatchEvent(new Event('focus')) })
    await flushAsync()
    // Then returning to the window refreshes immediately and shows the release banner
    expect(calls.length).toBeGreaterThanOrEqual(2)
    expect(screen.getByRole('button', { name: '查看更新说明并更新 dsh-web v0.4.38' }).textContent).toBe('dsh-web v0.4.38 可更新')
    view.unmount()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('user sees a reported release even when a pre-update host omits target during HMR skew', async () => {
    // Given a legacy update payload carrying current and latest without a target field
    document.documentElement.lang = 'zh'
    installFetch(async () => jsonResponse({ current: '0.4.38', latest: '0.4.39' }))
    // When the notice parses the response
    render(<UsageUpdateNotice />)
    await flushAsync()
    // Then the update reminder still renders instead of being dropped
    expect(screen.getByRole('button', { name: '查看更新说明并更新 dsh-web v0.4.39' }).textContent).toBe('dsh-web v0.4.39 可更新')
  })

  it('user reads updated banner copy when the host locale switches', async () => {
    // Given a subscribed locale source
    document.documentElement.lang = 'zh'
    const locale = makeLocale()
    installFetch(async () => jsonResponse(updateBody()))
    render(<UsageUpdateNotice locale={locale} />)
    await screen.findByText('dsh-web v0.4.38 可更新')
    // When language changes to English
    act(() => { document.documentElement.lang = 'en'; locale.emit() })
    // Then both visible text and accessible label update
    const button = screen.getByRole('button', { name: 'Review release notes and update to dsh-web v0.4.38' })
    expect(button.textContent).toBe('dsh-web v0.4.38 is available')
  })
})

describe('UsageUpdateDialog notes and interactions', () => {
  it('user opens an in-page dialog with aggregated groups, badges, notices, missing, prefetch state, and no GitHub navigation', async () => {
    // Given a registry update target with notes spanning two versions
    document.documentElement.lang = 'zh'
    const openCalls: unknown[] = []
    vi.stubGlobal('open', (...args: unknown[]) => { openCalls.push(args); return null })
    const { calls } = installFetch(async (url) => {
      if (url === 'api/dsh-usage/update') return jsonResponse(updateBody({ prefetch: 'downloading' }))
      if (url === 'api/dsh-usage/update/notes') return jsonResponse(notesBody({ missing: ['0.4.36'], truncated: true }))
      return jsonResponse({ job: null })
    })
    const initialHref = window.location.href
    render(<UsageUpdateNotice />)
    const banner = await screen.findByRole('button', { name: '查看更新说明并更新 dsh-web v0.4.38' })
    // When the banner is clicked and notes load
    fireEvent.click(banner)
    const dialog = await screen.findByRole('dialog')
    await screen.findByText('中文新增条目')
    // Then groups, badges, notices, missing, truncated and prefetch render inside the modal with no link or navigation
    expect(dialog.getAttribute('aria-modal')).toBe('true')
    expect(dialog.textContent).toContain('更新到 v0.4.38')
    expect(dialog.textContent).toContain('自 v0.4.35 以来的更新内容')
    for (const text of ['新功能', '改进', '错误修复', '其他', '中文优化条目', '中文修复条目', '中文其他条目', 'v0.4.38', 'v0.4.37', '升级前请确认宿主版本', '正在后台下载插件包…']) {
      expect(dialog.textContent).toContain(text)
    }
    expect(dialog.querySelector('[data-update-missing]')?.textContent).toContain('v0.4.36')
    expect(dialog.querySelector('[data-update-truncated]')?.textContent).toBe('版本跨度较大，已仅展示部分更新说明。')
    expect(document.querySelector('a[href*="github"]')).toBeNull()
    expect(openCalls).toHaveLength(0)
    expect(window.location.href).toBe(initialHref)
    expect(calls.some(entry => entry.url.includes('github.com'))).toBe(false)
    // And Escape plus backdrop click both close the dialog
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByRole('dialog')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '查看更新说明并更新 dsh-web v0.4.38' }))
    await screen.findByRole('dialog')
    fireEvent.click(document.querySelector('[data-update-overlay]')!)
    expect(screen.queryByRole('dialog')).toBeNull()
  })
  it('user navigates dynamic category and area outline with scroll jump and Later close without applying', async () => {
    // Given notes with area subcategories, a custom Linux category and a table
    document.documentElement.lang = 'zh'
    const customNotes = {
      ok: true,
      current: '0.4.35',
      latest: '0.4.38',
      categories: [
        {
          key: 'features', zhTitle: '新功能', enTitle: 'New features', items: [
            { version: '0.4.36', area: 'agents', zh: '梁神支持按子 Agent 树生成建议', en: 'LiangShen subagent timing' },
            { version: '0.4.37', area: 'plugins', zh: '插件支持批量管理', en: 'Plugin batch management' },
            { version: '0.4.37', zh: '通用界面细节打磨', en: 'General interface polish' },
          ],
        },
        {
          key: 'custom:linux', zhTitle: 'Linux', enTitle: 'Linux', items: [
            {
              version: '0.4.38', zh: '', en: '', tableAlone: true,
              table: {
                align: ['left', 'right'],
                zh: { headers: ['指标', '耗时'], rows: [['CPU', '3 秒']] },
                en: { headers: ['Metric', 'Duration'], rows: [['CPU', '3 s']] },
              },
            },
            { version: '0.4.38', zh: 'Linux 沙箱支持改进', en: 'Linux sandbox support' },
          ],
        },
      ],
      notices: [],
      missing: [],
      truncated: false,
      versionCount: 3,
      versionFrom: '0.4.36',
    }
    const { calls } = installFetch(async (url) => {
      if (url === 'api/dsh-usage/update/notes') return jsonResponse(customNotes)
      return jsonResponse(updateBody())
    })
    render(<UsageUpdateNotice />)
    fireEvent.click(await screen.findByRole('button', { name: '查看更新说明并更新 dsh-web v0.4.38' }))
    await screen.findByText('梁神支持按子 Agent 树生成建议')
    // When reading outline, dynamic categories, summary and table, then jumping to a subcategory
    expect(document.querySelector('[data-update-nav-id="cat:features"]')?.textContent).toBe('新功能3')
    expect(document.querySelector('[data-update-nav-sub="features:agents"]')?.textContent).toBe('Agent')
    expect(document.querySelector('[data-update-nav-sub="features:plugins"]')?.textContent).toBe('插件')
    expect(document.querySelector('[data-update-nav-sub="features:other"]')?.textContent).toBe('其他')
    expect(document.querySelector('[data-update-nav-id="cat:custom:linux"]')?.textContent).toBe('Linux2')
    expect(document.querySelector('[data-update-versions-span]')?.textContent).toBe('3 个版本 · v0.4.36 – v0.4.38')
    expect(document.querySelector('table')?.textContent).toContain('3 秒')
    expect(document.querySelector('[data-update-group="custom:linux"] [data-update-topic]')).toBeNull()

    const pane = document.querySelector('[data-update-notes-pane]') as HTMLElement
    pane.scrollTop = 20
    const rect = (top: number) => ({ x: 0, y: top, top, bottom: top + 20, left: 0, right: 600, width: 600, height: 20, toJSON: () => ({}) } as DOMRect)
    pane.getBoundingClientRect = () => rect(100)
    const targetAnchor = document.querySelector('[data-update-group="features"] [data-update-topic="agents"] h4') as HTMLElement
    targetAnchor.getBoundingClientRect = () => rect(450)
    pane.scrollTo = ((options?: ScrollToOptions) => {
      if (options !== undefined && typeof options.top === 'number') pane.scrollTop = options.top
    }) as typeof pane.scrollTo
    fireEvent.click(document.querySelector('[data-update-nav-sub="features:agents"]')!)

    // Then right pane scrolls to the anchor, marks that outline entry current and keeps other categories mounted
    expect(pane.scrollTop).toBe(362)
    expect(document.querySelector('[data-update-nav-sub="features:agents"]')?.getAttribute('aria-pressed')).toBe('true')
    expect(document.querySelector('[data-update-group="custom:linux"]') !== null).toBe(true)
    expect(screen.getByText('插件支持批量管理').textContent).toBe('插件支持批量管理')

    // Then Later closes the dialog in place with zero update POST
    fireEvent.click(screen.getByRole('button', { name: '稍后' }))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(screen.getByText('dsh-web v0.4.38 可更新').textContent).toBe('dsh-web v0.4.38 可更新')
    expect(calls.some(entry => entry.method === 'POST')).toBe(false)
  })

  it('user scroll-spy follows reading position and respects click aim until manual wheel', async () => {
    // Given a mounted dialog with two categories and custom element rects
    document.documentElement.lang = 'zh'
    installFetch(async (url) => {
      if (url === 'api/dsh-usage/update/notes') return jsonResponse(notesBody())
      return jsonResponse(updateBody())
    })
    render(<UsageUpdateDialog current="0.4.35" latest="0.4.38" target={TARGET} onClose={() => {}} />)
    await screen.findByText('中文新增条目')
    const rect = (top: number, height: number) => ({ x: 0, y: top, top, bottom: top + height, left: 0, right: 600, width: 600, height, toJSON: () => ({}) } as DOMRect)
    const pane = document.querySelector('[data-update-notes-pane]') as HTMLElement
    pane.getBoundingClientRect = () => rect(0, 300)
    Object.defineProperty(pane, 'clientHeight', { value: 300, configurable: true })
    Object.defineProperty(pane, 'scrollHeight', { value: 2000, configurable: true })
    pane.scrollTop = 500
    pane.scrollTo = (() => {}) as typeof pane.scrollTo
    for (const h of document.querySelectorAll('[data-update-notes-pane] h3, [data-update-notes-pane] h4')) {
      (h as HTMLElement).getBoundingClientRect = () => rect(900, 20)
    }
    const featHeading = document.querySelector('[data-update-group="features"] h3') as HTMLElement
    const improveHeading = document.querySelector('[data-update-group="improvements"] h3') as HTMLElement
    featHeading.getBoundingClientRect = () => rect(-400, 20)
    improveHeading.getBoundingClientRect = () => rect(10, 20)

    // When user scrolls so improvements heading reaches top line, scroll-spy marks improvements
    fireEvent.scroll(pane)
    expect(document.querySelector('[data-update-nav-group="improvements"]')?.getAttribute('aria-pressed')).toBe('true')

    // Then clicking features locks aim while smooth scroll runs until a manual wheel releases it
    fireEvent.click(document.querySelector('[data-update-nav-group="features"]')!)
    fireEvent.scroll(pane)
    expect(document.querySelector('[data-update-nav-group="features"]')?.getAttribute('aria-pressed')).toBe('true')
    fireEvent.wheel(pane)
    fireEvent.scroll(pane)
    expect(document.querySelector('[data-update-nav-group="improvements"]')?.getAttribute('aria-pressed')).toBe('true')
    expect(document.querySelector('[data-update-group="features"]')?.getAttribute('data-update-group')).toBe('features')
  })

  it('user switches item language instantly from cached bilingual notes and shows mismatch hint when npm latest is higher', async () => {
    // Given bilingual notes and an npm latest that exceeds the compatible target
    document.documentElement.lang = 'zh'
    const locale = makeLocale()
    let notesCalls = 0
    installFetch(async (url) => {
      if (url === 'api/dsh-usage/update/notes') {
        notesCalls += 1
        return jsonResponse(notesBody())
      }
      if (url === 'api/dsh-usage/update/apply') return jsonResponse({ job: null })
      return jsonResponse(updateBody())
    })
    render(
      <UsageUpdateDialog
        current="0.4.35"
        latest="0.4.37"
        target={TARGET}
        npmLatest="0.4.38"
        requiresDsh=">=0.4.0-alpha.2"
        hostVersion="0.3.0-rc.4"
        locale={locale}
        onClose={() => {}}
      />,
    )
    await screen.findByText('中文新增条目')
    expect(screen.getByText(/更高版本 v0.4.38 需要 DSH >=0.4.0-alpha.2/).textContent).toContain('v0.4.37')
    // When locale switches to English
    act(() => { document.documentElement.lang = 'en'; locale.emit() })
    // Then items use English text immediately without another notes fetch
    expect(screen.getByText('English feature item').textContent).toBe('English feature item')
    expect(screen.queryByText('中文新增条目')).toBeNull()
    expect(notesCalls).toBe(1)
  })

  it('user keeps the update button enabled when notes fail and can retry loading notes', async () => {
    // Given a failing notes endpoint that later recovers
    document.documentElement.lang = 'zh'
    let notesCalls = 0
    installFetch(async (url) => {
      if (url === 'api/dsh-usage/update/notes') {
        notesCalls += 1
        return notesCalls === 1 ? jsonResponse({ ok: false, error: 'release source down' }, 502) : jsonResponse(notesBody())
      }
      if (url === 'api/dsh-usage/update/apply') return jsonResponse({ job: null })
      return jsonResponse(updateBody())
    })
    render(<UsageUpdateDialog current="0.4.35" latest="0.4.38" target={TARGET} onClose={() => {}} />)
    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toContain('release source down')
    // When notes failed, the apply button remains enabled
    const applyButton = document.querySelector('[data-update-action="apply"]') as HTMLButtonElement
    expect(applyButton.textContent).toBe('立即更新')
    expect(applyButton.hasAttribute('disabled')).toBe(false)
    // Then retrying notes replaces the error with parsed items
    fireEvent.click(document.querySelector('[data-update-action="notes-retry"]')!)
    await screen.findByText('中文新增条目')
    expect(screen.queryByRole('alert')).toBeNull()
    expect(notesCalls).toBe(2)
  })

  it('user sees prefetch status advancing on a 3 second poll and the poll stops when the dialog closes', async () => {
    // Given prefetch progressing from downloading to ready to failed
    document.documentElement.lang = 'zh'
    vi.useFakeTimers()
    const states = ['downloading', 'ready', 'failed']
    let updateIndex = 0
    const { calls } = installFetch(async (url) => {
      if (url === 'api/dsh-usage/update') {
        const prefetch = states[Math.min(updateIndex, states.length - 1)]
        updateIndex += 1
        return jsonResponse(updateBody({ prefetch }))
      }
      if (url === 'api/dsh-usage/update/notes') return jsonResponse(notesBody())
      return jsonResponse({ job: null })
    })
    render(<UsageUpdateNotice />)
    await flushAsync()
    // When the dialog opens it shows downloading, then updates every 3 seconds
    fireEvent.click(screen.getByRole('button', { name: '查看更新说明并更新 dsh-web v0.4.38' }))
    await flushAsync()
    expect(screen.getByText('正在后台下载插件包…').textContent).toContain('下载')
    await act(async () => { await vi.advanceTimersByTimeAsync(USAGE_UPDATE_PREFETCH_POLL_MS) })
    expect(screen.getByText('插件包已下载就绪').textContent).toBe('插件包已下载就绪')
    await act(async () => { await vi.advanceTimersByTimeAsync(USAGE_UPDATE_PREFETCH_POLL_MS) })
    expect(screen.getByText('后台预下载未完成，更新时将重新下载').textContent).toContain('重新下载')
    // And closing stops further /update polling
    fireEvent.keyDown(document, { key: 'Escape' })
    const afterCloseCount = calls.filter(entry => entry.url === 'api/dsh-usage/update').length
    await act(async () => { await vi.advanceTimersByTimeAsync(USAGE_UPDATE_PREFETCH_POLL_MS * 3) })
    expect(calls.filter(entry => entry.url === 'api/dsh-usage/update').length).toBe(afterCloseCount)
  })

  it('user blocks apply on null target or non-loopback host and recognizes loopback hostnames', async () => {
    // Given a dialog with target null and one opened from a remote browser host
    document.documentElement.lang = 'zh'
    installFetch(async (url) => {
      if (url === 'api/dsh-usage/update/notes') return jsonResponse(notesBody())
      if (url === 'api/dsh-usage/update/apply') return jsonResponse({ job: null })
      return jsonResponse(updateBody())
    })
    const first = render(<UsageUpdateDialog current="0.4.35" latest="0.4.38" target={null} onClose={() => {}} />)
    // When target is null
    await screen.findByText('中文新增条目')
    // Then only the target reason and close button render
    expect(document.querySelector('[data-update-blocked="target"]')?.textContent).toContain('npm registry')
    expect(document.querySelector('[data-update-action="apply"]')).toBeNull()
    first.unmount()
    // And a remote hostname blocks apply as well
    render(<UsageUpdateDialog current="0.4.35" latest="0.4.38" target={TARGET} hostname="192.168.1.50" onClose={() => {}} />)
    await screen.findByText('中文新增条目')
    expect(document.querySelector('[data-update-blocked="remote"]')?.textContent).toContain('localhost')
    expect(document.querySelector('[data-update-action="apply"]')).toBeNull()
    expect(isBrowserLoopbackHost('localhost')).toBe(true)
    expect(isBrowserLoopbackHost('127.0.0.1')).toBe(true)
    expect(isBrowserLoopbackHost('[::1]')).toBe(true)
    expect(isBrowserLoopbackHost('10.0.0.8')).toBe(false)
  })

  it('user updates from the desktop dsh-app://app page while shell and non-dsh-app origins stay blocked', async () => {
    // Given desktop product, shell and spoofed non-dsh-app origins with a valid target
    document.documentElement.lang = 'zh'
    let applyPosts = 0
    installFetch(async (url, init) => {
      if (url === 'api/dsh-usage/update/notes') return jsonResponse(notesBody())
      if (url === 'api/dsh-usage/update/apply' && init?.method === 'POST') {
        applyPosts += 1
        return jsonResponse({ job: { id: 'job-desktop', phase: 'running', target: TARGET, targetVersion: '0.4.38' } })
      }
      if (url === 'api/dsh-usage/update/apply') return jsonResponse({ job: null })
      return jsonResponse(updateBody())
    })
    // When eligibility helpers run on desktop and non-desktop origins
    expect(isDesktopAppPage('app', 'dsh-app:')).toBe(true)
    expect(isDesktopAppPage('shell', 'dsh-app:')).toBe(false)
    expect(isDesktopAppPage('app', 'https:')).toBe(false)
    expect(isDesktopAppPage('app', 'http:')).toBe(false)
    expect(canApplyFromBrowser('app', 'dsh-app:')).toBe(true)
    expect(canApplyFromBrowser('app', 'https:')).toBe(false)
    expect(canApplyFromBrowser('192.168.1.50', 'dsh-app:')).toBe(false)
    // Then dsh-app://app shows apply and posts once, while shell and https://app stay blocked
    const desktop = render(<UsageUpdateDialog current="0.4.35" latest="0.4.38" target={TARGET} hostname="app" protocol="dsh-app:" onClose={() => {}} />)
    await screen.findByText('中文新增条目')
    expect(document.querySelector('[data-update-blocked]')).toBeNull()
    const applyButton = screen.getByRole('button', { name: '立即更新' })
    fireEvent.click(applyButton)
    expect(applyPosts).toBe(1)
    desktop.unmount()

    const shell = render(<UsageUpdateDialog current="0.4.35" latest="0.4.38" target={TARGET} hostname="shell" protocol="dsh-app:" onClose={() => {}} />)
    await screen.findByText('中文新增条目')
    expect(document.querySelector('[data-update-blocked="remote"]')?.textContent).toContain('localhost')
    expect(document.querySelector('[data-update-action="apply"]')).toBeNull()
    shell.unmount()

    render(<UsageUpdateDialog current="0.4.35" latest="0.4.38" target={TARGET} hostname="app" protocol="https:" onClose={() => {}} />)
    await screen.findByText('中文新增条目')
    expect(document.querySelector('[data-update-blocked="remote"]')?.textContent).toContain('localhost')
    expect(document.querySelector('[data-update-action="apply"]')).toBeNull()
  })

  it('user sees reopen-app guidance on desktop manual and fallback restart views without POST', async () => {
    // Given a desktop-origin dialog whose update already landed with restartRequired
    document.documentElement.lang = 'zh'
    let restartPosts = 0
    let failPlan = false
    installFetch(async (url, init) => {
      if (url === 'api/dsh-usage/update/notes') return jsonResponse(notesBody())
      if (url === 'api/plugin-manager/restart' && init?.method === 'POST') { restartPosts += 1; return jsonResponse({}, 202) }
      if (url === 'api/plugin-manager/restart') return failPlan ? jsonResponse({ error: 'not found' }, 404) : jsonResponse({ restart: { mode: 'manual' } })
      return jsonResponse(updateBody({ prefetch: 'ready' }))
    })
    const initialJob = { id: 'job-desk-manual', phase: 'done' as const, target: TARGET, targetVersion: '0.4.38', restartRequired: true }
    // When the restart plan resolves to manual
    const first = render(<UsageUpdateDialog current="0.4.35" latest="0.4.38" target={TARGET} hostname="app" protocol="dsh-app:" initialJob={initialJob} onClose={() => {}} />)
    await screen.findByText('新版已安装，请完全退出 DeepSeek Harness 后重新打开以生效。')
    // Then only close renders and no restart POST is sent
    expect(document.querySelector('[data-update-action="restart"]')).toBeNull()
    expect(document.querySelector('[data-restart-mode="manual"]')?.textContent).toContain('DeepSeek Harness')
    first.unmount()

    // And when the restart plan route fails, the fallback copy uses the same desktop guidance
    failPlan = true
    render(<UsageUpdateDialog current="0.4.35" latest="0.4.38" target={TARGET} hostname="app" protocol="dsh-app:" initialJob={{ ...initialJob, id: 'job-desk-fallback' }} onClose={() => {}} />)
    await screen.findByText('新版已安装，请完全退出 DeepSeek Harness 后重新打开以生效。')
    expect(document.querySelector('[data-update-state="restart-manual-fallback"]')?.textContent).toBe('新版已安装，请完全退出 DeepSeek Harness 后重新打开以生效。')
    expect(restartPosts).toBe(0)
  })

  it('user confirms the desktop app relaunch plan from the desktop page and enters restarting state', async () => {
    // Given a desktop update job needing restart and a gateway answering desktop mode
    document.documentElement.lang = 'zh'
    let restartPosts = 0
    installFetch(async (url, init) => {
      if (url === 'api/dsh-usage/update/notes') return jsonResponse(notesBody())
      if (url === 'api/plugin-manager/restart' && init?.method === 'POST') {
        restartPosts += 1
        return jsonResponse({ restart: { mode: 'desktop' } }, 202)
      }
      if (url === 'api/plugin-manager/restart') return jsonResponse({ restart: { mode: 'desktop' } })
      return jsonResponse(updateBody({ prefetch: 'ready' }))
    })
    const initialJob = { id: 'job-desk-relaunch', phase: 'done' as const, target: TARGET, targetVersion: '0.4.38', restartRequired: true }

    // When the dialog loads the desktop plan and the user clicks restart confirm
    const view = render(<UsageUpdateDialog current="0.4.35" latest="0.4.38" target={TARGET} hostname="app" protocol="dsh-app:" initialJob={initialJob} onClose={() => {}} />)
    const text = await screen.findByText(/自动退出并重新打开 DeepSeek Harness/)
    const button = document.querySelector('[data-update-action="restart"]') as HTMLButtonElement
    expect(text.textContent).toContain('当前正在运行的任务会中断')
    expect(button.textContent).toBe('重启并生效')
    fireEvent.click(button)

    // Then exactly one restart POST ran and the restarting state renders
    await waitFor(() => {
      expect(document.querySelector('[data-update-state="restarting"]')?.textContent).toBe('正在重启 DSH…')
    })
    expect(restartPosts).toBe(1)
    view.unmount()
  })
})

describe('UsageUpdateDialog apply and restart lifecycle', () => {
  it('user starts one update on double click, tolerates transient poll failures, and reloads directly on done without restart', async () => {
    // Given an update job that encounters a fetch error and a 404 before landing
    document.documentElement.lang = 'zh'
    vi.useFakeTimers()
    const onReload = vi.fn()
    let postCount = 0
    let pollCount = 0
    const { calls } = installFetch(async (url, init) => {
      if (url === 'api/dsh-usage/update/notes') return jsonResponse(notesBody())
      if (url === 'api/dsh-usage/update/apply' && init?.method === 'POST') {
        postCount += 1
        return jsonResponse({ job: { id: 'job-1', phase: 'running', target: TARGET, targetVersion: '0.4.38' } })
      }
      if (url.startsWith('api/dsh-usage/update/apply?id=')) {
        pollCount += 1
        if (pollCount === 1) throw new Error('connection reset')
        if (pollCount === 2) return jsonResponse({ ok: false, error: 'unknown job' }, 404)
        return jsonResponse({ job: { id: 'job-1', phase: 'done', target: TARGET, targetVersion: '0.4.38', landed: '0.4.38' } })
      }
      if (url === 'api/dsh-usage/update/apply') return jsonResponse({ job: null })
      return jsonResponse(updateBody())
    })
    render(<UsageUpdateNotice onReload={onReload} />)
    await flushAsync()
    fireEvent.click(screen.getByRole('button', { name: '查看更新说明并更新 dsh-web v0.4.38' }))
    await flushAsync()
    // When the user clicks 立即更新 twice in the same frame
    const applyButton = document.querySelector('[data-update-action="apply"]') as HTMLButtonElement
    fireEvent.click(applyButton)
    fireEvent.click(applyButton)
    await flushAsync()
    // Then one POST starts and the button stays busy through transient poll failures
    expect(postCount).toBe(1)
    const busyButton = document.querySelector('[data-update-action="apply"]') as HTMLButtonElement
    expect(busyButton.textContent).toBe('正在更新…')
    expect(busyButton.hasAttribute('disabled')).toBe(true)
    await act(async () => { await vi.advanceTimersByTimeAsync(1000) })
    expect(onReload).toHaveBeenCalledTimes(0)
    expect(document.querySelector('[data-update-error="apply"]')).toBeNull()
    await act(async () => { await vi.advanceTimersByTimeAsync(1000) })
    expect(onReload).toHaveBeenCalledTimes(0)
    // And once the third poll reports done, reload runs exactly once
    await act(async () => { await vi.advanceTimersByTimeAsync(1000) })
    await flushAsync()
    expect(onReload.mock.calls).toHaveLength(1)
    expect(postCount).toBe(1)
    expect(calls.filter(entry => entry.method === 'POST' && entry.url.endsWith('/apply'))).toHaveLength(1)
  })

  it('user restores an in-flight job when reopening the dialog without starting a second writer', async () => {
    // Given a host job already running on the server
    document.documentElement.lang = 'zh'
    vi.useFakeTimers()
    const onReload = vi.fn()
    let serverDone = false
    let postCount = 0
    installFetch(async (url, init) => {
      if (url === 'api/dsh-usage/update/notes') return jsonResponse(notesBody())
      if (url === 'api/dsh-usage/update/apply' && init?.method === 'POST') {
        postCount += 1
        return jsonResponse({ job: { id: 'job-live', phase: 'running', target: TARGET, targetVersion: '0.4.38' } })
      }
      if (url.startsWith('api/dsh-usage/update/apply')) {
        return jsonResponse({ job: serverDone ? { id: 'job-live', phase: 'done', target: TARGET, targetVersion: '0.4.38' } : { id: 'job-live', phase: 'running', target: TARGET, targetVersion: '0.4.38' } })
      }
      return jsonResponse(updateBody())
    })
    render(<UsageUpdateNotice onReload={onReload} />)
    await flushAsync()
    fireEvent.click(screen.getByRole('button', { name: '查看更新说明并更新 dsh-web v0.4.38' }))
    await flushAsync()
    // When the user closes and reopens the dialog while running, the running view is recovered via GET
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByRole('dialog')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '正在更新 v0.4.38…' }))
    await flushAsync()
    expect(document.querySelector('[data-update-action="apply"]')?.textContent).toBe('正在更新…')
    expect(postCount).toBe(0)
    // Then once the host job finishes, the recovered dialog reloads
    serverDone = true
    await act(async () => { await vi.advanceTimersByTimeAsync(1000) })
    await flushAsync()
    expect(onReload.mock.calls).toHaveLength(1)
    expect(postCount).toBe(0)
  })

  it('user confirms systemd restart only after reading the plan and reloads when the host returns', async () => {
    // Given a done job that requires a restart with a systemd user unit plan
    document.documentElement.lang = 'zh'
    vi.useFakeTimers()
    const onReload = vi.fn()
    let restartPostCount = 0
    let restartPosted = false
    let pollsAfterRestart = 0
    installFetch(async (url, init) => {
      if (url === 'api/dsh-usage/update/notes') return jsonResponse(notesBody())
      if (url === 'api/dsh-usage/update/apply' && init?.method === 'POST') {
        return jsonResponse({ job: { id: 'job-sysd', phase: 'done', target: TARGET, targetVersion: '0.4.38', landed: '0.4.38', restartRequired: true } })
      }
      if (url === 'api/dsh-usage/update/apply') return jsonResponse({ job: null })
      if (url === 'api/plugin-manager/restart' && init?.method === 'POST') {
        restartPostCount += 1
        restartPosted = true
        return jsonResponse({ restart: { mode: 'systemd' } }, 202)
      }
      if (url === 'api/plugin-manager/restart') return jsonResponse({ restart: { mode: 'systemd', unit: 'dsh-web.service' } })
      if (url === 'api/dsh-usage/update') {
        if (restartPosted) {
          pollsAfterRestart += 1
          return jsonResponse(updateBody({ latest: null, targetVersion: null, current: pollsAfterRestart >= 2 ? '0.4.38' : '0.4.35' }))
        }
        return jsonResponse(updateBody())
      }
      return jsonResponse({ ok: true })
    })
    render(<UsageUpdateNotice onReload={onReload} />)
    await flushAsync()
    fireEvent.click(screen.getByRole('button', { name: '查看更新说明并更新 dsh-web v0.4.38' }))
    await flushAsync()
    // When update completes, restart plan is read before showing the confirmation button and no POST fires
    fireEvent.click(document.querySelector('[data-update-action="apply"]')!)
    await flushAsync()
    const confirm = screen.getByRole('button', { name: '重启并生效' })
    expect(screen.getByText(/dsh-web\.service/).textContent).toContain('dsh-web.service')
    expect(restartPostCount).toBe(0)
    expect(onReload).toHaveBeenCalledTimes(0)
    // Then clicking confirm posts once and does not reload while the old version still answers 200
    fireEvent.click(confirm)
    await flushAsync()
    expect(restartPostCount).toBe(1)
    expect(onReload).toHaveBeenCalledTimes(0)
    await act(async () => { await vi.advanceTimersByTimeAsync(USAGE_UPDATE_RESTART_POLL_MS) })
    await flushAsync()
    expect(onReload).toHaveBeenCalledTimes(0)
    // When the restarted host reports the target version on the next poll, reload fires once
    await act(async () => { await vi.advanceTimersByTimeAsync(USAGE_UPDATE_RESTART_POLL_MS) })
    await flushAsync()
    expect(onReload.mock.calls).toHaveLength(1)
  })

  it('user sees manual restart guidance with no restart POST when plan mode is manual', async () => {
    // Given a restart plan whose mode is manual
    document.documentElement.lang = 'zh'
    vi.useFakeTimers()
    let restartPostCount = 0
    installFetch(async (url, init) => {
      if (url === 'api/dsh-usage/update/notes') return jsonResponse(notesBody())
      if (url === 'api/dsh-usage/update/apply' && init?.method === 'POST') {
        return jsonResponse({ job: { id: 'job-manual', phase: 'done', target: TARGET, targetVersion: '0.4.38', restartRequired: true } })
      }
      if (url === 'api/dsh-usage/update/apply') return jsonResponse({ job: null })
      if (url === 'api/plugin-manager/restart' && init?.method === 'POST') { restartPostCount += 1; return jsonResponse({}, 202) }
      if (url === 'api/plugin-manager/restart') return jsonResponse({ restart: { mode: 'manual' } })
      return jsonResponse(updateBody())
    })
    render(<UsageUpdateNotice onReload={() => {}} />)
    await flushAsync()
    fireEvent.click(screen.getByRole('button', { name: '查看更新说明并更新 dsh-web v0.4.38' }))
    await flushAsync()
    fireEvent.click(document.querySelector('[data-update-action="apply"]')!)
    await flushAsync()
    // When plan mode is manual
    // Then only manual text and close render, never an executable restart
    expect(screen.getByText(/请手动重启 DSH 服务后生效/).textContent).toContain('手动重启')
    expect(screen.queryByRole('button', { name: '重启并生效' })).toBeNull()
    await act(async () => { await vi.advanceTimersByTimeAsync(5000) })
    expect(restartPostCount).toBe(0)
    fireEvent.click(screen.getByRole('button', { name: '关闭' }))
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('user sees manual restart text without restart POST when restart gateway GET fails', async () => {
    // Given restartRequired done but plugin-manager restart route returns 404
    // When the restart gateway GET fails
    document.documentElement.lang = 'zh'
    vi.useFakeTimers()
    let restartPostCount = 0
    installFetch(async (url, init) => {
      if (url === 'api/dsh-usage/update/notes') return jsonResponse(notesBody())
      if (url === 'api/dsh-usage/update/apply' && init?.method === 'POST') {
        return jsonResponse({ job: { id: 'job-404', phase: 'done', target: TARGET, targetVersion: '0.4.38', restartRequired: true } })
      }
      if (url === 'api/dsh-usage/update/apply') return jsonResponse({ job: null })
      if (url === 'api/plugin-manager/restart' && init?.method === 'POST') { restartPostCount += 1; return jsonResponse({}, 202) }
      if (url === 'api/plugin-manager/restart') return jsonResponse({ error: 'not found' }, 404)
      return jsonResponse(updateBody())
    })
    render(<UsageUpdateNotice onReload={() => {}} />)
    await flushAsync()
    fireEvent.click(screen.getByRole('button', { name: '查看更新说明并更新 dsh-web v0.4.38' }))
    await flushAsync()
    fireEvent.click(document.querySelector('[data-update-action="apply"]')!)
    await flushAsync()
    // Then the fallback manual text appears and no restart POST is ever sent
    expect(screen.getByText('新版已安装，请手动重启 DSH 服务后生效').textContent).toBe('新版已安装，请手动重启 DSH 服务后生效')
    expect(screen.queryByRole('button', { name: '重启并生效' })).toBeNull()
    await act(async () => { await vi.advanceTimersByTimeAsync(3000) })
    expect(restartPostCount).toBe(0)
  })

  it('user sees apply error in an alert and retries to a successful reload', async () => {
    // Given a first apply rejected with an explicit message, then success
    document.documentElement.lang = 'zh'
    vi.useFakeTimers()
    const onReload = vi.fn()
    let postCount = 0
    installFetch(async (url, init) => {
      if (url === 'api/dsh-usage/update/notes') return jsonResponse(notesBody())
      if (url === 'api/dsh-usage/update/apply' && init?.method === 'POST') {
        postCount += 1
        return postCount === 1 ? jsonResponse({ ok: false, error: '兼容性检查未通过' }, 412) : jsonResponse({ job: { id: 'job-retry', phase: 'done', target: TARGET, targetVersion: '0.4.38' } })
      }
      if (url.startsWith('api/dsh-usage/update/apply')) return jsonResponse({ job: null })
      return jsonResponse(updateBody())
    })
    render(<UsageUpdateNotice onReload={onReload} />)
    await flushAsync()
    fireEvent.click(screen.getByRole('button', { name: '查看更新说明并更新 dsh-web v0.4.38' }))
    await flushAsync()
    fireEvent.click(document.querySelector('[data-update-action="apply"]')!)
    await flushAsync()
    // When POST fails, the error text and retry button appear
    const alerts = screen.getAllByRole('alert')
    expect(alerts.some(node => node.textContent === '兼容性检查未通过')).toBe(true)
    // Then retrying succeeds and reloads
    fireEvent.click(screen.getByRole('button', { name: '重试' }))
    await flushAsync()
    expect(postCount).toBe(2)
    expect(onReload.mock.calls).toHaveLength(1)
  })

  it('user keeps polling a server-running update past eight minutes without local failure or retry', async () => {
    // Given a job that stays running forever
    document.documentElement.lang = 'zh'
    vi.useFakeTimers()
    vi.setSystemTime(1_000_000)
    const onReload = vi.fn()
    const { calls } = installFetch(async (url, init) => {
      if (url === 'api/dsh-usage/update/notes') return jsonResponse(notesBody())
      if (url === 'api/dsh-usage/update/apply' && init?.method === 'POST') {
        return jsonResponse({ job: { id: 'job-slow', phase: 'running', target: TARGET, targetVersion: '0.4.38' } })
      }
      if (url.startsWith('api/dsh-usage/update/apply?id=')) {
        return jsonResponse({ job: { id: 'job-slow', phase: 'running', target: TARGET, targetVersion: '0.4.38' } })
      }
      if (url === 'api/dsh-usage/update/apply') return jsonResponse({ job: null })
      return jsonResponse(updateBody())
    })
    render(<UsageUpdateNotice onReload={onReload} />)
    await flushAsync()
    fireEvent.click(screen.getByRole('button', { name: '查看更新说明并更新 dsh-web v0.4.38' }))
    await flushAsync()
    fireEvent.click(document.querySelector('[data-update-action="apply"]')!)
    await flushAsync()
    // When more than eight minutes pass while the server still reports running
    // Then polling continues without inventing a local error or triggering another apply POST
    const pollsBefore = calls.filter(c => c.url.startsWith('api/dsh-usage/update/apply?id=')).length
    await act(async () => { await vi.advanceTimersByTimeAsync(8 * 60 * 1000 + 10_000) })
    await flushAsync()
    const pollsAfter = calls.filter(c => c.url.startsWith('api/dsh-usage/update/apply?id=')).length
    expect(pollsAfter - pollsBefore).toBeGreaterThan(400)
    expect(document.querySelector('[data-update-error="apply"]')).toBeNull()
    expect(document.querySelector('[data-update-action="apply"]')?.textContent).toBe('正在更新…')
    expect(onReload).toHaveBeenCalledTimes(0)
  })

  it('user sees running and pending-restart banners with recovery views even when latest is null', async () => {
    // Given an active running job and a separate pending-restart job on the server with latest null
    document.documentElement.lang = 'zh'
    const onReload = vi.fn()
    let restartPosts = 0
    installFetch(async (url, init) => {
      if (url === 'api/dsh-usage/update/notes') return jsonResponse(notesBody())
      if (url === 'api/plugin-manager/restart' && init?.method === 'POST') { restartPosts += 1; return jsonResponse({}, 202) }
      if (url === 'api/plugin-manager/restart') return jsonResponse({ restart: { mode: 'systemd', unit: 'dsh-web.service' } })
      if (url.startsWith('api/dsh-usage/update/apply?id=')) {
        return jsonResponse({ job: { id: 'job-banner-run', phase: 'running', target: TARGET, targetVersion: '0.4.38' } })
      }
      if (url === 'api/dsh-usage/update/apply') {
        return jsonResponse({ job: { id: 'job-banner-run', phase: 'running', target: TARGET, targetVersion: '0.4.38' } })
      }
      return jsonResponse(updateBody({
        current: '0.4.35',
        latest: null,
        targetVersion: null,
        job: { id: 'job-banner-run', phase: 'running', target: TARGET, targetVersion: '0.4.38' },
      }))
    })
    // When running banner mounts and is clicked
    const first = render(<UsageUpdateNotice onReload={onReload} />)
    const runningBanner = await screen.findByRole('button', { name: '正在更新 v0.4.38…' })
    fireEvent.click(runningBanner)
    await screen.findByRole('dialog')
    await flushAsync()
    // Then running view opens without reload
    expect(runningBanner.getAttribute('data-update-state')).toBe('running')
    expect(document.querySelector('[data-update-action="apply"]')?.textContent).toBe('正在更新…')
    expect(onReload).toHaveBeenCalledTimes(0)
    first.unmount()
    window.sessionStorage.clear()

    // Given instead a pending-restart done job and latest null
    cleanup()
    installFetch(async (url, init) => {
      if (url === 'api/dsh-usage/update/notes') return jsonResponse(notesBody())
      if (url === 'api/plugin-manager/restart' && init?.method === 'POST') { restartPosts += 1; return jsonResponse({}, 202) }
      if (url === 'api/plugin-manager/restart') return jsonResponse({ restart: { mode: 'systemd', unit: 'dsh-web.service' } })
      if (url.startsWith('api/dsh-usage/update/apply')) {
        return jsonResponse({ job: { id: 'job-banner-ready', phase: 'done', target: TARGET, targetVersion: '0.4.38', restartRequired: true } })
      }
      return jsonResponse(updateBody({
        current: '0.4.35',
        latest: null,
        targetVersion: null,
        job: { id: 'job-banner-ready', phase: 'done', target: TARGET, targetVersion: '0.4.38', restartRequired: true },
      }))
    })
    // When restart-ready banner is clicked, closed, and clicked again
    render(<UsageUpdateNotice onReload={onReload} />)
    const readyBanner = await screen.findByRole('button', { name: 'v0.4.38 已就绪，点击生效' })
    fireEvent.click(readyBanner)
    await screen.findByRole('button', { name: '重启并生效' })
    fireEvent.click(screen.getByRole('button', { name: '关闭' }))
    fireEvent.click(await screen.findByRole('button', { name: 'v0.4.38 已就绪，点击生效' }))
    await screen.findByRole('button', { name: '重启并生效' })
    // Then both openings recover the restart confirmation view without auto reload or restart POST
    expect(readyBanner.getAttribute('data-update-state')).toBe('restart-ready')
    expect(screen.getByText(/dsh-web\.service/).textContent).toContain('dsh-web.service')
    expect(restartPosts).toBe(0)
    expect(onReload).toHaveBeenCalledTimes(0)
  })

  it('user reloads once from banner layer after dialog closes when a tracked job finishes and not again on remount', async () => {
    // Given a running job recovered by the dialog whose completion happens after dialog closes
    document.documentElement.lang = 'zh'
    vi.useFakeTimers()
    const onReload = vi.fn()
    let finished = false
    const jobPayload = () => ({ id: 'job-fallback', phase: finished ? 'done' : 'running', target: TARGET, targetVersion: '0.4.38', restartRequired: false })
    installFetch(async (url) => {
      if (url === 'api/dsh-usage/update/notes') return jsonResponse(notesBody())
      if (url.startsWith('api/dsh-usage/update/apply')) return jsonResponse({ job: jobPayload() })
      return jsonResponse(updateBody({ latest: finished ? null : '0.4.38' }))
    })
    // When dialog opens to recover the running job and then closes while Notice stays mounted
    const view = render(<UsageUpdateNotice onReload={onReload} />)
    await flushAsync()
    fireEvent.click(screen.getByRole('button', { name: '查看更新说明并更新 dsh-web v0.4.38' }))
    await flushAsync()
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByRole('dialog')).toBeNull()
    await act(async () => { await vi.advanceTimersByTimeAsync(USAGE_UPDATE_ACTIVE_POLL_MS) })
    // Then while running there is no reload and the running banner remains
    expect(onReload).toHaveBeenCalledTimes(0)
    expect(document.querySelector('button[data-update-state]')?.getAttribute('data-update-state')).toBe('running')

    // When job finishes and Notice polls it without any dialog mounted
    finished = true
    await act(async () => { await vi.advanceTimersByTimeAsync(USAGE_UPDATE_ACTIVE_POLL_MS * 2) })
    await flushAsync()
    expect(onReload.mock.calls).toHaveLength(1)
    expect(window.sessionStorage.getItem(USAGE_UPDATE_RELOADED_JOB_KEY)).toBe('job-fallback')

    // And after simulated reload and remount with same sessionStorage the same job does not reload again
    view.unmount()
    render(<UsageUpdateNotice onReload={onReload} />)
    await flushAsync()
    await act(async () => { await vi.advanceTimersByTimeAsync(USAGE_UPDATE_ACTIVE_POLL_MS * 3) })
    expect(onReload.mock.calls).toHaveLength(1)
    expect(document.querySelector('button[data-update-state]')).toBeNull()
  })

  it('user reloads once for non-restart done seen by a freshly mounted notice and never auto reloads restart-required done', async () => {
    // Given a server reporting non-restart done job on /update
    document.documentElement.lang = 'zh'
    vi.useFakeTimers()
    const onReload = vi.fn()
    let mode: 'done' | 'restart' = 'done'
    installFetch(async () => jsonResponse(updateBody({
      latest: null,
      targetVersion: null,
      job: {
        id: mode === 'done' ? 'job-fresh-done' : 'job-still-restart',
        phase: 'done',
        target: TARGET,
        targetVersion: '0.4.38',
        restartRequired: mode === 'restart',
      },
    })))
    // When Notice mounts twice in the same tab session
    const first = render(<UsageUpdateNotice onReload={onReload} />)
    await flushAsync()
    first.unmount()
    render(<UsageUpdateNotice onReload={onReload} />)
    await flushAsync()
    await act(async () => { await vi.advanceTimersByTimeAsync(5000) })
    // Then sessionStorage deduplicates reload to exactly one for the same jobId
    expect(onReload.mock.calls).toHaveLength(1)
    expect(window.sessionStorage.getItem(USAGE_UPDATE_RELOADED_JOB_KEY)).toBe('job-fresh-done')

    // When a different job requires restart instead
    mode = 'restart'
    cleanup()
    render(<UsageUpdateNotice onReload={onReload} />)
    await flushAsync()
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000) })
    // Then no additional reload happens and pending-restart banner renders instead
    expect(onReload.mock.calls).toHaveLength(1)
    expect(screen.getByRole('button').textContent).toBe('v0.4.38 已就绪，点击生效')
  })

  it('user sees upgrade notices collapsed by default with groups outside details and prefetch pinned in footer', async () => {
    // Given notes with notices and groups plus ready prefetch state
    document.documentElement.lang = 'zh'
    installFetch(async (url) => {
      if (url === 'api/dsh-usage/update/notes') return jsonResponse(notesBody())
      if (url === 'api/dsh-usage/update/apply') return jsonResponse({ job: null })
      return jsonResponse(updateBody({ prefetch: 'ready' }))
    })
    render(<UsageUpdateNotice />)
    fireEvent.click(await screen.findByRole('button', { name: '查看更新说明并更新 dsh-web v0.4.38' }))
    await screen.findByText('中文新增条目')
    // When dialog is fully rendered
    // Then details is closed by default and groups render outside it
    const details = document.querySelector('details') as HTMLDetailsElement
    expect(details.hasAttribute('open')).toBe(false)
    expect(details.querySelector('summary')?.textContent).toBe('升级须知')
    expect(details.contains(screen.getByText('中文新增条目'))).toBe(false)
    // And prefetch text and primary apply button live inside the fixed footer container
    const footer = document.querySelector('[data-update-footer]')
    expect(footer !== null).toBe(true)
    expect(footer!.contains(screen.getByText('插件包已下载就绪'))).toBe(true)
    expect(footer!.contains(document.querySelector('[data-update-action="apply"]'))).toBe(true)
  })

  it('user keeps an HMR-remounting job running through prolonged 404s and completes once routes return', async () => {
    // Given a running job whose status route disappears during self-update HMR remount
    document.documentElement.lang = 'zh'
    vi.useFakeTimers()
    const onReload = vi.fn()
    let postCount = 0
    let routeBack = false
    installFetch(async (url, init) => {
      if (url === 'api/dsh-usage/update/notes') return jsonResponse(notesBody())
      if (url === 'api/dsh-usage/update/apply' && init?.method === 'POST') {
        postCount += 1
        return jsonResponse({ job: { id: 'job-hmr-404', phase: 'running', target: TARGET, targetVersion: '0.4.38' } })
      }
      if (url.startsWith('api/dsh-usage/update/apply?id=')) {
        if (!routeBack) return jsonResponse({ ok: false, error: 'unknown job' }, 404)
        return jsonResponse({ job: { id: 'job-hmr-404', phase: 'done', target: TARGET, targetVersion: '0.4.38' } })
      }
      if (url === 'api/dsh-usage/update/apply') return jsonResponse({ job: { id: 'job-hmr-404', phase: 'running', target: TARGET, targetVersion: '0.4.38' } })
      return jsonResponse(updateBody())
    })
    render(<UsageUpdateNotice onReload={onReload} />)
    await flushAsync()
    fireEvent.click(screen.getByRole('button', { name: '查看更新说明并更新 dsh-web v0.4.38' }))
    await flushAsync()
    // When twenty polls return 404 during the HMR window
    await act(async () => { await vi.advanceTimersByTimeAsync(20_000) })
    await flushAsync()
    // Then job stays running without a false terminal error, extra POST, or reload
    expect(document.querySelector('[data-update-error="apply"]')).toBeNull()
    expect(document.querySelector('[data-update-action="apply"]')?.textContent).toBe('正在更新…')
    expect(onReload).toHaveBeenCalledTimes(0)
    expect(postCount).toBe(0)

    // When the route remounts and reports done
    routeBack = true
    await act(async () => { await vi.advanceTimersByTimeAsync(1000) })
    await flushAsync()
    // Then completion reloads once without requiring a manual retry click
    expect(onReload.mock.calls).toHaveLength(1)
    expect(postCount).toBe(0)
  })
})

describe('UsageUpdateDialog release hardening recovery contracts', () => {
  it('user does not resume a non-restart done job on mount even when targetVersion equals latest', async () => {
    // Given server returns a terminal non-restart done job from unparameterized GET /apply
    document.documentElement.lang = 'zh'
    vi.useFakeTimers()
    const onReload = vi.fn()
    let restartGets = 0
    installFetch(async (url) => {
      if (url === 'api/dsh-usage/update/notes') return jsonResponse(notesBody())
      if (url === 'api/dsh-usage/update/apply') return jsonResponse({ job: { id: 'job-already-done', phase: 'done', target: TARGET, targetVersion: '0.4.38', restartRequired: false } })
      if (url === 'api/plugin-manager/restart') { restartGets += 1; return jsonResponse({ restart: { mode: 'manual' } }) }
      return jsonResponse(updateBody())
    })
    render(<UsageUpdateNotice onReload={onReload} />)
    await flushAsync()
    // When user opens dialog and advances timers
    fireEvent.click(screen.getByRole('button', { name: '查看更新说明并更新 dsh-web v0.4.38' }))
    await flushAsync()
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000) })
    await flushAsync()
    // Then fresh update UI stays interactive without restart page or ghost reload
    expect(document.querySelector('[data-restart-mode]')).toBeNull()
    expect(document.querySelector('[data-update-error="apply"]')).toBeNull()
    expect(document.querySelector('[data-update-action="apply"]')?.textContent).toBe('立即更新')
    expect(restartGets).toBe(0)
    expect(onReload).toHaveBeenCalledTimes(0)
  })

  it('user sees manual instructions without polling or reload when restart POST reports mode manual', async () => {
    // Given a systemd plan whose POST degrades to manual mode in 202 response
    document.documentElement.lang = 'zh'
    vi.useFakeTimers()
    const onReload = vi.fn()
    let restartPosts = 0
    installFetch(async (url, init) => {
      if (url === 'api/dsh-usage/update/notes') return jsonResponse(notesBody())
      if (url === 'api/dsh-usage/update/apply' && init?.method === 'POST') return jsonResponse({ job: { id: 'job-manual-degrade', phase: 'done', target: TARGET, targetVersion: '0.4.38', restartRequired: true } })
      if (url === 'api/dsh-usage/update/apply') return jsonResponse({ job: null })
      if (url === 'api/plugin-manager/restart' && init?.method === 'POST') { restartPosts += 1; return jsonResponse({ restart: { mode: 'manual' } }, 202) }
      if (url === 'api/plugin-manager/restart') return jsonResponse({ restart: { mode: 'systemd', unit: 'dsh-web.service' } })
      return jsonResponse(updateBody())
    })
    render(<UsageUpdateNotice onReload={onReload} />)
    await flushAsync()
    fireEvent.click(screen.getByRole('button', { name: '查看更新说明并更新 dsh-web v0.4.38' }))
    await flushAsync()
    fireEvent.click(document.querySelector('[data-update-action="apply"]')!)
    await flushAsync()
    // When confirm restart is clicked and timers advance several minutes
    fireEvent.click(screen.getByRole('button', { name: '重启并生效' }))
    await flushAsync()
    await act(async () => { await vi.advanceTimersByTimeAsync(5 * 60_000) })
    await flushAsync()
    // Then manual guidance renders and no reloading or further restart POST happens
    expect(document.querySelector('[data-restart-mode="manual"]')?.getAttribute('data-restart-mode')).toBe('manual')
    expect(document.querySelector('[data-update-state="restarting"]')).toBeNull()
    expect(restartPosts).toBe(1)
    expect(onReload).toHaveBeenCalledTimes(0)
  })

  it('user sees bounded timeout error and retryable plan when restart polling never reaches target version', async () => {
    // Given a restart POST accepted but host keeps answering with the old running version
    document.documentElement.lang = 'zh'
    vi.useFakeTimers()
    const onReload = vi.fn()
    installFetch(async (url, init) => {
      if (url === 'api/dsh-usage/update/notes') return jsonResponse(notesBody())
      if (url === 'api/dsh-usage/update/apply' && init?.method === 'POST') return jsonResponse({ job: { id: 'job-restart-stuck', phase: 'done', target: TARGET, targetVersion: '0.4.38', restartRequired: true } })
      if (url === 'api/dsh-usage/update/apply') return jsonResponse({ job: null })
      if (url === 'api/plugin-manager/restart' && init?.method === 'POST') return jsonResponse({ restart: { mode: 'systemd' } }, 202)
      if (url === 'api/plugin-manager/restart') return jsonResponse({ restart: { mode: 'systemd', unit: 'dsh-web.service' } })
      return jsonResponse(updateBody({ current: '0.4.35' }))
    })
    render(<UsageUpdateNotice onReload={onReload} />)
    await flushAsync()
    fireEvent.click(screen.getByRole('button', { name: '查看更新说明并更新 dsh-web v0.4.38' }))
    await flushAsync()
    fireEvent.click(document.querySelector('[data-update-action="apply"]')!)
    await flushAsync()
    // When confirm clicked and more than three minutes pass without version change
    fireEvent.click(screen.getByRole('button', { name: '重启并生效' }))
    await flushAsync()
    await act(async () => { await vi.advanceTimersByTimeAsync(3 * 60_000 + USAGE_UPDATE_RESTART_POLL_MS * 2) })
    await flushAsync()
    // Then restarting spinner ends, error alert shows timeout, and actionable buttons return without reloading
    expect(document.querySelector('[data-update-state="restarting"]')).toBeNull()
    expect(document.querySelector('[data-update-dialog="true"] [role="alert"]')?.textContent).toContain('超时')
    expect(screen.getByRole('button', { name: '重启并生效' }).getAttribute('data-update-action')).toBe('restart')
    expect(onReload).toHaveBeenCalledTimes(0)
  })

  it('user sees runner job warning surfaced through banner parsing into dialog', async () => {
    // Given banner payload carries an active running job with a warning string
    document.documentElement.lang = 'zh'
    installFetch(async (url) => {
      if (url === 'api/dsh-usage/update/notes') return jsonResponse(notesBody())
      if (url === 'api/dsh-usage/update/apply') return jsonResponse({ job: { id: 'job-warning', phase: 'running', target: TARGET, targetVersion: '0.4.38', warning: 'bundle 顺序未能恢复，请重启后检查' } })
      return jsonResponse(updateBody({ job: { id: 'job-warning', phase: 'running', target: TARGET, targetVersion: '0.4.38', warning: 'bundle 顺序未能恢复，请重启后检查' } }))
    })
    render(<UsageUpdateNotice />)
    await flushAsync()
    // When user opens the dialog from running banner
    const trigger = document.querySelector('button[data-update-state="running"]')
    expect(trigger?.getAttribute('data-update-state')).toBe('running')
    fireEvent.click(trigger!)
    await flushAsync()
    // Then warning renders in dialog status area
    expect(document.querySelector('[data-update-warning="true"]')?.textContent).toContain('bundle 顺序未能恢复')
  })
})
