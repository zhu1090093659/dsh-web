/**
 * Remote workspaces and sessions rendered into the shell's Workspaces list,
 * using the same row shapes as local workspaces and sessions.
 */

import { type KeyboardEvent as ReactKeyboardEvent, type ReactNode, useEffect, useState, useSyncExternalStore } from 'react'
import { createPortal } from 'react-dom'
import {
  IconFolderCloseRegular,
  IconFolderOpenRegular,
  IconNewChatOutlineRegular,
  IconTriangleRightFillRegular,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { RemoteDeviceSnapshot, RemoteDirEntry, RemoteProjectSummary, RemoteSessionSummary } from '../../protocol.ts'
import type { SshApi } from '../api.ts'
import { tt } from '../panel/helpers.ts'
import type { RemoteProjectsController } from './controller.ts'
import type { SessionMetaCache } from './session-meta.ts'
import { SessionMetaLine, useSessionMeta } from './session-meta-line.tsx'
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
  const diffSec = Math.max(0, Math.floor((Date.now() - timestampMs) / 1000))
  if (diffSec < 60) return tt('projects.time.justNow')
  const diffMin = Math.floor(diffSec / 60)
  if (diffMin < 60) return tt('projects.time.minutes', { count: diffMin })
  const diffHr = Math.floor(diffMin / 60)
  if (diffHr < 24) return tt('projects.time.hours', { count: diffHr })
  const diffDay = Math.floor(diffHr / 24)
  return tt('projects.time.days', { count: diffDay })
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

function AddRemoteProjectDialog({ controller, api, devices, defaultAlias }: AddRemoteProjectDialogProps): ReactNode {
  const [alias, setAlias] = useState(defaultAlias ?? devices[0]?.alias ?? '')
  const [pathInput, setPathInput] = useState('')
  const [browsedDir, setBrowsedDir] = useState<string | null>(null)
  const [titleInput, setTitleInput] = useState('')
  const [browsing, setBrowsing] = useState(false)
  const [browseError, setBrowseError] = useState<string | null>(null)
  const [entries, setEntries] = useState<RemoteDirEntry[]>([])
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState<string | null>(null)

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

  const browseDir = async (rawInput: string): Promise<void> => {
    if (!alias) return
    setBrowsing(true)
    setBrowseError(null)
    try {
      const trimmed = rawInput.trim()
      let targetDir: string
      if (trimmed === '' || trimmed === '.' || trimmed === '~') {
        targetDir = await resolveRemoteHome(alias)
      } else if (trimmed.startsWith('~/')) {
        const home = await resolveRemoteHome(alias)
        targetDir = normalizeAbsolutePosixPath(`${home}/${trimmed.slice(2)}`)
      } else if (trimmed.startsWith('/')) {
        targetDir = normalizeAbsolutePosixPath(trimmed)
      } else {
        const base = browsedDir ?? await resolveRemoteHome(alias)
        targetDir = normalizeAbsolutePosixPath(`${base}/${trimmed}`)
      }
      const list = await api.ls(alias, targetDir)
      const dirs = sortDirEntries(list)
      setEntries(dirs)
      setBrowsedDir(targetDir)
      setPathInput(targetDir)
    } catch (error) {
      setBrowseError(error instanceof Error ? error.message : String(error))
    } finally {
      setBrowsing(false)
    }
  }

  const handleSave = async (): Promise<void> => {
    if (!alias || !pathInput.trim()) return
    setSaving(true)
    setSaveError(null)
    try {
      const raw = pathInput.trim()
      const finalPath = raw.startsWith('/') ? normalizeAbsolutePosixPath(raw) : raw
      await controller.addPinnedProject(alias, finalPath, titleInput.trim() || undefined)
      controller.closeAddProjectDialog()
    } catch (error) {
      setSaveError(error instanceof Error ? error.message : String(error))
      setSaving(false)
    }
  }

  const parentDir = (): string => {
    const current = browsedDir ?? (pathInput.trim().startsWith('/') ? normalizeAbsolutePosixPath(pathInput.trim()) : '/')
    if (current === '/') return '/'
    const idx = current.lastIndexOf('/')
    return idx <= 0 ? '/' : current.slice(0, idx)
  }

  return createPortal(
    <div
      className={css.modalBackdrop}
      data-dsh-plugin="ssh"
      onClick={() => { controller.closeAddProjectDialog() }}
    >
      <div
        className={css.modalCard}
        role="dialog"
        aria-modal="true"
        aria-label={tt('projects.addDialog.title')}
        onClick={(e) => { e.stopPropagation() }}
      >
        <h3 className={css.modalTitle}>{tt('projects.addDialog.title')}</h3>

        <label className={css.field}>
          <span className={css.fieldLabel}>{tt('projects.addDialog.device')}</span>
          <select
            className={css.select}
            value={alias}
            onChange={(e) => {
              setAlias(e.target.value)
              setEntries([])
              setBrowsedDir(null)
              setBrowseError(null)
            }}
          >
            {devices.map(d => (
              <option key={d.alias} value={d.alias}>{d.alias} ({d.user}@{d.host})</option>
            ))}
          </select>
        </label>

        <div className={css.field}>
          <span className={css.fieldLabel}>{tt('projects.addDialog.path')}</span>
          <div className={css.pathInputRow}>
            <input
              type="text"
              className={`${css.input} ${css.pathInputFlex}`}
              value={pathInput}
              placeholder="/home/user/project"
              onChange={(e) => { setPathInput(e.target.value) }}
            />
            <button
              type="button"
              className={css.btn}
              disabled={!alias || browsing}
              onClick={() => { void browseDir(pathInput) }}
            >
              {browsing ? tt('common.loading') : tt('projects.addDialog.browse')}
            </button>
          </div>
        </div>

        {browseError !== null && (
          <div className={css.errorBanner}>{browseError}</div>
        )}

        {browsedDir !== null && (
          <div className={css.dirList}>
            <button
              type="button"
              className={css.dirRow}
              onClick={() => { void browseDir(parentDir()) }}
            >
              ..
            </button>
            {entries.length === 0 ? (
              <div className={css.menuEmpty}>{tt('projects.addDialog.emptyDir')}</div>
            ) : (
              entries.map(entry => {
                const next = normalizeAbsolutePosixPath(`${browsedDir === '/' ? '' : browsedDir}/${entry.name}`)
                return (
                  <button
                    key={entry.name}
                    type="button"
                    className={css.dirRow}
                    onClick={() => { void browseDir(next) }}
                  >
                    <FolderIcon />
                    <span>{entry.name}</span>
                  </button>
                )
              })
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

        {saveError !== null && (
          <div className={css.errorBanner}>{saveError}</div>
        )}

        <div className={css.modalActions}>
          <button type="button" className={css.btn} onClick={() => { controller.closeAddProjectDialog() }}>
            {tt('form.cancel')}
          </button>
          <button
            type="button"
            className={`${css.btn} ${css.btnPrimary}`}
            disabled={saving || !alias || pathInput.trim() === ''}
            onClick={() => { void handleSave() }}
          >
            {saving ? tt('common.loading') : tt('projects.addDialog.confirm')}
          </button>
        </div>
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
}

function RemoteSessionRow({
  dev,
  session,
  isActive,
  metaCache,
  onOpen,
}: {
  dev: RemoteDeviceSnapshot
  session: RemoteSessionSummary
  isActive: boolean
  metaCache: SessionMetaCache
  onOpen: () => void
}): ReactNode {
  const entry = useSessionMeta(metaCache, dev.alias, session.cwd)
  const displayTitle = session.title.trim() || tt('projects.session.untitled')
  const handleKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    if (event.target !== event.currentTarget) return
    if (event.key !== 'Enter' && event.key !== ' ') return
    event.preventDefault()
    onOpen()
  }
  return (
    <div
      className={isActive ? `${css.sessionRow} ${css.sessionRowActive}` : css.sessionRow}
      role="treeitem"
      aria-selected={isActive}
      tabIndex={0}
      title={displayTitle}
      data-ssh-remote-session={`${dev.alias}:${session.id}`}
      onClick={onOpen}
      onKeyDown={handleKeyDown}
    >
      <span className={css.sessionSlot} aria-hidden="true">
        {session.running && <span className={`${css.dot} ${css.dotSyncing}`} />}
      </span>
      <span className={css.sessionTitle}>{displayTitle}</span>
      <span className={css.sessionTime}>{formatRelativeTime(session.updatedAt)}</span>
      <span className={css.sessionMetaAnchor}>
        <SessionMetaLine branch={entry?.branch ?? null} device={dev.alias} />
      </span>
    </div>
  )
}

function RemoteWorkspaceGroup({
  dev,
  proj,
  sessions,
  expanded,
  activeKey,
  controller,
  metaCache,
}: {
  dev: RemoteDeviceSnapshot
  proj: RemoteProjectSummary
  sessions: readonly RemoteSessionSummary[]
  expanded: boolean
  activeKey: string | null
  controller: RemoteProjectsController
  metaCache: SessionMetaCache
}): ReactNode {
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
      </div>
      {expanded && (
        <div className={css.workspaceSessions} role="group">
          {sessions.length === 0 ? (
            <div className={css.workspaceEmpty}>
              <span>{tt('projects.empty.noSessions')}</span>
              <button type="button" className={css.linkBtn} onClick={startSession}>
                {tt('projects.action.newSessionShort')}
              </button>
            </div>
          ) : sessions.map(session => (
            <RemoteSessionRow
              key={session.id}
              dev={dev}
              session={session}
              isActive={activeKey === `${dev.alias}:${session.id}`}
              metaCache={metaCache}
              onOpen={() => {
                controller.openRemoteSession({
                  alias: dev.alias,
                  projectPath: proj.path,
                  projectTitle: proj.title,
                  sessionId: session.id,
                  sessionTitle: session.title.trim() || tt('projects.session.untitled'),
                })
              }}
            />
          ))}
        </div>
      )}
    </div>
  )
}

export function SidebarRemoteProjects({ controller, metaCache }: SidebarRemoteProjectsProps): ReactNode {
  const snap = useSyncExternalStore(controller.subscribe, controller.getSnapshot)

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
  const activeKey = snap.panelActive && snap.activeSession?.sessionId !== null && snap.activeSession?.sessionId !== undefined
    ? `${snap.activeSession.alias}:${snap.activeSession.sessionId}`
    : null

  const notices: ReactNode[] = []
  const workspaces: ReactNode[] = []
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
    const renderWorkspace = (proj: RemoteProjectSummary, key: string): void => {
      const visibleSessions = proj.sessions.filter(s => (snap.showArchived || !s.archived) && !s.blank)
      workspaces.push(
        <RemoteWorkspaceGroup
          key={key}
          dev={dev}
          proj={proj}
          sessions={visibleSessions}
          expanded={controller.isProjectExpanded(dev.alias, proj.id)}
          activeKey={activeKey}
          controller={controller}
          metaCache={metaCache}
        />,
      )
    }
    for (const proj of dev.projects) renderWorkspace(proj, `${dev.alias}:${proj.id}`)
    const hasUngrouped = dev.ungroupedSessions.some(s => (snap.showArchived || !s.archived) && !s.blank)
    if (hasUngrouped) {
      renderWorkspace({
        id: '__ungrouped__',
        alias: dev.alias,
        path: dev.dshHome ?? '~',
        title: tt('projects.ungrouped'),
        manual: false,
        sessions: dev.ungroupedSessions,
      }, `${dev.alias}:__ungrouped__`)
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
