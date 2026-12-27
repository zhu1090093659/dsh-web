/**
 * Never prefill passwords, passphrases, or private keys. The browser receives
 * only key metadata for managed-key matching; secret material resolves on the Host.
 */
import { useEffect, useId, useRef, useState } from 'react'
import type { SshApi } from '../api.ts'
import type { HostPayload, SshAuthKind, SshKeySummary, SshPanelHostSummary } from '../../protocol.ts'
import { HelpHint } from '../HelpHint.tsx'
import { errorMessage, ModalFormFooter, tt } from './helpers.ts'
import css from './panel.module.css'


export interface HostFormDialogProps {
  api: SshApi

  editing?: SshPanelHostSummary | null
  onClose: () => void
  onSaved: (host: SshPanelHostSummary) => void
}


interface FormState {
  alias: string
  host: string
  port: string
  user: string
  authKind: SshAuthKind
  keyPath: string
  managedKeyId: string
  passphrase: string
  password: string
  agentPath: string
  proxyJump: string
  proxyCommand: string
  forwardAgent: boolean
  description: string
  environment: string
  tags: string
  location: string
}


function splitList(text: string): string[] {
  return text.split(',').map(part => part.trim()).filter(part => part !== '')
}


function blankOf(editing: SshPanelHostSummary | null | undefined): FormState {
  return {
    alias: editing?.alias ?? '',
    host: editing?.host ?? '',
    port: String(editing?.port ?? 22),
    user: editing?.user ?? '',
    authKind: editing?.auth ?? 'key',
    keyPath: editing?.keyPath ?? '',
    managedKeyId: editing?.managedKeyId ?? '',
    passphrase: '',
    password: '',
    agentPath: '',
    proxyJump: (editing?.proxyJump ?? []).join(', '),
    proxyCommand: editing?.proxyCommand ?? '',
    forwardAgent: editing?.forwardAgent === true,
    description: editing?.description ?? '',
    environment: editing?.environment ?? '',
    tags: (editing?.tags ?? []).join(', '),
    location: editing?.location ?? '',
  }
}


export function HostFormDialog({ api, editing, onClose, onSaved }: HostFormDialogProps) {
  const [form, setForm] = useState<FormState>(() => blankOf(editing))
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [keys, setKeys] = useState<SshKeySummary[] | null>(null)
  const [keysError, setKeysError] = useState<string | null>(null)
  const keySelectionTouched = useRef(false)
  const aliasId = useId()
  const agentPathId = useId()
  const passwordId = useId()
  const proxyJumpId = useId()
  const proxyCommandId = useId()
  const keyPathId = useId()
  const forwardAgentId = useId()
  const environmentId = useId()
  const tagsId = useId()


  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') onClose()
    }
    document.addEventListener('keydown', onKey)
    return () => { document.removeEventListener('keydown', onKey) }
  }, [onClose])

  useEffect(() => {
    let cancelled = false
    void api.listKeys().then(list => {
      if (cancelled) return
      setKeys(list)
      setForm(previous => {
        if (keySelectionTouched.current || previous.authKind !== 'key' || previous.managedKeyId !== '') return previous
        if (previous.keyPath === '') return previous
        const match = list.find(key => key.path === previous.keyPath)
        return match === undefined ? previous : { ...previous, managedKeyId: match.id, keyPath: match.path ?? previous.keyPath }
      })
    }, cause => {
      if (!cancelled) setKeysError(errorMessage(cause))
    })
    return () => { cancelled = true }
  }, [api])

  const set = <K extends keyof FormState>(key: K, value: FormState[K]): void => {
    setForm(prev => ({ ...prev, [key]: value }))
  }

  const chooseManagedKey = (id: string): void => {
    keySelectionTouched.current = true
    const selected = keys?.find(key => key.id === id)
    setForm(previous => ({
      ...previous,
      managedKeyId: selected?.id ?? '',
      keyPath: selected?.path ?? '',
      passphrase: '',
    }))
  }

  const save = async (): Promise<void> => {
    const alias = form.alias.trim()
    const host = form.host.trim()
    const user = form.user.trim()
    if (alias === '' || host === '' || user === '') {
      setError(tt('form.required'))
      return
    }
    const port = Number(form.port)
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      setError(tt('form.portInvalid'))
      return
    }
    if (form.authKind === 'key' && form.keyPath.trim() === '' && (editing == null || editing.auth !== 'key')) {
      setError(tt('form.keyPathRequired'))
      return
    }
    // A blank secret preserves the stored credential when editing; create still requires it.
    if (editing == null && form.authKind === 'password' && form.password === '') {
      setError(tt('form.passwordRequired'))
      return
    }
    // Omit empty password/key secrets so PATCH preserves stored auth. Agent paths are not secrets, so always submit them to avoid a silent auth-kind no-op.
    const secretEmpty = form.authKind === 'password'
      ? form.password === ''
      : form.authKind === 'key'
        ? form.keyPath.trim() === ''
        : false
    const auth: HostPayload['auth'] = editing != null && secretEmpty
      ? undefined
      : form.authKind === 'password'
        ? { kind: 'password', password: form.password }
        : form.authKind === 'key'
          ? { kind: 'key', keyPath: form.keyPath.trim(), passphrase: form.managedKeyId !== '' || form.passphrase === '' ? undefined : form.passphrase }
          : { kind: 'agent', agentPath: form.agentPath.trim() === '' ? undefined : form.agentPath.trim() }
    const payload: HostPayload = {
      host,
      port,
      user,
      auth,
      ...(form.authKind === 'key' && form.managedKeyId !== '' && (editing == null || keySelectionTouched.current) ? { managedKeyId: form.managedKeyId } : {}),
      proxyJump: splitList(form.proxyJump),
      // Always send the field: an empty value is the only explicit PATCH clear.
      proxyCommand: form.proxyCommand.trim(),
      // Always send the boolean so saving can both enable and clear forwarding.
      forwardAgent: form.forwardAgent,
      // Always send the field: an empty string is the explicit PATCH clear.
      description: form.description.trim(),
      environment: form.environment.trim(),
      tags: splitList(form.tags),
      location: form.location.trim(),
    }
    setSaving(true)
    setError(null)
    try {
      const saved = editing != null
        ? await api.updateHost(editing.alias, payload)
        : await api.createHost({ ...payload, alias })
      onSaved(saved)
    } catch (cause) {
      setError(errorMessage(cause))
      setSaving(false)
    }
  }

  return (
    <div className={css.modalBackdrop} onClick={onClose}>
      <div className={css.modal} role="dialog" aria-modal="true" onClick={event => { event.stopPropagation() }}>
        <h3 className={css.modalTitle}>{editing != null ? tt('form.title.edit', { alias: editing.alias }) : tt('form.title.create')}</h3>
        <div className={css.formRow}>
          <div className={css.field}>
            <div className={css.labelWithHelp}>
              <label className={css.fieldLabel} htmlFor={aliasId}>{tt('form.alias')}</label>
              <HelpHint label={`? ${tt('form.alias')}`} content={tt('form.aliasHint')} />
            </div>
            <input id={aliasId} className={css.input} value={form.alias} disabled={editing != null} onChange={event => { set('alias', event.target.value) }} />
          </div>
          <label className={css.field}>
            <span className={css.fieldLabel}>{tt('form.host')}</span>
            <input className={css.input} value={form.host} onChange={event => { set('host', event.target.value) }} />
          </label>
        </div>
        <div className={css.formRow}>
          <label className={css.field}>
            <span className={css.fieldLabel}>{tt('form.port')}</span>
            <input className={css.input} type="number" min={1} max={65535} value={form.port} onChange={event => { set('port', event.target.value) }} />
          </label>
          <label className={css.field}>
            <span className={css.fieldLabel}>{tt('form.user')}</span>
            <input className={css.input} value={form.user} onChange={event => { set('user', event.target.value) }} />
          </label>
        </div>
        <div className={css.field}>
          <div className={css.labelWithHelp}>
            <span className={css.fieldLabel}>{tt('form.auth')}</span>
            {editing != null && <HelpHint label={`? ${tt('form.auth')}`} content={tt('form.authKeepHint')} maxWidth={320} />}
          </div>
          <div className={css.radioRow}>
            <label className={css.radioLabel}>
              <input type="radio" name="dsh-ssh-auth" checked={form.authKind === 'key'} onChange={() => { set('authKind', 'key') }} />
              {tt('form.auth.key')}
            </label>
            <label className={css.radioLabel}>
              <input type="radio" name="dsh-ssh-auth" checked={form.authKind === 'password'} onChange={() => { set('authKind', 'password') }} />
              {tt('form.auth.password')}
            </label>
            <label className={css.radioLabel}>
              <input type="radio" name="dsh-ssh-auth" checked={form.authKind === 'agent'} onChange={() => { set('authKind', 'agent') }} />
              {tt('form.auth.agent')}
            </label>
          </div>
        </div>
        {form.authKind === 'key' ? (
          <>
            <div className={css.field}>
              <div className={css.labelWithHelp}>
                <span className={css.fieldLabel}>{tt('form.managedKey')}</span>
                <HelpHint
                  label={`? ${tt('form.managedKey')}`}
                  content={form.managedKeyId !== '' ? tt('form.key.managedHint') : tt('form.key.customHint')}
                />
              </div>
              <select
                className={css.input}
                aria-label={tt('form.managedKey')}
                value={form.managedKeyId}
                disabled={keys === null}
                onChange={event => { chooseManagedKey(event.target.value) }}
              >
                <option value="">{tt('form.key.custom')}</option>
                {(keys ?? []).map(key => <option key={key.id} value={key.id}>{key.name} — {key.source === 'path' ? key.path : tt('keys.imported')}</option>)}
              </select>
              {keysError !== null && <span className={css.formError}>{tt('form.keyListError', { error: keysError })}</span>}
            </div>
            <div className={css.formRow}>
            <div className={css.field}>
              <div className={css.labelWithHelp}>
                <label className={css.fieldLabel} htmlFor={keyPathId}>{tt('form.keyPath')}</label>
                <HelpHint label={`? ${tt('form.keyPath')}`} content={tt('form.keyPathHint')} maxWidth={320} />
              </div>
              <input id={keyPathId} className={css.input} value={form.keyPath} readOnly={form.managedKeyId !== ''} onChange={event => { set('keyPath', event.target.value) }} />
            </div>
            <label className={css.field}>
              <span className={css.fieldLabel}>{tt('form.passphrase')}</span>
              <input className={css.input} type="password" value={form.passphrase} disabled={form.managedKeyId !== ''} onChange={event => { set('passphrase', event.target.value) }} />
            </label>
            </div>
          </>
        ) : form.authKind === 'agent' ? (
          <div className={css.field}>
            <div className={css.labelWithHelp}>
              <label className={css.fieldLabel} htmlFor={agentPathId}>{tt('form.agentPath')}</label>
              <HelpHint label={`? ${tt('form.agentPath')}`} content={tt('form.agentPathHint')} maxWidth={320} />
            </div>
            <input id={agentPathId} className={css.input} value={form.agentPath} onChange={event => { set('agentPath', event.target.value) }} />
          </div>
        ) : (
          <div className={css.field}>
            <div className={css.labelWithHelp}>
              <label className={css.fieldLabel} htmlFor={passwordId}>{tt('form.password')}</label>
              <HelpHint label={`? ${tt('form.password')}`} content={tt('form.passwordHint')} />
            </div>
            <input id={passwordId} className={css.input} type="password" value={form.password} onChange={event => { set('password', event.target.value) }} />
          </div>
        )}
        <div className={css.field}>
          <div className={css.labelWithHelp}>
            <label className={css.fieldLabel} htmlFor={proxyJumpId}>{tt('form.proxyJump')}</label>
            <HelpHint label={`? ${tt('form.proxyJump')}`} content={tt('form.proxyJumpHint')} maxWidth={320} />
          </div>
          <input id={proxyJumpId} className={css.input} value={form.proxyJump} onChange={event => { set('proxyJump', event.target.value) }} />
        </div>
        <div className={css.field}>
          <div className={css.labelWithHelp}>
            <label className={css.fieldLabel} htmlFor={proxyCommandId}>{tt('form.proxyCommand')}</label>
            <HelpHint label={`? ${tt('form.proxyCommand')}`} content={tt('form.proxyCommandHint')} maxWidth={320} />
          </div>
          <input
            id={proxyCommandId}
            className={css.input}
            value={form.proxyCommand}
            placeholder="corp-vpn proxy %h %p %r"
            onChange={event => { set('proxyCommand', event.target.value) }}
          />
        </div>
        <div className={css.field}>
          <div className={css.labelWithHelp}>
            <label className={css.fieldLabel} htmlFor={forwardAgentId}>{tt('form.forwardAgent')}</label>
            <HelpHint label={`? ${tt('form.forwardAgent')}`} content={tt('form.forwardAgentHint')} maxWidth={320} />
          </div>
          <input id={forwardAgentId} type="checkbox" checked={form.forwardAgent} onChange={event => { set('forwardAgent', event.target.checked) }} />
        </div>
        <div className={css.formRow}>
          <div className={css.field}>
            <div className={css.labelWithHelp}>
              <label className={css.fieldLabel} htmlFor={environmentId}>{tt('form.environment')}</label>
              <HelpHint label={`? ${tt('form.environment')}`} content={tt('form.environmentHint')} maxWidth={320} />
            </div>
            <input id={environmentId} className={css.input} value={form.environment} onChange={event => { set('environment', event.target.value) }} />
          </div>
          <label className={css.field}>
            <span className={css.fieldLabel}>{tt('form.location')}</span>
            <input className={css.input} value={form.location} onChange={event => { set('location', event.target.value) }} />
          </label>
        </div>
        <label className={css.field}>
          <span className={css.fieldLabel}>{tt('form.description')}</span>
          <input className={css.input} value={form.description} onChange={event => { set('description', event.target.value) }} />
        </label>
        <div className={css.field}>
          <div className={css.labelWithHelp}>
            <label className={css.fieldLabel} htmlFor={tagsId}>{tt('form.tags')}</label>
            <HelpHint label={`? ${tt('form.tags')}`} content={tt('form.tagsHint')} maxWidth={320} />
          </div>
          <input id={tagsId} className={css.input} value={form.tags} onChange={event => { set('tags', event.target.value) }} />
        </div>
        {error !== null && <p className={css.formError}>{tt('common.error', { error })}</p>}
        <ModalFormFooter saving={saving} onClose={onClose} onSave={save} />
      </div>
    </div>
  )
}
