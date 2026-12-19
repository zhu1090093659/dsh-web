import { useState } from 'react'
import type { ReactNode } from 'react'
import { failureOf } from './host-api.ts'
import type { AgentsTransport } from './host-api.ts'
import { t } from './locales.ts'
import { HarnessForm } from './HarnessForm.tsx'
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

/** Clipping is visual only; title and aria-label retain the full value. */
function MetaValue({ value }: { value: string }): ReactNode {
  return <dd className={css.metaValue} title={value} aria-label={value}>{value}</dd>
}

function adapterLabelOf(adapters: readonly HarnessAdapterInfo[], id: string): string {
  return adapters.find(adapter => adapter.id === id)?.label ?? id
}

function transportLabelOf(profile: HarnessProfile): string {
  if (profile.transport !== 'ssh') return t('harness.card.transportLocal')
  const host = profile.sshHost ?? ''
  return host === '' ? 'SSH' : t('harness.card.transportSsh', { host })
}

function permissionsLabelOf(profile: HarnessProfile): string {
  return profile.permissions === 'manual' ? t('harness.card.permissionsManual') : t('harness.card.permissionsAuto')
}

interface HarnessCardProps {
  profile: HarnessProfile
  adapters: readonly HarnessAdapterInfo[]
  transport: AgentsTransport
  onEdit: () => void
  onChanged: () => Promise<void>
}

function HarnessCard({ profile, adapters, transport, onEdit, onChanged }: HarnessCardProps): ReactNode {
  const [confirmingDelete, setConfirmingDelete] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [deleteError, setDeleteError] = useState('')
  const [probing, setProbing] = useState(false)
  const [probe, setProbe] = useState<ProbeResult | undefined>(undefined)
  const adapter = adapters.find(candidate => candidate.id === profile.adapter)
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
    <article className={css.memberCard} data-dsh-part="harness-card">
      <div className={css.rowHead}>
        <h4 className={css.memberName}>{profile.name}</h4>
        <span className={css.rowBadge + ' ' + (profile.enabled ? css.toneSuccess : css.toneError)}>
          {profile.enabled ? t('harness.card.enabled') : t('harness.card.disabled')}
        </span>
      </div>
      <dl className={css.meta}>
        <div className={css.metaItem}>
          <dt className={css.metaLabel}>{t('harness.card.adapter')}</dt>
          <MetaValue value={adapterLabelOf(adapters, profile.adapter)} />
        </div>
        <div className={css.metaItem}>
          <dt className={css.metaLabel}>{t('harness.card.id')}</dt>
          <MetaValue value={profile.id} />
        </div>
        <div className={css.metaItem}>
          <dt className={css.metaLabel}>{t('harness.card.toolName')}</dt>
          <MetaValue value={derivedHarnessToolName(profile.id)} />
        </div>
        <div className={css.metaItem}>
          <dt className={css.metaLabel}>{t('harness.card.command')}</dt>
          <MetaValue value={command} />
        </div>
        {profile.model === undefined ? null : (
          <div className={css.metaItem}>
            <dt className={css.metaLabel}>{t('harness.card.model')}</dt>
            <MetaValue value={profile.model} />
          </div>
        )}
        <div className={css.metaItem}>
          <dt className={css.metaLabel}>{t('harness.card.transport')}</dt>
          <MetaValue value={transportLabelOf(profile)} />
        </div>
        <div className={css.metaItem}>
          <dt className={css.metaLabel}>{t('harness.card.permissions')}</dt>
          <MetaValue value={permissionsLabelOf(profile)} />
        </div>
      </dl>
      {profile.description === undefined || profile.description === '' ? null : <p className={css.memberBrief}>{profile.description}</p>}
      {deleteError === '' ? null : <p className={css.noticeError} role="alert">{deleteError}</p>}
      <p className={probeClass} role={probe !== undefined && !probe.ok ? 'alert' : 'status'} data-dsh-part="harness-probe">{probe === undefined ? '' : probe.text}</p>
      <div className={css.memberActions}>
        <button type="button" className={css.primary} disabled={busy} onClick={onEdit}>{t('harness.card.edit')}</button>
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
    </article>
  )
}

export function HarnessPanel({ state, transport, refresh }: HarnessPanelProps): ReactNode {
  const [editing, setEditing] = useState<{ profile: HarnessProfile | undefined } | undefined>(undefined)
  const harnesses = Array.isArray(state.harnesses) ? state.harnesses : []
  const adapters = Array.isArray(state.harnessAdapters) ? state.harnessAdapters : []
  if (editing !== undefined) {
    return (
      <HarnessForm
        harness={editing.profile}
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
    <section className={css.section} data-dsh-part="harness-panel">
      <div className={css.sectionHead}>
        <h3 className={css.sectionTitle}>{t('harness.title')}</h3>
        <button type="button" className={css.primary} onClick={() => { setEditing({ profile: undefined }) }}>{t('harness.add')}</button>
      </div>
      {harnesses.length === 0 ? (
        <div className={css.empty} data-dsh-part="harness-empty">
          <p className={css.emptyTitle}>{t('harness.empty')}</p>
          <p className={css.emptyHint}>{t('harness.emptyHint')}</p>
        </div>
      ) : (
        <ul className={css.memberGrid}>
          {harnesses.map(profile => (
            <li key={profile.id} className={css.memberItem}>
              <HarnessCard
                profile={profile}
                adapters={adapters}
                transport={transport}
                onEdit={() => { setEditing({ profile }) }}
                onChanged={refresh}
              />
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}
