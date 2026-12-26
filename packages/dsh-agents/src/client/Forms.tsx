/**
 * Blank optional fields inherit or clear Host defaults.
 * Permission, model, effort and workspace stay pickers so users cannot enter ids the Host cannot resolve.
 */
import { useEffect, useState } from 'react'
import type { ReactNode } from 'react'
import { t } from './locales.ts'
import { effortLevels, effortRows, modelDeclaresNoLevels, modelRows } from './model-options.ts'
import { PERMISSION_MODES, permissionLabel } from './permissions.ts'
import { DESCRIPTION_MAX_LENGTH } from '../protocol.ts'
import type { AgentsModelOption, AgentsWorkspaceOption, HarnessOptionSet, HarnessProfile, MemberDraft, MemberDefinition, AgentsPermission, TeamDefinition, TeamDraft } from '../protocol.ts'
import type { AgentsTransport } from './host-api.ts'
import { harnessDraftFromProfile } from '../core/harness-presets.ts'
import { HarnessModelPickers } from './HarnessOptionControls.tsx'
import { PetPortrait, usePetCatalog } from './pet-portraits.tsx'
import { HelpHint } from './HelpHint.tsx'
import css from './agents.module.css'

export function teamDraftOf(team: TeamDefinition, overrides?: { leadPreset?: string | undefined; leadHarness?: string | undefined }): TeamDraft {
  const leadPreset = overrides !== undefined && 'leadPreset' in overrides ? overrides.leadPreset : team.leadPreset
  const leadHarness = overrides !== undefined && 'leadHarness' in overrides ? overrides.leadHarness : team.leadHarness
  return {
    id: team.id,
    name: team.name,
    ...(team.description === undefined ? {} : { description: team.description }),
    ...(team.workspaceId === undefined ? {} : { workspaceId: team.workspaceId }),
    ...(leadPreset === undefined ? {} : { leadPreset }),
    ...(leadHarness === undefined ? {} : { leadHarness }),
    ...(team.leadPetId === undefined ? {} : { leadPetId: team.leadPetId }),
    ...(team.order === undefined ? {} : { order: team.order }),
  }
}

export interface DescribeDraft {
  name: string
  intent?: string
}

export interface TeamFormProps {
  team: TeamDefinition | undefined
  busy: boolean
  presets: readonly string[]
  workspaces: readonly AgentsWorkspaceOption[]
  harnesses?: readonly HarnessProfile[]
  onDescribe?: (draft: DescribeDraft) => Promise<string>
  onSubmit: (draft: TeamDraft) => void
  onCancel: () => void
}

function PetSelect({ label, value, onChange }: { label: string; value: string; onChange: (value: string) => void }): ReactNode {
  const catalog = usePetCatalog()
  const selected = catalog.pets.find(pet => pet.id === value)
  const unlisted = value !== '' && catalog.status === 'ready' && selected === undefined
  return (
    <div className={css.field} data-dsh-part="pet-picker">
      <span className={css.labelWithHelp}>
        <span className={css.fieldLabel}>{label}</span>
        {catalog.status === 'unavailable' ? null : <HelpHint content={t('form.petHint')} label={'? ' + label} maxWidth={320} />}
      </span>
      <span className={css.petPickerRow}>
        {selected?.image === undefined ? null : <span className={css.petPickerPreview}><PetPortrait pet={selected} /></span>}
        <select className={css.input} aria-label={label} value={value} onChange={(event) => { onChange(event.target.value) }}>
          <option value="">{t('form.petAuto')}</option>
          {catalog.pets.filter(pet => pet.image !== undefined).map(pet => <option key={pet.id} value={pet.id}>{pet.name}</option>)}
          {unlisted ? <option value={value}>{value + t('form.petUnlisted')}</option> : null}
        </select>
      </span>
      {catalog.status === 'unavailable' ? <span className={css.fieldHint}>{t('form.petUnavailable')}</span> : null}
    </div>
  )
}

export function TeamForm({ team, busy, presets, workspaces, harnesses, onDescribe, onSubmit, onCancel }: TeamFormProps): ReactNode {
  const [name, setName] = useState(team?.name ?? '')
  const [description, setDescription] = useState(team?.description ?? '')
  const [workspaceId, setWorkspaceId] = useState(team?.workspaceId ?? '')
  const [leadRuntime, setLeadRuntime] = useState<'dsh' | 'harness'>(team?.leadHarness !== undefined ? 'harness' : 'dsh')
  const [leadPreset, setLeadPreset] = useState(team?.leadPreset ?? '')
  const [leadHarness, setLeadHarness] = useState(team?.leadHarness ?? '')
  const [leadPetId, setLeadPetId] = useState(team?.leadPetId ?? '')
  const [nameTouched, setNameTouched] = useState(false)
  const [error, setError] = useState('')
  const [generating, setGenerating] = useState(false)
  const [generateError, setGenerateError] = useState('')
  const profiles = harnesses ?? []
  const showLeadRuntime = profiles.length > 0 || team?.leadHarness !== undefined
  const harnessUnlisted = leadHarness !== '' && !profiles.some(profile => profile.id === leadHarness)
  const trimmedName = name.trim()
  const invalidName = trimmedName === '' && nameTouched
  const canSubmit = trimmedName !== ''
  const selectedWorkspace = workspaces.find(workspace => workspace.id === workspaceId)
  // Keep an unlisted pin visible; calling it unbound would misstate where the squad runs.
  const workspaceLabel = selectedWorkspace !== undefined
    ? selectedWorkspace.title
    : workspaceId === '' ? t('detail.noWorkspace') : workspaceId + t('form.workspaceUnlisted')
  const leadLabel = leadRuntime === 'harness'
    ? (profiles.find(profile => profile.id === leadHarness)?.name ?? (leadHarness === '' ? t('form.leadRuntimeHarness') : leadHarness))
    : (leadPreset === '' ? t('squad.leadPresetInherit') : leadPreset)
  const changeLeadRuntime = (next: 'dsh' | 'harness'): void => {
    setLeadRuntime(next)
    if (next === 'harness' && leadHarness === '') {
      const first = profiles.find(profile => profile.enabled) ?? profiles[0]
      if (first !== undefined) setLeadHarness(first.id)
    }
  }
  const generate = (): void => {
    if (onDescribe === undefined || generating) return
    setGenerating(true)
    setGenerateError('')
    const intent = description.trim()
    void onDescribe({ name: trimmedName, ...(intent === '' ? {} : { intent }) })
      .then((text) => { setDescription(text) })
      .catch((failure: unknown) => {
        setGenerateError(failure instanceof Error ? failure.message : t('error.unknown'))
        if (intent === '') {
          setDescription(t('form.descriptionTemplate', { name: trimmedName === '' ? t('form.previewName') : trimmedName }))
        }
      })
      .finally(() => { setGenerating(false) })
  }
  const submit = (): void => {
    if (trimmedName === '') {
      setNameTouched(true)
      setError(t('form.nameRequired'))
      return
    }
    if (leadRuntime === 'harness' && leadHarness === '') {
      setError(t('form.leadHarnessRequired'))
      return
    }
    setError('')
    const pinnedLead = leadPreset.trim()
    onSubmit({
      ...(team === undefined ? {} : teamDraftOf(team)),
      name: trimmedName,
      description,
      workspaceId: workspaceId.trim(),
      // Send both keys even when cleared so a full replacement removes the other runtime pin.
      leadPreset: leadRuntime === 'dsh' && pinnedLead !== '' ? pinnedLead : undefined,
      leadHarness: leadRuntime === 'harness' && leadHarness !== '' ? leadHarness : undefined,
      leadPetId: leadPetId === '' ? undefined : leadPetId,
    })
  }
  return (
    <form className={css.form + ' ' + css.formWide} data-dsh-part="team-form" onSubmit={(event) => { event.preventDefault(); submit() }}>
      <div className={css.formLayout}>
        <div className={css.formGroups}>
          <fieldset className={css.formGroup} data-dsh-part="team-form-basics">
            <legend className={css.formGroupTitle}>
              <span className={css.labelWithHelp}>
                {t('form.basics')}
                <HelpHint content={t('form.basicsHint')} label={'? ' + t('form.basics')} maxWidth={320} />
              </span>
            </legend>
            <div className={css.field}>
              <span className={css.labelWithHelp}>
                <label className={css.fieldLabel} htmlFor="team-form-name">
                  {t('form.name')}
                  <span className={css.fieldRequired} aria-hidden="true">*</span>
                </label>
                <HelpHint content={t('form.nameHint')} label={'? ' + t('form.name')} maxWidth={320} />
              </span>
              <input
                id="team-form-name"
                className={css.input}
                required
                value={name}
                placeholder={t('form.namePlaceholder')}
                aria-invalid={invalidName}
                onChange={(event) => { setName(event.target.value) }}
                onBlur={() => { setNameTouched(true) }}
              />
              {invalidName ? <span className={css.fieldHint + ' ' + css.fieldHintError}>{t('form.nameRequired')}</span> : null}
            </div>
            <div className={css.field}>
              <span className={css.labelWithHelp}>
                <span className={css.fieldLabel}>{t('form.description')}</span>
                <HelpHint content={t('form.descriptionHint')} label={'? ' + t('form.description')} maxWidth={320} />
              </span>
              <textarea
                className={css.textarea}
                rows={3}
                maxLength={DESCRIPTION_MAX_LENGTH}
                value={description}
                placeholder={t('form.descriptionPlaceholder')}
                onChange={(event) => { setDescription(event.target.value) }}
              />
              {onDescribe === undefined ? null : (
                <div className={css.inlineRow}>
                  <button
                    type="button"
                    className={css.action + ' ' + css.actionSmall}
                    disabled={busy || generating || (trimmedName === '' && description.trim() === '')}
                    onClick={generate}
                  >
                    {generating ? t('form.generating') : t('form.generate')}
                  </button>
                </div>
              )}
              {generateError === '' ? null : <span className={css.fieldHint + ' ' + css.fieldHintError} role="status">{generateError}</span>}
            </div>
          </fieldset>
          <fieldset className={css.formGroup} data-dsh-part="team-form-runtime">
            <legend className={css.formGroupTitle}>
              <span className={css.labelWithHelp}>
                {t('form.runtime')}
                <HelpHint content={t('form.runtimeHint')} label={'? ' + t('form.runtime')} maxWidth={320} />
              </span>
            </legend>
            <div className={css.field}>
              <span className={css.labelWithHelp}>
                <span className={css.fieldLabel}>{t('form.workspace')}</span>
                <HelpHint content={t('form.workspaceHint')} label={'? ' + t('form.workspace')} maxWidth={320} />
              </span>
              {/* Keep an unlisted workspace selectable so saving cannot silently clear it. */}
              <select className={css.input} aria-label={t('form.workspace')} value={workspaceId} onChange={(event) => { setWorkspaceId(event.target.value) }}>
                <option value="">{t('form.workspaceInherit')}</option>
                {workspaces.map(workspace => (
                  <option key={workspace.id} value={workspace.id} title={workspace.path ?? workspace.id}>{workspace.title}</option>
                ))}
                {selectedWorkspace !== undefined || workspaceId === '' ? null : (
                  <option key={workspaceId} value={workspaceId}>{workspaceId + t('form.workspaceUnlisted')}</option>
                )}
              </select>
            </div>
            {showLeadRuntime ? (
              <div className={css.field}>
                <span className={css.labelWithHelp}>
                  <span className={css.fieldLabel}>{t('form.leadRuntime')}</span>
                  <HelpHint content={leadRuntime === 'harness' ? t('form.leadRuntimeHarnessHint') : t('form.leadRuntimeDshHint')} label={'? ' + t('form.leadRuntime')} maxWidth={320} />
                </span>
                <select
                  className={css.input}
                  aria-label={t('form.leadRuntime')}
                  value={leadRuntime}
                  onChange={(event) => { changeLeadRuntime(event.target.value === 'harness' ? 'harness' : 'dsh') }}
                >
                  <option value="dsh">{t('form.leadRuntimeDsh')}</option>
                  <option value="harness">{t('form.leadRuntimeHarness')}</option>
                </select>
              </div>
            ) : null}
            {leadRuntime === 'dsh' ? (
              <div className={css.field}>
                <span className={css.labelWithHelp}>
                  <span className={css.fieldLabel}>{t('form.leadPreset')}</span>
                  <HelpHint content={presets.length === 0 ? t('form.leadPresetHintTyped') : t('form.leadPresetHint')} label={'? ' + t('form.leadPreset')} maxWidth={320} />
                </span>
                {presets.length === 0 ? (
                  <input className={css.input} value={leadPreset} placeholder={t('form.leadPresetPlaceholder')} onChange={(event) => { setLeadPreset(event.target.value) }} />
                ) : (
                  <select className={css.input} value={leadPreset} aria-label={t('form.leadPreset')} onChange={(event) => { setLeadPreset(event.target.value) }}>
                    <option value="">{t('squad.leadPresetInherit')}</option>
                    {presets.map(id => <option key={id} value={id}>{id}</option>)}
                  </select>
                )}
              </div>
            ) : (
              <div className={css.field}>
                <span className={css.labelWithHelp}>
                  <span className={css.fieldLabel}>{t('form.leadHarness')}</span>
                  <HelpHint content={t('form.leadHarnessHint')} label={'? ' + t('form.leadHarness')} maxWidth={320} />
                </span>
                <select
                  className={css.input}
                  aria-label={t('form.leadHarness')}
                  value={leadHarness}
                  onChange={(event) => { setLeadHarness(event.target.value) }}
                >
                  {profiles.map(profile => (
                    <option key={profile.id} value={profile.id}>{profile.name + (profile.enabled ? '' : t('form.harnessDisabled'))}</option>
                  ))}
                  {harnessUnlisted ? <option value={leadHarness}>{leadHarness + t('form.harnessUnlisted')}</option> : null}
                </select>
              </div>
            )}
            <PetSelect label={t('form.leadPet')} value={leadPetId} onChange={setLeadPetId} />
          </fieldset>
        </div>
        <aside className={css.formPreview} data-dsh-part="team-form-preview" aria-label={t('form.preview')}>
          <span className={css.formPreviewLabel}>{t('form.preview')}</span>
          <div className={css.formPreviewCard}>
            <span className={css.formPreviewName}>{trimmedName === '' ? t('form.previewName') : trimmedName}</span>
            <span className={css.formPreviewMeta}>{t('list.memberCount', { count: String(team?.members.length ?? 0) })}</span>
            <span className={css.formPreviewDescription}>{description.trim() === '' ? t('list.noDescription') : description.trim()}</span>
            <span className={css.formPreviewFoot}>
              <span>{t('form.previewWorkspace', { name: workspaceLabel })}</span>
              <span>{t('form.previewLead', { name: leadLabel })}</span>
            </span>
          </div>
        </aside>
      </div>
      {error === '' ? null : <p className={css.noticeError} role="alert">{error}</p>}
      <div className={css.formActions}>
        <button type="submit" className={css.primary} disabled={busy || !canSubmit}>{team === undefined ? t('form.create') : t('form.save')}</button>
        <button type="button" className={css.secondary} onClick={onCancel}>{t('form.cancel')}</button>
      </div>
    </form>
  )
}

export interface MemberFormProps {
  teamId: string
  member: MemberDefinition | undefined
  busy: boolean
  harnesses?: readonly HarnessProfile[]
  models?: readonly AgentsModelOption[]
  efforts?: readonly string[]
  transport?: AgentsTransport
  onSubmit: (teamId: string, draft: MemberDraft) => void
  onCancel: () => void
}

export function MemberForm({ teamId, member, busy, harnesses, models, efforts, transport, onSubmit, onCancel }: MemberFormProps): ReactNode {
  const [name, setName] = useState(member?.name ?? '')
  const [harness, setHarness] = useState(member?.harness ?? '')
  const [preset, setPreset] = useState(member?.preset ?? '')
  const [permission, setPermission] = useState<string>(member?.permission ?? '')
  const [model, setModel] = useState(member?.model ?? '')
  const [reasoningEffort, setReasoningEffort] = useState(member?.reasoningEffort ?? '')
  const [brief, setBrief] = useState(member?.brief ?? '')
  const [petId, setPetId] = useState(member?.petId ?? '')
  const [error, setError] = useState('')
  const levels = effortLevels(models, efforts, model)
  const profileList = harnesses ?? []
  const harnessUnlisted = harness !== '' && !profileList.some(profile => profile.id === harness)
  const [harnessOptions, setHarnessOptions] = useState<HarnessOptionSet | undefined>(undefined)
  const [harnessOptionsLoading, setHarnessOptionsLoading] = useState(false)
  useEffect(() => {
    if (harness === '' || transport === undefined) {
      setHarnessOptions(undefined)
      setHarnessOptionsLoading(false)
      return
    }
    const profile = (harnesses ?? []).find(candidate => candidate.id === harness)
    if (profile === undefined) return
    let active = true
    setHarnessOptionsLoading(true)
    void (async () => {
      try {
        const next = await transport.harnessOptions({ harness: harnessDraftFromProfile(profile) })
        if (!active) return
        setHarnessOptions(next)
        setHarnessOptionsLoading(false)
      } catch {
        if (!active) return
        setHarnessOptions(undefined)
        setHarnessOptionsLoading(false)
      }
    })()
    return () => { active = false }
  }, [harness, transport])
  const submit = (): void => {
    if (name.trim() === '') {
      setError(t('form.nameRequired'))
      return
    }
    setError('')
    const identity = {
      ...(member === undefined ? {} : { id: member.id }),
      name: name.trim(),
      brief,
      ...(petId === '' ? {} : { petId }),
    }
    if (harness !== '') {
      onSubmit(teamId, {
        ...identity,
        harness,
        ...(model.trim() === '' ? {} : { model: model.trim() }),
        ...(reasoningEffort.trim() === '' ? {} : { reasoningEffort: reasoningEffort.trim() }),
      })
      return
    }
    onSubmit(teamId, {
      ...identity,
      preset,
      permission: permission === '' ? undefined : (permission as AgentsPermission),
      model,
      reasoningEffort,
    })
  }
  return (
    <form className={css.form + ' ' + css.memberForm} data-dsh-part="member-form" onSubmit={(event) => { event.preventDefault(); submit() }}>
      <h3 className={css.sectionTitle}>{t('form.memberTitle')}</h3>
      <label className={css.field}>
        <span className={css.fieldLabel}>{t('form.name')}</span>
        <input className={css.input} value={name} placeholder={t('form.namePlaceholder')} onChange={(event) => { setName(event.target.value) }} />
      </label>
      <div className={css.field}>
        <span className={css.labelWithHelp}>
          <label className={css.fieldLabel} htmlFor="member-form-harness">{t('form.harness')}</label>
          {harness === '' ? null : <HelpHint content={t('form.harnessHint')} label={'? ' + t('form.harness')} maxWidth={320} />}
        </span>
        <select id="member-form-harness" className={css.input} name="harness" value={harness} onChange={(event) => {
          const next = event.target.value
          if (next !== harness) { setModel(''); setReasoningEffort('') }
          setHarness(next)
        }}>
          <option value="">{t('form.harnessNone')}</option>
          {profileList.map(profile => <option key={profile.id} value={profile.id}>{profile.name + (profile.enabled ? '' : t('form.harnessDisabled'))}</option>)}
          {harnessUnlisted ? <option value={harness}>{harness + t('form.harnessUnlisted')}</option> : null}
        </select>
      </div>
      {harness === '' ? null : (
        <HarnessModelPickers
          model={model}
          reasoningEffort={reasoningEffort}
          options={harnessOptions}
          loading={harnessOptionsLoading}
          emptyModelLabel={t('harness.form.modelInheritHarness')}
          emptyEffortLabel={t('harness.form.effortInheritHarness')}
          onModelChange={setModel}
          onEffortChange={setReasoningEffort}
        />
      )}
      {harness === '' ? (
        <>
          <label className={css.field}>
            <span className={css.fieldLabel}>{t('form.preset')}</span>
            <input className={css.input} value={preset} placeholder={t('form.presetPlaceholder')} onChange={(event) => { setPreset(event.target.value) }} />
          </label>
          <label className={css.field}>
            <span className={css.fieldLabel}>{t('form.permission')}</span>
            <select className={css.input} value={permission} onChange={(event) => { setPermission(event.target.value) }}>
              <option value="">{t('form.permissionInherit')}</option>
              {PERMISSION_MODES.map(mode => <option key={mode} value={mode}>{permissionLabel(mode)}</option>)}
            </select>
          </label>
          {models === undefined ? null : (
            <label className={css.field}>
              <span className={css.fieldLabel}>{t('form.model')}</span>
              <select className={css.input} name="model" value={model} onChange={(event) => { setModel(event.target.value) }}>
                <option value="">{t('member.inherit')}</option>
                {modelRows(models, model).map(row => <option key={row.value} value={row.value}>{row.label}</option>)}
              </select>
            </label>
          )}
          {models === undefined && efforts === undefined ? null : (
            <label className={css.field}>
              <span className={css.fieldLabel}>{t('form.reasoningEffort')}</span>
              <select
                className={css.input}
                name="reasoningEffort"
                aria-label={t('form.reasoningEffort')}
                value={reasoningEffort}
                onChange={(event) => { setReasoningEffort(event.target.value) }}
              >
                <option value="">{t('form.effortInherit')}</option>
                {effortRows(levels, reasoningEffort).map(row => <option key={row.value} value={row.value}>{row.label}</option>)}
              </select>
              {modelDeclaresNoLevels(models, model) ? <span className={css.fieldHint}>{t('form.effortNoLevels')}</span> : null}
            </label>
          )}
        </>
      ) : null}
      <PetSelect label={t('form.pet')} value={petId} onChange={setPetId} />
      <label className={css.field}>
        <span className={css.fieldLabel}>{t('form.brief')}</span>
        <textarea className={css.textarea} value={brief} placeholder={t('form.briefPlaceholder')} onChange={(event) => { setBrief(event.target.value) }} />
      </label>
      {error === '' ? null : <p className={css.noticeError} role="alert">{error}</p>}
      <div className={css.formActions}>
        <button type="submit" className={css.primary} disabled={busy}>{member === undefined ? t('form.create') : t('form.save')}</button>
        <button type="button" className={css.secondary} onClick={onCancel}>{t('form.cancel')}</button>
      </div>
    </form>
  )
}
