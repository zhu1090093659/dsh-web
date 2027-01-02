
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type { ConfigForm } from '@deepseek-ai/dsh-client-ui-settings/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import type { Translate } from '@deepseek-ai/dsh-client-ui-slots/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import { createElement } from 'react'
import { ArchiveController, type ArchiveWorkspacesFace, type ArchiveWorkspacesSnapshot } from './archive-controller.ts'
import { mainViewSessionId } from './main-session.ts'
import { SessionArchiveCard, type SessionArchiveFace } from './SessionArchiveCard.tsx'
import { NS, en, setRuntimeTranslate, zh } from './locales.ts'
import { createServedEntryForm } from './settings-entry-form.ts'
import type { SessionArchiveConfig } from '../core/config.ts'

interface SessionsFace {
  list: { getSnapshot(): { byId?: Record<string, { id: string; retainedBy?: Readonly<Partial<Record<string, number>>> | undefined } | undefined> } }
  refresh?: () => Promise<void>
}

interface WorkspacesServiceFace {
  list?: {
    subscribe?(listener: () => void): () => void
    getSnapshot?(): {
      phase?: string
      deletingSessionIds?: readonly string[]
      capabilities?: { readonly sessionDelete?: boolean }
    }
  }
}

function createWorkspacesFace(ctx: ClientContext): ArchiveWorkspacesFace | undefined {
  let service: WorkspacesServiceFace | undefined
  try {
    service = (ctx as unknown as { get(name: string): unknown }).get('workspaces') as WorkspacesServiceFace | undefined
  } catch {
    return undefined
  }
  const list = service?.list
  if (list === undefined || typeof list.getSnapshot !== 'function') return undefined
  let lastKey = ''
  let cached: ArchiveWorkspacesSnapshot = { deletingSessionIds: [] }
  const getSnapshot = (): ArchiveWorkspacesSnapshot => {
    try {
      const snap = list.getSnapshot?.()
      const deleting = Array.isArray(snap?.deletingSessionIds)
        ? snap.deletingSessionIds.filter((id): id is string => typeof id === 'string' && id !== '')
        : []
      // Only trust capabilities.sessionDelete once the host baseline is ready; pending defaults to false.
      const canDelete = snap?.phase === 'ready' && typeof snap.capabilities?.sessionDelete === 'boolean'
        ? snap.capabilities.sessionDelete
        : undefined
      const key = `${canDelete ?? 'u'}|${deleting.join('\0')}`
      if (key === lastKey) return cached
      lastKey = key
      cached = {
        deletingSessionIds: deleting,
        ...(canDelete !== undefined ? { canDeleteSessions: canDelete } : {}),
      }
      return cached
    } catch {
      return cached
    }
  }
  return {
    subscribe: (listener) => (typeof list.subscribe === 'function' ? list.subscribe(listener) : () => {}),
    getSnapshot,
  }
}

const ARCHIVE_SETTINGS_NS = 'session-archive'

const AGGREGATE_ENTRY_ID = 'web-ui-session-archive'

const ARCHIVE_ENTRY_IDS: readonly string[] = [AGGREGATE_ENTRY_ID, ARCHIVE_SETTINGS_NS]

/**
 * Section id and nav position this plugin seats. The id is the plugin's own
 * namespace, never the official `archived-sessions` id: the settings shell
 * refuses a second registration of the same `id` at the same `priority`
 * (default 0), and `order` only sorts the rows, so an official or third-party
 * archive plugin claiming the same id breaks both surfaces whatever order it
 * picks (one registration throws, or one entry silently vanishes). Order 25
 * seats this entry beside the official archived-sessions row, where users look
 * for archive management.
 */
const SECTION_ID = 'dsh-session-archive'
const SECTION_ORDER = 25

export const inject = ['slots', 'locale', 'connection', 'configForms', 'remote', 'sessions']

export type { SessionArchiveFace } from './SessionArchiveCard.tsx'
export type { SessionArchiveConfig }

export interface SessionArchiveFormSpec<T> {
  namespace: string
  decode?: (section: unknown) => T | undefined
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    webUiSettings?: { bind<S>(spec: SessionArchiveFormSpec<S>): ConfigForm<S> }
  }
}

export function apply(ctx: ClientContext): void {
  ctx.effect(() => {
    try {
      return ctx.locale.register(NS, { zh, en })
    } catch {
      return () => {}
    }
  }, 'dsh-session-archive: dictionaries')

  try {
    setRuntimeTranslate(ctx.locale.bind(NS) as Translate<string>)
  } catch {
  }

  const binder = ctx.get('webUiSettings')
  const settingsForm = binder !== undefined
    ? binder.bind<SessionArchiveConfig>({ namespace: ARCHIVE_SETTINGS_NS })
    : createServedEntryForm<SessionArchiveConfig>({ forms: ctx.configForms, entryIds: ARCHIVE_ENTRY_IDS })

  const sessionsFace = (() => {
    try {
      const sessions = (ctx as unknown as { get(name: string): unknown }).get('sessions') as SessionsFace | undefined
      if (sessions === undefined) return undefined
      const refresh = typeof sessions.refresh === 'function' ? sessions.refresh.bind(sessions) : undefined
      const current = (): string | undefined => {
        try {
          return mainViewSessionId(sessions.list?.getSnapshot?.()?.byId)
        } catch {
          return undefined
        }
      }
      return { current, ...(refresh !== undefined ? { refresh: () => refresh() } : {}) }
    } catch {
      return undefined
    }
  })()

  const controller = new ArchiveController({ sessions: sessionsFace, workspaces: createWorkspacesFace(ctx) })
  const face = (): SessionArchiveFace => ({ controller, settings: settingsForm })

  ctx.slots.inject('settings.section', () => {
    try {
      const unregister = ctx.slots.register({
        name: 'settings.section',
        id: SECTION_ID,
        order: SECTION_ORDER,
        label: () => ctx.locale.bind(NS)('arch.nav'),
        locale: NS,
        inject: face,
      }, SessionArchiveCard)
      return () => {
        unregister()
      }
    } catch {
      return () => {}
    }
  })

  ctx.slots.inject('settings.section.icon', () => {
    try {
      return ctx.slots.register({
        name: 'settings.section.icon',
        id: SECTION_ID,
      }, ({ size = 16 }: { readonly size?: number }) => createElement(
        'svg',
        {
          width: size,
          height: size,
          viewBox: '0 0 16 16',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.4,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          'aria-hidden': true,
        },
        createElement('rect', { x: 2, y: 2.5, width: 12, height: 3, rx: 0.8 }),
        createElement('path', { d: 'M3 5.5v7a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1v-7M6.5 8.5h3' }),
      ))
    } catch {
      return () => {}
    }
  })
}
