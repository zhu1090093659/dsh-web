import { useState } from 'react'
import type { ReactNode } from 'react'
import { failureOf } from './host-api.ts'
import type { AgentsTransport } from './host-api.ts'
import { t } from './locales.ts'
import {
  DESCRIPTION_MAX_LENGTH,
  HARNESS_COMMAND_MAX_LENGTH,
  HARNESS_CWD_MAX_LENGTH,
  HARNESS_MODEL_MAX_LENGTH,
  HARNESS_NAME_MAX_LENGTH,
  HARNESS_TIMEOUT_MAX_MS,
  HARNESS_TIMEOUT_MIN_MS,
  derivedHarnessToolName,
  isHarnessId,
  isReservedHarnessToolName,
} from '../protocol.ts'
import type { HarnessAdapterInfo, HarnessPermissionMode, HarnessProfile, HarnessProfileDraft, HarnessTransport } from '../protocol.ts'
import css from './agents.module.css'

const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/

export interface HarnessFormProps {
  harness?: HarnessProfile
  adapters: readonly HarnessAdapterInfo[]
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

function adapterOptionLabel(adapter: HarnessAdapterInfo): string {
  return adapter.label + ' · ' + adapter.defaultCommand
}

export function HarnessForm({ harness, adapters, existingIds, sshHosts, transport, onSaved, onCancel }: HarnessFormProps): ReactNode {
  const editing = harness !== undefined
  const [adapter, setAdapter] = useState(harness?.adapter ?? adapters[0]?.id ?? '')
  const [name, setName] = useState(harness?.name ?? '')
  const [id, setId] = useState(harness?.id ?? '')
  const [description, setDescription] = useState(harness?.description ?? '')
  const [command, setCommand] = useState(harness?.command ?? '')
  const [model, setModel] = useState(harness?.model ?? '')
  const [argsText, setArgsText] = useState((harness?.args ?? []).join('\n'))
  const [envText, setEnvText] = useState(harness?.env === undefined ? '' : Object.entries(harness.env).map(([key, value]) => key + '=' + value).join('\n'))
  const [cwd, setCwd] = useState(harness?.cwd ?? '')
  const [mode, setMode] = useState<HarnessTransport>(harness?.transport ?? 'local')
  const [sshHost, setSshHost] = useState(harness?.sshHost ?? '')
  const [timeoutMs, setTimeoutMs] = useState(harness?.timeoutMs === undefined ? '' : String(harness.timeoutMs))
  const [permissions, setPermissions] = useState<HarnessPermissionMode>(harness?.permissions ?? 'auto')
  const [enabled, setEnabled] = useState(harness?.enabled ?? true)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const selectedAdapter = adapters.find(candidate => candidate.id === adapter)
  const idValue = editing ? (harness?.id ?? '') : id
  const trimmedId = editing ? idValue : idValue.trim()
  const adapterListed = adapters.some(candidate => candidate.id === adapter)
  const idInvalid = !editing && trimmedId !== '' && !isHarnessId(trimmedId)
  const idTaken = !editing && trimmedId !== '' && (existingIds ?? []).includes(trimmedId)
  const idReserved = !editing && trimmedId !== '' && isHarnessId(trimmedId) && isReservedHarnessToolName(derivedHarnessToolName(trimmedId))
  const sshListed = sshHosts === undefined || sshHost === '' || sshHosts.includes(sshHost)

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
          <label className={css.field}>
            <span className={css.fieldLabel}>{t('harness.form.id')}</span>
            <input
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
            ) : trimmedId === '' ? (
              <span className={css.fieldHint}>{t('harness.form.idHint')}</span>
            ) : (
              <span className={css.fieldHint}>{t('harness.form.idHintTool', { tool: derivedHarnessToolName(trimmedId) })}</span>
            )}
          </label>
          <label className={css.field}>
            <span className={css.fieldLabel}>{t('form.description')}</span>
            <textarea className={css.textarea} name="description" rows={2} maxLength={DESCRIPTION_MAX_LENGTH} value={description} placeholder={t('harness.form.descriptionPlaceholder')} onChange={(event) => { setDescription(event.target.value) }} />
          </label>
        </fieldset>
        <fieldset className={css.formGroup}>
          <legend className={css.formGroupTitle}>{t('form.runtime')}</legend>
          <label className={css.field}>
            <span className={css.fieldLabel}>{t('harness.form.command')}</span>
            <input className={css.input} name="command" value={command} maxLength={HARNESS_COMMAND_MAX_LENGTH} placeholder={selectedAdapter === undefined ? '' : selectedAdapter.defaultCommand} onChange={(event) => { setCommand(event.target.value) }} />
            <span className={css.fieldHint}>{t('harness.form.commandHint')}</span>
          </label>
          <label className={css.field}>
            <span className={css.fieldLabel}>{t('form.model')}</span>
            <input className={css.input} name="model" value={model} maxLength={HARNESS_MODEL_MAX_LENGTH} placeholder={t('harness.form.modelPlaceholder')} onChange={(event) => { setModel(event.target.value) }} />
          </label>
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
            <label className={css.field}>
              <span className={css.fieldLabel}>{t('harness.form.sshHost')}</span>
              {sshHosts === undefined ? (
                <input className={css.input} name="sshHost" value={sshHost} placeholder={t('harness.form.sshHostPlaceholder')} onChange={(event) => { setSshHost(event.target.value) }} />
              ) : (
                <select className={css.input} name="sshHost" value={sshHost} aria-label={t('harness.form.sshHost')} onChange={(event) => { setSshHost(event.target.value) }}>
                  <option value="">{t('harness.form.sshHostPlaceholder')}</option>
                  {sshHosts.map(host => <option key={host} value={host}>{host}</option>)}
                  {sshListed ? null : <option value={sshHost}>{sshHost + t('harness.form.sshHostUnlisted')}</option>}
                </select>
              )}
              <span className={css.fieldHint}>{t('harness.form.sshHint')}</span>
            </label>
          ) : null}
          <label className={css.field}>
            <span className={css.fieldLabel}>{t('harness.form.timeout')}</span>
            <input className={css.input} name="timeoutMs" inputMode="numeric" value={timeoutMs} placeholder={t('harness.form.timeoutPlaceholder')} onChange={(event) => { setTimeoutMs(event.target.value) }} />
            <span className={css.fieldHint}>{t('harness.form.timeoutHint')}</span>
          </label>
          <label className={css.field}>
            <span className={css.fieldLabel}>{t('harness.form.permissions')}</span>
            <select className={css.input} name="permissions" value={permissions} onChange={(event) => { setPermissions(event.target.value === 'manual' ? 'manual' : 'auto') }}>
              <option value="auto">{t('harness.form.permissionsAuto')}</option>
              <option value="manual">{t('harness.form.permissionsManual')}</option>
            </select>
            <span className={css.fieldHint}>{t('harness.form.permissionsHint')}</span>
          </label>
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
