import type { ConfigForm } from '@deepseek-ai/dsh-client-ui-settings/client'
import type { AgentsSettings } from './AgentsSettingsCard.tsx'
import { TEAM_LIVE_KIND } from './team-live.tsx'
import { collectSubagentRows, readCatalogValue, sessionListFace, SUBAGENT_CATALOG_PROJECTION_KEY } from './team-source.ts'

export const DEFAULT_AUTO_OPEN_TEAM_LIVE = true

const CATALOG_REFRESH_LIMIT = 64

export interface SidebarRightAutoOpenFace {
  openTabIn?(sessionId: string, kind: string): void
  mounted?: {
    getSnapshot(): unknown
    subscribe?(listener: () => void): () => void
  }
  isExpanded?(): boolean
  active?(): { kind?: string } | undefined
  tabsIn?(sessionId: string): readonly { id: string; kind?: string }[]
  focus?(tabId: string): void
  toggleExpanded?(): void
}

interface SessionStatusFace {
  getRunning(id: string): boolean | undefined
  subscribe(listener: () => void): () => void
}

export interface AutoOpenTeamLiveOptions {
  sidebarRight: unknown
  sessions: unknown
  uiSession?: unknown
  settingsForm?: ConfigForm<AgentsSettings> | undefined
}

function objectFace<T>(value: unknown): T | undefined {
  return typeof value === 'object' && value !== null ? value as T : undefined
}

function sessionStatusFace(uiSession: unknown): SessionStatusFace | undefined {
  const root = objectFace<{ sessionStatus?: unknown }>(uiSession)
  const status = objectFace<{ getSnapshot?: unknown; subscribe?: unknown }>(root?.sessionStatus)
  if (status === undefined || typeof status.getSnapshot !== 'function' || typeof status.subscribe !== 'function') return undefined
  const getSnapshot = status.getSnapshot as () => unknown
  const subscribe = status.subscribe as (listener: () => void) => unknown
  return {
    getRunning(id) {
      try {
        const map = objectFace<{ get?: unknown }>(getSnapshot.call(status))
        if (map === undefined || typeof map.get !== 'function') return undefined
        const entry = objectFace<{ running?: unknown }>((map.get as (key: string) => unknown).call(map, id))
        return typeof entry?.running === 'boolean' ? entry.running : undefined
      } catch {
        return undefined
      }
    },
    subscribe(listener) {
      try {
        const off = subscribe.call(status, listener)
        return typeof off === 'function' ? off as () => void : () => {}
      } catch {
        return () => {}
      }
    },
  }
}

function refreshProjectionsOf(sessions: unknown): ((sessionId: string) => unknown) | undefined {
  const owner = objectFace<{ refreshProjections?: unknown }>(sessions)
  if (owner === undefined || typeof owner.refreshProjections !== 'function') return undefined
  const refresh = owner.refreshProjections as (sessionId: string) => unknown
  return (sessionId) => refresh.call(sessions, sessionId)
}

/** undefined while the form has not settled its first section; loading must never fall back to the default and pop. */
export function resolveAutoOpenEnabled(form: ConfigForm<AgentsSettings> | undefined): boolean | undefined {
  if (form === undefined) return DEFAULT_AUTO_OPEN_TEAM_LIVE
  let snapshot: ReturnType<ConfigForm<AgentsSettings>['getSnapshot']>
  try {
    snapshot = form.getSnapshot()
  } catch {
    return undefined
  }
  if (snapshot.status === 'loading' && snapshot.value === undefined) return undefined
  const value = snapshot.value?.autoOpenTeamLive
  if (typeof value === 'boolean') return value
  const base = snapshot.base
  if (typeof base === 'object' && base !== null && typeof (base as Record<string, unknown>).autoOpenTeamLive === 'boolean') {
    return (base as Record<string, unknown>).autoOpenTeamLive as boolean
  }
  return DEFAULT_AUTO_OPEN_TEAM_LIVE
}

export function isTeamLiveVisibleOnRight(face: SidebarRightAutoOpenFace): boolean {
  try {
    if (typeof face.isExpanded === 'function' && !face.isExpanded()) return false
    if (typeof face.active === 'function') return face.active()?.kind === TEAM_LIVE_KIND
  } catch {
    return false
  }
  return false
}

/** Reveal the session's Squad live page without duplicating a tab that lives in another pane. */
export function revealTeamLiveOnRight(face: SidebarRightAutoOpenFace, sessionId: string): boolean {
  if (objectFace<NonNullable<SidebarRightAutoOpenFace['mounted']>>(face.mounted) === undefined || typeof face.mounted?.getSnapshot !== 'function') return false
  try {
    if (face.mounted.getSnapshot() !== sessionId) return false
  } catch {
    return false
  }
  if (isTeamLiveVisibleOnRight(face)) return false

  if (typeof face.tabsIn === 'function' && typeof face.focus === 'function') {
    let existing: { id: string; kind?: string } | undefined
    try {
      existing = face.tabsIn(sessionId).find(tab => tab.kind === TEAM_LIVE_KIND)
    } catch {
      existing = undefined
    }
    if (existing !== undefined) {
      try {
        face.focus(existing.id)
        // focus() already pointed activePaneId at an existing dock tab's pane, so openTabIn expands
        // the collapsed dock and re-focuses that tab instead of creating a second page tab.
        if (face.isExpanded?.() === false) {
          if (typeof face.openTabIn === 'function') face.openTabIn(sessionId, TEAM_LIVE_KIND)
          else face.toggleExpanded?.()
        }
        return true
      } catch {
        return false
      }
    }
  }

  if (typeof face.openTabIn !== 'function') return false
  try {
    face.openTabIn(sessionId, TEAM_LIVE_KIND)
    return true
  } catch {
    return false
  }
}

export function createAutoOpenTeamLiveController(options: AutoOpenTeamLiveOptions): { start(): () => void } {
  const sidebar = objectFace<SidebarRightAutoOpenFace>(options.sidebarRight)
  const list = sessionListFace(options.sessions)
  const statuses = sessionStatusFace(options.uiSession)
  const refreshProjections = refreshProjectionsOf(options.sessions)

  return {
    start(): () => void {
      if (sidebar === undefined || list === undefined) return () => {}
      const mounted = sidebar.mounted
      let trackedSessionId: string | undefined
      let primed = false
      let runningIds = new Set<string>()
      let timer: ReturnType<typeof globalThis.setTimeout> | undefined
      const triggerIds = new Set<string>()
      const requestedCatalogs = new Set<string>()
      let stopped = false

      const readOnScreen = (): string | undefined => {
        if (mounted === undefined || typeof mounted.getSnapshot !== 'function') return undefined
        try {
          const value = mounted.getSnapshot()
          return typeof value === 'string' && value !== '' ? value : undefined
        } catch {
          return undefined
        }
      }

      const readRunning = (sessionId: string): Set<string> => {
        try {
          const snapshot = list.getSnapshot()
          const out = new Set<string>()
          for (const row of collectSubagentRows(snapshot.projectionsBySession, snapshot.byId, sessionId)) {
            if (row.mode === 'external') continue
            const running = statuses?.getRunning(row.id) ?? row.running
            if (running === true) out.add(row.id)
          }
          return out
        } catch {
          return new Set<string>()
        }
      }

      const catalogKnown = (sessionId: string): boolean => {
        try {
          const values = list.getSnapshot().projectionsBySession?.[sessionId]?.values
          if (values === undefined || values === null) return false
          return readCatalogValue(values[SUBAGENT_CATALOG_PROJECTION_KEY]) !== undefined
        } catch {
          return false
        }
      }

      const cancelTimer = (): void => {
        if (timer !== undefined) {
          globalThis.clearTimeout(timer)
          timer = undefined
        }
        triggerIds.clear()
      }

      const requestCatalog = (sessionId: string): void => {
        if (refreshProjections === undefined || requestedCatalogs.has(sessionId) || requestedCatalogs.size >= CATALOG_REFRESH_LIMIT) return
        requestedCatalogs.add(sessionId)
        try {
          void Promise.resolve(refreshProjections(sessionId)).catch(() => {})
        } catch {
        }
      }

      const enabledNow = (): boolean => resolveAutoOpenEnabled(options.settingsForm) === true

      const flushOpen = (): void => {
        timer = undefined
        const wanted = [...triggerIds]
        triggerIds.clear()
        const sessionId = trackedSessionId
        if (stopped || sessionId === undefined || readOnScreen() !== sessionId) return
        if (!enabledNow() || wanted.length === 0) return
        const runningNow = readRunning(sessionId)
        if (!wanted.some(id => runningNow.has(id))) return
        revealTeamLiveOnRight(sidebar, sessionId)
      }

      const evaluate = (): void => {
        if (stopped) return
        const sessionId = readOnScreen()
        if (sessionId !== trackedSessionId) {
          cancelTimer()
          trackedSessionId = sessionId
          runningIds = sessionId === undefined ? new Set<string>() : readRunning(sessionId)
          primed = sessionId !== undefined && catalogKnown(sessionId)
          if (sessionId !== undefined && !primed) requestCatalog(sessionId)
          return
        }
        if (sessionId === undefined) return
        if (!primed) {
          runningIds = readRunning(sessionId)
          if (catalogKnown(sessionId)) primed = true
          else requestCatalog(sessionId)
          return
        }
        const nextRunning = readRunning(sessionId)
        const started: string[] = []
        for (const id of nextRunning) if (!runningIds.has(id)) started.push(id)
        runningIds = nextRunning
        if (started.length === 0 || !enabledNow()) return
        for (const id of started) triggerIds.add(id)
        if (timer === undefined) timer = globalThis.setTimeout(flushOpen, 0)
      }

      evaluate()

      const disposers: Array<() => void> = []
      try {
        disposers.push(list.subscribe(evaluate))
      } catch {
      }
      if (statuses !== undefined) disposers.push(statuses.subscribe(evaluate))
      if (mounted !== undefined && typeof mounted.subscribe === 'function') {
        const subscribeMounted = mounted.subscribe
        try {
          disposers.push(subscribeMounted.call(mounted, evaluate))
        } catch {
        }
      }

      return () => {
        if (stopped) return
        stopped = true
        cancelTimer()
        for (const dispose of disposers.splice(0)) {
          try {
            dispose()
          } catch {
          }
        }
      }
    },
  }
}