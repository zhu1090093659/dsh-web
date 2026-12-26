import { useState } from 'react'
import type { ReactNode } from 'react'
import { failureOf } from './host-api.ts'
import type { AgentsTransport } from './host-api.ts'
import { t } from './locales.ts'
import { HarnessForm } from './HarnessForm.tsx'
import { HelpHint } from './HelpHint.tsx'
import { derivedHarnessToolName } from '../protocol.ts'
import type { AgentsStateView, HarnessAdapterInfo, HarnessProfile } from '../protocol.ts'
import css from './agents.module.css'

export interface HarnessPanelProps {
  state: AgentsStateView
  transport: AgentsTransport
  refresh: () => Promise<void>
}

interface ProbeResult {
  ok: boolean
  text: string
}

type DiscoveryStatus = 'added' | 'configured' | 'failed' | 'unavailable'

interface DiscoveryRow {
  adapter: string
  label: string
  command: string
  status: DiscoveryStatus
  version?: string
  error?: string
}

function discoveryStatusLabel(status: DiscoveryStatus): string {
  if (status === 'added') return t('harness.discover.added')
  if (status === 'configured') return t('harness.discover.configured')
  if (status === 'failed') return t('harness.discover.failed')
  return t('harness.discover.unavailable')
}

function discoveryDetailOf(row: DiscoveryRow): string {
  if (row.status === 'failed') return row.error ?? t('harness.discover.failed')
  if (row.status === 'unavailable') return t('harness.discover.missingHint', { command: commandNameOf(row.command) })
  return row.version === undefined ? t('harness.discover.readyHint') : t('harness.card.probeVersion', { version: row.version })
}

function commandNameOf(command: string): string {
  const trimmed = command.trim().replace(/[\\/]+$/, '')
  const parts = trimmed.split(/[\\/]/)
  const name = parts[parts.length - 1] ?? command
  return name.replace(/\.(exe|cmd|bat|com)$/i, extension => extension.toLowerCase())
}

/** Clipping is visual only; title and aria-label retain the full value. */
function MetaValue({ value, display }: { value: string; display?: string }): ReactNode {
  return <dd className={css.metaValue + ' ' + css.profileMetaValue} title={value} aria-label={value}>{display ?? value}</dd>
}

function adapterLabelOf(adapters: readonly HarnessAdapterInfo[], id: string): string {
  return adapters.find(adapter => adapter.id === id)?.label ?? id
}

function transportLabelOf(profile: HarnessProfile): string {
  if (profile.transport !== 'ssh') return t('harness.card.transportLocal')
  const host = profile.sshHost ?? ''
  return host === '' ? 'SSH' : t('harness.card.transportSsh', { host })
}

function profileLayerOf(profile: HarnessProfile): string | undefined {
  const parts = [profile.cliProfile, profile.appDataDir, profile.agent, profile.settingsPath].filter((part): part is string => part !== undefined && part !== '')
  return parts.length === 0 ? undefined : parts.join(' · ')
}

function permissionsLabelOf(profile: HarnessProfile): string {
  return profile.permissions === 'manual' ? t('harness.card.permissionsManual') : t('harness.card.permissionsAuto')
}

interface HarnessCardProps {
  profile: HarnessProfile
  adapters: readonly HarnessAdapterInfo[]
  transport: AgentsTransport
  onEdit: () => void
  onDuplicate: () => void
  onChanged: () => Promise<void>
}

function HarnessCard({ profile, adapters, transport, onEdit, onDuplicate, onChanged }: HarnessCardProps): ReactNode {
  const [confirmingDelete, setConfirmingDelete] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [deleteError, setDeleteError] = useState('')
  const [probing, setProbing] = useState(false)
  const [probe, setProbe] = useState<ProbeResult | undefined>(undefined)
  const adapter = adapters.find(candidate => candidate.id === profile.adapter)
  const adapterLabel = adapterLabelOf(adapters, profile.adapter)
  const command = profile.command || adapter?.defaultCommand || profile.adapter
  const busy = deleting || probing
  const runProbe = (): void => {
    if (probing || deleting) return
    setProbing(true)
    setProbe(undefined)
    void transport.probeHarness(profile.id).then(
      (version) => {
        setProbing(false)
        setProbe({ ok: true, text: version === '' ? t('harness.card.probeOk') : t('harness.card.probeVersion', { version }) })
      },
      (failure: unknown) => {
        setProbing(false)
        setProbe({ ok: false, text: failureOf(failure).message })
      },
    )
  }
  const remove = (): void => {
    if (deleting) return
    setConfirmingDelete(false)
    setDeleting(true)
    setDeleteError('')
    void (async () => {
      try {
        await transport.deleteHarness(profile.id)
      } catch (failure) {
        setDeleting(false)
        setDeleteError(failureOf(failure).message)
        return
      }
      setDeleting(false)
      await onChanged()
    })()
  }
  const probeClass = probe === undefined
    ? css.feedback
    : css.feedback + ' ' + (probe.ok ? css.feedbackOk : css.feedbackError)
  return (
    <article className={css.harnessCard} data-dsh-part="harness-card">
      <div className={css.harnessCardHead}>
        <div className={css.harnessIdentity}>
          <span className={css.harnessMonogram} aria-hidden="true">{adapterLabel.slice(0, 1).toUpperCase()}</span>
          <div className={css.harnessHeading}>
            <div className={css.harnessTitleRow}>
              <h4 className={css.harnessName}>{profile.name}</h4>
              <span className={css.statusPill + ' ' + (profile.enabled ? css.statusOn : css.statusOff)}>
                <span className={css.statusDot} aria-hidden="true" />
                {profile.enabled ? t('harness.card.enabled') : t('harness.card.disabled')}
              </span>
            </div>
            <span className={css.harnessAdapter}>{t('harness.card.adapter')} · {adapterLabel}</span>
          </div>
        </div>
        <div className={css.harnessActions}>
          <button type="button" className={css.primary} disabled={busy} onClick={onEdit}>{t('harness.card.edit')}</button>
          <button type="button" className={css.secondary} disabled={busy} onClick={onDuplicate}>{t('harness.card.duplicate')}</button>
          <button type="button" className={css.secondary} disabled={busy} onClick={runProbe}>
            {probing ? t('harness.card.probing') : t('harness.card.probe')}
          </button>
          {confirmingDelete ? (
            <>
              <button type="button" className={css.danger} disabled={deleting} onClick={remove}>{t('harness.card.deleteConfirm')}</button>
              <button type="button" className={css.secondary} disabled={deleting} onClick={() => { setConfirmingDelete(false) }}>{t('harness.card.cancel')}</button>
            </>
          ) : (
            <button type="button" className={css.secondary} disabled={busy} onClick={() => { setConfirmingDelete(true) }}>{t('harness.card.delete')}</button>
          )}
        </div>
      </div>
      <dl className={css.profileMeta}>
        <div className={css.profileMetaItem}>
          <dt className={css.profileMetaLabel}>{t('harness.card.id')}</dt>
          <MetaValue value={profile.id} />
        </div>
        <div className={css.profileMetaItem}>
          <dt className={css.profileMetaLabel}>{t('harness.card.toolName')}</dt>
          <MetaValue value={derivedHarnessToolName(profile.id)} />
        </div>
        <div className={css.profileMetaItem}>
          <dt className={css.profileMetaLabel}>{t('harness.card.command')}</dt>
          <MetaValue value={command} display={commandNameOf(command)} />
        </div>
        {profile.model === undefined ? null : (
          <div className={css.profileMetaItem}>
            <dt className={css.profileMetaLabel}>{t('harness.card.model')}</dt>
            <MetaValue value={profile.model} />
          </div>
        )}
        {profile.reasoningEffort === undefined ? null : (
          <div className={css.profileMetaItem}>
            <dt className={css.profileMetaLabel}>{t('harness.card.reasoningEffort')}</dt>
            <MetaValue value={profile.reasoningEffort} />
          </div>
        )}
        {profileLayerOf(profile) === undefined ? null : (
          <div className={css.profileMetaItem}>
            <dt className={css.profileMetaLabel}>{t('harness.card.profile')}</dt>
            <MetaValue value={profileLayerOf(profile) as string} />
          </div>
        )}
        <div className={css.profileMetaItem}>
          <dt className={css.profileMetaLabel}>{t('harness.card.transport')}</dt>
          <MetaValue value={transportLabelOf(profile)} />
        </div>
        <div className={css.profileMetaItem}>
          <dt className={css.profileMetaLabel}>{t('harness.card.permissions')}</dt>
          <MetaValue value={permissionsLabelOf(profile)} />
        </div>
      </dl>
      {profile.description === undefined || profile.description === '' ? null : <p className={css.harnessDescription}>{profile.description}</p>}
      {deleteError === '' ? null : <p className={css.noticeError} role="alert">{deleteError}</p>}
      {probe === undefined ? null : <p className={probeClass} role={probe.ok ? 'status' : 'alert'} data-dsh-part="harness-probe">{probe.text}</p>}
    </article>
  )
}

export function HarnessPanel({ state, transport, refresh }: HarnessPanelProps): ReactNode {
  const [editing, setEditing] = useState<{ profile?: HarnessProfile; template?: HarnessProfile } | undefined>(undefined)
  const [discovering, setDiscovering] = useState(false)
  const [discovery, setDiscovery] = useState<readonly DiscoveryRow[] | undefined>(undefined)
  const [discoveryError, setDiscoveryError] = useState('')
  const harnesses = Array.isArray(state.harnesses) ? state.harnesses : []
  const adapters = Array.isArray(state.harnessAdapters) ? state.harnessAdapters : []
  const runDiscovery = (): void => {
    if (discovering || adapters.length === 0) return
    setDiscovering(true)
    setDiscovery(undefined)
    setDiscoveryError('')
    void (async () => {
      try {
        const candidates = await transport.discoverHarnesses()
        const rows: DiscoveryRow[] = []
        for (const candidate of candidates) {
          const base = { adapter: candidate.adapter, label: candidate.label, command: candidate.command }
          const version = candidate.version === undefined ? {} : { version: candidate.version }
          if (!candidate.available) {
            rows.push({ ...base, status: 'unavailable', ...version, ...(candidate.error === undefined ? {} : { error: candidate.error }) })
            continue
          }
          if (harnesses.some(profile => profile.adapter === candidate.adapter && profile.transport === 'local')) {
            rows.push({ ...base, ...version, status: 'configured' })
            continue
          }
          try {
            await transport.saveHarness({ name: candidate.label, adapter: candidate.adapter, command: candidate.command, enabled: true, transport: 'local', permissions: 'auto' })
            rows.push({ ...base, ...version, status: 'added' })
          } catch (failure) {
            rows.push({ ...base, ...version, status: 'failed', error: failureOf(failure).message })
          }
        }
        setDiscovery(rows)
        if (rows.some(row => row.status === 'added')) await refresh()
      } catch (failure) {
        setDiscoveryError(failureOf(failure).message)
      } finally {
        setDiscovering(false)
      }
    })()
  }
  if (editing !== undefined) {
    return (
      <HarnessForm
        harness={editing.profile}
        template={editing.template}
        adapters={adapters}
        existingIds={harnesses.map(profile => profile.id)}
        sshHosts={state.sshHosts}
        transport={transport}
        onSaved={async () => { setEditing(undefined); await refresh() }}
        onCancel={() => { setEditing(undefined) }}
      />
    )
  }
  return (
    <section className={css.section + ' ' + css.harnessPanel} data-dsh-part="harness-panel">
      <div className={css.sectionHead}>
        <h3 className={css.sectionTitle}>{t('harness.title')}</h3>
        <div className={css.runActions}>
          <button type="button" className={css.secondary} disabled={discovering || adapters.length === 0} onClick={runDiscovery}>
            {discovering ? t('harness.discover.busy') : t('harness.discover')}
          </button>
          <button type="button" className={css.primary} disabled={discovering} onClick={() => { setEditing({ profile: undefined }) }}>{t('harness.add')}</button>
        </div>
      </div>
      {discovering ? <p className={css.feedback} role="status">{t('harness.discover.busy')}</p> : null}
      {discoveryError === '' ? null : <p className={css.noticeError} role="alert">{discoveryError}</p>}
      {discovery === undefined || discovery.length === 0 ? null : (
        <div className={css.discovery} data-dsh-part="harness-discovery" role="status">
          <div className={css.titleHelpRow}>
            <p className={css.discoveryTitle}>{t('harness.discover.title')}</p>
            <HelpHint content={t('harness.discover.note')} label={'? ' + t('harness.discover.title')} maxWidth={320} />
          </div>
          <ul className={css.discoveryList}>
            {discovery.map(row => {
              const tone = row.status === 'added' || row.status === 'configured' ? css.statusOn : row.status === 'failed' ? css.statusError : css.statusOff
              return (
                <li key={row.adapter} className={css.discoveryRow} data-dsh-part="harness-discovery-row" data-status={row.status}>
                  <div className={css.discoveryRowHead}>
                    <span className={css.discoveryName}>{row.label}</span>
                    <span className={css.statusPill + ' ' + tone} title={row.error}>
                      <span className={css.statusDot} aria-hidden="true" />
                      {discoveryStatusLabel(row.status)}
                    </span>
                  </div>
                  <p className={css.discoveryDetail}>{discoveryDetailOf(row)}</p>
                </li>
              )
            })}
          </ul>
        </div>
      )}
      {harnesses.length === 0 ? (
        <div className={css.empty} data-dsh-part="harness-empty">
          <p className={css.emptyTitle}>{t('harness.empty')}</p>
          <p className={css.emptyHint}>{t('harness.emptyHint')}</p>
        </div>
      ) : (
        <ul className={css.harnessList}>
          {harnesses.map(profile => (
            <li key={profile.id} className={css.harnessListItem}>
              <HarnessCard
                profile={profile}
                adapters={adapters}
                transport={transport}
                onEdit={() => { setEditing({ profile }) }}
                onDuplicate={() => { setEditing({ template: profile }) }}
                onChanged={refresh}
              />
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}
