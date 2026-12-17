/**
 * SSH Panel tab for configuring multi-device project aggregation per host:
 * opt-in sidebar aggregation, optional custom remote DSH_HOME / dsh binary,
 * pinned project directories, and sync diagnostics.
 */

import { type ReactNode, useEffect, useState, useSyncExternalStore } from 'react'
import { tt } from './helpers.ts'
import type { RemoteProjectsController } from '../remote-projects/controller.ts'
import css from './panel.module.css'

export interface ProjectsTabProps {
  controller: RemoteProjectsController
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
    <div style={{ display: 'flex', flexDirection: 'column', gap: 12, minHeight: 0, overflowY: 'auto' }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
        <div style={{ fontSize: 13, color: 'var(--dsw-alias-label-secondary)' }}>
          {tt('projects.panel.summary')}
        </div>
        <div style={{ display: 'flex', gap: 8 }}>
          <button
            type="button"
            className={css.ghostButton}
            disabled={snap.devices.length === 0}
            onClick={() => { controller.openAddProjectDialog() }}
          >
            {tt('projects.action.addProject')}
          </button>
          <button
            type="button"
            className={css.ghostButton}
            disabled={snap.syncingAliases.size > 0}
            onClick={() => { void controller.syncDevices({ force: true }) }}
          >
            {snap.syncingAliases.size > 0 ? tt('projects.status.syncing') : tt('projects.action.syncAll')}
          </button>
        </div>
      </div>

      {snap.deviceError !== null && (
        <div role="alert" style={{ color: 'var(--dsw-alias-state-error-primary)', fontSize: 12.5 }}>
          {snap.deviceError}
        </div>
      )}

      {snap.devices.length === 0 ? (
        <div style={{ padding: 16, fontSize: 13, color: 'var(--dsw-alias-label-secondary)' }}>
          {tt('projects.device.noHosts')}
        </div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          {snap.devices.map(dev => {
            const syncing = snap.syncingAliases.has(dev.alias)
            const isEditing = editingAlias === dev.alias
            return (
              <div
                key={dev.alias}
                style={{
                  border: '1px solid var(--dsw-alias-border-l1)',
                  borderRadius: 'var(--dsw-radius-sm, 8px)',
                  padding: 12,
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 8,
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
                    <strong>{dev.alias}</strong>
                    <span style={{ fontSize: 12, color: 'var(--dsw-alias-label-secondary)' }}>
                      {dev.user}@{dev.host}:{dev.port}
                    </span>
                    <span style={{ fontSize: 12, color: 'var(--dsw-alias-label-tertiary)' }}>
                      {syncing
                        ? tt('projects.status.syncing')
                        : dev.status === 'online'
                          ? tt('projects.panel.onlineMeta', {
                              projects: dev.projects.length,
                              latency: dev.latencyMs ?? 0,
                            })
                          : dev.status}
                    </span>
                  </div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                    <label style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 12.5, cursor: 'pointer' }}>
                      <input
                        type="checkbox"
                        checked={dev.enabled}
                        onChange={(e) => { void controller.toggleDeviceEnabled(dev.alias, e.target.checked) }}
                      />
                      <span>{tt('projects.panel.aggregateToggle')}</span>
                    </label>
                    <button
                      type="button"
                      className={css.ghostButton}
                      disabled={syncing}
                      onClick={() => { void controller.syncDevices({ alias: dev.alias, force: true }) }}
                    >
                      {tt('common.refresh')}
                    </button>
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
                  <div style={{ fontSize: 12, color: 'var(--dsw-alias-state-error-primary)' }}>
                    {dev.error}
                  </div>
                )}

                {isEditing && (
                  <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr auto', gap: 8, alignItems: 'end' }}>
                    <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12 }}>
                      <span>{tt('projects.panel.dshHome')}</span>
                      <input
                        type="text"
                        className={css.input}
                        value={dshHomeDraft}
                        placeholder="~/.dsh"
                        onChange={(e) => { setDshHomeDraft(e.target.value) }}
                      />
                    </label>
                    <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12 }}>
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
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                    {dev.projects.map(proj => (
                      <span
                        key={proj.id}
                        style={{
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: 6,
                          padding: '3px 8px',
                          borderRadius: 'var(--dsw-radius-sm, 6px)',
                          border: '1px solid var(--dsw-alias-border-l1)',
                          fontSize: 12,
                        }}
                      >
                        <button
                          type="button"
                          style={{ border: 'none', background: 'transparent', color: 'inherit', cursor: 'pointer', padding: 0 }}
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
                        {proj.manual && (
                          <button
                            type="button"
                            aria-label={tt('projects.panel.removePinned')}
                            style={{ border: 'none', background: 'transparent', color: 'var(--dsw-alias-label-tertiary)', cursor: 'pointer', padding: 0 }}
                            onClick={() => { void controller.removePinnedProject(dev.alias, proj.path) }}
                          >
                            x
                          </button>
                        )}
                      </span>
                    ))}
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
