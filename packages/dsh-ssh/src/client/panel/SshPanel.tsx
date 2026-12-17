/**
 * Keep tab and terminal-session state in the controller: the layout unmounts
 * inactive panel pages, so component state would lose the ids needed to
 * reattach Host sessions.
 */
import { useCallback, useSyncExternalStore } from 'react'
import type { SshApi } from '../api.ts'
import type { PanelController, SshTab } from './controller.ts'
import { tt, type TerminalFontSource } from './helpers.ts'
import { ClusterTab } from './ClusterTab.tsx'
import { HostsTab } from './HostsTab.tsx'
import { KeysTab } from './KeysTab.tsx'
import { ProjectsTab } from './ProjectsTab.tsx'
import type { RemoteProjectsController } from '../remote-projects/controller.ts'
import { TerminalTab } from './TerminalTab.tsx'
import { TransferTab } from './TransferTab.tsx'
import { TunnelsTab } from './TunnelsTab.tsx'
import type { RenderDirectoryDialog } from './directory-dialog.ts'
import css from './panel.module.css'


export interface SshPanelProps {

  controller: PanelController

  api: SshApi

  terminalFont?: TerminalFontSource

  renderDirectoryDialog?: RenderDirectoryDialog

  remoteProjects?: RemoteProjectsController
}

/** Resolve labels at render time so the tab bar follows locale changes. */
const TABS: ReadonlyArray<{ id: SshTab; label: () => string }> = [
  { id: 'hosts', label: () => tt('tab.hosts') },
  { id: 'projects', label: () => tt('tab.projects') },
  { id: 'keys', label: () => tt('tab.keys') },
  { id: 'terminal', label: () => tt('tab.terminal') },
  { id: 'transfer', label: () => tt('tab.transfer') },
  { id: 'tunnels', label: () => tt('tab.tunnels') },
  { id: 'cluster', label: () => tt('tab.cluster') },
]


export function SshPanel({ controller, api, terminalFont, renderDirectoryDialog, remoteProjects }: SshPanelProps) {
  const { panelOpen, activeTab } = useSyncExternalStore(
    useCallback(listener => controller.subscribe(listener), [controller]),
    useCallback(() => controller.getSnapshot(), [controller]),
  )

  return (
    <div className={css.panel} data-dsh-plugin="ssh">
      <div className={css.panelHeader}>
        {/* Shared hook: dsh-web-all offsets center-view back controls beside the collapsed mobile sidebar. */}
        <button
          type="button"
          className={`${css.ghostButton} ${css.backButton}`}
          aria-label={tt('panel.backToConversation')}
          data-dsh-center-view-back=""
          onClick={() => { controller.close() }}
        >
          <span aria-hidden="true">‹</span>
          <span>{tt('panel.backToConversation')}</span>
        </button>
        <h2 className={css.panelTitle}>{tt('panel.title')}</h2>
      </div>
      <div className={css.tabBar} role="tablist" data-dsh-part="tab-bar">
        {TABS.map(tab => (
          <button key={tab.id} type="button" role="tab" aria-selected={activeTab === tab.id} data-active={activeTab === tab.id ? '' : undefined} data-dsh-part="tab" className={css.tab} onClick={() => { controller.setActiveTab(tab.id) }}>
            {tab.label()}
          </button>
        ))}
      </div>
      <div className={css.panelContent}>
        {activeTab === 'hosts' && <HostsTab api={api} onConnect={alias => { controller.requestConnect(alias) }} />}
        {activeTab === 'projects' && remoteProjects !== undefined && <ProjectsTab controller={remoteProjects} />}
        {activeTab === 'keys' && <KeysTab api={api} />}
        {activeTab === 'terminal' && (
          <TerminalTab api={api} controller={controller} terminalFont={terminalFont} />
        )}
        {activeTab === 'transfer' && <TransferTab api={api} renderDirectoryDialog={renderDirectoryDialog} />}
        {activeTab === 'tunnels' && (
          <TunnelsTab api={api} active={panelOpen} onTunnelsChange={list => { controller.setActiveTunnels(list) }} />
        )}
        {activeTab === 'cluster' && <ClusterTab api={api} />}
      </div>
    </div>
  )
}
