/**
 * Both target surfaces share one field set and validate through the core parser with field-addressed accessible errors.
 */
import { type FormEvent, useEffect, useId, useState } from 'react'
import { validateDraft, type SshDraftField, type SshTargetDraft } from './model.ts'
import type { SshAgentKind, SshExecutionMode, SshTarget, SshValidationIssue, SshWorkspaceKind } from '../../core/target.ts'
import { useBoardWorkspaces, type SshBoardWorkspaceOption, type SshSummaryHost } from './summary.ts'
import { t, type TaskBoardSshKey } from '../locales.ts'
import { HelpHint } from '../HelpHint.tsx'
import css from '../ssh.module.css'

const MODES: readonly SshExecutionMode[] = ['direct', 'proxy']

const AGENTS: readonly SshAgentKind[] = ['dsh', 'claude', 'codex', 'custom']

const WORKSPACE_KINDS: readonly SshWorkspaceKind[] = ['in-place', 'git']

export function refusalText(field: SshDraftField, issue: SshValidationIssue): string {
  switch (field) {
    case 'host': return t('detail.error.host')
    case 'workspacePath': return t('detail.error.path')
    case 'agentCommand': return t('detail.error.agentCommand')
    case 'repositoryUrl': return t('detail.error.url')
    case 'workspaceId': return t('detail.error.workspaceId')
    default: return t('detail.error.generic', { error: issue.message })
  }
}

export interface SshTargetFieldsProps {
  draft: SshTargetDraft
  errors: Partial<Record<SshDraftField, SshValidationIssue>>
  hosts: readonly SshSummaryHost[]
  workspaces?: readonly SshBoardWorkspaceOption[]
  unknownHost?: string
  disabled?: boolean
  modeHint?: string
  onTouch?(field: SshDraftField): void
  onChange(patch: Partial<SshTargetDraft>): void
}

export function SshTargetFields({ draft, errors, hosts, workspaces, unknownHost, disabled = false, modeHint, onTouch, onChange }: SshTargetFieldsProps) {
  const baseId = useId()
  const mirrorWorkspaces = useBoardWorkspaces()
  const workspaceOptions = workspaces ?? mirrorWorkspaces
  const isProxy = draft.mode === 'proxy'

  const errorFor = (field: SshDraftField): string | undefined => {
    const issue = errors[field]
    return issue === undefined ? undefined : refusalText(field, issue)
  }

  const textField = (
    field: SshDraftField,
    labelKey: TaskBoardSshKey,
    value: string,
    onChangeText: (next: string) => void,
    placeholder?: string,
  ) => {
    const id = `${baseId}-${field}`
    const error = errorFor(field)
    return (
      <div className={css.field} key={field}>
        <label className={css.fieldLabel} htmlFor={id}>{t(labelKey)}</label>
        <input
          id={id}
          className={css.input}
          type="text"
          value={value}
          placeholder={placeholder}
          aria-invalid={error !== undefined}
          aria-describedby={error === undefined ? undefined : `${id}-error`}
          onChange={event => onChangeText(event.target.value)}
          onBlur={() => onTouch?.(field)}
          disabled={disabled}
        />
        {error !== undefined && <p className={css.fieldError} id={`${id}-error`}>{error}</p>}
      </div>
    )
  }

  const choiceGroup = <Value extends string>(
    field: SshDraftField,
    labelKey: TaskBoardSshKey,
    options: readonly { value: Value, label: TaskBoardSshKey }[],
    value: Value,
    onChangeChoice: (next: Value) => void,
    hint?: string,
  ) => {
    const error = errorFor(field)
    const errorId = `${baseId}-${field}-error`
    return (
      <fieldset
        className={css.field}
        data-invalid={error !== undefined || undefined}
        aria-describedby={error === undefined ? undefined : errorId}
        key={field}
      >
        <legend className={css.fieldLabel}>
          {hint === undefined || hint === ''
            ? t(labelKey)
            : (
                <span className={css.labelGroup}>
                  <span>{t(labelKey)}</span>
                  <HelpHint content={hint} label={'? ' + t(labelKey)} />
                </span>
              )}
        </legend>
        <div className={css.segments}>
          {options.map(option => (
            <label key={option.value} className={css.segment} data-disabled={disabled || undefined}>
              <input
                type="radio"
                name={`${baseId}-${field}`}
                value={option.value}
                checked={value === option.value}
                onChange={() => onChangeChoice(option.value)}
                disabled={disabled}
              />
              <span>{t(option.label)}</span>
            </label>
          ))}
        </div>
        {error !== undefined && <p className={css.fieldError} id={errorId}>{error}</p>}
      </fieldset>
    )
  }

  const hostOptions = hosts.map(host => ({ alias: host.alias, label: `${host.alias} · ${host.user}@${host.host}` }))
  const hostInList = hostOptions.some(option => option.alias === draft.host)
  // With no host to choose, the hint is sufficient and a refusal would only repeat it.
  const hostHint = hostOptions.length === 0 ? t('detail.hostMissing') : undefined
  const hostError = hostHint === undefined ? errorFor('host') : undefined
  const hostDescribedBy = [
    hostHint === undefined ? undefined : `${baseId}-host-hint`,
    hostError === undefined ? undefined : `${baseId}-host-error`,
  ].filter(part => part !== undefined).join(' ')
  const agentError = errorFor('agent')

  return (
    <div className={css.fields} data-dsh-part="target-fields">
      {choiceGroup(
        'mode',
        'detail.mode',
        MODES.map(value => ({ value, label: `detail.mode.${value}` as TaskBoardSshKey })),
        draft.mode,
        next => onChange({ mode: next }),
        modeHint,
      )}

      <div className={css.field}>
        <label className={css.fieldLabel} htmlFor={`${baseId}-host`}>{t('detail.host')}</label>
        <select
          id={`${baseId}-host`}
          className={css.select}
          value={draft.host}
          aria-invalid={hostError !== undefined}
          aria-describedby={hostDescribedBy === '' ? undefined : hostDescribedBy}
          onChange={event => onChange({ host: event.target.value })}
          onBlur={() => onTouch?.('host')}
          disabled={disabled || hostOptions.length === 0}
        >
          <option value="">{t(hostOptions.length === 0 ? 'detail.hostNone' : 'detail.host')}</option>
          {!hostInList && unknownHost !== undefined && unknownHost !== '' && (
            <option value={unknownHost}>{t('detail.hostUnknown', { alias: unknownHost })}</option>
          )}
          {hostOptions.map(option => (
            <option key={option.alias} value={option.alias}>{option.label}</option>
          ))}
        </select>
        {hostHint !== undefined && <p className={css.fieldHint} id={`${baseId}-host-hint`}>{hostHint}</p>}
        {hostError !== undefined && <p className={css.fieldError} id={`${baseId}-host-error`}>{hostError}</p>}
      </div>

      {!isProxy && (
        <div className={css.field}>
          <label className={css.fieldLabel} htmlFor={`${baseId}-agent`}>{t('detail.agent')}</label>
          <select
            id={`${baseId}-agent`}
            className={css.select}
            value={draft.agent}
            aria-invalid={agentError !== undefined}
            aria-describedby={agentError === undefined ? undefined : `${baseId}-agent-error`}
            onChange={event => onChange({ agent: event.target.value as SshAgentKind })}
            disabled={disabled}
          >
            {AGENTS.map(agent => (
              <option key={agent} value={agent}>{t(`detail.agent.${agent}` as TaskBoardSshKey)}</option>
            ))}
          </select>
          {agentError !== undefined && <p className={css.fieldError} id={`${baseId}-agent-error`}>{agentError}</p>}
        </div>
      )}

      {!isProxy && draft.agent === 'custom' && (
        <>
          {textField('agentCommand', 'detail.agentCommand', draft.agentCommand, next => onChange({ agentCommand: next }), '{prompt_file}')}
          {textField('agentResumeCommand', 'detail.agentResumeCommand', draft.agentResumeCommand, next => onChange({ agentResumeCommand: next }))}
        </>
      )}

      {choiceGroup(
        'workspaceKind',
        'detail.workspace',
        WORKSPACE_KINDS.map(value => ({ value, label: `detail.workspace.${value}` as TaskBoardSshKey })),
        draft.workspaceKind,
        next => onChange({ workspaceKind: next }),
      )}

      {draft.workspaceKind === 'in-place'
        ? textField('workspacePath', 'detail.workspace.path', draft.workspacePath, next => onChange({ workspacePath: next }), '/home/me/project')
        : (
            <>
              {!isProxy && choiceGroup(
                'gitSource',
                'detail.workspace.source',
                [
                  { value: 'url' as const, label: 'detail.workspace.source.url' as TaskBoardSshKey },
                  { value: 'workspace' as const, label: 'detail.workspace.source.workspace' as TaskBoardSshKey },
                ],
                draft.gitSource,
                next => onChange({ gitSource: next }),
              )}
              {(isProxy || draft.gitSource === 'url')
                ? (
                    <>
                      {textField('repositoryUrl', 'detail.workspace.url', draft.repositoryUrl, next => onChange({ repositoryUrl: next }), 'git@example.com:team/repo.git')}
                      {textField('baseBranch', 'detail.workspace.base', draft.baseBranch, next => onChange({ baseBranch: next }), 'main')}
                    </>
                  )
                : workspaceOptions.length > 0
                  ? (() => {
                      const id = `${baseId}-workspaceId`
                      const wsError = errorFor('workspaceId')
                      const known = workspaceOptions.some(item => item.workspaceId === draft.workspaceId)
                      return (
                        <div className={css.field} key="workspaceId">
                          <label className={css.fieldLabel} htmlFor={id}>{t('detail.workspace.workspaceId')}</label>
                          <select
                            id={id}
                            className={css.select}
                            value={draft.workspaceId}
                            aria-invalid={wsError !== undefined}
                            aria-describedby={wsError === undefined ? undefined : `${id}-error`}
                            onChange={event => onChange({ workspaceId: event.target.value })}
                            onBlur={() => onTouch?.('workspaceId')}
                            disabled={disabled}
                          >
                            <option value="">{t('detail.workspace.workspaceIdPlaceholder')}</option>
                            {!known && draft.workspaceId !== '' && (
                              <option value={draft.workspaceId}>{draft.workspaceId}</option>
                            )}
                            {workspaceOptions.map(item => (
                              <option key={item.workspaceId} value={item.workspaceId}>{item.title}</option>
                            ))}
                          </select>
                          {wsError !== undefined && <p className={css.fieldError} id={`${id}-error`}>{wsError}</p>}
                        </div>
                      )
                    })()
                  : textField('workspaceId', 'detail.workspace.workspaceId', draft.workspaceId, next => onChange({ workspaceId: next }), t('detail.workspace.workspaceIdPlaceholder'))}
            </>
          )}
    </div>
  )
}

export interface SshTargetFormProps {
  initial: SshTargetDraft
  hosts: readonly SshSummaryHost[]
  unknownHost?: string
  saving: boolean
  submitLabel: string
  onCancel?: () => void
  onSubmit(target: SshTarget): void
}

export function SshTargetForm({ initial, hosts, unknownHost, saving, submitLabel, onCancel, onSubmit }: SshTargetFormProps) {
  const [draft, setDraft] = useState<SshTargetDraft>(initial)
  const [dirty, setDirty] = useState(false)
  const [errors, setErrors] = useState<Partial<Record<SshDraftField, SshValidationIssue>>>({})

  // Adopt late provider defaults until the operator starts editing.
  useEffect(() => {
    if (!dirty) setDraft(initial)
  }, [dirty, initial.mode, initial.host, initial.agent, initial.agentCommand, initial.agentResumeCommand, initial.workspaceKind, initial.gitSource, initial.workspacePath, initial.repositoryUrl, initial.baseBranch, initial.workspaceId])

  const edit = (patch: Partial<SshTargetDraft>): void => {
    setDirty(true)
    setDraft(current => ({ ...current, ...patch }))
    // A changed field is rejudged on submit, so its old refusal cannot outlive the value.
    setErrors(current => {
      const fields = Object.keys(patch)
      if (!fields.some(field => current[field as SshDraftField] !== undefined)) return current
      const kept = { ...current }
      for (const field of fields) delete kept[field as SshDraftField]
      return kept
    })
  }

  const submit = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault()
    const result = validateDraft(draft)
    if (result.target === undefined) {
      setErrors(result.errors)
      return
    }
    setErrors({})
    onSubmit(result.target)
  }

  return (
    <form className={css.form} onSubmit={submit} data-dsh-part="target-form">
      <SshTargetFields
        draft={draft}
        errors={errors}
        hosts={hosts}
        {...(unknownHost === undefined ? {} : { unknownHost })}
        disabled={saving}
        modeHint={t(draft.mode === 'direct' ? 'detail.modeHintDirect' : 'detail.modeHintProxy')}
        onChange={edit}
      />

      <div className={css.actions}>
        <button type="submit" className={css.primaryButton} disabled={saving}>
          {submitLabel}
        </button>
        {onCancel !== undefined && (
          <button type="button" className={css.ghostButton} onClick={onCancel} disabled={saving}>
            {t('detail.cancelEdit')}
          </button>
        )}
      </div>
    </form>
  )
}
