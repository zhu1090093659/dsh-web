import { useEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { failureOf } from './host-api.ts'
import type { AgentsTransport } from './host-api.ts'
import { t } from './locales.ts'
import {
  DESCRIPTION_MAX_LENGTH,
  HARNESS_COMMAND_MAX_LENGTH,
  HARNESS_CWD_MAX_LENGTH,
  HARNESS_NAME_MAX_LENGTH,
  HARNESS_TIMEOUT_MAX_MS,
  HARNESS_TIMEOUT_MIN_MS,
  derivedHarnessToolName,
  isHarnessId,
  isReservedHarnessToolName,
} from '../protocol.ts'
import type { HarnessOptionSet, HarnessPermissionMode, HarnessProfile, HarnessProfileDraft, HarnessTransport } from '../protocol.ts'
import { isAgyMagpieWrapperCommand } from '../protocol.ts'
import { buildMagpieClaudeSettings, defaultMagpieModel, wrapperCommand } from '../core/harness-presets.ts'
import { HarnessModelPickers, OptionSelect } from './HarnessOptionControls.tsx'
import { HelpHint } from './HelpHint.tsx'
import css from './agents.module.css'

const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/

export interface HarnessFormProps {
  harness?: HarnessProfile
  template?: HarnessProfile
  adapters: readonly import('../protocol.ts').HarnessAdapterInfo[]
  existingIds?: readonly string[]
  sshHosts?: readonly string[]
  transport: AgentsTransport
  onSaved: () => Promise<void> | void
  onCancel: () => void
}

function parseEnv(text: string): { env: Record<string, string>; badLine?: { line: number; text: string } } {
  const env: Record<string, string> = {}
  const rows = text.split(/\r?\n/)
  for (let index = 0; index < rows.length; index += 1) {
    const raw = rows[index]
    if (raw.trim() === '') continue
    const equals = raw.indexOf('=')
    const key = equals < 0 ? raw.trim() : raw.slice(0, equals).trim()
    if (equals < 0 || !ENV_KEY_RE.test(key)) return { env, badLine: { line: index + 1, text: raw.trim() } }
    env[key] = raw.slice(equals + 1)
  }
  return { env }
}

function parseArgs(text: string): string[] {
  return text.split(/\r?\n/).map(line => line.trim()).filter(line => line !== '')
}

function adapterOptionLabel(adapter: import('../protocol.ts').HarnessAdapterInfo): string {
  return adapter.label + ' · ' + adapter.defaultCommand
}

function parseSettingsObject(text: string): { value?: Record<string, unknown>; invalid: boolean } {
  const trimmed = text.trim()
  if (trimmed === '') return { invalid: false }
  try {
    const parsed: unknown = JSON.parse(trimmed)
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return { invalid: true }
    const recordValue = parsed as Record<string, unknown>
    return Object.keys(recordValue).length === 0 ? { invalid: false } : { value: recordValue, invalid: false }
  } catch {
    return { invalid: true }
  }
}

function FieldLabel(props: { htmlFor: string; label: string; hint?: string }): ReactNode {
  return (
    <span className={css.labelWithHelp}>
      <label className={css.fieldLabel} htmlFor={props.htmlFor}>{props.label}</label>
      {props.hint === undefined || props.hint === '' ? null : <HelpHint content={props.hint} label={'? ' + props.label} maxWidth={320} />}
    </span>
  )
}

export function HarnessForm({ harness, template, adapters, existingIds, sshHosts, transport, onSaved, onCancel }: HarnessFormProps): ReactNode {
  const editing = harness !== undefined
  const seed = harness ?? template
  const [adapter, setAdapter] = useState(seed?.adapter ?? adapters[0]?.id ?? '')
  const [name, setName] = useState(editing ? (seed?.name ?? '') : seed !== undefined ? seed.name + ' ' + t('harness.form.copySuffix') : '')
  const [id, setId] = useState(editing ? (seed?.id ?? '') : '')
  const [description, setDescription] = useState(seed?.description ?? '')
  const [command, setCommand] = useState(seed?.command ?? '')
  const [model, setModel] = useState(seed?.model ?? '')
  const [reasoningEffort, setReasoningEffort] = useState(seed?.reasoningEffort ?? '')
  const [cliProfile, setCliProfile] = useState(seed?.cliProfile ?? '')
  const [settingsPath, setSettingsPath] = useState(seed?.settingsPath ?? '')
  const [settingsText, setSettingsText] = useState(seed?.settings === undefined ? '' : JSON.stringify(seed.settings, null, 2))
  const [appDataDir, setAppDataDir] = useState(seed?.appDataDir ?? '')
  const [agent, setAgent] = useState(seed?.agent ?? '')
  const [sessionMode, setSessionMode] = useState(seed?.sessionMode ?? '')
  const [authMethod, setAuthMethod] = useState(seed?.authMethod ?? '')
  const [argsText, setArgsText] = useState((seed?.args ?? []).join('\n'))
  const [envText, setEnvText] = useState(seed?.env === undefined ? '' : Object.entries(seed.env).map(([key, value]) => key + '=' + value).join('\n'))
  const [cwd, setCwd] = useState(seed?.cwd ?? '')
  const [mode, setMode] = useState<HarnessTransport>(seed?.transport ?? 'local')
  const [sshHost, setSshHost] = useState(seed?.sshHost ?? '')
  const [timeoutMs, setTimeoutMs] = useState(seed?.timeoutMs === undefined ? '' : String(seed.timeoutMs))
  const [permissions, setPermissions] = useState<HarnessPermissionMode>(seed?.permissions ?? 'auto')
  const [enabled, setEnabled] = useState(seed?.enabled ?? true)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const [options, setOptions] = useState<HarnessOptionSet | undefined>(undefined)
  const [optionsLoading, setOptionsLoading] = useState(false)
  const [optionsError, setOptionsError] = useState('')
  const [presetNote, setPresetNote] = useState('')
  const probeSeq = useRef(0)

  const selectedAdapter = adapters.find(candidate => candidate.id === adapter)
  const isAcp = selectedAdapter?.protocol === 'acp' || adapter === 'antigravity' || adapter === 'kimi-code'
  const supportsSettings = adapter === 'claude-code' || adapter === 'antigravity'
  const supportsAgent = adapter === 'claude-code' || adapter === 'antigravity'
  const supportsCliProfile = adapter === 'codex'
  const supportsAppDataDir = adapter === 'antigravity'
  const agyWrapperSettingsBlocked = adapter === 'antigravity' && isAgyMagpieWrapperCommand(command.trim() === '' ? undefined : command.trim())

  const buildProbeDraft = (raw: { command?: string; settingsText?: string } = {}): HarnessProfileDraft => {
    const effectiveCommand = raw.command !== undefined ? raw.command : command
    const effectiveSettingsText = raw.settingsText !== undefined ? raw.settingsText : settingsText
    const probeWrapperBlocked = adapter === 'antigravity' && isAgyMagpieWrapperCommand(effectiveCommand)
    const parsedSettings = parseSettingsObject(effectiveSettingsText)
    const parsedEnv = parseEnv(envText).env
    const base: HarnessProfileDraft = {
      name: name.trim() === '' ? 'probe' : name.trim(),
      adapter,
      ...(effectiveCommand.trim() === '' ? {} : { command: effectiveCommand.trim() }),
      ...(model.trim() === '' ? {} : { model: model.trim() }),
      ...(reasoningEffort.trim() === '' ? {} : { reasoningEffort: reasoningEffort.trim() }),
      ...(cliProfile.trim() === '' ? {} : { cliProfile: cliProfile.trim() }),
      ...(probeWrapperBlocked || settingsPath.trim() === '' ? {} : { settingsPath: settingsPath.trim() }),
      ...(probeWrapperBlocked || parsedSettings.value === undefined ? {} : { settings: parsedSettings.value }),
      ...(appDataDir.trim() === '' ? {} : { appDataDir: appDataDir.trim() }),
      ...(agent.trim() === '' ? {} : { agent: agent.trim() }),
      ...(sessionMode.trim() === '' ? {} : { sessionMode: sessionMode.trim() }),
      ...(authMethod.trim() === '' ? {} : { authMethod: authMethod.trim() }),
      ...(parseArgs(argsText).length === 0 ? {} : { args: parseArgs(argsText) }),
      ...(Object.keys(parsedEnv).length === 0 ? {} : { env: parsedEnv }),
      ...(cwd.trim() === '' ? {} : { cwd: cwd.trim() }),
      transport: mode,
      ...(mode === 'ssh' && sshHost.trim() !== '' ? { sshHost: sshHost.trim() } : {}),
      permissions,
    }
    return base
  }

  const loadOptions = async (refresh: boolean, modelToProbe?: string, raw: { command?: string; settingsText?: string } = {}): Promise<void> => {
    if (adapter.trim() === '') return
    const seq = ++probeSeq.current
    setOptionsLoading(true)
    try {
      const next = await transport.harnessOptions({
        harness: buildProbeDraft(raw),
        ...(modelToProbe !== undefined && modelToProbe.trim() !== '' ? { model: modelToProbe.trim() } : {}),
        ...(refresh ? { refresh: true } : {}),
      })
      if (seq !== probeSeq.current) return
      setOptions(next)
      setOptionsError('')
    } catch (failure) {
      if (seq !== probeSeq.current) return
      setOptionsError(failureOf(failure).message)
    } finally {
      if (seq === probeSeq.current) setOptionsLoading(false)
    }
  }

  useEffect(() => {
    void loadOptions(false)
  }, [adapter])

  useEffect(() => {
    if (!isAcp || model.trim() === '') return
    const timer = globalThis.setTimeout(() => { void loadOptions(false, model.trim()) }, 350)
    return () => { globalThis.clearTimeout(timer) }
  }, [model, isAcp])

  const idValue = editing ? (harness?.id ?? '') : id
  const trimmedId = editing ? idValue : idValue.trim()
  const adapterListed = adapters.some(candidate => candidate.id === adapter)
  const idInvalid = !editing && trimmedId !== '' && !isHarnessId(trimmedId)
  const idTaken = !editing && trimmedId !== '' && (existingIds ?? []).includes(trimmedId)
  const idReserved = !editing && trimmedId !== '' && isHarnessId(trimmedId) && isReservedHarnessToolName(derivedHarnessToolName(trimmedId))
  const sshListed = sshHosts === undefined || sshHost === '' || sshHosts.includes(sshHost)
  const magpieWrapper = wrapperCommand(options?.commands, 'magpie')
  const magpieSelected = model !== '' && (options?.magpieModels ?? []).some(item => item.value === model)
  const claudeRoutedToMagpie = settingsText.includes('ANTHROPIC_BASE_URL') && settingsText.includes(options?.magpieBaseUrl ?? '3425')

  const applyPreset = (key: string): void => {
    if (key === '') return
    setError('')
    setPresetNote(t('harness.form.presetApplied'))
    if (key === 'native') {
      setCommand('')
      setModel('')
      setReasoningEffort('')
      setCliProfile('')
      setSettingsPath('')
      setSettingsText('')
      setAppDataDir('')
      setAgent('')
      setSessionMode('')
      setAuthMethod('')
      void loadOptions(true, '', { command: '', settingsText: '' })
      return
    }
    if (key === 'magpie-claude') {
      const settingsObj = buildMagpieClaudeSettings(options?.magpieBaseUrl)
      const nextModel = model.trim() === '' ? (defaultMagpieModel(options?.magpieModels) ?? '') : model.trim()
      setCommand('')
      setSettingsPath('')
      setSettingsText(JSON.stringify(settingsObj, null, 2))
      if (nextModel !== '') setModel(nextModel)
      void loadOptions(true, nextModel, { command: '', settingsText: JSON.stringify(settingsObj) })
      return
    }
    if (key === 'magpie-wrapper' && magpieWrapper !== undefined) {
      setCommand(magpieWrapper)
      setSettingsPath('')
      setSettingsText('')
      void loadOptions(true, model, { command: magpieWrapper, settingsText: '' })
    }
  }

  const submit = (): void => {
    if (saving) return
    const trimmedName = name.trim()
    if (trimmedName === '') {
      setError(t('form.nameRequired'))
      return
    }
    if (adapter.trim() === '') {
      setError(adapters.length === 0 ? t('harness.form.noAdapters') : t('harness.form.adapterRequired'))
      return
    }
    if (idInvalid) {
      setError(t('harness.form.idInvalid'))
      return
    }
    if (idTaken) {
      setError(t('harness.form.idTaken'))
      return
    }
    if (idReserved) {
      setError(t('harness.form.idReserved'))
      return
    }
    const parsed = parseEnv(envText)
    if (parsed.badLine !== undefined) {
      setError(t('harness.form.envInvalid', { line: String(parsed.badLine.line), text: parsed.badLine.text }))
      return
    }
    const parsedSettings = parseSettingsObject(settingsText)
    if (parsedSettings.invalid) {
      setError(t('harness.form.settingsInvalid'))
      return
    }
    const trimmedHost = sshHost.trim()
    if (mode === 'ssh' && trimmedHost === '') {
      setError(t('harness.form.sshHostRequired'))
      return
    }
    const trimmedTimeout = timeoutMs.trim()
    let parsedTimeout: number | undefined
    if (trimmedTimeout !== '') {
      if (!/^\d+$/.test(trimmedTimeout)) {
        setError(t('harness.form.timeoutInvalid'))
        return
      }
      const value = Number(trimmedTimeout)
      if (!Number.isInteger(value) || value < HARNESS_TIMEOUT_MIN_MS || value > HARNESS_TIMEOUT_MAX_MS) {
        setError(t('harness.form.timeoutInvalid'))
        return
      }
      parsedTimeout = value
    }
    const trimmedDescription = description.trim()
    const trimmedCommand = command.trim()
    const trimmedModel = model.trim()
    const trimmedCwd = cwd.trim()
    const args = parseArgs(argsText)
    const env = parsed.env
    const draftId = editing ? harness.id : trimmedId
    const draft: HarnessProfileDraft = {
      ...(draftId === '' ? {} : { id: draftId }),
      name: trimmedName,
      adapter: adapter.trim(),
      ...(trimmedDescription === '' ? {} : { description: trimmedDescription }),
      enabled,
      ...(trimmedCommand === '' ? {} : { command: trimmedCommand }),
      ...(trimmedModel === '' ? {} : { model: trimmedModel }),
      ...(reasoningEffort.trim() === '' ? {} : { reasoningEffort: reasoningEffort.trim() }),
      ...(supportsCliProfile && cliProfile.trim() !== '' ? { cliProfile: cliProfile.trim() } : {}),
      ...(supportsSettings && !agyWrapperSettingsBlocked && settingsPath.trim() !== '' ? { settingsPath: settingsPath.trim() } : {}),
      ...(supportsSettings && !agyWrapperSettingsBlocked && parsedSettings.value !== undefined ? { settings: parsedSettings.value } : {}),
      ...(supportsAppDataDir && appDataDir.trim() !== '' ? { appDataDir: appDataDir.trim() } : {}),
      ...(supportsAgent && agent.trim() !== '' ? { agent: agent.trim() } : {}),
      ...(isAcp && sessionMode.trim() !== '' ? { sessionMode: sessionMode.trim() } : {}),
      ...(isAcp && authMethod.trim() !== '' ? { authMethod: authMethod.trim() } : {}),
      ...(args.length === 0 ? {} : { args }),
      ...(Object.keys(env).length === 0 ? {} : { env }),
      ...(trimmedCwd === '' ? {} : { cwd: trimmedCwd }),
      transport: mode,
      ...(mode === 'ssh' ? { sshHost: trimmedHost } : {}),
      ...(parsedTimeout === undefined ? {} : { timeoutMs: parsedTimeout }),
      permissions,
    }
    setError('')
    setSaving(true)
    void (async () => {
      try {
        await transport.saveHarness(draft)
      } catch (failure) {
        setSaving(false)
        setError(failureOf(failure).message)
        return
      }
      setSaving(false)
      await onSaved()
    })()
  }

  return (
    <form className={css.form + ' ' + css.formWide} data-dsh-part="harness-form" onSubmit={(event) => { event.preventDefault(); submit() }}>
      <h3 className={css.sectionTitle}>{editing ? t('harness.form.titleEdit') : t('harness.form.titleCreate')}</h3>
      <div className={css.formGroups}>
        <fieldset className={css.formGroup}>
          <legend className={css.formGroupTitle}>{t('form.basics')}</legend>
          <label className={css.field}>
            <span className={css.fieldLabel}>
              {t('harness.form.adapter')}
              <span className={css.fieldRequired} aria-hidden="true">*</span>
            </span>
            <select className={css.input} name="adapter" value={adapter} disabled={adapters.length === 0 && !editing} onChange={(event) => { setAdapter(event.target.value) }}>
              <option value="">{t('harness.form.adapterPlaceholder')}</option>
              {adapters.map(candidate => (
                <option key={candidate.id} value={candidate.id} title={candidate.description}>{adapterOptionLabel(candidate)}</option>
              ))}
              {adapter !== '' && !adapterListed ? (
                <option value={adapter}>{adapter + t('harness.form.adapterUnlisted')}</option>
              ) : null}
            </select>
            {adapters.length === 0 ? <span className={css.fieldHint + ' ' + css.fieldHintError} role="status">{t('harness.form.noAdapters')}</span> : null}
          </label>
          <label className={css.field}>
            <span className={css.fieldLabel}>
              {t('form.name')}
              <span className={css.fieldRequired} aria-hidden="true">*</span>
            </span>
            <input className={css.input} name="name" value={name} maxLength={HARNESS_NAME_MAX_LENGTH} placeholder={t('harness.form.namePlaceholder')} onChange={(event) => { setName(event.target.value) }} />
          </label>
          <div className={css.field}>
            <FieldLabel htmlFor="harness-form-id" label={t('harness.form.id')} hint={t('harness.form.idHint')} />
            <input
              id="harness-form-id"
              className={css.input}
              name="id"
              value={idValue}
              readOnly={editing}
              placeholder={t('harness.form.idPlaceholder')}
              aria-invalid={idInvalid}
              onChange={(event) => { if (!editing) setId(event.target.value) }}
            />
            {idInvalid ? (
              <span className={css.fieldHint + ' ' + css.fieldHintError} role="alert">{t('harness.form.idInvalid')}</span>
            ) : idTaken ? (
              <span className={css.fieldHint + ' ' + css.fieldHintError} role="alert">{t('harness.form.idTaken')}</span>
            ) : idReserved ? (
              <span className={css.fieldHint + ' ' + css.fieldHintError} role="alert">{t('harness.form.idReserved')}</span>
            ) : trimmedId === '' ? null : (
              <span className={css.fieldHint}>{t('harness.form.idHintTool', { tool: derivedHarnessToolName(trimmedId) })}</span>
            )}
          </div>
          <label className={css.field}>
            <span className={css.fieldLabel}>{t('form.description')}</span>
            <textarea className={css.textarea} name="description" rows={2} maxLength={DESCRIPTION_MAX_LENGTH} value={description} placeholder={t('harness.form.descriptionPlaceholder')} onChange={(event) => { setDescription(event.target.value) }} />
          </label>
        </fieldset>

        <fieldset className={css.formGroup} data-dsh-part="harness-profile-model-group">
          <legend className={css.formGroupTitle}>{t('harness.form.profileSection')}</legend>
          <div className={css.field}>
            <FieldLabel htmlFor="harness-form-profile-preset" label={t('harness.form.profileTemplate')} hint={t('harness.form.profileTemplateHint')} />
            <select id="harness-form-profile-preset" className={css.input} name="profilePreset" value="" onChange={(event) => applyPreset(event.target.value)}>
              <option value="">{t('harness.form.profileTemplate')}</option>
              <option value="native">{t('harness.form.presetNative')}</option>
              {adapter === 'claude-code' ? <option value="magpie-claude">{t('harness.form.presetMagpieClaude')}</option> : null}
              {adapter === 'antigravity' && magpieWrapper !== undefined ? (
                <option value="magpie-wrapper">{t('harness.form.presetMagpieWrapper', { command: magpieWrapper.split('/').pop() ?? magpieWrapper })}</option>
              ) : null}
            </select>
          </div>
          {presetNote === '' ? null : <p className={css.feedback + ' ' + css.feedbackOk} role="status">{presetNote}</p>}

          <HarnessModelPickers
            model={model}
            reasoningEffort={reasoningEffort}
            options={options}
            loading={optionsLoading}
            emptyModelLabel={t('harness.form.modelDefault')}
            emptyEffortLabel={t('harness.form.effortDefault')}
            onModelChange={setModel}
            onEffortChange={setReasoningEffort}
          />
          <div className={css.inlineRow}>
            <button type="button" className={css.secondary} name="refreshOptions" disabled={optionsLoading} onClick={() => { void loadOptions(true, model) }}>
              {t('harness.form.refreshModels')}
            </button>
          </div>
          {optionsError !== '' ? (
            <span className={css.fieldHint + ' ' + css.fieldHintError} role="alert">{t('harness.form.optionsLoadFailed', { detail: optionsError })}</span>
          ) : options?.warnings !== undefined && options.warnings.length > 0 ? (
            <span className={css.fieldHint} role="status">{t('harness.form.optionsLoadFailed', { detail: options.warnings[0] ?? '' })}</span>
          ) : null}
          {magpieSelected && adapter === 'claude-code' && !claudeRoutedToMagpie ? (
            <span className={css.fieldHint}>{t('harness.form.magpieModelRouteHint')}</span>
          ) : null}

          {supportsCliProfile ? (
            <div className={css.field}>
              <OptionSelect
                name="cliProfile"
                label={t('harness.form.cliProfile')}
                value={cliProfile}
                items={options?.cliProfiles ?? []}
                emptyLabel={t('harness.form.cliProfileEmpty')}
                allowCustom
                hint={t('harness.form.cliProfileHint')}
                onChange={setCliProfile}
              />
            </div>
          ) : null}

          {supportsAppDataDir ? (
            <div className={css.field}>
              <OptionSelect
                name="appDataDir"
                label={t('harness.form.appDataDir')}
                value={appDataDir}
                items={options?.appDataDirs ?? []}
                emptyLabel={t('harness.form.appDataDirEmpty')}
                allowCustom
                hint={t('harness.form.appDataDirHint')}
                onChange={setAppDataDir}
              />
            </div>
          ) : null}

          {supportsSettings ? (
            <>
              <label className={css.field}>
                <span className={css.fieldLabel}>{t('harness.form.settingsPath')}</span>
                <OptionSelect
                  name="settingsPath"
                  value={settingsPath}
                  disabled={agyWrapperSettingsBlocked}
                  items={options?.settingsFiles ?? []}
                  emptyLabel={t('harness.form.settingsPathEmpty')}
                  allowCustom
                  onChange={setSettingsPath}
                />
              </label>
              <div className={css.field}>
                <FieldLabel htmlFor="harness-form-settings" label={t('harness.form.settingsJson')} hint={agyWrapperSettingsBlocked ? undefined : t('harness.form.settingsJsonHint')} />
                <textarea id="harness-form-settings" className={css.textarea} name="settings" rows={4} value={settingsText} disabled={agyWrapperSettingsBlocked} onChange={(event) => { setSettingsText(event.target.value) }} />
                {agyWrapperSettingsBlocked ? <span className={css.fieldHint}>{t('harness.form.wrapperSettingsHint')}</span> : null}
              </div>
            </>
          ) : null}

          {supportsAgent ? (
            <div className={css.field}>
              <OptionSelect
                name="agent"
                label={t('harness.form.agent')}
                value={agent}
                items={options?.agents ?? []}
                emptyLabel={t('harness.form.agentEmpty')}
                allowCustom
                hint={t('harness.form.agentHint')}
                onChange={setAgent}
              />
            </div>
          ) : null}

          {isAcp ? (
            <>
              <label className={css.field}>
                <span className={css.fieldLabel}>{t('harness.form.sessionMode')}</span>
                <OptionSelect
                  name="sessionMode"
                  value={sessionMode}
                  items={options?.modes ?? []}
                  emptyLabel={t('harness.form.sessionModeEmpty')}
                  allowCustom
                  onChange={setSessionMode}
                />
              </label>
              <div className={css.field}>
                <OptionSelect
                  name="authMethod"
                  label={t('harness.form.authMethod')}
                  value={authMethod}
                  items={[
                    { value: 'gemini-api-key', label: 'gemini-api-key' },
                    { value: 'oauth-personal', label: 'oauth-personal' },
                    ...(options?.authMethods ?? []),
                  ]}
                  emptyLabel={t('harness.form.authMethodAuto')}
                  allowCustom
                  hint={t('harness.form.authMethodHint')}
                  onChange={setAuthMethod}
                />
              </div>
            </>
          ) : null}
        </fieldset>

        <fieldset className={css.formGroup}>
          <legend className={css.formGroupTitle}>{t('form.runtime')}</legend>
          <div className={css.field}>
            <FieldLabel htmlFor="harness-form-command" label={t('harness.form.command')} hint={t('harness.form.commandHint')} />
            <input id="harness-form-command" className={css.input} name="command" value={command} maxLength={HARNESS_COMMAND_MAX_LENGTH} placeholder={selectedAdapter === undefined ? '' : selectedAdapter.defaultCommand} onChange={(event) => { setCommand(event.target.value) }} />
          </div>
          <label className={css.field}>
            <span className={css.fieldLabel}>{t('harness.form.args')}</span>
            <textarea className={css.textarea} name="args" rows={3} value={argsText} placeholder={t('harness.form.argsPlaceholder')} onChange={(event) => { setArgsText(event.target.value) }} />
          </label>
          <label className={css.field}>
            <span className={css.fieldLabel}>{t('harness.form.env')}</span>
            <textarea className={css.textarea} name="env" rows={3} value={envText} placeholder={t('harness.form.envPlaceholder')} onChange={(event) => { setEnvText(event.target.value) }} />
          </label>
          <label className={css.field}>
            <span className={css.fieldLabel}>{t('harness.form.cwd')}</span>
            <input className={css.input} name="cwd" value={cwd} maxLength={HARNESS_CWD_MAX_LENGTH} placeholder={t('harness.form.cwdPlaceholder')} onChange={(event) => { setCwd(event.target.value) }} />
          </label>
          <label className={css.field}>
            <span className={css.fieldLabel}>{t('harness.form.transport')}</span>
            <select className={css.input} name="transport" value={mode} onChange={(event) => { setMode(event.target.value === 'ssh' ? 'ssh' : 'local') }}>
              <option value="local">{t('harness.form.transportLocal')}</option>
              <option value="ssh">{t('harness.form.transportSsh')}</option>
            </select>
          </label>
          {mode === 'ssh' ? (
            <div className={css.field}>
              <FieldLabel htmlFor="harness-form-ssh-host" label={t('harness.form.sshHost')} hint={t('harness.form.sshHint')} />
              {sshHosts === undefined ? (
                <input id="harness-form-ssh-host" className={css.input} name="sshHost" value={sshHost} placeholder={t('harness.form.sshHostPlaceholder')} onChange={(event) => { setSshHost(event.target.value) }} />
              ) : (
                <select id="harness-form-ssh-host" className={css.input} name="sshHost" value={sshHost} aria-label={t('harness.form.sshHost')} onChange={(event) => { setSshHost(event.target.value) }}>
                  <option value="">{t('harness.form.sshHostPlaceholder')}</option>
                  {sshHosts.map(host => <option key={host} value={host}>{host}</option>)}
                  {sshListed ? null : <option value={sshHost}>{sshHost + t('harness.form.sshHostUnlisted')}</option>}
                </select>
              )}
            </div>
          ) : null}
          <div className={css.field}>
            <FieldLabel htmlFor="harness-form-timeout" label={t('harness.form.timeout')} hint={t('harness.form.timeoutHint')} />
            <input id="harness-form-timeout" className={css.input} name="timeoutMs" inputMode="numeric" value={timeoutMs} placeholder={t('harness.form.timeoutPlaceholder')} onChange={(event) => { setTimeoutMs(event.target.value) }} />
          </div>
          <div className={css.field}>
            <FieldLabel htmlFor="harness-form-permissions" label={t('harness.form.permissions')} hint={t('harness.form.permissionsHint')} />
            <select id="harness-form-permissions" className={css.input} name="permissions" value={permissions} onChange={(event) => { setPermissions(event.target.value === 'manual' ? 'manual' : 'auto') }}>
              <option value="auto">{t('harness.form.permissionsAuto')}</option>
              <option value="manual">{t('harness.form.permissionsManual')}</option>
            </select>
          </div>
          <label className={css.checkField}>
            <input type="checkbox" name="enabled" checked={enabled} onChange={(event) => { setEnabled(event.target.checked) }} />
            <span>{t('harness.form.enabled')}</span>
          </label>
        </fieldset>
      </div>
      {error === '' ? null : <p className={css.noticeError} role="alert">{error}</p>}
      <div className={css.formActions}>
        <button type="submit" className={css.primary} disabled={saving}>{editing ? t('form.save') : t('form.create')}</button>
        <button type="button" className={css.secondary} onClick={onCancel}>{t('form.cancel')}</button>
      </div>
    </form>
  )
}
