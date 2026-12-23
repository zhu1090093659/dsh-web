import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ConfigForm } from '@deepseek-ai/dsh-client-ui-settings/client'
import type { AgentsSettings } from '../src/client/AgentsSettingsCard.tsx'
import {
  createAutoOpenTeamLiveController,
  isTeamLiveVisibleOnRight,
  resolveAutoOpenEnabled,
  revealTeamLiveOnRight,
} from '../src/client/auto-open-team-live.ts'
import { TEAM_LIVE_KIND } from '../src/client/team-live.tsx'
import { subagentCatalogOf } from './agents-fixtures.ts'

interface FakeTab {
  id: string
  kind: string
}

interface FakePane {
  id: string
  host: 'dock' | 'float'
  tabs: FakeTab[]
  activeTabId?: string
}

interface FakeSidebarOptions {
  sessionId?: string
  expanded?: boolean
}

function fakeSidebar(init: FakeSidebarOptions = {}) {
  const initialSession = init.sessionId === undefined ? 'lead-1' : init.sessionId
  let mountedId: string | undefined = initialSession
  let seq = 0
  const expandedBySession: Record<string, boolean> = { [initialSession]: init.expanded ?? false }
  const activePaneBySession: Record<string, string> = {}
  const panesBySession: Record<string, FakePane[]> = {}
  const adopted = new Set<string>()
  const mountedListeners = new Set<() => void>()
  const openCalls: Array<{ sessionId: string; kind: string }> = []
  const focusCalls: string[] = []

  const panesFor = (sessionId: string): FakePane[] => {
    const existing = panesBySession[sessionId]
    if (existing !== undefined) return existing
    const created: FakePane[] = [{ id: sessionId + '-dock-1', host: 'dock', tabs: [] }]
    panesBySession[sessionId] = created
    activePaneBySession[sessionId] = created[0]!.id
    if (expandedBySession[sessionId] === undefined) expandedBySession[sessionId] = false
    adopted.add(sessionId)
    return created
  }
  if (initialSession !== '') panesFor(initialSession)

  const activePane = (sessionId: string): FakePane | undefined => {
    const panes = panesBySession[sessionId] ?? []
    return panes.find(pane => pane.id === activePaneBySession[sessionId]) ?? panes[0]
  }

  return {
    openCalls,
    focusCalls,
    mounted: {
      getSnapshot: () => mountedId,
      subscribe(listener: () => void): () => void {
        mountedListeners.add(listener)
        return () => { mountedListeners.delete(listener) }
      },
    },
    isExpanded(): boolean {
      return mountedId === undefined ? false : expandedBySession[mountedId] ?? false
    },
    active(): { id: string; kind: string } | undefined {
      if (mountedId === undefined) return undefined
      const pane = activePane(mountedId)
      return pane?.tabs.find(tab => tab.id === pane.activeTabId)
    },
    tabsIn(sessionId: string): readonly FakeTab[] {
      return (panesBySession[sessionId] ?? []).flatMap(pane => pane.tabs)
    },
    focus(tabId: string): void {
      focusCalls.push(tabId)
      if (mountedId === undefined || !adopted.has(mountedId)) throw new Error('sidebarRight: no session surface is mounted')
      for (const pane of panesFor(mountedId)) {
        if (!pane.tabs.some(tab => tab.id === tabId)) continue
        pane.activeTabId = tabId
        activePaneBySession[mountedId] = pane.id
        return
      }
    },
    toggleExpanded(): void {
      if (mountedId === undefined) throw new Error('sidebarRight: no session surface is mounted')
      expandedBySession[mountedId] = !(expandedBySession[mountedId] ?? false)
    },
    openTabIn(sessionId: string, kind: string): void {
      openCalls.push({ sessionId, kind })
      if (!adopted.has(sessionId)) return
      const panes = panesFor(sessionId)
      const active = activePane(sessionId)
      const target = active !== undefined && active.host === 'dock' ? active : panes[0]!
      const held = target.tabs.find(tab => tab.kind === kind)
      if (held !== undefined) {
        target.activeTabId = held.id
      } else {
        const tab = { id: sessionId + '-tab-' + (++seq), kind }
        target.tabs.push(tab)
        target.activeTabId = tab.id
      }
      activePaneBySession[sessionId] = target.id
      expandedBySession[sessionId] = true
    },
    seedTab(sessionId: string, kind: string, options: { paneIndex?: number; makeActive?: boolean; expanded?: boolean } = {}): string {
      const panes = panesFor(sessionId)
      const paneIndex = options.paneIndex ?? 0
      while (panes.length <= paneIndex) panes.push({ id: sessionId + '-dock-' + (panes.length + 1), host: 'dock', tabs: [] })
      const pane = panes[paneIndex]!
      const tab = { id: sessionId + '-tab-' + (++seq), kind }
      pane.tabs.push(tab)
      if (options.makeActive ?? true) pane.activeTabId = tab.id
      if (options.makeActive ?? true) activePaneBySession[sessionId] = pane.id
      if (options.expanded !== undefined) expandedBySession[sessionId] = options.expanded
      return tab.id
    },
    splitPanes(sessionId: string): void {
      panesFor(sessionId)
    },
    setActiveTab(sessionId: string, tabId: string): void {
      for (const pane of panesFor(sessionId)) {
        if (!pane.tabs.some(tab => tab.id === tabId)) continue
        pane.activeTabId = tabId
        activePaneBySession[sessionId] = pane.id
      }
    },
    collapse(sessionId: string): void {
      expandedBySession[sessionId] = false
    },
    switchSession(sessionId: string | undefined, adopt = true): void {
      if (sessionId !== undefined) {
        panesFor(sessionId)
        if (adopt) adopted.add(sessionId)
      }
      mountedId = sessionId
      for (const listener of [...mountedListeners]) listener()
    },
    adoptSession(sessionId: string): void {
      panesFor(sessionId)
      adopted.add(sessionId)
    },
  }
}

function fakeSessions(init: {
  catalogs?: Record<string, ReturnType<typeof subagentCatalogOf> | undefined>
  running?: Record<string, boolean>
  refresh?: (sessionId: string) => Promise<unknown>
} = {}) {
  const projections: Record<string, { values: Record<string, unknown> }> = {}
  for (const [sessionId, entries] of Object.entries(init.catalogs ?? {})) {
    if (entries !== undefined) projections[sessionId] = { values: { subagentCatalog: entries } }
  }
  const byId: Record<string, { running?: boolean }> = {}
  for (const [id, running] of Object.entries(init.running ?? {})) byId[id] = { running }
  const listeners = new Set<() => void>()
  const refreshed: string[] = []
  return {
    refreshed,
    service: {
      list: {
        getSnapshot: () => ({ projectionsBySession: projections, byId }),
        subscribe(listener: () => void): () => void {
          listeners.add(listener)
          return () => { listeners.delete(listener) }
        },
      },
      ...(init.refresh === undefined ? {} : {
        refreshProjections(sessionId: string) {
          refreshed.push(sessionId)
          return init.refresh!(sessionId)
        },
      }),
    },
    setCatalog(sessionId: string, entries: ReturnType<typeof subagentCatalogOf>): void {
      projections[sessionId] = { values: { subagentCatalog: entries } }
    },
    setRunning(id: string, running: boolean): void {
      byId[id] = { ...byId[id], running }
    },
    emit(): void {
      for (const listener of [...listeners]) listener()
    },
    listenerCount(): number {
      return listeners.size
    },
  }
}

function fakeStatusSessions(initial: Record<string, boolean> = {}) {
  const map = new Map<string, { running: boolean }>(Object.entries(initial).map(([id, running]) => [id, { running }]))
  const listeners = new Set<() => void>()
  return {
    uiSession: {
      sessionStatus: {
        getSnapshot: () => map,
        subscribe(listener: () => void): () => void {
          listeners.add(listener)
          return () => { listeners.delete(listener) }
        },
      },
    },
    setRunning(id: string, running: boolean): void {
      map.set(id, { running })
      for (const listener of [...listeners]) listener()
    },
    listenerCount(): number {
      return listeners.size
    },
  }
}

function fakeSettingsForm(init: { status?: 'loading' | 'ready' | 'unavailable'; value?: AgentsSettings; base?: AgentsSettings } = {}) {
  let snapshot = {
    status: init.status ?? 'ready',
    value: init.value,
    base: init.base,
    user: undefined,
    revision: 1,
    writable: true,
  }
  const listeners = new Set<() => void>()
  const form: ConfigForm<AgentsSettings> = {
    getSnapshot: () => snapshot as ReturnType<ConfigForm<AgentsSettings>['getSnapshot']>,
    subscribe(listener: () => void): () => void {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    set: async () => true,
    unset: async () => true,
    mutate: async () => true,
  }
  return {
    form,
    update(next: { status?: 'loading' | 'ready' | 'unavailable'; value?: AgentsSettings; base?: AgentsSettings }): void {
      snapshot = { ...snapshot, ...next }
      for (const listener of [...listeners]) listener()
    },
  }
}

beforeEach(() => {
  vi.useFakeTimers()
})

afterEach(() => {
  vi.useRealTimers()
})

describe('Squad live auto-open on subagent start', () => {
  it('operator reads the default on only after config settles and never during loading', () => {
    // Given forms that are unbound, still loading, ready with defaults, or overridden
    const loading = fakeSettingsForm({ status: 'loading' })
    const defaults = fakeSettingsForm({ value: {} })
    const disabled = fakeSettingsForm({ value: { autoOpenTeamLive: false } })
    const inherited = fakeSettingsForm({ value: {}, base: { autoOpenTeamLive: false } })
    // When the controller asks whether auto-open is enabled
    // Then loading yields no decision while defaults and stored choices apply once ready
    expect(resolveAutoOpenEnabled(undefined)).toBe(true)
    expect(resolveAutoOpenEnabled(loading.form)).toBeUndefined()
    expect(resolveAutoOpenEnabled(defaults.form)).toBe(true)
    expect(resolveAutoOpenEnabled(disabled.form)).toBe(false)
    expect(resolveAutoOpenEnabled(inherited.form)).toBe(false)
  })

  it('operator with the feature enabled sees Squad live open on the right when the first subagent runs from an empty catalog', () => {
    // Given an on-screen conversation with a loaded but empty catalog and a collapsed right sidebar
    const sidebar = fakeSidebar({ sessionId: 'lead-1', expanded: false })
    const sessions = fakeSessions({ catalogs: { 'lead-1': [] } })
    const settings = fakeSettingsForm({ value: {} })
    const controller = createAutoOpenTeamLiveController({ sidebarRight: sidebar, sessions: sessions.service, settingsForm: settings.form })
    const stop = controller.start()
    try {
      // When a subagent enters the catalog running
      sessions.setCatalog('lead-1', subagentCatalogOf([{ id: 'sub-1', label: '调研', mode: 'one-shot' }]))
      sessions.setRunning('sub-1', true)
      sessions.emit()
      vi.runOnlyPendingTimers()
      // Then Squad live is expanded and active on the right for this session
      expect(sidebar.isExpanded()).toBe(true)
      expect(sidebar.active()?.kind).toBe(TEAM_LIVE_KIND)
      expect(sidebar.tabsIn('lead-1').filter(tab => tab.kind === TEAM_LIVE_KIND)).toHaveLength(1)
    } finally {
      stop()
    }
  })

  it('operator watching an already visible Squad live view keeps it untouched as parallel subagents start', () => {
    // Given Squad live already expanded and active on the right
    const sidebar = fakeSidebar({ sessionId: 'lead-1', expanded: true })
    sidebar.seedTab('lead-1', TEAM_LIVE_KIND, { makeActive: true, expanded: true })
    const sessions = fakeSessions({ catalogs: { 'lead-1': [] } })
    const controller = createAutoOpenTeamLiveController({ sidebarRight: sidebar, sessions: sessions.service, settingsForm: fakeSettingsForm({ value: {} }).form })
    const stop = controller.start()
    try {
      // When two subagents start in quick succession before and after the deferred check
      sessions.setCatalog('lead-1', subagentCatalogOf([{ id: 'sub-1' }]))
      sessions.setRunning('sub-1', true)
      sessions.emit()
      vi.runOnlyPendingTimers()
      sessions.setCatalog('lead-1', subagentCatalogOf([{ id: 'sub-1' }, { id: 'sub-2' }]))
      sessions.setRunning('sub-2', true)
      sessions.emit()
      vi.runOnlyPendingTimers()
      // Then the same single page stays active without new open or focus commands
      expect(sidebar.tabsIn('lead-1')).toHaveLength(1)
      expect(sidebar.active()?.kind).toBe(TEAM_LIVE_KIND)
      expect(sidebar.openCalls).toEqual([])
      expect(sidebar.focusCalls).toEqual([])
    } finally {
      stop()
    }
  })

  it('operator with Squad live open in a second pane focuses the existing tab instead of opening a duplicate', () => {
    // Given a split right sidebar where Squad live is active in pane 2 while pane 1 shows another kind
    const sidebar = fakeSidebar({ sessionId: 'lead-1', expanded: true })
    sidebar.seedTab('lead-1', 'browser', { makeActive: true, expanded: true })
    sidebar.splitPanes('lead-1')
    const teamTabId = sidebar.seedTab('lead-1', TEAM_LIVE_KIND, { paneIndex: 1, makeActive: true })
    sidebar.setActiveTab('lead-1', sidebar.tabsIn('lead-1').find(tab => tab.kind === 'browser')!.id)
    const sessions = fakeSessions({ catalogs: { 'lead-1': [] } })
    const controller = createAutoOpenTeamLiveController({ sidebarRight: sidebar, sessions: sessions.service, settingsForm: fakeSettingsForm({ value: {} }).form })
    const stop = controller.start()
    try {
      // When a subagent starts while the other pane holds focus
      sessions.setCatalog('lead-1', subagentCatalogOf([{ id: 'sub-1' }]))
      sessions.setRunning('sub-1', true)
      sessions.emit()
      vi.runOnlyPendingTimers()
      // Then the existing page is the focused tab and no second copy was created
      expect(sidebar.tabsIn('lead-1').filter(tab => tab.kind === TEAM_LIVE_KIND)).toEqual([{ id: teamTabId, kind: TEAM_LIVE_KIND }])
      expect(sidebar.active()?.id).toBe(teamTabId)
      expect(sidebar.openCalls).toEqual([])
    } finally {
      stop()
    }
  })

  it('operator with the switch off never pops Squad live and enabling it mid-run only reacts to later subagents', () => {
    // Given the switch explicitly disabled and a collapsed right sidebar
    const sidebar = fakeSidebar({ sessionId: 'lead-1', expanded: false })
    const sessions = fakeSessions({ catalogs: { 'lead-1': [] } })
    const settings = fakeSettingsForm({ value: { autoOpenTeamLive: false } })
    const controller = createAutoOpenTeamLiveController({ sidebarRight: sidebar, sessions: sessions.service, settingsForm: settings.form })
    const stop = controller.start()
    try {
      // When a subagent runs with the switch off
      sessions.setCatalog('lead-1', subagentCatalogOf([{ id: 'sub-1' }]))
      sessions.setRunning('sub-1', true)
      sessions.emit()
      vi.runOnlyPendingTimers()
      // And the operator enables the switch while that first subagent is still running
      settings.update({ value: { autoOpenTeamLive: true } })
      sessions.emit()
      vi.runOnlyPendingTimers()
      // Then neither the disabled run nor the mid-run toggle opened the sidebar
      expect(sidebar.openCalls).toEqual([])
      expect(sidebar.tabsIn('lead-1').filter(tab => tab.kind === TEAM_LIVE_KIND)).toEqual([])

      // When a further subagent starts after the switch is on
      sessions.setCatalog('lead-1', subagentCatalogOf([{ id: 'sub-1' }, { id: 'sub-2' }]))
      sessions.setRunning('sub-2', true)
      sessions.emit()
      vi.runOnlyPendingTimers()
      // Then Squad live opens for the new subagent
      expect(sidebar.active()?.kind).toBe(TEAM_LIVE_KIND)
      expect(sidebar.isExpanded()).toBe(true)
    } finally {
      stop()
    }
  })

  it('operator turning a subagent off during config loading is not surprised by a delayed default-on popup', () => {
    // Given a config form still loading whose eventual value disables auto-open
    const sidebar = fakeSidebar({ sessionId: 'lead-1', expanded: false })
    const sessions = fakeSessions({ catalogs: { 'lead-1': [] } })
    const settings = fakeSettingsForm({ status: 'loading' })
    const controller = createAutoOpenTeamLiveController({ sidebarRight: sidebar, sessions: sessions.service, settingsForm: settings.form })
    const stop = controller.start()
    try {
      // When a subagent starts and finishes before the stored off value arrives
      sessions.setCatalog('lead-1', subagentCatalogOf([{ id: 'sub-1' }]))
      sessions.setRunning('sub-1', true)
      sessions.emit()
      vi.runOnlyPendingTimers()
      settings.update({ status: 'ready', value: { autoOpenTeamLive: false } })
      // Then the sidebar stays closed
      expect(sidebar.openCalls).toEqual([])
      expect(sidebar.isExpanded()).toBe(false)
    } finally {
      stop()
    }
  })

  it('operator switching to a session with already running subagents does not get an unsolicited popup', () => {
    // Given two conversations where the second already has a running subagent
    const sidebar = fakeSidebar({ sessionId: 'lead-1', expanded: false })
    const sessions = fakeSessions({
      catalogs: { 'lead-1': [], 'lead-2': subagentCatalogOf([{ id: 'sub-old' }]) },
      running: { 'sub-old': true },
    })
    const controller = createAutoOpenTeamLiveController({ sidebarRight: sidebar, sessions: sessions.service, settingsForm: fakeSettingsForm({ value: {} }).form })
    const stop = controller.start()
    try {
      // When the operator switches to the second conversation
      sidebar.switchSession('lead-2')
      sessions.emit()
      vi.runOnlyPendingTimers()
      // Then pre-existing running subagents establish a baseline without opening a page
      expect(sidebar.tabsIn('lead-2').filter(tab => tab.kind === TEAM_LIVE_KIND)).toEqual([])

      // When a new subagent starts in that second conversation
      sessions.setCatalog('lead-2', subagentCatalogOf([{ id: 'sub-old' }, { id: 'sub-new' }]))
      sessions.setRunning('sub-new', true)
      sessions.emit()
      vi.runOnlyPendingTimers()
      // Then only that new run opens Squad live for the second session
      expect(sidebar.active()?.kind).toBe(TEAM_LIVE_KIND)
      expect(sidebar.tabsIn('lead-1').filter(tab => tab.kind === TEAM_LIVE_KIND)).toEqual([])
    } finally {
      stop()
    }
  })

  it('operator collapsing or hiding Squad live is respected until another subagent starts', () => {
    // Given a subagent started and auto-opened Squad live
    const sidebar = fakeSidebar({ sessionId: 'lead-1', expanded: false })
    const sessions = fakeSessions({ catalogs: { 'lead-1': [] } })
    const controller = createAutoOpenTeamLiveController({ sidebarRight: sidebar, sessions: sessions.service, settingsForm: fakeSettingsForm({ value: {} }).form })
    const stop = controller.start()
    try {
      sessions.setCatalog('lead-1', subagentCatalogOf([{ id: 'sub-1' }]))
      sessions.setRunning('sub-1', true)
      sessions.emit()
      vi.runOnlyPendingTimers()
      const otherTabId = sidebar.seedTab('lead-1', 'terminal', { makeActive: false })
      // When the operator switches to another tab and more list updates arrive while sub-1 keeps running
      sidebar.setActiveTab('lead-1', otherTabId)
      sessions.emit()
      vi.runOnlyPendingTimers()
      // Then the operator's selected tab is left alone
      expect(sidebar.active()?.kind).toBe('terminal')

      // When a second subagent starts afterwards
      sessions.setCatalog('lead-1', subagentCatalogOf([{ id: 'sub-1' }, { id: 'sub-2' }]))
      sessions.setRunning('sub-2', true)
      sessions.emit()
      vi.runOnlyPendingTimers()
      // Then Squad live comes forward again
      expect(sidebar.active()?.kind).toBe(TEAM_LIVE_KIND)
      expect(sidebar.tabsIn('lead-1').filter(tab => tab.kind === TEAM_LIVE_KIND)).toHaveLength(1)
    } finally {
      stop()
    }
  })

  it('operator navigating away, returning, or finishing a subagent before deferred open skips the stale request', () => {
    // Given a session with an empty catalog and auto-open enabled
    const sidebar = fakeSidebar({ sessionId: 'lead-1', expanded: false })
    const sessions = fakeSessions({ catalogs: { 'lead-1': [] } })
    const controller = createAutoOpenTeamLiveController({ sidebarRight: sidebar, sessions: sessions.service, settingsForm: fakeSettingsForm({ value: {} }).form })
    const stop = controller.start()
    try {
      // When a subagent starts and finishes in the same turn of the event loop
      sessions.setCatalog('lead-1', subagentCatalogOf([{ id: 'sub-1' }]))
      sessions.setRunning('sub-1', true)
      sessions.emit()
      sessions.setRunning('sub-1', false)
      sessions.emit()
      vi.runOnlyPendingTimers()
      // Then no popup happened for the finished run
      expect(sidebar.openCalls).toEqual([])

      // When a later subagent starts and the operator visits another session and returns before timers run
      sessions.setRunning('sub-2', true)
      sessions.setCatalog('lead-1', subagentCatalogOf([{ id: 'sub-1' }, { id: 'sub-2' }]))
      sessions.emit()
      sidebar.switchSession('lead-2')
      sidebar.switchSession('lead-1')
      vi.runOnlyPendingTimers()
      // Then the stale timer cannot pop an old trigger on return
      expect(sidebar.tabsIn('lead-1').filter(tab => tab.kind === TEAM_LIVE_KIND)).toEqual([])
    } finally {
      stop()
    }
  })

  it('operator cold catalog requests one refresh, ignores late catalog failure and baselines pre-existing runs', async () => {
    // Given a session whose catalog projection is still missing and refresh rejects once then loads on demand
    let rejectRefresh = true
    const sessions = fakeSessions({
      catalogs: {},
      running: { 'sub-old': true },
      refresh: async () => {
        if (rejectRefresh) throw new Error('offline projection read')
        return undefined
      },
    })
    const sidebar = fakeSidebar({ sessionId: 'lead-1', expanded: false })
    const controller = createAutoOpenTeamLiveController({ sidebarRight: sidebar, sessions: sessions.service, settingsForm: fakeSettingsForm({ value: {} }).form })
    const stop = controller.start()
    try {
      await Promise.resolve()
      // When unrelated list notifications arrive and the cold catalog later resolves with an already running child
      sessions.emit()
      sessions.setCatalog('lead-1', subagentCatalogOf([{ id: 'sub-old' }]))
      sessions.emit()
      vi.runOnlyPendingTimers()
      // Then no popup fires for pre-existing work and refresh was only asked once
      expect(sessions.refreshed).toEqual(['lead-1'])
      expect(sidebar.openCalls).toEqual([])
      rejectRefresh = false

      // When a new subagent starts after the catalog is known
      sessions.setCatalog('lead-1', subagentCatalogOf([{ id: 'sub-old' }, { id: 'sub-new' }]))
      sessions.setRunning('sub-new', true)
      sessions.emit()
      vi.runOnlyPendingTimers()
      // Then Squad live opens for the new run
      expect(sidebar.active()?.kind).toBe(TEAM_LIVE_KIND)
    } finally {
      stop()
    }
  })

  it('operator relies on live uiSession status over stale summary rows and releases every subscription on dispose', () => {
    // Given a catalog that gains a child whose list summary still says not running while sessionStatus says running
    const sidebar = fakeSidebar({ sessionId: 'lead-1', expanded: false })
    const sessions = fakeSessions({ catalogs: { 'lead-1': [] }, running: { 'sub-1': false } })
    const statuses = fakeStatusSessions({ 'sub-1': true })
    const controller = createAutoOpenTeamLiveController({
      sidebarRight: sidebar,
      sessions: sessions.service,
      uiSession: statuses.uiSession,
      settingsForm: fakeSettingsForm({ value: {} }).form,
    })
    const stop = controller.start()
    // When only the sessionStatus store reports the child running
    sessions.setCatalog('lead-1', subagentCatalogOf([{ id: 'sub-1' }]))
    statuses.setRunning('sub-1', true)
    vi.runOnlyPendingTimers()
    // Then the status-driven notification opened Squad live
    expect(sidebar.active()?.kind).toBe(TEAM_LIVE_KIND)

    // When the plugin disposes and a further subagent starts
    stop()
    sessions.setCatalog('lead-1', subagentCatalogOf([{ id: 'sub-1' }, { id: 'sub-2' }]))
    statuses.setRunning('sub-2', true)
    vi.runOnlyPendingTimers()
    // Then all subscriptions were removed and nothing reopens
    expect(sessions.listenerCount()).toBe(0)
    expect(statuses.listenerCount()).toBe(0)
    expect(sidebar.openCalls).toHaveLength(1)
  })

  it('operator without an adopted sidebar store gets a safe retry path only when on-screen and visible checks stay honest', () => {
    // Given a sidebar face whose store is not adopted yet for the requested session
    const sidebar = fakeSidebar({ sessionId: 'lead-1', expanded: false })
    // When revealing for a session that is not on screen
    const wrongSession = revealTeamLiveOnRight(sidebar, 'lead-2')
    // Then nothing opens and visibility helpers report not shown
    expect(wrongSession).toBe(false)
    expect(isTeamLiveVisibleOnRight(sidebar)).toBe(false)
    expect(sidebar.openCalls).toEqual([])
  })
})
