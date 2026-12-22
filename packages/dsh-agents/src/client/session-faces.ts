import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-ui-workspace/client'
import type {} from '@deepseek-ai/dsh-api-session-controller/client'
import { catalogTeamSource, sessionListFace, unavailableTeamSource } from './team-source.ts'
import type { CatalogRefresh, SquadTeamSource } from './team-source.ts'
import type { SubagentSessionRetainer } from './subagent-history.ts'

export interface WorkspaceOpener {
  openSession(sessionId: string): void
}

export interface SessionFaces {
  readonly openSession: ((sessionId: string) => void) | undefined
  readonly teamSource: SquadTeamSource
  readonly subagentSessions: SubagentSessionRetainer | undefined
  readonly version: number
}

export interface SessionFacesStore {
  getSnapshot(): SessionFaces
  subscribe(listener: () => void): () => void
  offerOpener(opener: ((sessionId: string) => void) | undefined): void
  offerTeamSource(source: SquadTeamSource | undefined): void
  offerSubagentSessions(face: SubagentSessionRetainer | undefined): void
}

export function openerFrom(workspace: unknown): ((sessionId: string) => void) | undefined {
  if (typeof workspace !== 'object' || workspace === null) return undefined
  const candidate = workspace as { openSession?: unknown }
  if (typeof candidate.openSession !== 'function') return undefined
  const face = workspace as WorkspaceOpener
  return (sessionId: string) => { face.openSession(sessionId) }
}

export function createSessionFaces(): SessionFacesStore {
  const fallback = unavailableTeamSource()
  const listeners = new Set<() => void>()
  let openSession: ((sessionId: string) => void) | undefined
  let teamSource: SquadTeamSource = fallback
  let subagentSessions: SubagentSessionRetainer | undefined
  let snapshot: SessionFaces = { openSession, teamSource, subagentSessions, version: 0 }

  const commit = (next: { openSession: typeof openSession; teamSource: SquadTeamSource; subagentSessions: SubagentSessionRetainer | undefined }): void => {
    if (next.openSession === openSession && next.teamSource === teamSource && next.subagentSessions === subagentSessions) return
    openSession = next.openSession
    teamSource = next.teamSource
    subagentSessions = next.subagentSessions
    snapshot = { openSession, teamSource, subagentSessions, version: snapshot.version + 1 }
    for (const listener of listeners) listener()
  }

  return {
    getSnapshot(): SessionFaces { return snapshot },
    subscribe(listener: () => void): () => void {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    offerOpener(opener: ((sessionId: string) => void) | undefined): void {
      commit({ openSession: opener, teamSource, subagentSessions })
    },
    offerTeamSource(source: SquadTeamSource | undefined): void {
      commit({ openSession, teamSource: source ?? fallback, subagentSessions })
    },
    offerSubagentSessions(face: SubagentSessionRetainer | undefined): void {
      commit({ openSession, teamSource, subagentSessions: face })
    },
  }
}

function subagentSessionFace(sessions: unknown): SubagentSessionRetainer | undefined {
  if (typeof sessions !== 'object' || sessions === null) return undefined
  const candidate = sessions as { retain?: unknown }
  if (typeof candidate.retain !== 'function') return undefined
  const face = sessions as SubagentSessionRetainer
  return { retain: (target, options) => face.retain(target, options) }
}

function refreshProjectionsFace(sessions: unknown): CatalogRefresh | undefined {
  if (typeof sessions !== 'object' || sessions === null) return undefined
  const owner = sessions as { refreshProjections?: unknown }
  if (typeof owner.refreshProjections !== 'function') return undefined
  const refresh = owner.refreshProjections as (sessionId: string) => Promise<unknown>
  return (sessionId: string) => refresh.call(sessions, sessionId)
}

/** Bridge both faces with ctx.inject so providers may appear or unload after apply. */
export function bridgeSessionFaces(ctx: ClientContext, store: SessionFacesStore): void {
  ctx.inject(['uiWorkspace'], (inner) => {
    inner.effect(() => {
      store.offerOpener(openerFrom(inner.get('uiWorkspace')))
      return () => { store.offerOpener(undefined) }
    }, 'dsh-agents: session opener bridge')
  })
  ctx.inject(['sessions'], (inner) => {
    inner.effect(() => {
      const service = inner.get('sessions')
      const list = sessionListFace(service)
      store.offerTeamSource(list === undefined ? undefined : catalogTeamSource(list, refreshProjectionsFace(service)))
      store.offerSubagentSessions(subagentSessionFace(service))
      return () => {
        store.offerSubagentSessions(undefined)
        store.offerTeamSource(undefined)
      }
    }, 'dsh-agents: live team bridge')
  })
}
