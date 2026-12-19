import { createElement, type ReactNode } from 'react'
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type { AgentsStateView, HarnessLiveSessionView, RunRecord } from '../protocol.ts'
import type { AgentsTransport } from './host-api.ts'
import { t } from './locales.ts'
import { sessionListFace, type SessionListFace } from './team-source.ts'
import {
  createHarnessActivityFeed,
  harnessPanelItemsOf,
  HarnessActivityContent,
  type HarnessActivityFeed,
  type SessionPanelActivityItem,
} from './HarnessActivityContent.tsx'

export const AGENTS_ACTIVITY_ID = 'dsh-agents'

export type AgentsActivityStatus = 'queued' | 'running' | 'stopping' | 'done' | 'failed' | 'inactive'

export interface AgentsSessionActivity {
  readonly id: string
  readonly status: AgentsActivityStatus
}

interface ObservableActivities {
  getSnapshot(): readonly AgentsSessionActivity[]
  subscribe(listener: () => void): () => void
}

interface SessionActivitiesFace {
  registerSource(source: {
    readonly id: string
    readonly title: () => string
    readonly observe: (sessionId: unknown) => ObservableActivities
  }): () => void
}

interface PanelObservable {
  getSnapshot(): readonly SessionPanelActivityItem[]
  subscribe(listener: () => void): () => void
}

interface SessionPanelActivitiesFace {
  register(source: {
    readonly id: string
    readonly title: () => string
    readonly observe: (sessionId: unknown) => PanelObservable
  }): () => void
}

interface ActivitySlotsFace {
  inject(name: string, register: () => () => void): () => void
  register(options: { name: string; key: string; inject?: () => unknown }, component: unknown): () => void
}

const EMPTY_ACTIVITIES: readonly AgentsSessionActivity[] = []

function sameActivities(
  left: readonly AgentsSessionActivity[],
  right: readonly AgentsSessionActivity[],
): boolean {
  return left.length === right.length
    && left.every((item, index) => item.id === right[index]?.id && item.status === right[index]?.status)
}

function squadPanelActivities(source: ObservableActivities): PanelObservable {
  let previous = EMPTY_ACTIVITIES
  let mapped: readonly SessionPanelActivityItem[] = []
  return {
    getSnapshot: () => {
      const next = source.getSnapshot()
      if (next !== previous) {
        previous = next
        mapped = next.map(item => ({
          id: item.id,
          status: item.status === 'queued' ? 'waiting' : item.status === 'stopping' ? 'running' : item.status,
          text: item.id,
        }))
      }
      return mapped
    },
    subscribe: source.subscribe,
  }
}

function panelActivities(
  squad: PanelObservable,
  harness: HarnessActivityFeed | undefined,
  transport: AgentsTransport | undefined,
): PanelObservable {
  if (harness === undefined || transport === undefined) return squad
  let lastSquad: readonly SessionPanelActivityItem[] | undefined
  let lastLive: readonly HarnessLiveSessionView[] | undefined
  let cached: readonly SessionPanelActivityItem[] = []
  return {
    getSnapshot: () => {
      const squadItems = squad.getSnapshot()
      const live = harness.getSnapshot()
      if (squadItems === lastSquad && live === lastLive) return cached
      lastSquad = squadItems
      lastLive = live
      cached = [...squadItems, ...harnessPanelItemsOf(live, transport)]
      return cached
    },
    subscribe(listener) {
      const stopSquad = squad.subscribe(listener)
      const stopHarness = harness.subscribe(listener)
      return () => {
        stopSquad()
        stopHarness()
      }
    },
  }
}

export function squadActivitiesForSession(
  runs: readonly RunRecord[],
  sessionId: string,
  sessionById?: Readonly<Record<string, { readonly running?: boolean } | undefined>>,
): readonly AgentsSessionActivity[] {
  const teams = new Set<string>()
  for (const run of runs) {
    if (run.sessionId === sessionId) teams.add(run.teamId)
  }
  if (teams.size === 0) return EMPTY_ACTIVITIES

  const activities: AgentsSessionActivity[] = []
  for (const run of runs) {
    if (run.sessionId !== sessionId && !teams.has(run.teamId)) continue
    let status: AgentsActivityStatus
    if (run.status === 'failed') {
      status = 'failed'
    } else if (run.status === 'settled') {
      status = 'done'
    } else {
      const liveRunning = run.sessionId === undefined ? undefined : sessionById?.[run.sessionId]?.running
      status = liveRunning === false ? 'done' : 'running'
    }
    activities.push({ id: run.id, status })
  }
  return activities.length === 0 ? EMPTY_ACTIVITIES : activities
}

export interface SquadRunMirror {
  getRuns(): readonly RunRecord[]
  setRuns(runs: readonly RunRecord[]): void
  recordRun(run: RunRecord): void
  setSessionList(list: SessionListFace | undefined): void
  getSessionById(): Readonly<Record<string, { readonly running?: boolean } | undefined>> | undefined
  subscribe(listener: () => void): () => void
  ensurePrimed(load: () => Promise<readonly RunRecord[]>): void
}

export function createSquadRunMirror(): SquadRunMirror {
  let runs: readonly RunRecord[] = []
  let primed = false
  let priming = false
  let sessionList: SessionListFace | undefined
  let stopSessionList: (() => void) | undefined
  const listeners = new Set<() => void>()

  const notify = (): void => {
    for (const listener of [...listeners]) listener()
  }

  const syncSessionSubscription = (): void => {
    stopSessionList?.()
    stopSessionList = undefined
    if (listeners.size === 0 || sessionList === undefined) return
    try {
      stopSessionList = sessionList.subscribe(notify)
    } catch {
      stopSessionList = undefined
    }
  }

  return {
    getRuns: () => runs,
    setRuns(next) {
      primed = true
      runs = next
      notify()
    },
    recordRun(run) {
      const idx = runs.findIndex(item => item.id === run.id)
      runs = idx === -1 ? [run, ...runs] : runs.map((item, i) => (i === idx ? run : item))
      notify()
    },
    setSessionList(list) {
      if (sessionList === list) return
      sessionList = list
      syncSessionSubscription()
      notify()
    },
    getSessionById() {
      try {
        return sessionList?.getSnapshot().byId
      } catch {
        return undefined
      }
    },
    subscribe(listener) {
      const wasEmpty = listeners.size === 0
      listeners.add(listener)
      if (wasEmpty) syncSessionSubscription()
      return () => {
        listeners.delete(listener)
        if (listeners.size === 0) syncSessionSubscription()
      }
    },
    ensurePrimed(load) {
      if (primed || priming) return
      priming = true
      void load().then(
        (loaded) => {
          priming = false
          if (!primed) {
            primed = true
            runs = loaded
            notify()
          }
        },
        () => {
          priming = false
        },
      )
    },
  }
}

export function observeAgentsTransport(
  transport: AgentsTransport,
  mirror: SquadRunMirror,
  onState?: (view: AgentsStateView) => void,
): AgentsTransport {
  const refreshState = (): void => {
    void transport.state().then((view) => {
      mirror.setRuns(view.runs)
      onState?.(view)
    }).catch(() => undefined)
  }
  return {
    ...transport,
    async state(signal) {
      const view = await transport.state(signal)
      mirror.setRuns(view.runs)
      onState?.(view)
      return view
    },
    async saveHarness(harness) {
      const profile = await transport.saveHarness(harness)
      refreshState()
      return profile
    },
    async deleteHarness(harnessId) {
      await transport.deleteHarness(harnessId)
      refreshState()
    },
    async run(teamId, memberId, firstMessage, parentSessionId) {
      const record = await transport.run(teamId, memberId, firstMessage, parentSessionId)
      mirror.recordRun(record)
      return record
    },
    async runSquad(request) {
      const record = await transport.runSquad(request)
      mirror.recordRun(record)
      return record
    },
  }
}

export function AgentsActivityIcon(): ReactNode {
  return createElement(
    'svg',
    {
      viewBox: '0 0 16 16',
      width: 16,
      height: 16,
      fill: 'none',
      stroke: 'currentColor',
      strokeWidth: '1.3',
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
      'aria-hidden': 'true',
    },
    createElement('circle', { cx: 5.6, cy: 5.2, r: 2.1 }),
    createElement('path', { d: 'M1.9 13c0-1.9 1.6-3.2 3.7-3.2s3.7 1.3 3.7 3.2' }),
    createElement('circle', { cx: 11.4, cy: 6.3, r: 1.7 }),
    createElement('path', { d: 'M10.2 10.5c1.9 0 3.3 1.2 3.3 2.9' }),
  )
}

function observeAgents(mirror: SquadRunMirror, sessionId: unknown, loadRuns?: () => Promise<readonly RunRecord[]>): ObservableActivities {
  const key = String(sessionId)
  let cachedRuns: readonly RunRecord[] | undefined
  let cachedById: Readonly<Record<string, { readonly running?: boolean } | undefined>> | undefined
  let cached: readonly AgentsSessionActivity[] = EMPTY_ACTIVITIES
  return {
    getSnapshot: () => {
      const runs = mirror.getRuns()
      const byId = mirror.getSessionById()
      if (runs !== cachedRuns || byId !== cachedById) {
        cachedRuns = runs
        cachedById = byId
        const next = squadActivitiesForSession(runs, key, byId)
        if (!sameActivities(cached, next)) cached = next
      }
      return cached
    },
    subscribe: (listener) => {
      const off = mirror.subscribe(listener)
      if (loadRuns !== undefined) mirror.ensurePrimed(loadRuns)
      return off
    },
  }
}

export function registerAgentsSessionActivity(
  ctx: ClientContext,
  mirror: SquadRunMirror,
  loadRuns?: () => Promise<readonly RunRecord[]>,
  transport?: AgentsTransport,
): () => void {
  const disposers: Array<() => void> = []
  const feeds = new Map<string, HarnessActivityFeed>()
  const feedFor = (sessionId: string): HarnessActivityFeed | undefined => {
    if (transport === undefined) return undefined
    let feed = feeds.get(sessionId)
    if (feed === undefined) {
      feed = createHarnessActivityFeed(transport, sessionId)
      feeds.set(sessionId, feed)
    }
    return feed
  }

  const injectFn = (ctx as unknown as { inject?: (deps: readonly string[], cb: (scope: ClientContext) => void) => { dispose(): unknown } }).inject
  if (typeof injectFn === 'function') {
    const sessionsFork = injectFn.call(ctx, ['sessions'], (scope) => {
      scope.effect(() => {
        mirror.setSessionList(sessionListFace((scope as unknown as { get?(name: string): unknown }).get?.('sessions')))
        return () => { mirror.setSessionList(undefined) }
      }, 'dsh-agents: activity session bridge')
    })
    disposers.push(() => { void sessionsFork?.dispose?.() })

    let stopSource: (() => void) | undefined
    const releaseSource = (): void => {
      const stop = stopSource
      stopSource = undefined
      stop?.()
    }
    const activitiesFork = injectFn.call(ctx, ['sessionActivities'], (scope) => {
      const service = (scope as unknown as { get?(name: string): unknown }).get?.('sessionActivities') as SessionActivitiesFace | undefined
      if (typeof service?.registerSource !== 'function') return
      scope.effect(() => {
        releaseSource()
        stopSource = service.registerSource({
          id: AGENTS_ACTIVITY_ID,
          title: () => t('activity.title'),
          observe: sessionId => observeAgents(mirror, sessionId, loadRuns),
        })
        return releaseSource
      }, 'dsh-agents: session activity source')
    })
    disposers.push(() => {
      releaseSource()
      void activitiesFork?.dispose?.()
    })

    let stopPanelSource: (() => void) | undefined
    const releasePanelSource = (): void => {
      const stop = stopPanelSource
      stopPanelSource = undefined
      stop?.()
    }
    const panelFork = injectFn.call(ctx, ['sessionPanelActivities'], (scope) => {
      const service = (scope as unknown as { get?(name: string): unknown }).get?.('sessionPanelActivities') as SessionPanelActivitiesFace | undefined
      if (typeof service?.register !== 'function') return
      scope.effect(() => {
        releasePanelSource()
        stopPanelSource = service.register({
          id: AGENTS_ACTIVITY_ID,
          title: () => t('activity.title'),
          observe: (sessionId) => {
            const key = String(sessionId)
            return panelActivities(
              squadPanelActivities(observeAgents(mirror, sessionId, loadRuns)),
              feedFor(key),
              transport,
            )
          },
        })
        return releasePanelSource
      }, 'dsh-agents: session panel activity')
    })
    disposers.push(() => {
      releasePanelSource()
      void panelFork?.dispose?.()
    })
  }

  const slots = (ctx as unknown as { slots?: ActivitySlotsFace }).slots
  if (typeof slots?.inject === 'function' && typeof slots?.register === 'function') {
    disposers.push(slots.inject(
      'conversation.session.panel.activity.icon',
      () => slots.register({
        name: 'conversation.session.panel.activity.icon',
        key: AGENTS_ACTIVITY_ID,
      }, AgentsActivityIcon),
    ))
    if (transport !== undefined) {
      disposers.push(slots.inject(
        'conversation.session.panel.activity.item.content',
        () => slots.register({
          name: 'conversation.session.panel.activity.item.content',
          key: AGENTS_ACTIVITY_ID,
          inject: () => ({ transport }),
        }, HarnessActivityContent),
      ))
    }
  }

  return () => {
    for (const feed of feeds.values()) feed.dispose()
    feeds.clear()
    for (const dispose of disposers.splice(0)) dispose()
  }
}
