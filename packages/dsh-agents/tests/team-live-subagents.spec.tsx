// @vitest-environment jsdom
import { act } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { TeamLiveTab, TEAM_LIVE_POLL_MS } from '../src/client/team-live.tsx'
import { AgentsApiError } from '../src/client/host-api.ts'
import { collectSubagentRows, catalogTeamSource, readSubagentContext, readSubagentDriver } from '../src/client/team-source.ts'
import type { SquadTeamSnapshot, SubagentActivityRow } from '../src/client/team-source.ts'
import { createSessionFaces } from '../src/client/session-faces.ts'
import type { SubagentSessionRetainer } from '../src/client/subagent-history.ts'
import { t } from '../src/client/locales.ts'
import { activeTooltip, click, flush, helpButtonFor, mount, unmountAll } from './render.tsx'
import { fakeTeamSource, fakeTransport, sessionListOf, squadRunOf, stateOf, subagentCatalogOf, teamOf } from './agents-fixtures.ts'

afterEach(() => {
  unmountAll()
  vi.useRealTimers()
})

const now = 10_000_000

async function settle(): Promise<void> {
  for (let turn = 0; turn < 4; turn += 1) await flush()
}

function must(container: ParentNode, selector: string): Element {
  const found = container.querySelector(selector)
  if (found === null) throw new Error('no element matching ' + selector)
  return found
}

function subagentRow(id: string, label: string, overrides: Partial<SubagentActivityRow> = {}): SubagentActivityRow {
  return { id, label, mode: 'one-shot', createdAt: now - 90 * 60_000, ...overrides }
}

function readySnapshot(sessionId: string, subagents: readonly SubagentActivityRow[], leadRunning = false): SquadTeamSnapshot {
  return {
    state: 'ready',
    leadSessionId: sessionId,
    leadRunning,
    rows: subagents.map(row => ({ id: row.id, label: row.label, mode: row.mode, createdAt: row.createdAt, ...(row.running === undefined ? {} : { running: row.running }) })),
    subagents,
  }
}

describe('live team subagent catalog model', () => {
  it('operator inspecting a conversation tree sees pre-order descendants with official labels and turn timing', () => {
    // Given a parent with a labelled-less one-shot child, a nested grandchild, a cycle back to the root, and an external leaf with its own catalog
    const projections = {
      'lead-1': { values: { subagentCatalog: subagentCatalogOf([
        { id: 'sub-one', mode: 'one-shot', createdAt: 1_000 },
        { id: 'sub-ext', mode: 'external', label: '远端任务', createdAt: 2_000 },
      ]) } },
      'sub-one': { values: { subagentCatalog: subagentCatalogOf([
        { id: 'sub-nested', mode: 'continuable', name: '调研员', label: '子任务', createdAt: 3_000 },
        { id: 'lead-1', label: '回环', createdAt: 500 },
      ]) } },
      'sub-ext': { values: { subagentCatalog: subagentCatalogOf([{ id: 'sub-ext-child', label: '不应展开', createdAt: 4_000 }]) } },
    }
    const byId = {
      'sub-one': { running: true, title: '设计千禧年宣传片前期', projectionValues: { subagentTiming: { active: { since: 8_500_000 } } } },
      'sub-nested': { running: false },
      'sub-ext': { running: true },
    }
    // When collecting subagent rows for the conversation
    const rows = collectSubagentRows(projections, byId, 'lead-1')
    // Then only reachable non-external descendants appear once in pre-order with fallback labels and active turn start
    expect(rows.map(row => row.id)).toEqual(['sub-one', 'sub-nested', 'sub-ext'])
    expect(rows[0]).toMatchObject({ label: '设计千禧年宣传片前期', running: true, activeSince: 8_500_000 })
    expect(rows[0]?.parentId).toBeUndefined()
    expect(rows[1]).toMatchObject({ parentId: 'sub-one', label: '子任务', running: false })
    expect(rows[2]).toMatchObject({ mode: 'external', running: false })
  })

  it('operator watching a session whose catalog projection is cold receives it after one deduplicated refresh per missing session', async () => {
    // Given a session list whose root catalog is not loaded yet and a refresh bridge that resolves the root and rejects for a child
    const byId: Record<string, { running?: boolean; projectionValues?: { subagentTiming: { active: { since: number } } } }> = {
      'sub-1': { running: true, projectionValues: { subagentTiming: { active: { since: now - 83 * 60_000 } } } },
    }
    const list = sessionListOf({}, byId)
    const refreshed: string[] = []
    const refresh = (id: string): Promise<void> => {
      refreshed.push(id)
      if (id === 'lead-1') {
        return Promise.resolve().then(() => {
          list.set('lead-1', { subagentCatalog: subagentCatalogOf([{ id: 'sub-1', label: '设计千禧年宣传片前期', mode: 'one-shot' }]) })
        })
      }
      return Promise.reject(new Error('child catalog unavailable'))
    }
    const seen: SquadTeamSnapshot[] = []
    // When following the session and letting explicit reads settle
    const stop = catalogTeamSource(list, refresh).watch('lead-1', snapshot => { seen.push(snapshot) })
    await settle()
    // Then the root and its missing direct child are each requested exactly once and the failed child read is swallowed
    expect(refreshed).toEqual(['lead-1', 'sub-1'])
    expect(seen[0]?.state).toBe('pending')
    expect(seen.at(-1)).toMatchObject({
      state: 'ready',
      subagents: [{ id: 'sub-1', label: '设计千禧年宣传片前期', running: true, activeSince: now - 83 * 60_000 }],
    })
    // When the same catalog values are published again or after unsubscribe
    const count = seen.length
    list.set('lead-1', { subagentCatalog: subagentCatalogOf([{ id: 'sub-1', label: '设计千禧年宣传片前期', mode: 'one-shot' }]) })
    stop()
    list.set('lead-1', { subagentCatalog: subagentCatalogOf([{ id: 'sub-2', label: '后来者', mode: 'one-shot' }]) })
    // Then identical values do not emit and post-unsubscribe updates trigger neither callbacks nor refreshes
    expect(seen).toHaveLength(count)
    expect(refreshed).toEqual(['lead-1', 'sub-1'])
  })

  it('operator watching an already loaded root catalog refreshes only missing non-external direct child projections', () => {
    // Given a loaded root catalog with one local child lacking a projection and one external child lacking a catalog
    const list = sessionListOf({
      'lead-1': {
        subagentCatalog: subagentCatalogOf([
          { id: 'sub-local', label: '本地子代理', createdAt: 10 },
          { id: 'sub-ext', label: '外部子代理', mode: 'external', createdAt: 20 },
        ]),
      },
    })
    const refreshed: string[] = []
    // When following the session
    const stop = catalogTeamSource(list, (id: string) => { refreshed.push(id); return Promise.resolve() }).watch('lead-1', () => {})
    // Then neither the loaded root nor the external child is re-requested
    expect(refreshed).toEqual(['sub-local'])
    stop()
  })

  it('operator watching a loaded child catalog refreshes projections that still lack context pressure once', () => {
    // Given a direct child whose catalog is loaded but whose contextPressure projection was never fetched
    const list = sessionListOf({
      'lead-1': { subagentCatalog: subagentCatalogOf([{ id: 'sub-live', label: '运行中的子代理' }]) },
      'sub-live': { subagentCatalog: [], modelSelection: { next: { provider: 'deepseek', model: 'deepseek-v4' } } },
    })
    const refreshed: string[] = []
    // When following the conversation
    const stop = catalogTeamSource(list, (id: string) => { refreshed.push(id); return Promise.resolve() }).watch('lead-1', () => {})
    // Then only that child is asked once for its full projections
    expect(refreshed).toEqual(['sub-live'])
    stop()
  })

  it('operator watching a child with complete projections requests nothing', () => {
    // Given a direct child that already carries modelSelection and contextPressure
    const list = sessionListOf({
      'lead-1': { subagentCatalog: subagentCatalogOf([{ id: 'sub-live', label: '运行中的子代理' }]) },
      'sub-live': {
        subagentCatalog: [],
        modelSelection: { next: { provider: 'deepseek', model: 'deepseek-v4' } },
        contextPressure: { pressureTokens: 1_000, contextWindow: 8_000 },
      },
    })
    const refreshed: string[] = []
    // When following the conversation
    const stop = catalogTeamSource(list, (id: string) => { refreshed.push(id); return Promise.resolve() }).watch('lead-1', () => {})
    // Then no projection read is requested
    expect(refreshed).toEqual([])
    stop()
  })

  it('operator watching nested subagents refreshes their missing projections within the same bound', () => {
    // Given a loaded root catalog whose child carries a grandchild catalog without projections
    const list = sessionListOf({
      'lead-1': { subagentCatalog: subagentCatalogOf([{ id: 'sub-child', label: '子代理' }]) },
      'sub-child': { subagentCatalog: subagentCatalogOf([{ id: 'sub-grand', label: '孙代理' }]) },
    })
    const refreshed: string[] = []
    // When following the conversation
    const stop = catalogTeamSource(list, (id: string) => { refreshed.push(id); return Promise.resolve() }).watch('lead-1', () => {})
    // Then both the child and its grandchild get one projection read
    expect(refreshed).toEqual(['sub-child', 'sub-grand'])
    stop()
  })

  it('operator reading route and context facts sees malformed projections left absent instead of invented', () => {
    // Given absent, empty and malformed route and context payloads
    // When reading the driver and context facts
    expect(readSubagentDriver(undefined)).toBeUndefined()
    expect(readSubagentDriver({ next: { provider: '', model: '' }, lastUsed: null })).toBeUndefined()
    expect(readSubagentDriver({ next: null, lastUsed: { provider: 'deepseek', model: 'deepseek-v4', reasoningEffort: 'max' } }))
      .toEqual({ provider: 'deepseek', model: 'deepseek-v4', reasoningEffort: 'max' })
    expect(readSubagentDriver({ next: { provider: 'deepseek', model: 'deepseek-v4', reasoningEffort: '' }, lastUsed: null }))
      .toEqual({ provider: 'deepseek', model: 'deepseek-v4' })
    expect(readSubagentContext(undefined)).toBeUndefined()
    expect(readSubagentContext({ projectedTokens: -1, pressureTokens: 'x', contextWindow: 0 })).toBeUndefined()
    expect(readSubagentContext({ pressureTokens: 900, contextWindow: 0 })).toEqual({ usedTokens: 900 })
    expect(readSubagentContext({ pressureTokens: 900, projectedTokens: 1_200, contextWindow: 8_000 }))
      .toEqual({ usedTokens: 1_200, contextWindow: 8_000 })
    // Then only well-formed values survive and a zero capacity is treated as absent
  })

  it('operator reading subagent rows joins the recorded model, effort and context occupancy', () => {
    // Given a lead with one child whose projection values carry route and context pressure
    const projections = {
      'lead-1': { values: { subagentCatalog: subagentCatalogOf([{ id: 'sub-1', label: '调研', mode: 'continuable' }]) } },
      'sub-1': { values: {
        modelSelection: { lastUsed: { provider: 'deepseek', model: 'deepseek-v4', reasoningEffort: 'high' }, next: null },
        contextPressure: { pressureTokens: 50_000, projectedTokens: 54_000, contextWindow: 128_000 },
      } },
    }
    // When collecting the conversation's subagent rows
    const rows = collectSubagentRows(projections, {}, 'lead-1')
    // Then the row carries the driver and bounded context use
    expect(rows[0]?.driver).toEqual({ provider: 'deepseek', model: 'deepseek-v4', reasoningEffort: 'high' })
    expect(rows[0]?.context).toEqual({ usedTokens: 54_000, contextWindow: 128_000 })
  })
})

describe('live team right-sidebar subagent display', () => {
  it('operator in a normal conversation with a running subagent sees pet portraits or bot fallback and opens in-panel live process without navigating away', async () => {
    // Given a normal conversation with one running one-shot subagent and an opener spy
    const transport = fakeTransport({ state: async () => stateOf([teamOf()], []) })
    const list = sessionListOf(
      { 'lead-1': { subagentCatalog: subagentCatalogOf([{ id: 'sub-1', label: '设计千禧年宣传片前期', mode: 'one-shot', createdAt: now - 2 * 60 * 60_000 }]) } },
      { 'sub-1': { running: true, projectionValues: { subagentTiming: { active: { since: now - 83 * 60_000 } } } } },
    )
    const source = catalogTeamSource(list)
    const faces = createSessionFaces()
    faces.offerTeamSource(source)
    const opened: string[] = []
    faces.offerOpener((sessionId: string) => { opened.push(sessionId) })
    const view = mount(<TeamLiveTab sessionId="lead-1" transport={transport} faces={faces} now={now} petCatalog={[]} />)
    await settle()
    const root = must(view.container, '[data-dsh-part="team-live"]')
    expect(root.textContent).toContain(t('teamLive.subagent.title'))
    expect(root.textContent).toContain('设计千禧年宣传片前期')
    expect(root.textContent).toContain(t('teamLive.subagent.mode.oneShot'))
    expect(root.textContent).toContain(t('teamLive.elapsed.hours', { hours: '1', minutes: '23' }))
    expect(root.textContent).not.toContain('Lead')
    expect(root.textContent).not.toContain(t('teamLive.noRunTitle'))
    // When the overview renders without a pet catalog
    const row = must(view.container, 'button[data-dsh-part="team-live-member"]')
    // Then the non-pet avatar renders a glyph icon rather than the label's first character
    const avatar = must(row, '[class*="avatar"]')
    expect(avatar.querySelectorAll('svg')).toHaveLength(1)
    expect(avatar.textContent).toBe('')
    // When the operator clicks the subagent card
    click(row)
    await settle()
    const detail = must(view.container, '[data-dsh-part="team-live-detail"]')
    // Then detail opens in place, offers explicit full-session navigation and returns cleanly
    expect(opened).toEqual([])
    expect(detail.textContent).toContain('设计千禧年宣传片前期')
    expect(detail.textContent).toContain(t('teamLive.subagent.detail.unavailable'))
    const fullButton = Array.from(detail.querySelectorAll('button')).find(button => button.textContent?.includes(t('teamLive.detail.openSession')))
    if (fullButton === undefined) throw new Error('expected full session button in subagent detail')
    click(fullButton)
    expect(opened).toEqual(['sub-1'])
    const back = Array.from(detail.querySelectorAll('button')).find(button => button.textContent?.includes(t('teamLive.subagent.detailBack')))
    if (back === undefined) throw new Error('expected back button in subagent detail')
    click(back)
    await settle()
    expect(view.container.querySelectorAll('[data-dsh-part="team-live-detail"]')).toHaveLength(0)
    expect(view.container.querySelectorAll('button[data-dsh-part="team-live-member"]')).toHaveLength(1)
  })

  it('operator reads subagent overview and detail notes from title help triggers instead of footers', async () => {
    // Given a normal conversation with one subagent and no DSH squad run
    const transport = fakeTransport({ state: async () => stateOf([teamOf()], []) })
    const list = sessionListOf(
      { 'lead-1': { subagentCatalog: subagentCatalogOf([{ id: 'sub-1', label: 'Sub Researcher', mode: 'one-shot', createdAt: now - 2 * 60 * 60_000 }]) } },
      { 'sub-1': { running: true, projectionValues: { subagentTiming: { active: { since: now - 83 * 60_000 } } } } },
    )
    const faces = createSessionFaces()
    faces.offerTeamSource(catalogTeamSource(list))
    const view = mount(<TeamLiveTab sessionId="lead-1" transport={transport} faces={faces} now={now} petCatalog={[]} />)
    await settle()
    // When the subagent overview renders, Then its footer note is absent from standing copy
    const root = must(view.container, '[data-dsh-part="team-live"]')
    expect(root.textContent).not.toContain(t('teamLive.subagent.footer'))
    expect(root.querySelector('footer')).toBeNull()
    // When the operator opens the subagent overview title help, Then the footer note appears in the tooltip
    const overviewHelp = helpButtonFor(root, '? ' + t('teamLive.subagent.title'))
    click(overviewHelp)
    expect(activeTooltip().textContent).toBe(t('teamLive.subagent.footer'))
    expect(root.textContent).not.toContain(t('teamLive.subagent.footer'))
    click(overviewHelp)
    expect(document.body.querySelector('[role="tooltip"]')).toBeNull()
    // When the operator opens the subagent detail, Then detailNote lives behind its title help trigger
    click(must(view.container, 'button[data-dsh-part="team-live-member"]'))
    await settle()
    const detail = must(view.container, '[data-dsh-part="team-live-detail"]')
    expect(detail.textContent).not.toContain(t('teamLive.subagent.detailNote'))
    expect(detail.querySelector('footer')).toBeNull()
    click(helpButtonFor(detail, '? Sub Researcher'))
    expect(activeTooltip().textContent).toBe(t('teamLive.subagent.detailNote'))
    expect(detail.textContent).not.toContain(t('teamLive.subagent.detailNote'))
  })

  it('operator viewing a running subagent sees assigned pet portraits and stage notes with streaming text instead of per-tool rows', async () => {
    // Given a running continuable subagent with durable tool history, a session retainer and a pet catalog
    const transport = fakeTransport({ state: async () => stateOf([teamOf()], []) })
    const list = sessionListOf(
      { 'lead-1': { subagentCatalog: subagentCatalogOf([{ id: 'sub-live', label: '开', mode: 'continuable', createdAt: now - 10_000 }]) } },
      { 'sub-live': { running: true } },
    )
    const faces = createSessionFaces()
    faces.offerTeamSource(catalogTeamSource(list))
    const durable = (seq: number, type: string, data: unknown) => ({ type: 'event' as const, event: { type, seq, time: now - 10_000 + seq, data } })
    const transient = (seq: number, text: string) => ({ type: 'transient' as const, event: { type: 'assistant/live-chunk', seq, time: now, data: { attemptId: 'att-1', turn: 1, step: 1, chunk: { type: 'text-delta', index: 0, text } } } })
    type Entry = ReturnType<typeof durable> | ReturnType<typeof transient>
    let entries: Entry[] = [
      durable(1, 'user/message', { content: [{ type: 'text', text: '帮我核对第一季度市场数据' }], source: { kind: 'user' } }),
      durable(2, 'tool/call', { turn: 1, step: 1, callId: 'call-1', name: 'web_search', arguments: '{"query":"Q1 市场数据"}' }),
      durable(3, 'tool/result', { turn: 1, step: 1, message: { role: 'tool', content: [{ type: 'text', text: '已找到 3 份财报' }], toolCallId: 'call-1' } }),
      durable(4, 'tool/call', { turn: 1, step: 1, callId: 'prog-1', name: 'progress_update', arguments: '{"message":"已拿到三份财报，开始核对口径"}' }),
    ]
    let sessionRunning = true
    const eventListeners = new Set<() => void>()
    const sessionListeners = new Set<() => void>()
    let releases = 0
    const targets: unknown[] = []
    const windowFace = {
      getSnapshot: () => ({ entries, hasMore: false, revision: entries.length, change: { kind: 'replace' as const, entries } }),
      subscribe: (listener: () => void) => { eventListeners.add(listener); return () => { eventListeners.delete(listener) } },
    }
    const sessionFace = {
      getSnapshot: () => ({ sessionId: 'sub-live', running: sessionRunning, openState: 'open', hasMore: false, loadingOlder: false, openError: null }),
      subscribe: (listener: () => void) => { sessionListeners.add(listener); return () => { sessionListeners.delete(listener) } },
      loadOlder: async () => {},
    }
    const retainer: SubagentSessionRetainer = {
      retain: (target) => {
        targets.push(target)
        return {
          sessionId: 'sub-live',
          binding: { sessionId: 'sub-live', session: sessionFace, eventSource: windowFace, ctx: {} },
          ready: Promise.resolve({}),
          release: () => { releases += 1 },
        } as never
      },
    }
    faces.offerSubagentSessions(retainer)
    const view = mount(<TeamLiveTab sessionId="lead-1" transport={transport} faces={faces} now={now} petCatalog={[{ id: 'miao', name: 'Miao', renderer: 'frames2d', image: { kind: 'frame', url: '/pet/miao.png' } }]} />)
    // When the operator opens the subagent card after portraits load
    await settle()
    expect(view.container.querySelectorAll('[data-pet-id="miao"]')).toHaveLength(1)
    click(must(view.container, 'button[data-dsh-part="team-live-member"]'))
    await settle()
    // Then detail retains the exact child address and renders task text and stage progress without tool rows
    expect(targets).toEqual([{ parentSessionId: 'lead-1', childSessionId: 'sub-live', mode: 'continuable' }])
    const detail = must(view.container, '[data-dsh-part="team-live-detail"]')
    const timeline = () => must(detail, '[data-dsh-part="team-live-timeline"]')
    expect(timeline().textContent).toContain('帮我核对第一季度市场数据')
    expect(timeline().textContent).toContain('已拿到三份财报，开始核对口径')
    expect(timeline().textContent).not.toContain('web_search')
    expect(timeline().textContent).not.toContain('已找到 3 份财报')
    // When live assistant chunks stream in
    act(() => {
      entries = [...entries, transient(5, '正在对比'), transient(6, '三份财报的营收口径')]
      for (const listener of [...eventListeners]) listener()
    })
    // Then the joined streaming reply appears immediately as the active item
    expect(timeline().textContent).toContain('正在对比三份财报的营收口径')
    expect(must(timeline(), '[data-tone="active"]').textContent).toContain(t('teamLive.subagent.event.replying'))
    // When a new tool call starts
    act(() => {
      entries = [...entries, durable(7, 'tool/call', { turn: 1, step: 2, callId: 'call-2', name: 'code_run', arguments: '{"command":"python check.py"}' })]
      for (const listener of [...eventListeners, ...sessionListeners]) listener()
    })
    // Then the current-action headline names the tool while the stage list stays free of tool arguments
    expect(detail.textContent).toContain(t('teamLive.action.toolRunning', { title: 'code_run' }))
    expect(timeline().textContent).not.toContain('python check.py')
    // When the operator returns to the list
    const back = Array.from(detail.querySelectorAll('button')).find(button => button.textContent?.includes(t('teamLive.subagent.detailBack')))
    if (back === undefined) throw new Error('expected back button in subagent detail')
    click(back)
    await settle()
    // Then the session reference and both subscriptions are released
    expect(releases).toBe(1)
    expect(eventListeners.size).toBe(0)
    expect(sessionListeners.size).toBe(0)
    expect(view.container.querySelectorAll('[data-dsh-part="team-live-detail"]')).toHaveLength(0)
  })

  it('operator sees idle subagents without folding, external subagents without a button, and live transitions into the active group', async () => {
    // Given a conversation with one idle local subagent and one external subagent
    const transport = fakeTransport({ state: async () => stateOf([teamOf()], []) })
    const initial = subagentCatalogOf([
      { id: 'sub-idle', label: '已完成的子代理', mode: 'continuable', createdAt: 1_000 },
      { id: 'sub-ext', label: '外部子代理', mode: 'external', createdAt: 2_000 },
    ])
    const byId: Record<string, { running?: boolean }> = { 'sub-idle': { running: false }, 'sub-ext': { running: true } }
    const list = sessionListOf({ 'lead-1': { subagentCatalog: initial } }, byId)
    const faces = createSessionFaces()
    faces.offerTeamSource(catalogTeamSource(list))
    faces.offerOpener(() => {})
    const view = mount(<TeamLiveTab sessionId="lead-1" transport={transport} faces={faces} now={now} petCatalog={[]} />)
    await settle()
    const root = must(view.container, '[data-dsh-part="team-live"]')
    // Then idle subagents are visible immediately and the external row renders without a button despite a stale running summary
    expect(root.textContent).toContain('已完成的子代理')
    expect(root.textContent).toContain('外部子代理')
    const rowsBefore = root.querySelectorAll('[data-dsh-part="team-live-member"]')
    expect(rowsBefore).toHaveLength(2)
    expect(rowsBefore[1]?.tagName).toBe('DIV')
    expect(root.querySelectorAll('button[data-dsh-part="team-live-member"]')).toHaveLength(1)
    // When the local subagent starts running
    act(() => {
      byId['sub-idle'] = { running: true }
      list.set('lead-1', { subagentCatalog: initial })
    })
    await settle()
    // Then it moves into the active group and the header reports running
    const runningRows = root.querySelectorAll('button[data-dsh-part="team-live-member"][data-state="running"]')
    expect(runningRows).toHaveLength(1)
    expect(runningRows[0]?.textContent).toContain('已完成的子代理')
    expect(root.textContent).toContain(t('teamLive.happening'))
    expect(must(root, '[data-tone="running"]').textContent).toBe(t('teamLive.status.running'))
  })

  it('operator sees each subagent driven by its model, reasoning level and context occupancy, updated live', async () => {
    // Given a running continuable subagent on a labelled model with context pressure
    const transport = fakeTransport({ state: async () => ({
      ...stateOf([teamOf()], []),
      models: [{ provider: 'deepseek', model: 'deepseek-v4', label: 'DeepSeek V4', efforts: ['high', 'max'] }],
    }) })
    const list = sessionListOf(
      {
        'lead-1': { subagentCatalog: subagentCatalogOf([{ id: 'sub-1', label: '调研子代理', mode: 'continuable', createdAt: now - 30_000 }]) },
        'sub-1': {
          modelSelection: { next: { provider: 'deepseek', model: 'deepseek-v4', reasoningEffort: 'high' } },
          contextPressure: { pressureTokens: 50_000, projectedTokens: 54_000, contextWindow: 128_000 },
        },
      },
      { 'sub-1': { running: true, projectionValues: { subagentTiming: { active: { since: now - 60_000 } } } } },
    )
    const faces = createSessionFaces()
    faces.offerTeamSource(catalogTeamSource(list))
    faces.offerOpener(() => {})
    const view = mount(<TeamLiveTab sessionId="lead-1" transport={transport} faces={faces} now={now} petCatalog={[]} />)
    await settle()
    const root = must(view.container, '[data-dsh-part="team-live"]')
    const row = must(root, 'button[data-dsh-part="team-live-member"]')
    // Then the card names the model, reasoning level and context reading alongside elapsed time
    expect(row.textContent).toContain('DeepSeek V4')
    expect(row.textContent).toContain(t('teamLive.subagent.effort', { level: 'high' }))
    expect(row.textContent).toContain('42%')
    expect(row.textContent).toContain('~54K / 128K')
    expect(row.textContent).toContain(t('teamLive.subagent.mode.continuable'))
    expect(row.textContent).toContain(t('teamLive.elapsed.minutes', { count: '1' }))
    // When the subagent switches effort and its context grows
    act(() => {
      list.set('sub-1', {
        modelSelection: { next: { provider: 'deepseek', model: 'deepseek-v4', reasoningEffort: 'max' } },
        contextPressure: { pressureTokens: 100_000, contextWindow: 128_000 },
      })
    })
    await settle()
    // Then the card reflects the new reasoning level and occupancy without reopening
    expect(root.textContent).toContain(t('teamLive.subagent.effort', { level: 'max' }))
    expect(root.textContent).toContain('78%')
    expect(root.textContent).toContain('~100K / 128K')
    // And opening the detail keeps the same facts visible
    click(row)
    await settle()
    const detail = must(view.container, '[data-dsh-part="team-live-detail"]')
    expect(detail.textContent).toContain('DeepSeek V4')
    expect(detail.textContent).toContain(t('teamLive.subagent.effort', { level: 'max' }))
    expect(detail.textContent).toContain('78%')
  })

  it('operator sees placeholder facts for a local subagent without projections and no facts for an external leaf', async () => {
    // Given a local child with no projections yet and an external leaf
    const transport = fakeTransport({ state: async () => stateOf([teamOf()], []) })
    const list = sessionListOf(
      { 'lead-1': { subagentCatalog: subagentCatalogOf([
        { id: 'sub-new', label: '刚启动的子代理', mode: 'continuable', createdAt: now - 1_000 },
        { id: 'sub-ext', label: '外部子代理', mode: 'external', createdAt: now - 2_000 },
      ]) } },
      { 'sub-new': { running: true }, 'sub-ext': { running: true } },
    )
    const faces = createSessionFaces()
    faces.offerTeamSource(catalogTeamSource(list))
    faces.offerOpener(() => {})
    // When the live tab renders both rows
    const view = mount(<TeamLiveTab sessionId="lead-1" transport={transport} faces={faces} now={now} petCatalog={[]} />)
    await settle()
    const rows = view.container.querySelectorAll('[data-dsh-part="team-live-member"]')
    // Then the local row states what is missing instead of inventing a route or occupancy
    expect(rows[0]?.textContent).toContain(t('teamLive.subagent.modelUnknown'))
    expect(rows[0]?.textContent).toContain(t('teamLive.subagent.context'))
    expect(rows[0]?.textContent).toContain('--')
    expect(rows[0]?.getAttribute('aria-label')).toContain(t('teamLive.subagent.context') + ' --')
    // And the external leaf adds no unbacked runtime facts
    expect(rows[1]?.textContent).not.toContain(t('teamLive.subagent.modelUnknown'))
    expect(rows[1]?.textContent).not.toContain(t('teamLive.subagent.context'))
  })

  it('operator on a squad run sees only subagents not already represented by squad members', async () => {
    // Given a squad run whose squad member is a direct catalog child and who also has an extra nested subagent
    const transport = fakeTransport({ state: async () => stateOf([teamOf()], [squadRunOf({ sessionId: 'lead-1', createdAt: 1_000, goal: '整队目标' })]) })
    const rows = [
      { id: 'child-review', label: 'Reviewer', mode: 'continuable' as const, createdAt: 2_000, running: true },
    ]
    const subagents = [
      subagentRow('child-review', 'Reviewer', { mode: 'continuable', running: true }),
      subagentRow('sub-extra', 'Reviewer 的子代理', { parentId: 'child-review', running: true, activeSince: now - 5 * 60_000 }),
    ]
    const source = fakeTeamSource({ state: 'ready', leadSessionId: 'lead-1', leadRunning: true, rows, subagents })
    const faces = createSessionFaces()
    faces.offerTeamSource(source)
    faces.offerOpener(() => {})
    const view = mount(<TeamLiveTab sessionId="lead-1" transport={transport} faces={faces} now={now} petCatalog={[]} />)
    // When the live tab renders the squad overview
    await settle()
    const root = must(view.container, '[data-dsh-part="team-live"]')
    // Then the Squad overview renders normally and the extra subagent appears once without duplicating Reviewer
    expect(root.textContent).toContain('整队目标')
    expect(root.textContent).toContain('Reviewer 的子代理')
    const memberRows = root.querySelectorAll('[data-dsh-part="team-live-member"]')
    expect(memberRows).toHaveLength(3)
    expect(memberRows[2]?.textContent).toContain('Reviewer 的子代理')
  })

  it('operator switching conversations drops the previous subscription, ignores late deliveries and keeps one watch across run changes', async () => {
    // Given a manual team source with per-session listeners and two conversations
    vi.useFakeTimers()
    const bySession: Record<string, Array<(snapshot: SquadTeamSnapshot) => void>> = { 'session-a': [], 'session-b': [] }
    const watches: string[] = []
    let liveCount = 0
    const manual = {
      kind: 'catalog' as const,
      get liveCount() { return liveCount },
      watch(sessionId: string, onChange: (snapshot: SquadTeamSnapshot) => void): () => void {
        watches.push(sessionId)
        liveCount += 1
        const list = bySession[sessionId] ?? (bySession[sessionId] = [])
        list.push(onChange)
        if (sessionId === 'session-a') onChange(readySnapshot('session-a', [subagentRow('a-sub', '会话 A 的子代理', { running: true })]))
        return () => {
          liveCount -= 1
          bySession[sessionId] = (bySession[sessionId] ?? []).filter(entry => entry !== onChange)
        }
      },
    }
    const transport = fakeTransport({ state: async () => stateOf([teamOf()], []) })
    const faces = createSessionFaces()
    faces.offerTeamSource(manual)
    const view = mount(<TeamLiveTab sessionId="session-a" transport={transport} faces={faces} now={now} petCatalog={[]} />)
    await settle()
    expect(view.container.textContent).toContain('会话 A 的子代理')
    // When the operator switches to conversation B
    act(() => { view.root.render(<TeamLiveTab sessionId="session-b" transport={transport} faces={faces} now={now} petCatalog={[]} />) })
    await settle()
    // Then A is unsubscribed and B starts from its own truthful state
    expect(liveCount).toBe(1)
    expect(watches).toEqual(['session-a', 'session-b'])
    expect(view.container.textContent).toContain(t('teamLive.noRunTitle'))
    // And a late delivery through A's stale callback is ignored
    act(() => { (bySession['session-a'] as Array<(s: SquadTeamSnapshot) => void>).forEach(cb => cb(readySnapshot('session-a', [subagentRow('late', '迟到的子代理')])) ) })
    expect(view.container.textContent).not.toContain('迟到的子代理')
  })

  it('operator watching a Lead whose newest squad run changes keeps the same team subscription alive', async () => {
    // Given a Lead session with one squad run and a live catalog subscription
    vi.useFakeTimers()
    const source = fakeTeamSource({ state: 'pending' })
    let state = stateOf([teamOf()], [squadRunOf({ id: 'run-1', sessionId: 'lead-1', createdAt: 1_000 })])
    const transport = fakeTransport({ state: async () => state })
    const faces = createSessionFaces()
    faces.offerTeamSource(source)
    const view = mount(<TeamLiveTab sessionId="lead-1" transport={transport} faces={faces} now={now} petCatalog={[]} />)
    await settle()
    expect(source.watches).toEqual(['lead-1'])
    // When a newer squad run replaces the previous one on the next poll
    state = stateOf([teamOf()], [squadRunOf({ id: 'run-1', sessionId: 'lead-1', createdAt: 1_000 }), squadRunOf({ id: 'run-2', sessionId: 'lead-1', createdAt: 2_000 })])
    await act(async () => { await vi.advanceTimersByTimeAsync(TEAM_LIVE_POLL_MS) })
    await settle()
    // Then the panel follows the same session subscription without re-subscribing
    expect(source.watches).toEqual(['lead-1'])
    expect(source.watchers).toBe(1)
    expect(view.container.querySelectorAll('[data-dsh-part="team-live-overview"]')).toHaveLength(1)
  })

  it('operator viewing a session whose squad ledger read fails still sees subagent cards, runtime facts and detail', async () => {
    // Given a locked squad ledger state route and a session catalog with one running and one idle subagent
    const transport = fakeTransport({
      state: async () => { throw new AgentsApiError('ledger-unavailable', t('error.ledgerUnavailable'), 503) },
    })
    const list = sessionListOf(
      {
        'lead-1': { subagentCatalog: subagentCatalogOf([
          { id: 'sub-a', label: '调查子代理甲', mode: 'continuable', createdAt: now - 30_000 },
          { id: 'sub-b', label: '审查子代理乙', mode: 'one-shot', createdAt: now - 20_000 },
        ]) },
        'sub-a': {
          modelSelection: { next: { provider: 'deepseek', model: 'deepseek-v4', reasoningEffort: 'high' } },
          contextPressure: { pressureTokens: 50_000, projectedTokens: 54_000, contextWindow: 128_000 },
        },
      },
      {
        'sub-a': { running: true, projectionValues: { subagentTiming: { active: { since: now - 60_000 } } } },
        'sub-b': { running: false },
      },
    )
    const faces = createSessionFaces()
    faces.offerTeamSource(catalogTeamSource(list))
    faces.offerOpener(() => {})
    const view = mount(<TeamLiveTab sessionId="lead-1" transport={transport} faces={faces} now={now} petCatalog={[]} />)
    // When the failed state read settles
    await settle()
    // Then the subagent overview renders with a non-blocking ledger notice instead of the blocking error panel
    const root = must(view.container, '[data-dsh-part="team-live"]')
    must(root, '[data-dsh-part="team-live-overview"]')
    expect(root.textContent).toContain('调查子代理甲')
    expect(root.textContent).toContain('审查子代理乙')
    expect(root.textContent).toContain('deepseek-v4')
    expect(root.textContent).toContain('42%')
    expect(root.textContent).toContain(t('teamLive.loadError', { message: t('error.ledgerUnavailable') }))
    expect(root.textContent).not.toContain(t('error.title'))
    // When the operator opens the running subagent card
    click(must(view.container, 'button[data-dsh-part="team-live-member"]'))
    await settle()
    // Then the in-panel detail opens with its live notice
    const detail = must(view.container, '[data-dsh-part="team-live-detail"]')
    expect(detail.textContent).toContain('调查子代理甲')
    expect(detail.textContent).toContain(t('teamLive.loadError', { message: t('error.ledgerUnavailable') }))
    // When the operator returns to the list
    const back = Array.from(detail.querySelectorAll('button')).find(button => button.textContent?.includes(t('teamLive.subagent.detailBack')))
    if (back === undefined) throw new Error('expected back button in subagent detail')
    click(back)
    await settle()
    // Then both subagent cards are listed again
    expect(view.container.querySelectorAll('button[data-dsh-part="team-live-member"]')).toHaveLength(2)
  })

  it('operator watching subagents while the squad state read is still pending sees them without waiting', async () => {
    // Given a session catalog with one subagent and a squad state request that never settles
    const transport = fakeTransport({ state: () => new Promise<never>(() => {}) })
    const list = sessionListOf(
      { 'lead-1': { subagentCatalog: subagentCatalogOf([{ id: 'sub-1', label: '即时子代理', mode: 'continuable', createdAt: now - 5_000 }]) } },
      { 'sub-1': { running: true } },
    )
    const faces = createSessionFaces()
    faces.offerTeamSource(catalogTeamSource(list))
    const view = mount(<TeamLiveTab sessionId="lead-1" transport={transport} faces={faces} now={now} petCatalog={[]} />)
    // When initial effects settle without the state response
    await settle()
    // Then subagents render directly without the loading placeholder or an error notice
    const root = must(view.container, '[data-dsh-part="team-live"]')
    expect(root.textContent).toContain('即时子代理')
    expect(root.textContent).not.toContain(t('teamLive.loading'))
    expect(root.querySelectorAll('p[role="status"]')).toHaveLength(0)
  })

  it('operator whose squad ledger recovers keeps subagents and drops the non-blocking notice on the next poll', async () => {
    // Given a subagent session whose first squad state read fails and later polls succeed
    vi.useFakeTimers()
    let ledgerReady = false
    const transport = fakeTransport({
      state: async () => {
        if (!ledgerReady) throw new AgentsApiError('ledger-unavailable', t('error.ledgerUnavailable'), 503)
        return stateOf([teamOf()], [])
      },
    })
    const list = sessionListOf(
      { 'lead-1': { subagentCatalog: subagentCatalogOf([{ id: 'sub-1', label: '持续观察子代理', mode: 'continuable', createdAt: now - 5_000 }]) } },
      { 'sub-1': { running: true } },
    )
    const faces = createSessionFaces()
    faces.offerTeamSource(catalogTeamSource(list))
    const view = mount(<TeamLiveTab sessionId="lead-1" transport={transport} faces={faces} now={now} petCatalog={[]} />)
    await settle()
    const root = must(view.container, '[data-dsh-part="team-live"]')
    expect(root.textContent).toContain('持续观察子代理')
    expect(root.textContent).toContain(t('error.ledgerUnavailable'))
    // When the ledger recovers and the next poll runs
    ledgerReady = true
    await act(async () => { await vi.advanceTimersByTimeAsync(TEAM_LIVE_POLL_MS) })
    await settle()
    // Then the subagent list remains and the error notice disappears
    expect(root.textContent).toContain('持续观察子代理')
    expect(root.textContent).not.toContain(t('error.ledgerUnavailable'))
    expect(root.querySelectorAll('p[role="status"]')).toHaveLength(0)
  })

  it('operator without subagents keeps the retryable error panel when the squad ledger is unreadable', async () => {
    // Given a session without subagents and a squad state route that rejects
    let attempts = 0
    const transport = fakeTransport({
      state: async () => {
        attempts += 1
        throw new AgentsApiError('ledger-unavailable', t('error.ledgerUnavailable'), 503)
      },
    })
    const faces = createSessionFaces()
    faces.offerTeamSource(catalogTeamSource(sessionListOf({})))
    const view = mount(<TeamLiveTab sessionId="lead-1" transport={transport} faces={faces} now={now} petCatalog={[]} />)
    // When the failed read settles
    await settle()
    // Then the blocking error panel with a retry action renders
    const root = must(view.container, '[data-dsh-part="team-live"]')
    expect(attempts).toBe(1)
    expect(root.textContent).toContain(t('error.title'))
    expect(root.textContent).toContain(t('error.ledgerUnavailable'))
    // When the operator clicks retry
    const retry = Array.from(root.querySelectorAll('button')).find(button => button.textContent === t('teamLive.retry'))
    if (retry === undefined) throw new Error('expected retry button on team live error panel')
    click(retry)
    await settle()
    // Then a fresh state read runs and still reports the ledger failure
    expect(attempts).toBe(2)
    expect(root.textContent).toContain(t('error.ledgerUnavailable'))
  })
})
