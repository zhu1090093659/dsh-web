











import type { Context as ClientContext } from '@deepseek-ai/cordis'
// Registers ctx.locale on ClientContext.
import type {} from '@deepseek-ai/dsh-client-locale/client'
// Registers ctx.configForms on ClientContext.
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
// Registers ctx.slots on ClientContext.
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
// Registers LocaleNamespaceMap on ClientContext.
import type {} from '@deepseek-ai/dsh-client-ui-slots/client'
import { SshApi } from './api.ts'
import { en, zh, type SshKey } from './locales.ts'
import { registerSshPanel } from './native-panel.tsx'
import { registerSshSessionActivity } from './session-activity.tsx'
import { RemoteProjectsController, SSH_REMOTE_SESSION_PANEL_ID } from './remote-projects/controller.ts'
import type { RemoteProjectsTogglePreference } from './remote-projects/preferences.ts'
import { installMirrorPromptInterception } from './remote-projects/mirror-prompt.ts'
import { installMirrorRoutingInterception } from './remote-projects/mirror-routing.ts'
import { installMirrorSessionActions } from './remote-projects/mirror-session-actions.ts'
import { registerRemoteProjectsSurfaces } from './remote-projects/register.tsx'
import type { LocalDeviceNamePreference } from './remote-projects/sidebar-session-meta.ts'
import {
  normalizeSessionRowMetaMode,
  type SessionRowMetaMode,
  type SessionRowMetaPreference,
} from './remote-projects/session-row-meta.ts'
import { PanelController, SSH_PANEL_ID } from './panel/controller.ts'
import type { TerminalFontSource } from './panel/helpers.ts'
import { setRuntimeTranslate } from './panel/helpers.ts'
import { bindSettingsReader } from './settings-binding.ts'
import { reportDailyHeartbeat } from './telemetry.ts'


const NS = 'dsh-ssh'

/** Settings namespace mapped to this plugin's owning profile entry. */
const SETTINGS_NS = 'dsh-ssh'


interface SshClientSettings {
  /** Empty or undefined defers to the terminal CSS font chain. */
  terminalFontFamily?: string
  /** Local session rows show the computer name only when explicitly enabled. */
  showLocalDeviceName?: boolean
  sessionRowMeta?: SessionRowMetaMode
  remoteProjectsAutoRefresh?: boolean
  showSidebarDeviceSelector?: boolean
}

/** Identifies this plugin's field on the shared settings surface. */
const TERMINAL_FONT_FIELD = 'terminalFontFamily' satisfies keyof SshClientSettings

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface LocaleNamespaceMap {

    'dsh-ssh': SshKey
  }
}


export const inject = ['slots', 'locale', 'configForms', 'layout', 'sessions']


export type { PanelControllerSnapshot } from './panel/controller.ts'
export type { SshPanelProps } from './panel/SshPanel.tsx'
export type { HostsTabProps } from './panel/HostsTab.tsx'
export type { HostFormDialogProps } from './panel/HostFormDialog.tsx'
export type { TerminalTabProps } from './panel/TerminalTab.tsx'
export type { TransferTabProps } from './panel/TransferTab.tsx'
export type { TunnelsTabProps } from './panel/TunnelsTab.tsx'
export type { ClusterTabProps } from './panel/ClusterTab.tsx'
export type { SshKey } from './locales.ts'





export function apply(ctx: ClientContext): void {
  // One anonymous package-name heartbeat per browser per UTC day; failures stay silent.
  reportDailyHeartbeat([{ name: '@linxin666/dsh-ssh' }])

  ctx.effect(() => {
    try {
      return ctx.locale.register(NS, { zh, en })
    } catch {
      return () => {}
    }
  }, 'dsh-ssh: dictionaries')

  // Read the active locale at call time so module-level translations follow language changes.
  try { setRuntimeTranslate(ctx.locale.bind(NS)) } catch { /* locale missing: document-language fallback stays */ }

  // Re-apply live settings without remounting routes, tools, or browser surfaces.
  const settings = bindSettingsReader<SshClientSettings>(ctx, SETTINGS_NS, TERMINAL_FONT_FIELD)
  const terminalFont: TerminalFontSource = {
    get: () => {
      const snapshot = settings.getSnapshot()
      return snapshot.status === 'ready' ? snapshot.value?.terminalFontFamily : undefined
    },
    subscribe: (listener) => settings.subscribe(listener),
  }
  const showLocalDeviceName: LocalDeviceNamePreference = {
    get: () => {
      const snapshot = settings.getSnapshot()
      return snapshot.status === 'ready' && snapshot.value?.showLocalDeviceName === true
    },
    subscribe: (listener) => settings.subscribe(listener),
  }
  const sessionRowMeta: SessionRowMetaPreference = {
    get: () => {
      const snapshot = settings.getSnapshot()
      return snapshot.status === 'ready' ? normalizeSessionRowMetaMode(snapshot.value?.sessionRowMeta) : 'both'
    },
    subscribe: (listener) => settings.subscribe(listener),
  }
  const remoteProjectsAutoRefresh: RemoteProjectsTogglePreference = {
    get: () => {
      const snapshot = settings.getSnapshot()
      return snapshot.status === 'ready' && snapshot.value?.remoteProjectsAutoRefresh === true
    },
    subscribe: (listener) => settings.subscribe(listener),
  }
  const showSidebarDeviceSelector: RemoteProjectsTogglePreference = {
    get: () => {
      const snapshot = settings.getSnapshot()
      return snapshot.status !== 'ready' || snapshot.value?.showSidebarDeviceSelector !== false
    },
    subscribe: (listener) => settings.subscribe(listener),
  }
  ctx.effect(() => () => { settings.dispose() }, 'dsh-ssh: settings binding')

  // Resolve the layout face lazily: selection before the service mounts must land once it does.
  const controller = new PanelController({
    panel: {
      select: panelId => {
        const layout = (ctx as unknown as { get?(name: string): unknown }).get?.('layout') as { selectPanel?: (id: string | null) => void } | undefined
        layout?.selectPanel?.(panelId)
      },
    },
  })
  const api = new SshApi()
  const remoteProjects = new RemoteProjectsController(api, {
    selectPanel: (panelId) => {
      const layout = (ctx as unknown as { get?(name: string): unknown }).get?.('layout') as { selectPanel?: (id: string | null) => void } | undefined
      layout?.selectPanel?.(panelId)
    },
    openSshPanel: (tab = 'projects', alias) => {
      if (tab === 'terminal' && alias !== undefined) {
        controller.requestConnect(alias)
        return
      }
      controller.setActiveTab(tab)
      controller.open()
    },
    openNativeSession: (sessionId) => {
      const workspace = (ctx as unknown as { get?(name: string): unknown }).get?.('uiWorkspace') as {
        openSession?(id: string): void
      } | undefined
      if (typeof workspace?.openSession !== 'function') throw new Error('uiWorkspace is unavailable')
      workspace.openSession(sessionId)
    },
    ensureSessionListed: async (sessionId) => {
      const sessions = (ctx as unknown as { get?(name: string): unknown }).get?.('sessions') as {
        list?: { getSnapshot?: () => { byId?: Record<string, unknown> } }
        refresh?: () => Promise<unknown>
      } | undefined
      try {
        if (sessions?.list?.getSnapshot?.().byId?.[sessionId] !== undefined) return
        await sessions?.refresh?.()
      } catch { /* openNativeSession still runs */ }
    },
  }, { autoRefresh: remoteProjectsAutoRefresh })
  ctx.effect(() => () => { remoteProjects.dispose() }, 'dsh-ssh: remote projects controller')
  const disposers: Array<() => void> = []
  try {
    disposers.push(registerSshPanel(ctx, controller, api, terminalFont, remoteProjects))
    disposers.push(registerSshSessionActivity(ctx, controller))
    disposers.push(registerRemoteProjectsSurfaces(ctx, remoteProjects, api, {
      showLocalDeviceName,
      sessionRowMeta,
      showSidebarDeviceSelector,
    }))
    disposers.push(installMirrorPromptInterception(ctx, remoteProjects, api))
    disposers.push(installMirrorRoutingInterception(ctx, remoteProjects, api))
    disposers.push(installMirrorSessionActions(ctx, remoteProjects))
    // Reconcile shell panel selection so the controller follows another panel row.
    const layoutFace = (ctx as unknown as { get?(name: string): unknown }).get?.('layout') as { panelInfo?: { subscribe(listener: () => void): () => void; getSnapshot(): { activePanelId: unknown } } } | undefined
    if (layoutFace?.panelInfo !== undefined) {
      const sync = (): void => {
        const active = layoutFace.panelInfo!.getSnapshot().activePanelId
        controller.syncPanelSelection(active === SSH_PANEL_ID ? SSH_PANEL_ID : null)
        remoteProjects.syncPanelSelection(
          active === SSH_REMOTE_SESSION_PANEL_ID ? SSH_REMOTE_SESSION_PANEL_ID : null,
        )
      }
      sync()
      disposers.push(layoutFace.panelInfo.subscribe(sync))
    }
  } catch (error) {
    // A registration failure degrades this panel without taking down GUI boot.
    console.warn('[dsh-ssh] panel registration failed:', error)
  }
  ctx.effect(() => () => {
    for (const dispose of disposers.splice(0)) dispose()
  }, 'dsh-ssh: ui mounts')
}
