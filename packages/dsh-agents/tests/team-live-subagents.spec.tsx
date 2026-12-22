// @vitest-environment jsdom
import { act } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { TeamLiveTab, TEAM_LIVE_POLL_MS } from '../src/client/team-live.tsx'
import { collectSubagentRows, catalogTeamSource } from '../src/client/team-source.ts'
import type { SquadTeamSnapshot, SubagentActivityRow } from '../src/client/team-source.ts'
import { createSessionFaces } from '../src/client/session-faces.ts'
import { t } from '../src/client/locales.ts'
import { click, flush, mount, unmountAll } from './render.tsx'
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
})

describe('live team right-sidebar subagent display', () => {
  it('operator in a normal conversation with a running subagent sees the subagent live instead of the squad empty state and opens its session', async () => {
    // Given a normal conversation without squad runs and a running one-shot subagent active for 1h23m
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
    // When the live tab mounts on that conversation
    const view = mount(<TeamLiveTab sessionId="lead-1" transport={transport} faces={faces} now={now} petCatalog={[]} />)
    await settle()
    const root = must(view.container, '[data-dsh-part="team-live"]')
    // Then the panel shows the real subagent title, mode and elapsed duration without a fabricated Lead row
    expect(root.textContent).toContain(t('teamLive.subagent.title'))
    expect(root.textContent).toContain('设计千禧年宣传片前期')
    expect(root.textContent).toContain(t('teamLive.subagent.mode.oneShot'))
    expect(root.textContent).toContain(t('teamLive.elapsed.hours', { hours: '1', minutes: '23' }))
    expect(root.textContent).not.toContain('Lead')
    expect(root.textContent).not.toContain(t('teamLive.noRunTitle'))
    // When the operator clicks the subagent row
    click(must(view.container, '[data-dsh-part="team-live-member"]'))
    // Then navigation opens the exact subagent session rather than an in-panel synthetic detail
    expect(opened).toEqual(['sub-1'])
    expect(view.container.querySelector('[data-dsh-part="team-live-detail"]')).toBeNull()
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
})
