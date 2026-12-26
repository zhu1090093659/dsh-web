/**
 * SSH Panel tab for configuring multi-device project aggregation per host:
 * opt-in sidebar aggregation, optional custom remote DSH_HOME / dsh binary,
 * pinned project directories, and sync diagnostics.
 */

import { type ReactNode, useEffect, useState, useSyncExternalStore } from 'react'
import type { RemoteDeviceSnapshot } from '../../protocol.ts'
import { HelpHint } from '../HelpHint.tsx'
import { tt } from './helpers.ts'
import type { RemoteProjectsController } from '../remote-projects/controller.ts'
import css from './panel.module.css'

export interface ProjectsTabProps {
  controller: RemoteProjectsController
}

function CloseIcon(): ReactNode {
  return (
    <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true">
      <path d="M3 3l6 6M9 3l-6 6" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
    </svg>
  )
}

function deviceStatusText(dev: RemoteDeviceSnapshot, syncing: boolean): string {
  if (syncing || dev.status === 'syncing') return tt('projects.status.syncing')
  if (dev.status === 'online') {
    return tt('projects.panel.onlineMeta', {
      projects: dev.projects.length,
      latency: dev.latencyMs ?? 0,
    })
  }
  if (dev.status === 'offline') return tt('projects.status.offline')
  if (dev.status === 'error') return tt('projects.status.error')
  return tt('projects.status.idle')
}

function ignoredProjectLabel(project: { path: string; title?: string }): string {
  return project.title ?? (project.path.replace(/\/+$/, '').split('/').pop() || project.path)
}

export function ProjectsTab({ controller }: ProjectsTabProps): ReactNode {
  const snap = useSyncExternalStore(controller.subscribe, controller.getSnapshot)
  const [editingAlias, setEditingAlias] = useState<string | null>(null)
  const [dshHomeDraft, setDshHomeDraft] = useState('')
  const [dshBinDraft, setDshBinDraft] = useState('')
  const [savingConfig, setSavingConfig] = useState(false)

  useEffect(() => {
    void controller.loadDevices({ syncStale: false })
  }, [controller])

  const startEdit = (alias: string): void => {
    const cfg = snap.config.devices.find(d => d.alias === alias)
    setEditingAlias(alias)
    setDshHomeDraft(cfg?.dshHome ?? '')
    setDshBinDraft(cfg?.dshBin ?? '')
  }

  const saveEdit = async (alias: string): Promise<void> => {
    setSavingConfig(true)
    try {
      await controller.patchDeviceConfig({
        alias,
        dshHome: dshHomeDraft.trim() || null,
        dshBin: dshBinDraft.trim() || null,
      })
      setEditingAlias(null)
    } finally {
      setSavingConfig(false)
    }
  }

  return (
    <div className={css.projectsRoot}>
      <div className={css.projectsToolbar}>
        <div className={css.projectsToolbarActions}>
          <HelpHint label={`? ${tt('tab.projects')}`} content={tt('projects.panel.summary')} maxWidth={320} />
          <button
            type="button"
            className={css.ghostButton}
            disabled={snap.devices.length === 0}
            onClick={() => { controller.openAddProjectDialog() }}
          >
            {tt('projects.action.addProject')}
          </button>
          {snap.syncingAliases.size > 0 ? (
            <button
              type="button"
              className={css.ghostButton}
              onClick={() => { controller.cancelSync() }}
            >
              {tt('projects.action.cancelSync')}
            </button>
          ) : (
            <button
              type="button"
              className={css.ghostButton}
              onClick={() => { void controller.syncDevices({ force: true }) }}
            >
              {tt('projects.action.syncAll')}
            </button>
          )}
        </div>
      </div>

      {snap.deviceError !== null && (
        <div role="alert" className={css.projectsAlert}>
          {snap.deviceError}
        </div>
      )}

      {snap.devices.length === 0 ? (
        <div className={css.projectsEmpty}>
          {tt('projects.device.noHosts')}
        </div>
      ) : (
        <div className={css.projectsList}>
          {snap.devices.map(dev => {
            const syncing = snap.syncingAliases.has(dev.alias)
            const isEditing = editingAlias === dev.alias
            const ignoredProjects = snap.config.devices.find(cfg => cfg.alias === dev.alias)?.ignoredProjects ?? []
            return (
              <div key={dev.alias} className={css.projectDeviceCard}>
                <div className={css.projectDeviceHeader}>
                  <div className={css.projectDeviceInfo}>
                    <strong>{dev.alias}</strong>
                    <span className={css.projectDeviceMeta}>
                      {dev.user}@{dev.host}:{dev.port}
                    </span>
                    <span className={css.projectDeviceStatus}>
                      {deviceStatusText(dev, syncing)}
                    </span>
                  </div>
                  <div className={css.projectDeviceControls}>
                    <label className={css.projectAggregateLabel}>
                      <input
                        type="checkbox"
                        checked={dev.enabled}
                        onChange={(e) => { void controller.toggleDeviceEnabled(dev.alias, e.target.checked) }}
                      />
                      <span>{tt('projects.panel.aggregateToggle')}</span>
                    </label>
                    {syncing ? (
                      <button
                        type="button"
                        className={css.ghostButton}
                        onClick={() => { controller.cancelSync(dev.alias) }}
                      >
                        {tt('projects.action.cancelSync')}
                      </button>
                    ) : (
                      <button
                        type="button"
                        className={css.ghostButton}
                        onClick={() => { void controller.syncDevices({ alias: dev.alias, force: true }) }}
                      >
                        {tt('common.refresh')}
                      </button>
                    )}
                    <button
                      type="button"
                      className={css.ghostButton}
                      onClick={() => { if (isEditing) setEditingAlias(null); else startEdit(dev.alias) }}
                    >
                      {isEditing ? tt('form.cancel') : tt('projects.panel.advanced')}
                    </button>
                  </div>
                </div>

                {dev.error !== undefined && (
                  <div className={css.projectDeviceError}>
                    {dev.error}
                  </div>
                )}

                {isEditing && (
                  <div className={css.projectEditGrid}>
                    <label className={css.projectEditField}>
                      <span>{tt('projects.panel.dshHome')}</span>
                      <input
                        type="text"
                        className={css.input}
                        value={dshHomeDraft}
                        placeholder="~/.dsh"
                        onChange={(e) => { setDshHomeDraft(e.target.value) }}
                      />
                    </label>
                    <label className={css.projectEditField}>
                      <span>{tt('projects.panel.dshBin')}</span>
                      <input
                        type="text"
                        className={css.input}
                        value={dshBinDraft}
                        placeholder="dsh"
                        onChange={(e) => { setDshBinDraft(e.target.value) }}
                      />
                    </label>
                    <button
                      type="button"
                      className={css.primaryButton}
                      disabled={savingConfig}
                      onClick={() => { void saveEdit(dev.alias) }}
                    >
                      {tt('form.save')}
                    </button>
                  </div>
                )}

                {dev.projects.length > 0 && (
                  <div className={css.projectChips}>
                    {dev.projects.map(proj => (
                      <span key={proj.id} className={css.projectChip}>
                        <button
                          type="button"
                          className={css.projectChipBtn}
                          title={proj.path}
                          onClick={() => {
                            controller.startNewRemoteSession({
                              alias: dev.alias,
                              projectPath: proj.path,
                              projectTitle: proj.title,
                            })
                          }}
                        >
                          {proj.title} ({proj.sessions.length})
                        </button>
                        <button
                          type="button"
                          className={css.projectChipRemove}
                          aria-label={tt(proj.manual ? 'projects.panel.removePinned' : 'projects.panel.hideProject')}
                          title={tt(proj.manual ? 'projects.panel.removePinned' : 'projects.panel.hideProject')}
                          onClick={() => {
                            if (proj.manual) void controller.removePinnedProject(dev.alias, proj.path)
                            else void controller.ignoreProject(dev.alias, proj.path, proj.title)
                          }}
                        >
                          <CloseIcon />
                        </button>
                      </span>
                    ))}
                  </div>
                )}

                {ignoredProjects.length > 0 && (
                  <div className={css.projectIgnored}>
                    <div className={css.projectDeviceMeta}>
                      {tt('projects.panel.ignoredTitle', { count: ignoredProjects.length })}
                    </div>
                    <div className={css.projectChips}>
                      {ignoredProjects.map(project => (
                        <span key={project.path} className={css.projectChip}>
                          <span title={project.path}>{ignoredProjectLabel(project)}</span>
                          <button
                            type="button"
                            className={css.projectChipRestore}
                            onClick={() => { void controller.restoreIgnoredProject(dev.alias, project.path) }}
                          >
                            {tt('projects.panel.restoreProject')}
                          </button>
                        </span>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}
