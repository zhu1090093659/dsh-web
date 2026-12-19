import { useState } from 'react'
import type { ReactNode } from 'react'
import { t } from './locales.ts'
import { SQUAD_GOAL_MAX_LENGTH } from '../protocol.ts'
import type { HarnessProfile, TeamDefinition } from '../protocol.ts'
import css from './agents.module.css'

export interface SquadRunRequest {
  goal: string | undefined
  leadPreset: string | undefined
  leadHarness: string | undefined
}

export interface SquadNotice {
  kind: 'ok' | 'failed'
  message: string
}

export interface SquadRunPanelProps {
  team: TeamDefinition
  presets: readonly string[]
  harnesses?: readonly HarnessProfile[]
  busy: boolean
  notice: SquadNotice | undefined
  onRun: (request: SquadRunRequest) => void
}

export function SquadRunPanel({ team, presets, harnesses, busy, notice, onRun }: SquadRunPanelProps): ReactNode {
  const [goal, setGoal] = useState('')
  const profiles = harnesses ?? []
  const [leadRuntime, setLeadRuntime] = useState<'dsh' | 'harness'>(team.leadHarness !== undefined ? 'harness' : 'dsh')
  const [leadPreset, setLeadPreset] = useState(team.leadPreset ?? '')
  const [leadHarness, setLeadHarness] = useState(team.leadHarness ?? '')
  const showLeadRuntime = profiles.length > 0 || team.leadHarness !== undefined
  const harnessUnlisted = leadHarness !== '' && !profiles.some(profile => profile.id === leadHarness)
  const changeLeadRuntime = (next: 'dsh' | 'harness'): void => {
    setLeadRuntime(next)
    if (next === 'harness' && leadHarness === '') {
      const first = profiles.find(profile => profile.enabled) ?? profiles[0]
      if (first !== undefined) setLeadHarness(first.id)
    }
  }
  const submit = (): void => {
    const trimmed = goal.trim()
    onRun({
      goal: trimmed === '' ? undefined : trimmed,
      leadPreset: leadRuntime === 'dsh' && leadPreset !== '' ? leadPreset : undefined,
      leadHarness: leadRuntime === 'harness' && leadHarness !== '' ? leadHarness : undefined,
    })
  }
  const feedback = notice === undefined
    ? css.feedback
    : css.feedback + ' ' + (notice.kind === 'failed' ? css.feedbackError : css.feedbackOk)
  return (
    <form
      className={css.panel}
      data-dsh-part="squad-run"
      onSubmit={(event) => { event.preventDefault(); submit() }}
    >
      <h4 className={css.panelTitle}>{t('squad.runTitle')}</h4>
      <label className={css.field}>
        <span className={css.fieldLabel}>{t('squad.goalLabel')}</span>
        <textarea
          className={css.textarea}
          value={goal}
          rows={2}
          maxLength={SQUAD_GOAL_MAX_LENGTH}
          placeholder={t('squad.goalPlaceholder')}
          onChange={(event) => { setGoal(event.target.value) }}
        />
      </label>
      {showLeadRuntime ? (
        <div className={css.field}>
          <span className={css.fieldLabel}>{t('form.leadRuntime')}</span>
          <select
            className={css.input}
            value={leadRuntime}
            aria-label={t('form.leadRuntime')}
            onChange={(event) => { changeLeadRuntime(event.target.value === 'harness' ? 'harness' : 'dsh') }}
          >
            <option value="dsh">{t('form.leadRuntimeDsh')}</option>
            <option value="harness">{t('form.leadRuntimeHarness')}</option>
          </select>
        </div>
      ) : null}
      {leadRuntime === 'dsh' ? (
        <div className={css.field}>
          <span className={css.fieldLabel}>{t('squad.leadPresetLabel')}</span>
          {presets.length === 0 ? (
            <p className={css.fieldValue} data-dsh-part="squad-lead-preset">
              {leadPreset === '' ? t('squad.leadPresetInherit') : leadPreset}
            </p>
          ) : (
            <select
              className={css.input}
              value={leadPreset}
              aria-label={t('squad.leadPresetLabel')}
              onChange={(event) => { setLeadPreset(event.target.value) }}
            >
              <option value="">{t('squad.leadPresetInherit')}</option>
              {presets.map(id => <option key={id} value={id}>{id}</option>)}
            </select>
          )}
        </div>
      ) : (
        <div className={css.field}>
          <span className={css.fieldLabel}>{t('form.leadHarness')}</span>
          <select
            className={css.input}
            value={leadHarness}
            aria-label={t('form.leadHarness')}
            onChange={(event) => { setLeadHarness(event.target.value) }}
          >
            {profiles.map(profile => (
              <option key={profile.id} value={profile.id}>{profile.name + (profile.enabled ? '' : t('form.harnessDisabled'))}</option>
            ))}
            {harnessUnlisted ? <option value={leadHarness}>{leadHarness + t('form.harnessUnlisted')}</option> : null}
          </select>
        </div>
      )}
      <div className={css.runActions}>
        <button type="submit" className={css.primary} disabled={busy}>
          {busy ? t('squad.running') : t('squad.run')}
        </button>
      </div>
      <p className={feedback} role="status" data-dsh-part="squad-run-status">{notice === undefined ? '' : notice.message}</p>
    </form>
  )
}
