/**
 * Aggregated remote projects & sessions tree rendered inside the left sidebar,
 * mirroring Antigravity App's multi-device workspace list.
 */

import { type ReactNode, useEffect, useState, useSyncExternalStore } from 'react'
import { createPortal } from 'react-dom'
import type { RemoteDeviceSnapshot, RemoteDirEntry, RemoteProjectSummary, RemoteSessionSummary } from '../../protocol.ts'
import type { SshApi } from '../api.ts'
import { tt } from '../panel/helpers.ts'
import type { RemoteProjectsController } from './controller.ts'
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

function RefreshIcon(): ReactNode {
  return (
    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path d="M13 8a5 5 0 1 1-1.35-3.4" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
      <path d="M13 2.8v2.7h-2.7" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

function PlusIcon(): ReactNode {
  return (
    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path d="M8 3.2v9.6M3.2 8h9.6" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
    </svg>
  )
}

function ChevronSmall({ open }: { open: boolean }): ReactNode {
  return (
    <svg
      width="11"
      height="11"
      viewBox="0 0 12 12"
      fill="none"
      aria-hidden="true"
      style={{ transform: open ? 'rotate(90deg)' : undefined, transition: 'transform 0.12s ease', flex: 'none' }}
    >
      <path d="M4.5 3L7.5 6L4.5 9" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

function dotClassFor(dev: RemoteDeviceSnapshot, syncing: boolean): string {
  if (syncing || dev.status === 'syncing') return `${css.dot} ${css.dotSyncing}`
  if (dev.status === 'online') return `${css.dot} ${css.dotOnline}`
  if (dev.status === 'offline' || dev.status === 'error') return `${css.dot} ${css.dotError}`
  return `${css.dot} ${css.dotIdle}`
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

interface AddRemoteProjectDialogProps {
  controller: RemoteProjectsController
  api: SshApi
  devices: RemoteDeviceSnapshot[]
  defaultAlias: string | null
}

function AddRemoteProjectDialog({ controller, api, devices, defaultAlias }: AddRemoteProjectDialogProps): ReactNode {
  const [alias, setAlias] = useState(defaultAlias ?? devices[0]?.alias ?? '')
  const [pathInput, setPathInput] = useState('')
  const [titleInput, setTitleInput] = useState('')
  const [browsing, setBrowsing] = useState(false)
  const [browseError, setBrowseError] = useState<string | null>(null)
  const [entries, setEntries] = useState<RemoteDirEntry[]>([])
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState<string | null>(null)

  const browseDir = async (dirPath: string): Promise<void> => {
    if (!alias) return
    setBrowsing(true)
    setBrowseError(null)
    try {
      const list = await api.ls(alias, dirPath)
      const dirs = list.filter(e => e.type === 'dir').sort((a, b) => a.name.localeCompare(b.name))
      setEntries(dirs)
      setPathInput(dirPath)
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
      await controller.addPinnedProject(alias, pathInput.trim(), titleInput.trim() || undefined)
      controller.closeAddProjectDialog()
    } catch (error) {
      setSaveError(error instanceof Error ? error.message : String(error))
      setSaving(false)
    }
  }

  const parentDir = (): string => {
    const trimmed = pathInput.trim().replace(/\/+$/, '')
    if (!trimmed || trimmed === '/') return '/'
    const idx = trimmed.lastIndexOf('/')
    return idx <= 0 ? '/' : trimmed.slice(0, idx)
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
          <div style={{ display: 'flex', gap: '6px' }}>
            <input
              type="text"
              className={css.input}
              style={{ flex: 1 }}
              value={pathInput}
              placeholder="/home/user/project"
              onChange={(e) => { setPathInput(e.target.value) }}
            />
            <button
              type="button"
              className={css.btn}
              disabled={!alias || browsing}
              onClick={() => { void browseDir(pathInput.trim() || '.') }}
            >
              {browsing ? tt('common.loading') : tt('projects.addDialog.browse')}
            </button>
          </div>
        </div>

        {browseError !== null && (
          <div className={css.errorBanner}>{browseError}</div>
        )}

        {entries.length > 0 && (
          <div className={css.dirList}>
            <button
              type="button"
              className={css.dirRow}
              onClick={() => { void browseDir(parentDir()) }}
            >
              ..
            </button>
            {entries.map(entry => {
              const base = pathInput.trim().replace(/\/+$/, '')
              const next = base === '' || base === '.' ? entry.name : `${base === '/' ? '' : base}/${entry.name}`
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
            })}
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

export interface SidebarRemoteProjectsProps {
  controller: RemoteProjectsController
  api: SshApi
}

export function SidebarRemoteProjects({ controller, api }: SidebarRemoteProjectsProps): ReactNode {
  const snap = useSyncExternalStore(controller.subscribe, controller.getSnapshot)

  useEffect(() => {
    void controller.ensureLoaded()
  }, [controller])

  const visibleDevices = snap.selectedDevice === 'local'
    ? []
    : snap.selectedDevice === 'all'
      ? snap.devices.filter(d => d.enabled)
      : snap.devices.filter(d => d.alias === snap.selectedDevice)

  const enabledCount = snap.devices.filter(d => d.enabled).length
  const anySyncing = snap.syncingAliases.size > 0

  const renderSessionRow = (
    dev: RemoteDeviceSnapshot,
    proj: { path: string; title: string },
    session: RemoteSessionSummary,
  ): ReactNode => {
    const isActive = snap.activeSession?.alias === dev.alias && snap.activeSession?.sessionId === session.id
    const displayTitle = session.title.trim() || tt('projects.session.untitled')
    return (
      <button
        key={session.id}
        type="button"
        className={isActive ? `${css.sessionRow} ${css.sessionRowActive}` : css.sessionRow}
        title={displayTitle}
        data-ssh-remote-session={`${dev.alias}:${session.id}`}
        onClick={() => {
          controller.openRemoteSession({
            alias: dev.alias,
            projectPath: proj.path,
            projectTitle: proj.title,
            sessionId: session.id,
            sessionTitle: displayTitle,
          })
        }}
      >
        {session.running && <span className={`${css.dot} ${css.dotSyncing}`} aria-hidden="true" />}
        <span className={css.sessionTitle}>{displayTitle}</span>
        <span className={css.sessionTime}>{formatRelativeTime(session.updatedAt)}</span>
      </button>
    )
  }

  const renderProject = (dev: RemoteDeviceSnapshot, proj: RemoteProjectSummary): ReactNode => {
    const expanded = controller.isProjectExpanded(dev.alias, proj.id)
    const visibleSessions = proj.sessions.filter(s => (snap.showArchived || !s.archived) && !s.blank)
    return (
      <div key={proj.id}>
        <div className={css.projectRow} data-ssh-remote-project={`${dev.alias}:${proj.path}`}>
          <button
            type="button"
            className={css.projectToggle}
            aria-expanded={expanded}
            title={proj.path}
            onClick={() => { controller.toggleProjectExpanded(dev.alias, proj.id) }}
          >
            <ChevronSmall open={expanded} />
            <FolderIcon />
            <span className={css.projectTitle}>{proj.title}</span>
            {visibleSessions.length > 0 && (
              <span className={css.menuItemMeta}>{visibleSessions.length}</span>
            )}
          </button>
          <div className={css.rowActions}>
            <button
              type="button"
              className={css.iconBtn}
              title={tt('projects.action.newSession')}
              aria-label={tt('projects.action.newSession')}
              onClick={() => {
                controller.startNewRemoteSession({
                  alias: dev.alias,
                  projectPath: proj.path,
                  projectTitle: proj.title,
                })
              }}
            >
              <PlusIcon />
            </button>
          </div>
        </div>
        {expanded && (
          <div className={css.sessionList}>
            {visibleSessions.length === 0 ? (
              <div className={css.sidebarEmpty}>
                <span>{tt('projects.empty.noSessions')}</span>
                <button
                  type="button"
                  className={css.linkBtn}
                  onClick={() => {
                    controller.startNewRemoteSession({
                      alias: dev.alias,
                      projectPath: proj.path,
                      projectTitle: proj.title,
                    })
                  }}
                >
                  {tt('projects.action.newSessionShort')}
                </button>
              </div>
            ) : (
              visibleSessions.map(session => renderSessionRow(dev, proj, session))
            )}
          </div>
        )}
      </div>
    )
  }

  // In pure local filter mode with no enabled devices, stay completely out of the way.
  if (snap.selectedDevice === 'local' && enabledCount === 0 && !snap.addProjectDialogOpen) {
    return null
  }

  return (
    <section
      className={css.sidebarSection}
      aria-label={tt('projects.sidebar.title')}
      data-dsh-plugin="ssh"
      data-ssh-remote-projects-tree=""
    >
      <div className={css.sidebarHeader}>
        <span className={css.sidebarHeading}>
          {snap.selectedDevice === 'all' || snap.selectedDevice === 'local'
            ? tt('projects.sidebar.title')
            : snap.selectedDevice}
        </span>
        {snap.selectedDevice === 'local' ? (
          <button
            type="button"
            className={css.linkBtn}
            onClick={() => { controller.selectDevice('all') }}
          >
            {tt('projects.action.showAll')}
          </button>
        ) : (
          <>
            <button
              type="button"
              className={css.iconBtn}
              title={tt('projects.action.addProject')}
              aria-label={tt('projects.action.addProject')}
              disabled={snap.devices.length === 0}
              onClick={() => { controller.openAddProjectDialog() }}
            >
              <PlusIcon />
            </button>
            <button
              type="button"
              className={css.iconBtn}
              title={tt('projects.action.syncAll')}
              aria-label={tt('projects.action.syncAll')}
              disabled={anySyncing || visibleDevices.length === 0}
              onClick={() => {
                if (snap.selectedDevice !== 'all') {
                  void controller.syncDevices({ alias: snap.selectedDevice, force: true })
                } else {
                  void controller.syncDevices({ force: true })
                }
              }}
            >
              <RefreshIcon />
            </button>
          </>
        )}
      </div>

      {snap.selectedDevice !== 'local' && visibleDevices.length === 0 && (
        <div className={css.sidebarEmpty}>
          <span>
            {snap.devices.length === 0
              ? tt('projects.empty.noHosts')
              : tt('projects.empty.noEnabled')}
          </span>
          <button
            type="button"
            className={css.linkBtn}
            onClick={() => { controller.openSshHostsManager('projects') }}
          >
            {tt('projects.action.configure')}
          </button>
        </div>
      )}

      {visibleDevices.map(dev => {
        const syncing = snap.syncingAliases.has(dev.alias)
        const devExpanded = snap.selectedDevice !== 'all' || snap.expandedDevices.has(dev.alias)
        const showDeviceHeader = snap.selectedDevice === 'all'

        return (
          <div key={dev.alias} className={css.deviceGroup} data-ssh-device-group={dev.alias}>
            {showDeviceHeader && (
              <div className={css.deviceGroupRow}>
                <button
                  type="button"
                  className={css.deviceGroupBtn}
                  aria-expanded={devExpanded}
                  onClick={() => { controller.toggleDeviceExpanded(dev.alias) }}
                >
                  <ChevronSmall open={devExpanded} />
                  <span className={dotClassFor(dev, syncing)} aria-hidden="true" />
                  <span className={css.deviceAlias}>{dev.alias}</span>
                  <span className={css.menuItemMeta}>
                    {syncing ? tt('projects.status.syncing') : String(dev.projects.length)}
                  </span>
                </button>
                <button
                  type="button"
                  className={css.iconBtn}
                  title={tt('common.refresh')}
                  aria-label={tt('common.refresh')}
                  disabled={syncing}
                  onClick={() => { void controller.syncDevices({ alias: dev.alias, force: true }) }}
                >
                  <RefreshIcon />
                </button>
              </div>
            )}

            {!showDeviceHeader && !dev.enabled && (
              <div className={css.sidebarEmpty}>
                <span>{tt('projects.device.notPinnedHint')}</span>
                <button
                  type="button"
                  className={css.linkBtn}
                  onClick={() => { void controller.toggleDeviceEnabled(dev.alias, true) }}
                >
                  {tt('projects.device.pinShort')}
                </button>
              </div>
            )}

            {dev.error !== undefined && (
              <div className={css.deviceErrorLine}>
                <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={dev.error}>
                  {dev.error}
                </span>
                <button
                  type="button"
                  className={css.linkBtn}
                  onClick={() => { void controller.syncDevices({ alias: dev.alias, force: true }) }}
                >
                  {tt('projects.action.retry')}
                </button>
              </div>
            )}

            {devExpanded && (
              <>
                {dev.projects.length === 0 && !syncing && dev.error === undefined && (
                  <div className={css.sidebarEmpty}>
                    <span>{tt('projects.empty.noProjects')}</span>
                    <button
                      type="button"
                      className={css.linkBtn}
                      onClick={() => { controller.openAddProjectDialog(dev.alias) }}
                    >
                      {tt('projects.action.addShort')}
                    </button>
                  </div>
                )}
                {dev.projects.map(proj => renderProject(dev, proj))}
                {dev.ungroupedSessions.filter(s => (snap.showArchived || !s.archived) && !s.blank).length > 0 && (
                  renderProject(dev, {
                    id: '__ungrouped__',
                    alias: dev.alias,
                    path: dev.dshHome ?? '~',
                    title: tt('projects.ungrouped'),
                    manual: false,
                    sessions: dev.ungroupedSessions,
                  })
                )}
              </>
            )}
          </div>
        )
      })}

      {snap.addProjectDialogOpen && typeof document !== 'undefined' && (
        <AddRemoteProjectDialog
          controller={controller}
          api={api}
          devices={snap.devices}
          defaultAlias={snap.addProjectDefaultAlias}
        />
      )}
    </section>
  )
}
