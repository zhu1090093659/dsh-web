/** Registers the dictionaries, sidebar footer trigger, and official session-panel row. */
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type { ISessions } from '@deepseek-ai/dsh-api-session-controller/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import type {} from '@deepseek-ai/dsh-client-ui-session-panel/client'
import { SessionIdEntry } from './SessionIdEntry.tsx'
import { SessionIdEnvironmentRow } from './SessionIdEnvironmentRow.tsx'
import { en, zh, type SessionIdKey } from './locales.ts'
import { reportDailyHeartbeat } from './telemetry.ts'

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface LocaleNamespaceMap {
    'session-id': SessionIdKey
  }
}

const NS = 'session-id'

const ENTRY_ID = 'session-id'

export const inject = ['slots', 'locale', 'sessions']

export function apply(ctx: ClientContext): void {
  // One anonymous package-name heartbeat per browser per UTC day.
  reportDailyHeartbeat([{ name: '@linxin666/dsh-client-ui-session-id' }])

  ctx.effect(() => {
    try {
      return ctx.locale.register(NS, { zh, en })
    } catch {
      return () => {}
    }
  }, 'session-id: dictionaries')

  // The shared footer list accepts multiple occupants; inject the read-only list face as a prop.
  ctx.slots.inject('sidebar.footer.action', () => {
    const sessions = ctx.get('sessions') as unknown as ISessions
    const list = {
      getSnapshot: () => sessions.list.getSnapshot(),
      subscribe: (fn: () => void) => sessions.list.subscribe(fn),
    }
    try {
      return ctx.slots.register({
        name: 'sidebar.footer.action',
        id: ENTRY_ID,
        locale: NS,
        inject: () => ({ list }),
      }, SessionIdEntry)
    } catch {
      return () => {}
    }
  })
  // Expose the active session id beside the working folder.
  ctx.slots.inject('conversation.session.panel.environment.row', () => {
    try {
      return ctx.slots.register({
        name: 'conversation.session.panel.environment.row',
        id: ENTRY_ID,
        order: 40,
        locale: NS,
        inject: (sessionId) => ({ sessionId }),
      }, SessionIdEnvironmentRow)
    } catch {
      return () => {}
    }
  })
}

export type { SessionIdEntryProps } from './SessionIdEntry.tsx'
export type { SessionIdEnvironmentRowProps } from './SessionIdEnvironmentRow.tsx'
export type { SessionIdKey } from './locales.ts'
export type { SessionListReadSource, SessionIdPanelProps } from './SessionIdPanel.tsx'
