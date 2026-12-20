import { type ReactNode, useCallback, useRef, useState, useSyncExternalStore } from 'react'
import {
  Button,
  IconArchiveOutlineRegular,
  IconEllipsisOutlineRegular,
  IconPinFillRegular,
  IconPinOutlineRegular,
  IconUnarchiveOutlineRegular,
  Modal,
  Tooltip,
  writeClipboard,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { RemoteDeviceSnapshot, RemoteSessionSummary } from '../../protocol.ts'
import { tt } from '../panel/helpers.ts'
import type { RemoteArchiveActivityItem, RemoteProjectsController } from './controller.ts'
import { activeArchiveFailure, errorCodeOf, errorMessageOf, wsLabel } from './session-action-utils.ts'
import css from './remote-projects.module.css'

export const SSH_REMOTE_SESSION_MENU_TARGET = 'sshRemoteSession' as const

export interface RemoteSessionMenuTargetValue {
  readonly alias: string
  readonly sessionId: string
  readonly displayTitle: string
}

export interface RemoteSessionMenuTarget {
  readonly kind: typeof SSH_REMOTE_SESSION_MENU_TARGET
  readonly value: RemoteSessionMenuTargetValue
}

interface ObservableSource {
  getSnapshot(): unknown
  subscribe(listener: () => void): () => void
}

export interface RemoteMenuActionView {
  id: string
  label: string
  commandId?: string
  disabled?: boolean
  icon?: { key: string }
  separatorBefore?: boolean
  afterContent?: boolean
  failureLabel?: string
  run?: () => void | Promise<void>
}

interface RemoteMenuContribution {
  id: string
  target: string
  order: number
  observe?(target: RemoteSessionMenuTargetValue): readonly ObservableSource[]
  resolve(target: RemoteSessionMenuTargetValue, signal: AbortSignal): readonly RemoteMenuActionView[]
}

export interface RemoteContextMenusFace {
  readonly opener: { getSnapshot(): string | null; subscribe(listener: () => void): () => void }
  open(target: { kind: string; value: unknown }, point: { x: number; y: number }, options?: { opener: string }): void
  close(): void
  notify(text: string, success?: boolean, action?: { label: string; run: () => void | Promise<void>; failureLabel: string }): void
  register(contribution: RemoteMenuContribution): () => void
}

export const NOOP_OPENER_STORE = {
  getSnapshot: (): string | null => null,
  subscribe: (_listener: () => void): (() => void) => () => {},
}

export function resolveContextMenus(ctx: unknown): RemoteContextMenusFace | undefined {
  if (ctx === null || typeof ctx !== 'object') return undefined
  const face = ctx as { get?: (name: string) => unknown; contextMenus?: unknown }
  let value: unknown
  if (typeof face.get === 'function') {
    try { value = face.get('contextMenus') } catch { value = undefined }
  }
  if (value === undefined) {
    try { value = face.contextMenus } catch { value = undefined }
  }
  if (value === null || typeof value !== 'object') return undefined
  const candidate = value as { open?: unknown; register?: unknown }
  if (typeof candidate.open !== 'function' || typeof candidate.register !== 'function') return undefined
  return value as RemoteContextMenusFace
}

export function buildRemoteSessionMenuTarget(alias: string, sessionId: string, displayTitle: string): RemoteSessionMenuTarget {
  return { kind: SSH_REMOTE_SESSION_MENU_TARGET, value: { alias, sessionId, displayTitle } }
}

export function findRemoteSessionEntry(
  controller: RemoteProjectsController,
  alias: string,
  sessionId: string,
): { dev: RemoteDeviceSnapshot; session: RemoteSessionSummary; projectTitle: string } | undefined {
  const dev = controller.getSnapshot().devices.find(d => d.alias === alias)
  if (dev === undefined) return undefined
  for (const proj of dev.projects) {
    const found = proj.sessions.find(s => s.id === sessionId)
    if (found !== undefined) return { dev, session: found, projectTitle: proj.title }
  }
  const ungrouped = dev.ungroupedSessions.find(s => s.id === sessionId)
  if (ungrouped !== undefined) return { dev, session: ungrouped, projectTitle: '' }
  return undefined
}

export function remoteSessionUnread(
  dev: RemoteDeviceSnapshot,
  sessionId: string,
  isViewed: boolean,
): { unread: boolean; failed: boolean } {
  const rec = dev.reading?.[sessionId]
  if (rec === undefined) return { unread: false, failed: false }
  const unread = !isViewed && (rec.manualUnread || rec.completedTurn > rec.readTurn)
  return { unread, failed: unread && rec.failed }
}

function toggleSessionMenu(
  menus: RemoteContextMenusFace,
  target: RemoteSessionMenuTarget,
  point: { x: number; y: number },
  openerId: string,
): void {
  if (menus.opener.getSnapshot() === openerId) {
    menus.close()
    return
  }
  menus.open(target, point, { opener: openerId })
}

function notifyArchivedResult(
  menus: RemoteContextMenusFace | undefined,
  controller: RemoteProjectsController,
  ctx: unknown,
  alias: string,
  sessionId: string,
  stopped: boolean,
): void {
  const text = tt(stopped ? 'projects.sessionOps.stoppedAndArchived' : 'projects.sessionOps.archived')
  menus?.notify(text, true, {
    label: wsLabel(ctx, 'toast.archivedUndo', undefined, 'projects.sessionOps.undo'),
    run: () => controller.unarchiveRemoteSession(alias, sessionId),
    failureLabel: tt('projects.sessionOps.unarchiveFailed'),
  })
}

export async function runRemotePinAction(
  ctx: unknown,
  menus: RemoteContextMenusFace | undefined,
  controller: RemoteProjectsController,
  alias: string,
  sessionId: string,
  nextPinned: boolean,
): Promise<void> {
  try {
    await controller.pinRemoteSession(alias, sessionId, nextPinned)
  } catch {
    const label = wsLabel(
      ctx,
      nextPinned ? 'toast.pinFailed' : 'toast.unpinFailed',
      undefined,
      nextPinned ? 'projects.sessionOps.pinFailed' : 'projects.sessionOps.unpinFailed',
    )
    menus?.notify(label, false)
  }
}

export async function runRemoteArchiveAction(
  ctx: unknown,
  menus: RemoteContextMenusFace | undefined,
  controller: RemoteProjectsController,
  target: { alias: string; sessionId: string; displayTitle: string },
): Promise<void> {
  try {
    await controller.archiveRemoteSession(target.alias, target.sessionId, false)
    notifyArchivedResult(menus, controller, ctx, target.alias, target.sessionId, false)
  } catch (error) {
    const active = activeArchiveFailure(error)
    if (active !== undefined) {
      controller.requestRemoteArchiveConfirm({
        alias: target.alias,
        sessionId: target.sessionId,
        displayTitle: target.displayTitle,
        activity: active.activity,
      })
      return
    }
    menus?.notify(wsLabel(ctx, 'toast.workspaceSessionsArchiveFailed', undefined, 'projects.sessionOps.archiveFailed'), false)
  }
}

export async function runRemoteUnarchiveAction(
  menus: RemoteContextMenusFace | undefined,
  controller: RemoteProjectsController,
  alias: string,
  sessionId: string,
): Promise<void> {
  try {
    await controller.unarchiveRemoteSession(alias, sessionId)
  } catch {
    menus?.notify(tt('projects.sessionOps.unarchiveFailed'), false)
  }
}

export async function runRemoteToggleUnreadAction(
  ctx: unknown,
  menus: RemoteContextMenusFace | undefined,
  controller: RemoteProjectsController,
  dev: RemoteDeviceSnapshot,
  sessionId: string,
  isViewed: boolean,
): Promise<void> {
  const current = remoteSessionUnread(dev, sessionId, isViewed).unread
  try {
    const completedTurn = dev.reading?.[sessionId]?.completedTurn
    await controller.markRemoteReading(
      dev.alias,
      sessionId,
      current ? 'mark-read' : 'mark-unread',
      current ? completedTurn : undefined,
    )
  } catch {
    menus?.notify(wsLabel(ctx, 'toast.readingFailed', undefined, 'projects.sessionOps.readingFailed'), false)
  }
}

export async function runRemoteForkAction(
  ctx: unknown,
  menus: RemoteContextMenusFace | undefined,
  controller: RemoteProjectsController,
  alias: string,
  sessionId: string,
): Promise<void> {
  try {
    await controller.forkRemoteSession(alias, sessionId, { allowMigration: false })
  } catch (error) {
    const code = errorCodeOf(error)
    if (code === 'session/migration-required') {
      menus?.notify(wsLabel(ctx, 'toast.forkRequiresOpen', undefined, 'projects.sessionOps.forkFailed'), false)
    } else if (code === 'session/fork-unavailable') {
      menus?.notify(tt('projects.sessionOps.noCompletedTurn'), false)
    } else {
      menus?.notify(wsLabel(ctx, 'shortcut.forkFailed', undefined, 'projects.sessionOps.forkFailed'), false)
    }
  }
}

export async function runRemoteCopyIdAction(
  ctx: unknown,
  menus: RemoteContextMenusFace | undefined,
  sessionId: string,
): Promise<void> {
  const ok = await writeClipboard(sessionId)
  menus?.notify(
    wsLabel(
      ctx,
      ok ? 'toast.sessionIdCopied' : 'toast.sessionIdCopyFailed',
      undefined,
      ok ? 'projects.sessionOps.sessionIdCopied' : 'projects.sessionOps.sessionIdCopyFailed',
    ),
    ok,
  )
}
export function registerRemoteSessionMenus(
  ctx: unknown,
  menus: RemoteContextMenusFace,
  controller: RemoteProjectsController,
): () => void {
  const localeStore = (ctx as { locale?: ObservableSource } | null | undefined)?.locale
  const extraSources: ObservableSource[] =
    localeStore !== undefined && typeof localeStore.subscribe === 'function' ? [localeStore] : []
  const disposers: Array<() => void> = []
  const register = (contribution: RemoteMenuContribution): void => {
    try { disposers.push(menus.register(contribution)) } catch { /* duplicate or unavailable menu target */ }
  }

  register({
    id: 'ssh-remote.pin',
    target: SSH_REMOTE_SESSION_MENU_TARGET,
    order: 100,
    observe: () => [controller, ...extraSources],
    resolve: (target) => {
      const found = findRemoteSessionEntry(controller, target.alias, target.sessionId)
      if (found?.session.archived === true) return []
      const pinned = found?.session.pinned ?? false
      return [{
        id: 'pin',
        label: wsLabel(ctx, pinned ? 'menu.unpinSession' : 'menu.pinSession', undefined, pinned ? 'projects.sessionOps.unpin' : 'projects.sessionOps.pin'),
        icon: { key: pinned ? 'workspace.unpin' : 'workspace.pin' },
        run: () => runRemotePinAction(ctx, menus, controller, target.alias, target.sessionId, !pinned),
      }]
    },
  })

  register({
    id: 'ssh-remote.rename',
    target: SSH_REMOTE_SESSION_MENU_TARGET,
    order: 200,
    observe: () => [controller, ...extraSources],
    resolve: (target) => {
      const found = findRemoteSessionEntry(controller, target.alias, target.sessionId)
      return [{
        id: 'rename',
        label: wsLabel(ctx, 'rename', undefined, 'projects.sessionOps.rename'),
        icon: { key: 'workspace.rename' },
        commandId: 'session.rename',
        run: () => {
          controller.requestRemoteRename({
            alias: target.alias,
            sessionId: target.sessionId,
            displayTitle: found !== undefined ? found.session.title.trim() : target.displayTitle,
            projectPath: found?.session.cwd ?? '',
            projectTitle: found?.projectTitle ?? '',
          })
        },
      }]
    },
  })

  register({
    id: 'ssh-remote.read-state',
    target: SSH_REMOTE_SESSION_MENU_TARGET,
    order: 250,
    observe: () => [controller, ...extraSources],
    resolve: (target) => {
      const found = findRemoteSessionEntry(controller, target.alias, target.sessionId)
      if (found === undefined || found.session.archived) return []
      const snap = controller.getSnapshot()
      const viewed = snap.activeMirrorKey === `${target.alias}:${target.sessionId}`
        || (snap.panelActive && snap.activeSession?.alias === target.alias && snap.activeSession?.sessionId === target.sessionId)
      const { unread } = remoteSessionUnread(found.dev, target.sessionId, viewed)
      const ready = found.dev.hostTurnAvailable !== false
      return [{
        id: 'mark',
        label: wsLabel(ctx, unread ? 'menu.markRead' : 'menu.markUnread', undefined, unread ? 'projects.sessionOps.markRead' : 'projects.sessionOps.markUnread'),
        icon: { key: unread ? 'workspace.markRead' : 'workspace.markUnread' },
        commandId: 'session.toggleRead',
        disabled: !ready,
        run: () => runRemoteToggleUnreadAction(ctx, menus, controller, found.dev, target.sessionId, viewed),
      }]
    },
  })

  register({
    id: 'ssh-remote.fork',
    target: SSH_REMOTE_SESSION_MENU_TARGET,
    order: 300,
    observe: () => [controller, ...extraSources],
    resolve: (target) => {
      const found = findRemoteSessionEntry(controller, target.alias, target.sessionId)
      return [{
        id: 'fork',
        label: wsLabel(ctx, 'menu.fork', undefined, 'projects.sessionOps.fork'),
        icon: { key: 'workspace.fork' },
        commandId: 'session.fork',
        disabled: found?.session.blank === true,
        run: () => runRemoteForkAction(ctx, menus, controller, target.alias, target.sessionId),
      }]
    },
  })

  register({
    id: 'ssh-remote.id',
    target: SSH_REMOTE_SESSION_MENU_TARGET,
    order: 450,
    observe: () => [controller, ...extraSources],
    resolve: (target) => [{
      id: 'copy',
      label: wsLabel(ctx, 'menu.sessionId', undefined, 'projects.sessionOps.sessionId'),
      icon: { key: 'workspace.copy' },
      separatorBefore: true,
      run: () => runRemoteCopyIdAction(ctx, menus, target.sessionId),
    }],
  })

  register({
    id: 'ssh-remote.archive',
    target: SSH_REMOTE_SESSION_MENU_TARGET,
    order: 600,
    observe: () => [controller, ...extraSources],
    resolve: (target) => {
      const found = findRemoteSessionEntry(controller, target.alias, target.sessionId)
      const restoring = found?.session.archived ?? false
      return [{
        id: 'archive',
        label: wsLabel(ctx, restoring ? 'menu.unarchiveSession' : 'menu.archiveSession', undefined, restoring ? 'projects.sessionOps.unarchive' : 'projects.sessionOps.archive'),
        icon: { key: restoring ? 'workspace.unarchive' : 'workspace.archive' },
        separatorBefore: true,
        afterContent: true,
        ...(restoring ? {} : { commandId: 'session.archive' }),
        run: () => restoring
          ? runRemoteUnarchiveAction(menus, controller, target.alias, target.sessionId)
          : runRemoteArchiveAction(ctx, menus, controller, target),
      }]
    },
  })

  return () => { for (const dispose of disposers.splice(0)) dispose() }
}
export interface RemoteSessionRowActionStripProps {
  dev: RemoteDeviceSnapshot
  session: RemoteSessionSummary
  displayTitle: string
  ctx?: unknown
  menus?: RemoteContextMenusFace
  controller: RemoteProjectsController
  menuOpener: string
  menuOpen: boolean
}

export function RemoteSessionRowActionStrip({
  dev,
  session,
  displayTitle,
  ctx,
  menus,
  controller,
  menuOpener,
  menuOpen,
}: RemoteSessionRowActionStripProps): ReactNode {
  if (session.blank) return null
  const pinned = session.pinned && !session.archived
  const target = buildRemoteSessionMenuTarget(dev.alias, session.id, session.title)
  const menuAria = wsLabel(ctx, 'actions.session.aria', { name: displayTitle }, 'projects.sessionOps.menuAria', { name: displayTitle })
  const pinLabel = wsLabel(ctx, pinned ? 'menu.unpinSession' : 'menu.pinSession', undefined, pinned ? 'projects.sessionOps.unpin' : 'projects.sessionOps.pin')
  const pinTooltip = wsLabel(ctx, pinned ? 'actions.unpin' : 'actions.pin', undefined, pinned ? 'projects.sessionOps.unpin' : 'projects.sessionOps.pin')
  const archiveLabel = wsLabel(
    ctx,
    session.archived ? 'menu.unarchiveSession' : 'menu.archiveSession',
    undefined,
    session.archived ? 'projects.sessionOps.unarchive' : 'projects.sessionOps.archive',
  )
  const archiveTooltip = wsLabel(
    ctx,
    session.archived ? 'actions.unarchive' : 'actions.archive',
    undefined,
    session.archived ? 'projects.sessionOps.unarchive' : 'projects.sessionOps.archive',
  )

  return (
    <span
      className={css.sessionActions}
      data-ssh-session-actions=""
      onClick={event => { event.stopPropagation() }}
      onPointerDown={event => { event.stopPropagation() }}
    >
      <button
        type="button"
        className={css.sessionMenuBtn}
        data-context-menu-trigger=""
        data-ssh-session-menu=""
        aria-label={menuAria}
        aria-haspopup="menu"
        aria-expanded={menuOpen}
        onPointerDown={event => { event.stopPropagation() }}
        onClick={(event) => {
          event.stopPropagation()
          event.currentTarget.focus({ preventScroll: true })
          if (menus === undefined) return
          const rect = event.currentTarget.getBoundingClientRect()
          toggleSessionMenu(menus, target, { x: rect.left, y: rect.bottom }, menuOpener)
        }}
      >
        <IconEllipsisOutlineRegular />
      </button>
      <span className={css.sessionQuickActions}>
        <Tooltip label={archiveTooltip} side="bottom" align="end" delayMs={500} portal>
          <button
            type="button"
            className={css.sessionIconBtn}
            aria-label={archiveLabel}
            data-ssh-session-archive-btn={session.archived ? 'unarchive' : 'archive'}
            onClick={(event) => {
              event.stopPropagation()
              if (session.archived) void runRemoteUnarchiveAction(menus, controller, dev.alias, session.id)
              else void runRemoteArchiveAction(ctx, menus, controller, { alias: dev.alias, sessionId: session.id, displayTitle })
            }}
          >
            {session.archived ? <IconUnarchiveOutlineRegular size={14} /> : <IconArchiveOutlineRegular size={14} />}
          </button>
        </Tooltip>
        {!session.archived && (
          <Tooltip label={pinTooltip} side="bottom" align="end" delayMs={500} portal>
            <button
              type="button"
              className={`${css.sessionIconBtn} ${css.sessionIconBtnPinned}`}
              aria-label={pinLabel}
              data-ssh-session-pin-btn={pinned ? 'unpin' : 'pin'}
              onClick={(event) => {
                event.stopPropagation()
                void runRemotePinAction(ctx, menus, controller, dev.alias, session.id, !pinned)
              }}
            >
              {pinned ? <IconPinFillRegular size={14} /> : <IconPinOutlineRegular size={14} />}
            </button>
          </Tooltip>
        )}
      </span>
    </span>
  )
}

function activityLine(ctx: unknown, entry: RemoteArchiveActivityItem): string {
  const items = entry.items ?? []
  const n = items.length
  const names = items
    .map(item => item.label ?? item.id ?? '')
    .filter(text => text !== '')
    .join(wsLabel(ctx, 'archive.confirm.listSeparator', undefined, 'projects.sessionOps.archiveConfirmListSeparator'))
  const plural = n === 1 ? 'one' : 'other'
  switch (entry.kind) {
    case 'turn':
      return wsLabel(ctx, 'archive.confirm.turn', undefined, 'projects.sessionOps.archiveConfirmTurn')
    case 'subagent':
      return wsLabel(ctx, `archive.confirm.subagents.${plural}`, { n, names }, 'projects.sessionOps.archiveConfirmItems', { n, names })
    case 'job':
      return wsLabel(ctx, `archive.confirm.jobs.${plural}`, { n, names }, 'projects.sessionOps.archiveConfirmItems', { n, names })
    case 'schedule':
      return wsLabel(ctx, `archive.confirm.schedules.${plural}`, { n, names }, 'projects.sessionOps.archiveConfirmItems', { n, names })
    default:
      return wsLabel(ctx, `archive.confirm.other.${plural}`, { kind: entry.kind, n }, 'projects.sessionOps.archiveConfirmItems', { n, names: entry.kind })
  }
}

function RemoteRenameDialog({
  controller,
  ctx,
  request,
}: {
  controller: RemoteProjectsController
  ctx: unknown
  request: NonNullable<ReturnType<RemoteProjectsController['getSnapshot']>['renameRequest']>
}): ReactNode {
  const [draft, setDraft] = useState(request.displayTitle)
  const [renaming, setRenaming] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const composingRef = useRef(false)
  const trimmed = draft.trim()
  const blocked = renaming || trimmed === ''
  const close = useCallback((): void => {
    if (renaming) return
    controller.closeRemoteRename()
  }, [controller, renaming])
  const confirm = useCallback((): void => {
    if (blocked) return
    setRenaming(true)
    setError(null)
    controller.renameRemoteSession(request.alias, request.sessionId, trimmed).then(
      () => { setRenaming(false); controller.closeRemoteRename() },
      (reason: unknown) => { setRenaming(false); setError(errorMessageOf(reason)) },
    )
  }, [blocked, controller, request.alias, request.sessionId, trimmed])

  return (
    <Modal
      open={true}
      onClose={close}
      closeLabel={wsLabel(ctx, 'close', undefined, 'projects.sessionOps.close')}
      title={wsLabel(ctx, 'rename.session.title', undefined, 'projects.sessionOps.renameTitle')}
      footer={(
        <>
          <Button variant="outline" disabled={renaming} onClick={close}>{wsLabel(ctx, 'cancel', undefined, 'projects.sessionOps.cancel')}</Button>
          <Button variant="primary" disabled={blocked} onClick={confirm}>{wsLabel(ctx, 'rename', undefined, 'projects.sessionOps.rename')}</Button>
        </>
      )}
    >
      <input
        className={css.sessionRenameInput}
        value={draft}
        aria-label={wsLabel(ctx, 'field.sessionName', undefined, 'projects.sessionOps.renameField')}
        data-modal-autofocus={true}
        data-ssh-session-rename-input=""
        disabled={renaming}
        onFocus={event => { event.target.select() }}
        onChange={(event) => { setDraft(event.target.value); setError(null) }}
        onCompositionStart={() => { composingRef.current = true }}
        onCompositionEnd={() => { composingRef.current = false }}
        onKeyDown={(event) => {
          if (event.key === 'Enter' && !composingRef.current) {
            event.preventDefault()
            confirm()
          }
        }}
      />
      {error !== null && <div className={css.sessionRenameError} role="alert">{error}</div>}
    </Modal>
  )
}

function RemoteArchiveConfirmDialog({
  controller,
  ctx,
  menus,
  request,
}: {
  controller: RemoteProjectsController
  ctx: unknown
  menus?: RemoteContextMenusFace
  request: NonNullable<ReturnType<RemoteProjectsController['getSnapshot']>['archiveConfirmRequest']>
}): ReactNode {
  const [archiving, setArchiving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const close = useCallback((): void => {
    if (archiving) return
    controller.closeRemoteArchiveConfirm()
  }, [controller, archiving])
  const confirm = useCallback((): void => {
    setArchiving(true)
    setError(null)
    controller.archiveRemoteSession(request.alias, request.sessionId, true).then(
      () => {
        setArchiving(false)
        controller.closeRemoteArchiveConfirm()
        notifyArchivedResult(menus, controller, ctx, request.alias, request.sessionId, true)
      },
      (reason: unknown) => { setArchiving(false); setError(errorMessageOf(reason)) },
    )
  }, [controller, ctx, menus, request.alias, request.sessionId])

  return (
    <Modal
      open={true}
      onClose={close}
      closeLabel={wsLabel(ctx, 'close', undefined, 'projects.sessionOps.close')}
      title={wsLabel(ctx, 'archive.confirm.title', undefined, 'projects.sessionOps.archiveConfirmTitle')}
      description={wsLabel(
        ctx,
        'archive.confirm.desc',
        { title: request.displayTitle },
        'projects.sessionOps.archiveConfirmDesc',
        { title: request.displayTitle },
      )}
      footer={(
        <>
          <Button variant="outline" disabled={archiving} onClick={close}>{wsLabel(ctx, 'cancel', undefined, 'projects.sessionOps.cancel')}</Button>
          <Button variant="outline" className={css.sessionArchiveDeleteBtn} disabled={archiving} onClick={confirm}>
            {wsLabel(ctx, 'archive.confirm.action', undefined, 'projects.sessionOps.archiveConfirmAction')}
          </Button>
        </>
      )}
    >
      <ul className={css.sessionArchiveActivity} aria-label={wsLabel(ctx, 'archive.confirm.activity', undefined, 'projects.sessionOps.archiveConfirmActivity')}>
        {request.activity.map((entry, index) => (
          <li key={`${entry.kind}-${String(index)}`}>{activityLine(ctx, entry)}</li>
        ))}
      </ul>
      {archiving && (
        <div className={css.sessionArchiveStatus} role="status">
          {wsLabel(ctx, 'archive.confirm.pending', undefined, 'projects.sessionOps.archiveConfirmPending')}
        </div>
      )}
      {error !== null && <div className={css.sessionRenameError} role="alert">{error}</div>}
    </Modal>
  )
}

export function RemoteSessionDialogsHost({
  controller,
  ctx,
  menus,
}: {
  controller: RemoteProjectsController
  ctx?: unknown
  menus?: RemoteContextMenusFace
}): ReactNode {
  const snap = useSyncExternalStore(controller.subscribe, controller.getSnapshot)
  return (
    <>
      {snap.renameRequest !== null && (
        <RemoteRenameDialog
          key={`${snap.renameRequest.alias}:${snap.renameRequest.sessionId}`}
          controller={controller}
          ctx={ctx}
          request={snap.renameRequest}
        />
      )}
      {snap.archiveConfirmRequest !== null && (
        <RemoteArchiveConfirmDialog
          key={`${snap.archiveConfirmRequest.alias}:${snap.archiveConfirmRequest.sessionId}`}
          controller={controller}
          ctx={ctx}
          menus={menus}
          request={snap.archiveConfirmRequest}
        />
      )}
    </>
  )
}
