import { useMemo } from 'react'
import type { ReactNode } from 'react'
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-ui-slots/client'
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import { TASK_BOARD_PANEL_ID, type BoardController } from '../core/controller.ts'
import { TaskBoard, type ProjectDirectoryDialogProps } from './board/TaskBoard.tsx'
import { seatsFromRenderSlot, TaskBoardSeatsProvider, type SlotRenderBinding } from './seats.tsx'
import { t } from './locales.ts'
import css from './board.module.css'

export { TASK_BOARD_PANEL_ID }

const PANEL_ORDER = 20

export function TaskBoardPanelIcon({ size }: { size: number; active: boolean }): React.ReactElement {
  return (
    <svg
      data-dsh-panel-entry={TASK_BOARD_PANEL_ID}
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
      <rect x="2" y="2.5" width="12" height="11" rx="1.5" />
      <path d="M2 6.5h12M6.5 6.5v7" />
    </svg>
  )
}

export const DIRECTORY_BROWSER_DIALOG_FACTORY = 'directory.browser.dialog'

type RenderFactorySlotFn = (
  name: string,
  props: Record<string, unknown>,
  options?: { readonly fallback?: ReactNode },
) => ReactNode

export interface WorkspaceDirectorySource {
  readonly listDirectory: (path?: string, signal?: AbortSignal) => Promise<unknown>
  readonly createDirectory?: (path: string, name: string) => Promise<string>
}

export function hasDirectoryBrowserFactory(slots: unknown): boolean {
  if (typeof slots !== 'object' || slots === null) return false
  const snapshot = (slots as { snapshot?: (root?: string) => unknown }).snapshot
  if (typeof snapshot !== 'function') return false
  try {
    const nodes = snapshot.call(slots, `factory:${DIRECTORY_BROWSER_DIALOG_FACTORY}`)
    return Array.isArray(nodes) && nodes.length > 0
  } catch {
    return false
  }
}

function readWorkspaceDirectorySource(ctx: ClientContext): WorkspaceDirectorySource | undefined {
  try {
    const raw = (ctx as unknown as { get?(name: string): unknown }).get?.('uiWorkspace')
    if (typeof raw !== 'object' || raw === null) return undefined
    const face = raw as {
      listDirectory?: (path?: string, signal?: AbortSignal) => Promise<unknown>
      createDirectory?: (path: string, name: string) => Promise<string>
    }
    if (typeof face.listDirectory !== 'function') return undefined
    return {
      listDirectory: (path, signal) => face.listDirectory!(path, signal),
      ...(typeof face.createDirectory === 'function'
        ? { createDirectory: (path: string, name: string) => face.createDirectory!(path, name) }
        : {}),
    }
  } catch {
    return undefined
  }
}

export function TaskBoardPanel({ controller, renderSlot, renderFactorySlot, directorySource, hasDirectoryDialog }: {
  controller: BoardController
  renderSlot?: SlotRenderBinding
  renderFactorySlot?: RenderFactorySlotFn
  directorySource?: WorkspaceDirectorySource
  hasDirectoryDialog?: () => boolean
}): ReactNode {
  const seats = useMemo(() => seatsFromRenderSlot(renderSlot), [renderSlot])
  const dialogAvailable = renderFactorySlot !== undefined
    && directorySource !== undefined
    && (hasDirectoryDialog === undefined || hasDirectoryDialog())
  const renderDirectoryDialog = useMemo(
    () => (dialogAvailable
      ? (dialogProps: ProjectDirectoryDialogProps): ReactNode => renderFactorySlot!(
        DIRECTORY_BROWSER_DIALOG_FACTORY,
        {
          open: dialogProps.open,
          busy: dialogProps.busy,
          listDirectory: directorySource!.listDirectory,
          ...(directorySource!.createDirectory === undefined ? {} : { createDirectory: directorySource!.createDirectory }),
          onOpen: dialogProps.onOpen,
          onClose: dialogProps.onClose,
        },
        { fallback: null },
      )
      : undefined),
    [dialogAvailable, directorySource, renderFactorySlot],
  )
  return (
    <div className={css.panel} data-dsh-taskboard-view="" data-dsh-plugin="task-board">
      <TaskBoardSeatsProvider value={seats}>
        <TaskBoard controller={controller} renderDirectoryDialog={renderDirectoryDialog} />
      </TaskBoardSeatsProvider>
    </div>
  )
}

interface PanelFace {
  controller: BoardController
  directorySource?: WorkspaceDirectorySource
  hasDirectoryDialog: () => boolean
}

export function registerTaskBoardPanel(ctx: ClientContext, controller: BoardController): () => void {
  const slots = ctx.slots as {
    inject(key: string, callback: () => () => void): () => void
    register(options: Record<string, unknown>, component: unknown): () => void
  }
  const disposers: Array<() => void> = []

  disposers.push(slots.inject('sidebar.panellist', () => slots.register({
    name: 'sidebar.panellist',
    id: TASK_BOARD_PANEL_ID,
    order: PANEL_ORDER,
    label: () => t('entry.label'),
  }, TaskBoardPanelIcon)))

  disposers.push(slots.inject('main', () => slots.register({
    name: 'main',
    key: TASK_BOARD_PANEL_ID,
    children: {
      'task-board.detail.section': { kind: 'list', scope: 'root' },
      'task-board.card.decoration': { kind: 'list', scope: 'root' },
      'task-board.compose.section': { kind: 'list', scope: 'root' },
    },
    inject: (): PanelFace => ({
      controller,
      directorySource: readWorkspaceDirectorySource(ctx),
      hasDirectoryDialog: () => hasDirectoryBrowserFactory(slots),
    }),
  }, TaskBoardPanel as never)))

  return () => {
    for (const dispose of disposers.splice(0)) dispose()
  }
}
