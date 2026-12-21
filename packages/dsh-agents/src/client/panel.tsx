import { useSyncExternalStore } from 'react'
import type { ReactNode } from 'react'
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-slots/client'
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import { AgentsPage } from './AgentsPage.tsx'
import type { AgentsTransport } from './host-api.ts'
import { t } from './locales.ts'
import type { SessionFacesStore } from './session-faces.ts'
import { openTeamLive } from './team-live.tsx'

export const AGENTS_PANEL_ID = 'agents'

/** Keep the agents row after Plugins and beside the task board. */
const PANEL_ORDER = 30

export function AgentsPanelIcon({ size }: { size: number; active: boolean }): React.ReactElement {
  return (
    <svg
      data-dsh-panel-entry={AGENTS_PANEL_ID}
      viewBox="0 0 16 16"
      width={size}
      height={size}
      fill="none"
      stroke="currentColor"
      strokeWidth="1.3"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <circle cx="5.6" cy="5.2" r="2.1" />
      <path d="M1.9 13c0-1.9 1.6-3.2 3.7-3.2s3.7 1.3 3.7 3.2" />
      <circle cx="11.4" cy="6.3" r="1.7" />
      <path d="M10.2 10.5c1.9 0 3.3 1.2 3.3 2.9" />
    </svg>
  )
}

export interface AgentsPanelFace {
  transport: AgentsTransport
  /** Subscribe so late providers enable session actions without remounting the page. */
  faces: SessionFacesStore
  /** Open the live-squad page in a newly launched Lead session. */
  openTeamLive?: (sessionId: string) => void
}

export function AgentsPanelPage({ transport, faces, openTeamLive: openLive }: AgentsPanelFace): ReactNode {
  const snapshot = useSyncExternalStore(faces.subscribe, faces.getSnapshot, faces.getSnapshot)
  return <AgentsPage transport={transport} openSession={snapshot.openSession} teamSource={snapshot.teamSource} openTeamLive={openLive} />
}

/** Register through slots so shell load order cannot block or fail boot. */
export function registerAgentsPanel(
  ctx: ClientContext,
  transport: AgentsTransport,
  faces: SessionFacesStore,
): () => void {
  const slots = ctx.slots as {
    inject(key: string, callback: () => () => void): () => void
    register(options: Record<string, unknown>, component: unknown): () => void
  }
  const disposers: Array<() => void> = []

  disposers.push(slots.inject('sidebar.panellist', () => slots.register({
    name: 'sidebar.panellist',
    id: AGENTS_PANEL_ID,
    order: PANEL_ORDER,
    // Resolve the row label on every locale change.
    label: () => t('entry.label'),
  }, AgentsPanelIcon)))

  disposers.push(slots.inject('main', () => slots.register({
    name: 'main',
    key: AGENTS_PANEL_ID,
    inject: (): AgentsPanelFace => ({ transport, faces, openTeamLive: (sessionId) => { openTeamLive(ctx, sessionId) } }),
  }, AgentsPanelPage as never)))

  return () => {
    for (const dispose of disposers.splice(0)) dispose()
  }
}
