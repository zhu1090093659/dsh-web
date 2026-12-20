/**
 * Remote workspaces and sessions rendered into the shell's Workspaces list,
 * using the same row shapes as local workspaces and sessions.
 */

import { Fragment, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent, type ReactNode, useCallback, useEffect, useId, useRef, useState, useSyncExternalStore } from 'react'
import { createPortal } from 'react-dom'
import {
  IconFolderCloseRegular,
  IconFolderOpenRegular,
  IconNewChatOutlineRegular,
  IconPinFillRegular,
  IconTriangleRightFillRegular,
  StateDot,
  relativeTime,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { RemoteDeviceSnapshot, RemoteDirEntry, RemoteProjectSummary, RemoteSessionSummary } from '../../protocol.ts'
import type { SshApi } from '../api.ts'
import { tt } from '../panel/helpers.ts'
import type { RemoteProjectsController } from './controller.ts'
import type { SessionMetaCache } from './session-meta.ts'
import type { RemoteSidebarOrderBy, RemoteSidebarViewState, RemoteSidebarViewStore } from './workspace-view-state.ts'
import { SessionMetaLine, useSessionMeta, useSessionRowMetaMode } from './session-meta-line.tsx'
import { selectSessionRowMeta, sessionRowMetaShowsDevice, type SessionRowMetaPreference } from './session-row-meta.ts'
import { deviceTooltip, statusDotClass } from './device-status.ts'
import { wsLabel } from './session-action-utils.ts'
import {
  NOOP_OPENER_STORE,
  RemoteSessionRowActionStrip,
  buildRemoteSessionMenuTarget,
  remoteSessionUnread,
  type RemoteContextMenusFace,
} from './session-row-actions.tsx'
import css from './remote-projects.module.css'

function FolderIcon(): ReactNode {
  return (
    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path
        d="M2 4.2A1.2 1.2 0 0 1 3.2 3h3l1.4 1.5h5.2A1.2 1.2 0 0 1 14 5.7v6.1a1.2 1.2 0 0 1-1.2 1.2H3.2A1.2 1.2 0 0 1 2 11.8V4.2Z"
        stroke="currentColor"
        strokeWidth="1.25"
        strokeLinejoin="round"
      />
    </svg>
  )
}

function formatRelativeTime(timestampMs: number): string {
  if (!Number.isFinite(timestampMs) || timestampMs <= 0) return ''
  const { unit, n } = relativeTime(timestampMs, Date.now())
  switch (unit) {
    case 'now': return tt('projects.time.justNow')
    case 'minutes': return tt('projects.time.minutes', { count: n })
    case 'hours': return tt('projects.time.hours', { count: n })
    case 'days': return tt('projects.time.days', { count: n })
    case 'months': return tt('projects.time.months', { count: n })
    case 'years': return tt('projects.time.years', { count: n })
  }
}

function normalizeAbsolutePosixPath(raw: string): string {
  const parts = raw.split('/')
  const stack: string[] = []
  for (const part of parts) {
    if (part === '' || part === '.') continue
    if (part === '..') {
      stack.pop()
    } else {
      stack.push(part)
    }
  }
  return '/' + stack.join('/')
}

function sortDirEntries(list: RemoteDirEntry[]): RemoteDirEntry[] {
  return list
    .filter(e => e.type === 'dir' && e.name !== '.' && e.name !== '..')
    .sort((a, b) => {
      const aHidden = a.name.startsWith('.')
      const bHidden = b.name.startsWith('.')
      if (aHidden !== bHidden) return aHidden ? 1 : -1
      return a.name.localeCompare(b.name)
    })
}

function sessionDisplayTitle(session: RemoteSessionSummary): string {
  return session.blank ? tt('projects.session.draft') : (session.title.trim() || tt('projects.session.untitled'))
}

function openSession(controller: RemoteProjectsController, dev: RemoteDeviceSnapshot, proj: RemoteProjectSummary, session: RemoteSessionSummary): void {
  const target = {
    alias: dev.alias,
    projectPath: proj.path,
    projectTitle: proj.title,
    sessionId: session.id,
    sessionTitle: sessionDisplayTitle(session),
  }
  if (!controller.canMirrorRemoteSession()) {
    controller.openRemoteSession(target)
    return
  }
  void controller.openRemoteSessionMirrored(target).then((opened) => {
    if (!opened) controller.openRemoteSession(target)
  }).catch(() => {
    controller.openRemoteSession(target)
  })
}

function deriveDeviceHomeFallback(device: RemoteDeviceSnapshot | undefined): string {
  const dshHome = device?.dshHome?.trim()
  if (dshHome !== undefined && dshHome.startsWith('/')) {
    const clean = normalizeAbsolutePosixPath(dshHome)
    if (clean.endsWith('/.dsh') && clean.length > 5) {
      return clean.slice(0, -5) || '/'
    }
    const idx = clean.lastIndexOf('/')
    if (idx > 0) return clean.slice(0, idx)
  }
  return '/'
}

interface AddRemoteProjectDialogProps {
  controller: RemoteProjectsController
  api: SshApi
  devices: RemoteDeviceSnapshot[]
  defaultAlias: string | null
}

interface DirectoryCrumb {
  label: string
  path: string
}

function directoryCrumbs(dir: string): DirectoryCrumb[] {
  const crumbs: DirectoryCrumb[] = [{ label: '/', path: '/' }]
  let current = ''
  for (const part of dir.split('/')) {
    if (part === '') continue
    current += `/${part}`
    crumbs.push({ label: part, path: current })
  }
  return crumbs
}

function parentDirectory(dir: string): string {
  if (dir === '/') return '/'
  const idx = dir.lastIndexOf('/')
  return idx <= 0 ? '/' : dir.slice(0, idx)
}

function resolveInputPath(rawInput: string, homeDir: string | null, browsedDir: string | null): string {
  const trimmed = rawInput.trim()
  if (trimmed === '') return ''
  if (trimmed === '~' || trimmed.startsWith('~/')) {
    if (homeDir === null) return ''
    return normalizeAbsolutePosixPath(trimmed === '~' ? homeDir : `${homeDir}/${trimmed.slice(2)}`)
  }
  if (trimmed.startsWith('/')) return normalizeAbsolutePosixPath(trimmed)
  const base = browsedDir ?? homeDir
  return base === null ? '' : normalizeAbsolutePosixPath(`${base}/${trimmed}`)
}

function HomeIcon(): ReactNode {
  return (
    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path
        d="M2.5 7.2 8 2.8l5.5 4.4M4 6.2v6.6a.7.7 0 0 0 .7.7h2.1V10h2.4v3.5h2.1a.7.7 0 0 0 .7-.7V6.2"
        stroke="currentColor"
        strokeWidth="1.25"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  )
}

function AddRemoteProjectDialog({ controller, api, devices, defaultAlias }: AddRemoteProjectDialogProps): ReactNode {
  const [alias, setAlias] = useState(defaultAlias ?? devices[0]?.alias ?? '')
  const [pathInput, setPathInput] = useState('')
  const [browsedDir, setBrowsedDir] = useState<string | null>(null)
  const [homeDir, setHomeDir] = useState<string | null>(null)
  const [titleInput, setTitleInput] = useState('')
  const [browsing, setBrowsing] = useState(false)
  const [browseError, setBrowseError] = useState<string | null>(null)
  const [entries, setEntries] = useState<RemoteDirEntry[]>([])
  const [showHidden, setShowHidden] = useState(false)
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState<string | null>(null)
  const browseToken = useRef(0)
  const pathFieldId = useId()

  useEffect(() => {
    if (alias === '' && devices.length > 0) {
      setAlias(defaultAlias ?? devices[0]!.alias)
    }
  }, [alias, defaultAlias, devices])

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.stopPropagation()
        controller.closeAddProjectDialog()
      }
    }
    document.addEventListener('keydown', onKeyDown, true)
    return () => { document.removeEventListener('keydown', onKeyDown, true) }
  }, [controller])

  const resolveRemoteHome = async (targetAlias: string): Promise<string> => {
    const device = devices.find(d => d.alias === targetAlias)
    if (typeof api.exec === 'function') {
      try {
        const res = await api.exec(targetAlias, 'printf "%s" "$HOME"', 5000)
        const out = res.stdout.trim()
        if (res.exitCode === 0 && out.startsWith('/')) {
          return normalizeAbsolutePosixPath(out)
        }
      } catch {
        // Fall back to dshHome parent or root.
      }
    }
    return deriveDeviceHomeFallback(device)
  }

  const resolveBrowseTarget = async (targetAlias: string, rawInput: string): Promise<{ dir: string; home: string | null }> => {
    const trimmed = rawInput.trim()
    if (trimmed === '' || trimmed === '.' || trimmed === '~') {
      const home = await resolveRemoteHome(targetAlias)
      return { dir: home, home }
    }
    if (trimmed.startsWith('~/')) {
      const home = await resolveRemoteHome(targetAlias)
      return { dir: normalizeAbsolutePosixPath(`${home}/${trimmed.slice(2)}`), home }
    }
    if (trimmed.startsWith('/')) return { dir: normalizeAbsolutePosixPath(trimmed), home: null }
    const base = browsedDir ?? await resolveRemoteHome(targetAlias)
    return { dir: normalizeAbsolutePosixPath(`${base}/${trimmed}`), home: null }
  }

  const browseDir = async (rawInput: string, targetAlias: string = alias): Promise<void> => {
    if (!targetAlias) return
    const token = ++browseToken.current
    setBrowsing(true)
    setBrowseError(null)
    try {
      const { dir, home } = await resolveBrowseTarget(targetAlias, rawInput)
      if (token !== browseToken.current) return
      const list = await api.ls(targetAlias, dir)
      if (token !== browseToken.current) return
      if (home !== null) setHomeDir(home)
      setEntries(sortDirEntries(list))
      setBrowsedDir(dir)
      setPathInput(dir)
    } catch (error) {
      if (token !== browseToken.current) return
      setBrowseError(error instanceof Error ? error.message : String(error))
    } finally {
      if (token === browseToken.current) setBrowsing(false)
    }
  }

  const browseDirRef = useRef(browseDir)
  browseDirRef.current = browseDir
  useEffect(() => {
    if (alias === '') return
    void browseDirRef.current('', alias)
  }, [alias])

  const rawPath = pathInput.trim()
  const finalPath = resolveInputPath(rawPath, homeDir, browsedDir)
  const device = devices.find(d => d.alias === alias)
  const duplicate = finalPath !== '' && device?.projects.some(project => project.path === finalPath) === true
  const hiddenEntries = entries.filter(entry => entry.name.startsWith('.'))
  const visibleEntries = showHidden ? entries : entries.filter(entry => !entry.name.startsWith('.'))

  const handleSave = async (): Promise<void> => {
    if (!alias || finalPath === '' || duplicate) return
    setSaving(true)
    setSaveError(null)
    try {
      await controller.addPinnedProject(alias, finalPath, titleInput.trim() || undefined)
      controller.closeAddProjectDialog()
    } catch (error) {
      setSaveError(error instanceof Error ? error.message : String(error))
      setSaving(false)
    }
  }

  return createPortal(
    <div
      className={css.modalBackdrop}
      data-dsh-plugin="ssh"
      onClick={() => { controller.closeAddProjectDialog() }}
    >
      <div
        className={`${css.modalCard} ${css.addProjectCard}`}
        role="dialog"
        aria-modal="true"
        aria-label={tt('projects.addDialog.title')}
        data-ssh-add-project-dialog=""
        onClick={(e) => { e.stopPropagation() }}
      >
        <h3 className={css.modalTitle}>{tt('projects.addDialog.title')}</h3>

        <label className={css.field}>
          <span className={css.fieldLabel}>{tt('projects.addDialog.device')}</span>
          <select
            className={css.select}
            value={alias}
            disabled={saving}
            onChange={(e) => {
              browseToken.current += 1
              setAlias(e.target.value)
              setEntries([])
              setBrowsedDir(null)
              setHomeDir(null)
              setPathInput('')
              setBrowseError(null)
              setBrowsing(false)
            }}
          >
            {devices.map(d => {
              const attention = d.status === 'offline' ? tt('projects.status.offline') : d.status === 'error' ? tt('projects.status.error') : ''
              return (
                <option key={d.alias} value={d.alias}>
                  {d.alias} ({d.user}@{d.host}){attention !== '' ? ` · ${attention}` : ''}
                </option>
              )
            })}
          </select>
        </label>

        <div className={css.field}>
          <label className={css.fieldLabel} htmlFor={pathFieldId}>{tt('projects.addDialog.path')}</label>
          <form
            className={css.pathInputRow}
            onSubmit={(e) => {
              e.preventDefault()
              if (!browsing) void browseDir(pathInput)
            }}
          >
            <input
              id={pathFieldId}
              type="text"
              className={`${css.input} ${css.pathInputFlex}`}
              value={pathInput}
              placeholder="/home/user/project"
              spellCheck={false}
              autoComplete="off"
              onChange={(e) => { setPathInput(e.target.value) }}
            />
            <button type="submit" className={css.btn} disabled={!alias || browsing}>
              {browsing ? tt('common.loading') : tt('projects.addDialog.browse')}
            </button>
          </form>
        </div>

        {browseError !== null && (
          <div className={css.errorBanner}>{browseError}</div>
        )}

        {browsedDir !== null && (
          <div className={css.dirBrowser}>
            <nav className={css.dirCrumbs} aria-label={tt('projects.addDialog.currentDir')}>
              {homeDir !== null && (
                <button
                  type="button"
                  className={css.dirCrumbHome}
                  title={`${tt('projects.addDialog.home')} · ${homeDir}`}
                  aria-label={tt('projects.addDialog.home')}
                  disabled={browsing || browsedDir === homeDir}
                  onClick={() => { void browseDir(homeDir) }}
                >
                  <HomeIcon />
                </button>
              )}
              {directoryCrumbs(browsedDir).map((crumb, index) => (
                <Fragment key={crumb.path}>
                  {index > 0 && <span className={css.dirCrumbSep} aria-hidden="true">›</span>}
                  <button
                    type="button"
                    className={css.dirCrumb}
                    aria-current={crumb.path === browsedDir ? 'location' : undefined}
                    disabled={browsing || crumb.path === browsedDir}
                    onClick={() => { void browseDir(crumb.path) }}
                  >
                    {crumb.label}
                  </button>
                </Fragment>
              ))}
            </nav>
            <div className={css.dirList} aria-busy={browsing}>
              {browsedDir !== '/' && (
                <button
                  type="button"
                  className={css.dirRow}
                  title={tt('projects.addDialog.parent')}
                  disabled={browsing}
                  onClick={() => { void browseDir(parentDirectory(browsedDir)) }}
                >
                  ..
                </button>
              )}
              {visibleEntries.length === 0 ? (
                <div className={css.menuEmpty}>{tt('projects.addDialog.emptyDir')}</div>
              ) : (
                visibleEntries.map(entry => {
                  const next = normalizeAbsolutePosixPath(`${browsedDir === '/' ? '' : browsedDir}/${entry.name}`)
                  return (
                    <button
                      key={entry.name}
                      type="button"
                      className={css.dirRow}
                      disabled={browsing}
                      onClick={() => { void browseDir(next) }}
                    >
                      <FolderIcon />
                      <span>{entry.name}</span>
                    </button>
                  )
                })
              )}
            </div>
            {hiddenEntries.length > 0 && (
              <label className={css.dirHiddenToggle}>
                <input
                  type="checkbox"
                  checked={showHidden}
                  onChange={(e) => { setShowHidden(e.target.checked) }}
                />
                <span>{tt('projects.addDialog.showHidden', { count: hiddenEntries.length })}</span>
              </label>
            )}
          </div>
        )}

        <label className={css.field}>
          <span className={css.fieldLabel}>{tt('projects.addDialog.label')}</span>
          <input
            type="text"
            className={css.input}
            value={titleInput}
            placeholder={tt('projects.addDialog.labelPlaceholder')}
            onChange={(e) => { setTitleInput(e.target.value) }}
          />
        </label>

        {duplicate && (
          <div className={css.fieldHint} role="status">{tt('projects.addDialog.duplicate')}</div>
        )}

        {saveError !== null && (
          <div className={css.errorBanner}>{saveError}</div>
        )}

        <footer className={css.addProjectFooter}>
          <div className={css.addProjectTarget}>
            <span>{tt('projects.addDialog.currentDir')}</span>
            <strong title={finalPath}>{finalPath === '' ? '—' : finalPath}</strong>
          </div>
          <div className={css.modalActions}>
            <button type="button" className={css.btn} onClick={() => { controller.closeAddProjectDialog() }}>
              {tt('form.cancel')}
            </button>
            <button
              type="button"
              className={`${css.btn} ${css.btnPrimary}`}
              disabled={saving || !alias || finalPath === '' || duplicate}
              onClick={() => { void handleSave() }}
            >
              {saving ? tt('common.loading') : tt('projects.addDialog.confirm')}
            </button>
          </div>
        </footer>
      </div>
    </div>,
    document.body,
  )
}

export interface AddRemoteProjectDialogHostProps {
  controller: RemoteProjectsController
  api: SshApi
}

/**
 * Independent portal host for the Add Remote Project dialog so opening it from
 * the SSH Panel or Hero works even when the left sidebar is collapsed.
 */
export function AddRemoteProjectDialogHost({ controller, api }: AddRemoteProjectDialogHostProps): ReactNode {
  const snap = useSyncExternalStore(controller.subscribe, controller.getSnapshot)
  if (!snap.addProjectDialogOpen || typeof document === 'undefined') return null
  return (
    <AddRemoteProjectDialog
      controller={controller}
      api={api}
      devices={snap.devices}
      defaultAlias={snap.addProjectDefaultAlias}
    />
  )
}

export interface SidebarRemoteProjectsProps {
  controller: RemoteProjectsController
  api?: SshApi
  metaCache: SessionMetaCache
  viewStore: RemoteSidebarViewStore
  sessionRowMeta?: SessionRowMetaPreference
  ctx?: unknown
  contextMenus?: RemoteContextMenusFace
}

function RemoteSessionRow({
  dev,
  session,
  isActive,
  deviceInline,
  metaCache,
  sessionRowMeta,
  onOpen,
  controller,
  ctx,
  menus,
}: {
  dev: RemoteDeviceSnapshot
  session: RemoteSessionSummary
  isActive: boolean
  /** Flat lists have no workspace header to carry the device, so the row names it inline. */
  deviceInline: boolean
  metaCache: SessionMetaCache
  sessionRowMeta?: SessionRowMetaPreference
  onOpen: () => void
  controller: RemoteProjectsController
  ctx?: unknown
  menus?: RemoteContextMenusFace
}): ReactNode {
  const entry = useSessionMeta(metaCache, dev.alias, session.cwd)
  const sessionRowMetaMode = useSessionRowMetaMode(sessionRowMeta)
  const visibleMeta = selectSessionRowMeta(sessionRowMetaMode, {
    branch: entry?.branch ?? null,
    device: deviceInline ? dev.alias : undefined,
  })
  const displayTitle = sessionDisplayTitle(session)
  const menuOpener = useId()
  const openerStore = menus?.opener ?? NOOP_OPENER_STORE
  const subscribeOpener = useCallback((listener: () => void) => openerStore.subscribe(listener), [openerStore])
  const menuOpen = useSyncExternalStore(subscribeOpener, () => openerStore.getSnapshot() === menuOpener)
  const { unread, failed } = remoteSessionUnread(dev, session.id, isActive)
  const menuTarget = buildRemoteSessionMenuTarget(dev.alias, session.id, session.title)
  const pinnedLabel = wsLabel(ctx, 'row.pinned', undefined, 'projects.sessionOps.pinnedBadge')

  const handleOpen = (): void => {
    if (session.archived) {
      menus?.notify(wsLabel(ctx, 'toast.archivedNotOpenable', undefined, 'projects.sessionOps.archivedNotOpenable'), false)
      return
    }
    onOpen()
  }
  const openMenuAt = (x: number, y: number): void => {
    if (menus === undefined) return
    menus.open(menuTarget, { x, y }, { opener: menuOpener })
  }
  const handleContextMenu = (event: ReactMouseEvent<HTMLDivElement>): void => {
    event.preventDefault()
    const rect = event.currentTarget.getBoundingClientRect()
    const keyboardGesture = event.clientX === 0 && event.clientY === 0
    openMenuAt(keyboardGesture ? rect.left : event.clientX, keyboardGesture ? rect.bottom : event.clientY)
  }
  const handleKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    if (event.target !== event.currentTarget) return
    if (event.key === 'ContextMenu' || (event.key === 'F10' && event.shiftKey)) {
      event.preventDefault()
      const rect = event.currentTarget.getBoundingClientRect()
      openMenuAt(rect.left, rect.bottom)
      return
    }
    if (event.key !== 'Enter' && event.key !== ' ') return
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
    event.preventDefault()
    handleOpen()
  }
  const className = [
    css.sessionRow,
    isActive ? css.sessionRowActive : '',
    menuOpen ? css.sessionRowMenuOpen : '',
    session.archived ? css.sessionRowArchived : '',
  ].filter(Boolean).join(' ')
  return (
    <div
      className={className}
      role="treeitem"
      aria-selected={isActive}
      aria-description={session.archived ? wsLabel(ctx, 'toast.archivedNotOpenable', undefined, 'projects.sessionOps.archivedNotOpenable') : undefined}
      tabIndex={0}
      title={displayTitle}
      data-ssh-remote-session={`${dev.alias}:${session.id}`}
      data-archived={session.archived ? '' : undefined}
      data-ssh-session-updated-at={String(session.updatedAt)}
      data-ssh-session-blank={session.blank ? '' : undefined}
      data-ssh-session-pinned={session.pinned ? '' : undefined}
      data-ssh-session-unread={unread ? '' : undefined}
      onClick={handleOpen}
      onContextMenu={handleContextMenu}
      onKeyDown={handleKeyDown}
    >
      <span className={css.sessionSlot}>
        {!session.archived && !session.blank && session.running && (
          <>
            <StateDot state="ongoing" />
            <span className={css.visuallyHidden}>{tt('projects.session.running')}</span>
          </>
        )}
        {!session.archived && !session.blank && !session.running && unread && (
          <>
            <StateDot state={failed ? 'error' : 'done'} />
            <span className={css.visuallyHidden}>{wsLabel(ctx, failed ? 'status.failed' : 'status.unread', undefined, failed ? 'projects.sessionOps.failed' : 'projects.sessionOps.unread')}</span>
          </>
        )}
      </span>
      <span
        className={css.sessionTitle}
        onDoubleClick={(event) => {
          event.stopPropagation()
          if (session.blank) return
          controller.requestRemoteRename({
            alias: dev.alias,
            sessionId: session.id,
            displayTitle: session.title.trim(),
            projectPath: session.cwd,
            projectTitle: '',
          })
        }}
      >
        {displayTitle}
      </span>
      <SessionMetaLine branch={visibleMeta.branch} device={visibleMeta.device} />
      <span className={css.sessionResting}>
        <span className={css.sessionTime}>{formatRelativeTime(session.updatedAt)}</span>
        {session.pinned && !session.archived && (
          <span className={css.sessionPinIndicator} role="img" aria-label={pinnedLabel} title={pinnedLabel}>
            <IconPinFillRegular size={14} />
          </span>
        )}
      </span>
      <RemoteSessionRowActionStrip
        dev={dev}
        session={session}
        displayTitle={displayTitle}
        ctx={ctx}
        menus={menus}
        controller={controller}
        menuOpener={menuOpener}
        menuOpen={menuOpen}
      />
    </div>
  )
}

function WorkspaceDeviceBadge({ dev, syncing }: { dev: RemoteDeviceSnapshot; syncing: boolean }): ReactNode {
  return (
    <span className={css.workspaceDevice} data-ssh-workspace-device={dev.alias} title={deviceTooltip(dev.alias, dev, syncing)}>
      <span className={statusDotClass(dev, syncing)} aria-hidden="true" />
      <span className={css.workspaceDeviceText}>{dev.alias}</span>
    </span>
  )
}

function RemoteWorkspaceGroup({
  dev,
  proj,
  sessions,
  expanded,
  syncing,
  canCreate,
  activeKey,
  controller,
  metaCache,
  sessionRowMeta,
  ctx,
  menus,
}: {
  dev: RemoteDeviceSnapshot
  proj: RemoteProjectSummary
  sessions: readonly RemoteSessionSummary[]
  expanded: boolean
  syncing: boolean
  canCreate: boolean
  activeKey: string | null
  controller: RemoteProjectsController
  metaCache: SessionMetaCache
  sessionRowMeta?: SessionRowMetaPreference
  ctx?: unknown
  menus?: RemoteContextMenusFace
}): ReactNode {
  const showDevice = sessionRowMetaShowsDevice(useSessionRowMetaMode(sessionRowMeta))
  const toggle = (): void => { controller.toggleProjectExpanded(dev.alias, proj.id) }
  const startSession = (): void => {
    controller.startNewRemoteSession({
      alias: dev.alias,
      projectPath: proj.path,
      projectTitle: proj.title,
    })
  }
  const handleKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    if (event.target !== event.currentTarget) return
    if (event.key !== 'Enter' && event.key !== ' ') return
    event.preventDefault()
    toggle()
  }
  return (
    <div className={css.workspaceGroup} data-ssh-remote-project={`${dev.alias}:${proj.path}`}>
      <div
        className={css.workspaceRow}
        role="treeitem"
        aria-expanded={expanded}
        tabIndex={0}
        title={proj.path}
        data-ssh-remote-workspace-header=""
        onClick={toggle}
        onKeyDown={handleKeyDown}
      >
        <span className={css.workspaceFolderSlot} aria-hidden="true">
          {expanded ? <IconFolderOpenRegular size={16} /> : <IconFolderCloseRegular size={16} />}
        </span>
        <span className={css.workspaceChevronSlot} aria-hidden="true">
          <IconTriangleRightFillRegular
            size={14}
            className={expanded ? `${css.workspaceArrow} ${css.workspaceArrowOpen}` : css.workspaceArrow}
          />
        </span>
        <span className={css.workspaceTitle}>{proj.title}</span>
        {showDevice && <WorkspaceDeviceBadge dev={dev} syncing={syncing} />}
        {canCreate && (
          <span className={css.workspaceActions}>
            <button
              type="button"
              className={css.rowIconBtn}
              title={tt('projects.action.newSession')}
              aria-label={`${tt('projects.action.newSession')} · ${proj.title}`}
              onClick={(event) => { event.stopPropagation(); startSession() }}
            >
              <IconNewChatOutlineRegular size={14} />
            </button>
          </span>
        )}
      </div>
      {expanded && (
        <div className={css.workspaceSessions} role="group">
          {sessions.length === 0
            ? (
                <div className={css.workspaceEmpty}>
                  <span>{tt('projects.empty.noSessions')}</span>
                  {canCreate && (
                    <button type="button" className={css.linkBtn} onClick={startSession}>
                      {tt('projects.action.newSessionShort')}
                    </button>
                  )}
                </div>
              )
            : sessions.map(session => (
                <RemoteSessionRow
                  key={session.id}
                  dev={dev}
                  session={session}
                  isActive={activeKey === `${dev.alias}:${session.id}`}
                  deviceInline={false}
                  metaCache={metaCache}
                  sessionRowMeta={sessionRowMeta}
                  onOpen={() => { openSession(controller, dev, proj, session) }}
                  controller={controller}
                  ctx={ctx}
                  menus={menus}
                />
              ))}
        </div>
      )}
    </div>
  )
}

interface RemoteSessionRecord {
  key: string
  dev: RemoteDeviceSnapshot
  proj: RemoteProjectSummary
  session: RemoteSessionSummary
}

function sessionVisible(record: RemoteSessionRecord, view: RemoteSidebarViewState, activeKey: string | null): boolean {
  if (record.session.blank && activeKey !== record.key) return false
  switch (view.archivedFilter) {
    case 'default': return !record.session.archived
    case 'show': return true
    case 'only': return record.session.archived
  }
}

function sectionRemoteSessions(records: readonly RemoteSessionRecord[]): RemoteSessionRecord[] {
  const placeholders: RemoteSessionRecord[] = []
  const leading: RemoteSessionRecord[] = []
  const rest: RemoteSessionRecord[] = []
  for (const record of records) {
    if (record.session.blank) placeholders.push(record)
    else if (!record.session.archived && record.session.pinned) leading.push(record)
    else rest.push(record)
  }
  return [...placeholders, ...leading, ...rest]
}

function orderRemoteSessions(records: readonly RemoteSessionRecord[], orderBy: RemoteSidebarOrderBy): RemoteSessionRecord[] {
  if (orderBy === 'manual') return sectionRemoteSessions(records)
  const sorted = [...records].sort((a, b) => {
    if (a.session.updatedAt !== b.session.updatedAt) return b.session.updatedAt - a.session.updatedAt
    return a.session.id < b.session.id ? -1 : a.session.id > b.session.id ? 1 : 0
  })
  return sectionRemoteSessions(sorted)
}

function recordProject(dev: RemoteDeviceSnapshot, proj: RemoteProjectSummary): RemoteSessionRecord[] {
  return proj.sessions.map(session => ({
    key: `${dev.alias}:${session.id}`,
    dev,
    proj,
    session,
  }))
}

export function SidebarRemoteProjects({ controller, metaCache, viewStore, sessionRowMeta, ctx, contextMenus }: SidebarRemoteProjectsProps): ReactNode {
  const snap = useSyncExternalStore(controller.subscribe, controller.getSnapshot)
  const view = useSyncExternalStore(viewStore.subscribe, viewStore.getSnapshot)

  useEffect(() => {
    void controller.ensureLoaded()
  }, [controller])

  // Pure local mode hides the entire remote list cleanly.
  if (snap.selectedDevice === 'local') {
    return null
  }

  const visibleDevices = snap.selectedDevice === 'all'
    ? snap.devices.filter(d => d.enabled)
    : snap.devices.filter(d => d.alias === snap.selectedDevice)
  const singleRemoteFilter = snap.selectedDevice !== 'all'
  const anySyncing = snap.syncingAliases.size > 0
  const legacyActiveKey = snap.panelActive && snap.activeSession?.sessionId !== null && snap.activeSession?.sessionId !== undefined
    ? `${snap.activeSession.alias}:${snap.activeSession.sessionId}`
    : null
  const activeKey = legacyActiveKey ?? snap.activeMirrorKey

  const notices: ReactNode[] = []
  for (const dev of visibleDevices) {
    if (singleRemoteFilter && !dev.enabled) {
      notices.push(
        <div key={`pin:${dev.alias}`} className={css.workspaceNotice}>
          <span className={css.workspaceNoticeText}>{tt('projects.device.notPinnedHint')}</span>
          <button
            type="button"
            className={css.linkBtn}
            onClick={() => { void controller.toggleDeviceEnabled(dev.alias, true) }}
          >
            {tt('projects.device.pinShort')}
          </button>
        </div>,
      )
    }
    if (dev.error !== undefined) {
      notices.push(
        <div key={`error:${dev.alias}`} className={css.workspaceNotice} data-ssh-device-error={dev.alias}>
          <span className={css.workspaceNoticeText} title={dev.error}>{dev.alias} · {dev.error}</span>
          <button
            type="button"
            className={css.linkBtn}
            onClick={() => { void controller.syncDevices({ alias: dev.alias, force: true }) }}
          >
            {tt('projects.action.retry')}
          </button>
        </div>,
      )
    }
  }

  if (view.groupBy === 'flat') {
    const records: RemoteSessionRecord[] = []
    const seen = new Set<string>()
    const push = (next: readonly RemoteSessionRecord[]): void => {
      for (const record of next) {
        if (seen.has(record.key)) continue
        seen.add(record.key)
        records.push(record)
      }
    }
    for (const dev of visibleDevices) {
      for (const proj of dev.projects) push(recordProject(dev, proj))
      if (dev.ungroupedSessions.length > 0) {
        push(recordProject(dev, {
          id: '__ungrouped__',
          alias: dev.alias,
          path: dev.dshHome ?? '~',
          title: tt('projects.ungrouped'),
          manual: false,
          sessions: dev.ungroupedSessions,
        }))
      }
    }
    const ordered = orderRemoteSessions(records.filter(record => sessionVisible(record, view, activeKey)), view.orderBy)
    return (
      <div className={css.workspaceList} data-dsh-plugin="ssh" data-ssh-remote-projects-tree="">
        {notices}
        {ordered.map(record => (
          <RemoteSessionRow
            key={record.key}
            dev={record.dev}
            session={record.session}
            isActive={activeKey === record.key}
            deviceInline={true}
            metaCache={metaCache}
            sessionRowMeta={sessionRowMeta}
            onOpen={() => { openSession(controller, record.dev, record.proj, record.session) }}
            controller={controller}
            ctx={ctx}
            menus={contextMenus}
          />
        ))}
      </div>
    )
  }

  const workspaces: ReactNode[] = []
  for (const dev of visibleDevices) {
    const renderWorkspace = (proj: RemoteProjectSummary, key: string, canCreate: boolean): void => {
      const records = recordProject(dev, proj).filter(record => sessionVisible(record, view, activeKey))
      if (view.archivedFilter === 'only' && records.length === 0) return
      if (!canCreate && records.length === 0) return
      const ordered = orderRemoteSessions(records, view.orderBy)
      workspaces.push(
        <RemoteWorkspaceGroup
          key={key}
          dev={dev}
          proj={proj}
          sessions={ordered.map(record => record.session)}
          expanded={controller.isProjectExpanded(dev.alias, proj.id)}
          syncing={snap.syncingAliases.has(dev.alias)}
          canCreate={canCreate}
          activeKey={activeKey}
          controller={controller}
          metaCache={metaCache}
          sessionRowMeta={sessionRowMeta}
          ctx={ctx}
          menus={contextMenus}
        />,
      )
    }
    for (const proj of dev.projects) renderWorkspace(proj, `${dev.alias}:${proj.id}`, true)
    if (dev.ungroupedSessions.length > 0) {
      renderWorkspace({
        id: '__ungrouped__',
        alias: dev.alias,
        path: dev.dshHome ?? '~',
        title: tt('projects.ungrouped'),
        manual: false,
        sessions: dev.ungroupedSessions,
      }, `${dev.alias}:__ungrouped__`, false)
    }
  }

  const showEmpty = workspaces.length === 0 && notices.length === 0
  return (
    <div className={css.workspaceList} data-dsh-plugin="ssh" data-ssh-remote-projects-tree="">
      {notices}
      {workspaces}
      {showEmpty && (
        <div className={css.workspaceNotice}>
          <span className={css.workspaceNoticeText}>
            {snap.devices.length === 0
              ? tt('projects.empty.noHosts')
              : anySyncing ? tt('projects.status.syncing') : tt('projects.empty.noProjects')}
          </span>
          {snap.devices.length > 0 && (
            <button
              type="button"
              className={css.linkBtn}
              onClick={() => { controller.openAddProjectDialog(singleRemoteFilter ? snap.selectedDevice : undefined) }}
            >
              {tt('projects.action.addProject')}
            </button>
          )}
          <button
            type="button"
            className={css.linkBtn}
            onClick={() => { controller.openSshHostsManager('projects') }}
          >
            {snap.devices.length === 0 ? tt('projects.action.configure') : tt('projects.action.manageDevices')}
          </button>
        </div>
      )}
    </div>
  )
}
