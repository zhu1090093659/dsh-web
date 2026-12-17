





















import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-ui-slots/client'
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import type { SshApi } from './api.ts'
import { SSH_PANEL_ID, type PanelController } from './panel/controller.ts'
import { tt, type TerminalFontSource } from './panel/helpers.ts'
import { SshPanel } from './panel/SshPanel.tsx'
import type { RemoteProjectsController } from './remote-projects/controller.ts'
import {
  DIRECTORY_BROWSER_DIALOG_FACTORY,
  hasDirectoryBrowserFactory,
  type DirectoryDialogRenderProps,
  type RenderFactorySlotFn,
} from './panel/directory-dialog.ts'
import css from './panel/panel.module.css'


export { SSH_PANEL_ID }

/** Order after the shell's built-in and family panel rows. */
const PANEL_ORDER = 40

/**
 * Draw only the glyph inside the shell-owned row. `data-dsh-panel-entry` is
 * the sole DOM hook skins use to resolve the row's owning plugin.
 */
export function SshPanelIcon({ size }: { size: number; active: boolean }): React.ReactElement {
  return (
    <svg
      data-dsh-panel-entry={SSH_PANEL_ID}
      viewBox="0 0 16 16"
      width={size}
      height={size}
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <rect x="1.75" y="2.25" width="12.5" height="11.5" rx="1.75" />
      <path d="M4.25 5.25l2.75 2.75-2.75 2.75" />
      <path d="M8.5 10.75h3.25" />
    </svg>
  )
}

/** The layout mounts this page only while selected; the wrapper keeps the skin semantic anchor. */
export function SshPanelPage({ controller, api, terminalFont, renderFactorySlot, hasDirectoryDialog, remoteProjects }: {
  controller: PanelController
  api: SshApi
  terminalFont?: TerminalFontSource
  renderFactorySlot?: RenderFactorySlotFn
  hasDirectoryDialog?: () => boolean
  remoteProjects?: RemoteProjectsController
}): React.ReactElement {
  const canRenderDialog = renderFactorySlot !== undefined && (hasDirectoryDialog === undefined || hasDirectoryDialog())
  const renderDirectoryDialog = canRenderDialog
    ? (dialogProps: DirectoryDialogRenderProps) => renderFactorySlot!(
      DIRECTORY_BROWSER_DIALOG_FACTORY,
      {
        open: dialogProps.open,
        busy: dialogProps.busy,
        listDirectory: dialogProps.listDirectory,
        onOpen: dialogProps.onOpen,
        onClose: dialogProps.onClose,
      },
      { fallback: null },
    )
    : undefined
  return (
    <div className={css.view} data-dsh-ssh-view="" data-dsh-plugin="ssh">
      <SshPanel
        controller={controller}
        api={api}
        terminalFont={terminalFont}
        renderDirectoryDialog={renderDirectoryDialog}
        remoteProjects={remoteProjects}
      />
    </div>
  )
}


interface PanelFace {
  controller: PanelController
  api: SshApi
  terminalFont?: TerminalFontSource
  hasDirectoryDialog: () => boolean
  remoteProjects?: RemoteProjectsController
}

/**
 * Register both seats through ctx.slots.inject so load order cannot leave the
 * panel half-mounted; a shell that never declares a seat leaves it absent
 * without failing boot.
 */
export function registerSshPanel(
  ctx: ClientContext,
  controller: PanelController,
  api: SshApi,
  terminalFont?: TerminalFontSource,
  remoteProjects?: RemoteProjectsController,
): () => void {
  const slots = ctx.slots as {
    inject(key: string, callback: () => () => void): () => void
    register(options: Record<string, unknown>, component: unknown): () => void
  }
  const disposers: Array<() => void> = []

  disposers.push(slots.inject('sidebar.panellist', () => slots.register({
    name: 'sidebar.panellist',
    id: SSH_PANEL_ID,
    order: PANEL_ORDER,
    // The shell resolves the label on every locale change, so read the active language at call time.
    label: () => tt('entry.label'),
  }, SshPanelIcon)))

  disposers.push(slots.inject('main', () => slots.register({
    name: 'main',
    key: SSH_PANEL_ID,
    inject: (): PanelFace => ({
      controller,
      api,
      terminalFont,
      hasDirectoryDialog: () => hasDirectoryBrowserFactory(slots),
      remoteProjects,
    }),
  }, SshPanelPage as never)))

  return () => {
    for (const dispose of disposers.splice(0)) dispose()
  }
}
