import { useEffect, useRef, useState, type CSSProperties } from 'react'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { InstallProgressItem, PluginUpdateItem, PluginUpdateResult } from '../core/protocol.ts'
import { isUpdateIgnored, type IgnoredPluginUpdate } from '../core/updates.ts'
import { displayMinimumVersion } from '../core/version.ts'
import { forgetIgnoredUpdate, loadIgnoredUpdates, rememberIgnoredUpdate, saveIgnoredUpdates } from './ignored-updates.ts'
import css from './plugin-manager.module.css'

export const NATIVE_VERSIONS_SELECTOR = '[data-plugin-versions]'

function hasNativeVersionsSection(): boolean {
  return typeof document !== 'undefined' && document.querySelector(NATIVE_VERSIONS_SELECTOR) !== null
}

function ignoredForPackage(packageName: string | undefined): IgnoredPluginUpdate[] {
  if (packageName === undefined) return []
  return loadIgnoredUpdates().filter(entry => entry.id === packageName)
}

// Progress uses one compositor-scaled custom property instead of relayout.
const PROGRESS_VARIABLE = '--plugin-manager-progress'

export interface PluginPageRowRef {
  rowId: string
  moduleName: string
  enabled: boolean
}

export interface PluginPageBundleRef {
  name: string
  version?: string
  installed: boolean
  enabled: boolean
  rows: readonly PluginPageRowRef[]
}

export type PluginPageSubject =
  | { kind: 'bundle'; pkg: PluginPageBundleRef }
  | { kind: 'row'; pkg: PluginPageBundleRef; row: PluginPageRowRef }
  | { kind: 'item'; id: string }

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface SlotMap {
    // Alpha keeps plugins.detail.section (list, { subject }) separate from plugins.section.detail
    // (keyed by ctx.pluginSections section id, { entryId }). This per-bundle block stays on plugins.detail.section.
    'plugins.detail.section': {
      kind: 'list'
      scope: 'root'
      owner: { subject: PluginPageSubject }
    }
  }
}

export interface PluginUpdatePatchInjected {
  isLoopback: boolean
  checkUpdates: () => Promise<PluginUpdateItem[]>
  // A landed update that needs a restart is still a successful update.
  update: (id: string) => Promise<PluginUpdateResult>
  status: () => Promise<InstallProgressItem>
}

export type PluginUpdatePatchProps =
  PropsRuntime<'plugins.detail.section'>
  & PropsLocale<'settings.pluginManager'>
  & InjectFace<PluginUpdatePatchInjected>

function messageOf(error: unknown): string {
  if (error instanceof AggregateError) {
    const details = error.errors.map(messageOf).join('; ')
    return details === '' ? error.message : `${error.message}: ${details}`
  }
  return error instanceof Error ? error.message : String(error)
}

function progressLabel(progress: InstallProgressItem, t: PluginUpdatePatchProps['t']): string {
  if (progress.stage === 'write') return t('writing')
  return progress.percent === undefined ? t('downloading') : t('downloadingPercent', { percent: String(progress.percent) })
}

// Only a blocked row with hostVersion was compared; an absent hostVersion means unverified.
export type DshGate = 'open' | 'below-minimum' | 'unverified'

export function dshGateOf(item: Pick<PluginUpdateItem, 'compatible' | 'hostVersion'> | undefined): DshGate {
  if (item?.compatible !== false) return 'open'
  return item.hostVersion === undefined ? 'unverified' : 'below-minimum'
}

// Checking is explicit because one check reads every installed registry manifest.
export function PluginUpdatePatch(props: PluginUpdatePatchProps) {
  const { t, subject, isLoopback, checkUpdates, update, status } = props

  const [checked, setChecked] = useState(false)
  const [found, setFound] = useState<PluginUpdateItem | undefined>(undefined)
  const [ignored, setIgnored] = useState(false)
  const [busy, setBusy] = useState<'check' | 'update' | undefined>(undefined)
  const [error, setError] = useState<string | undefined>(undefined)
  const [progress, setProgress] = useState<InstallProgressItem>({ kind: 'idle', stage: 'fetch' })
  const [dirty, setDirty] = useState(false)
  const [restartRequired, setRestartRequired] = useState<string | undefined>(undefined)
  // A synchronous guard prevents same-frame double activation.
  const busyRef = useRef(false)

  const name = subject.kind === 'bundle' ? subject.pkg.name : undefined
  const installed = subject.kind === 'bundle' && subject.pkg.installed

  // Defer to the official Versions section; keep only the restore strip for local ignores.
  const [nativeVersions, setNativeVersions] = useState<boolean>(hasNativeVersionsSection)
  const [storedIgnored, setStoredIgnored] = useState<IgnoredPluginUpdate[]>(() => ignoredForPackage(name))

  useEffect(() => {
    setNativeVersions(hasNativeVersionsSection())
    setStoredIgnored(ignoredForPackage(name))
    if (typeof document === 'undefined' || document.body === null || typeof MutationObserver !== 'function') {
      return undefined
    }
    const observer = new MutationObserver(() => {
      setNativeVersions(hasNativeVersionsSection())
    })
    observer.observe(document.body, { childList: true, subtree: true })
    return () => { observer.disconnect() }
  }, [name])

  useEffect(() => {
    if (busy !== 'update') {
      setProgress({ kind: 'idle', stage: 'fetch' })
      return
    }
    let stopped = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const tick = (delay: number): void => {
      timer = setTimeout(() => {
        void status().then(snapshot => {
          if (!stopped && snapshot !== undefined) {
            setProgress(snapshot)
            tick(400)
          }
        }).catch(() => { /* Polling owns no error row; the update request reports the failure. */ })
      }, delay)
    }
    tick(100)
    return () => {
      stopped = true
      if (timer !== undefined) clearTimeout(timer)
    }
  }, [busy, status])

  if (name === undefined || !installed) return null

  if (nativeVersions) {
    if (storedIgnored.length === 0) return null
    const onRestoreStored = (entry: IgnoredPluginUpdate): void => {
      const next = loadIgnoredUpdates().filter(item => !(item.id === entry.id && item.version === entry.version))
      saveIgnoredUpdates(next)
      setStoredIgnored(next.filter(item => item.id === name))
    }
    return (
      <section className={css.section} data-update-patch data-update-patch-mode="ignored-only">
        <div className={css.actionRow}>
          {storedIgnored.map(entry => (
            <div key={entry.version} className={css.actionRow}>
              <span className={css.hint} data-update-ignored data-update-latest={entry.version}>
                {t('ignoredUpdate')} ({entry.version})
              </span>
              <button
                type="button"
                className={css.button}
                data-update-restore
                onClick={() => { onRestoreStored(entry) }}
              >
                {t('restoreUpdate')}
              </button>
            </div>
          ))}
        </div>
      </section>
    )
  }

  const onCheck = (): void => {
    if (busyRef.current) return
    busyRef.current = true
    setBusy('check')
    setError(undefined)
    void checkUpdates().then(items => {
      const update = items.find(item => item.id === name)
      setFound(update)
      setIgnored(update !== undefined && isUpdateIgnored(update, loadIgnoredUpdates()))
      setChecked(true)
    }).catch(reason => {
      setError(t('failed', { reason: messageOf(reason) }))
    }).finally(() => {
      busyRef.current = false
      setBusy(undefined)
    })
  }

  const onIgnore = (): void => {
    if (busyRef.current || found === undefined) return
    rememberIgnoredUpdate(loadIgnoredUpdates(), found)
    setIgnored(true)
  }

  const onRestore = (): void => {
    if (busyRef.current || found === undefined) return
    forgetIgnoredUpdate(loadIgnoredUpdates(), found)
    setIgnored(false)
  }

  const onUpdate = (): void => {
    if (busyRef.current || found === undefined || ignored) return
    busyRef.current = true
    setBusy('update')
    setError(undefined)
    void update(found.id).then(result => {
      setFound(undefined)
      setChecked(false)
      setDirty(true)
      // A landed version not yet loaded is a restart fact, not an update failure.
      setRestartRequired(result.restartRequired.length > 0 ? result.plugin.version : undefined)
    }).catch(reason => {
      setError(t('failed', { reason: messageOf(reason) }))
    }).finally(() => {
      busyRef.current = false
      setBusy(undefined)
    })
  }

  if (!isLoopback) {
    return (
      <section className={css.notice} data-update-patch data-state="local-only">
        <strong>{t('localOnlyTitle')}</strong>
        <p>{t('localOnlyBody')}</p>
      </section>
    )
  }

  const requiresDsh = found?.requiresDsh
  const gate = dshGateOf(found)
  const blocked = gate !== 'open'
  // An unverified requirement must not be described as a host-version shortfall.

  return (
    <section className={css.section} data-update-patch aria-busy={busy !== undefined}>
      <h3 className={css.title}>{t('updateSection')}</h3>
      <div className={css.actionRow}>
        <button
          type="button"
          className={css.button}
          disabled={busy !== undefined}
          onClick={onCheck}
        >
          {busy === 'check' ? t('checking') : t('checkUpdates')}
        </button>
        {checked && found === undefined && busy === undefined && (
          <p className={css.ok}>{t('noUpdates')}</p>
        )}
        {found !== undefined && (
          <span className={css.latest} data-update-latest={found.latest}>{t('latest', { version: found.latest })}</span>
        )}
        {found !== undefined && (requiresDsh !== undefined || blocked) && (
          <span
            className={blocked ? css.compatBlocked : css.compatHint}
            data-update-compat={blocked ? 'blocked' : 'ok'}
            data-update-compat-reason={blocked ? gate : undefined}
          >
            {requiresDsh !== undefined
              ? t(gate === 'open' ? 'updateRequiresDsh' : gate === 'unverified' ? 'updateUnverifiedDsh' : 'updateBlockedDsh', {
                min: displayMinimumVersion(requiresDsh),
              })
              : t('updateUnverifiedDshUnknownRange')}
          </span>
        )}
        {found !== undefined && !ignored && (
          <button
            type="button"
            className={`${css.button} ${css.primary}`}
            disabled={busy !== undefined || blocked}
            onClick={onUpdate}
          >
            {busy === 'update' ? t('updating') : t('update')}
          </button>
        )}
        {found !== undefined && !ignored && (
          <button type="button" className={css.button} data-update-ignore disabled={busy !== undefined} onClick={onIgnore}>
            {t('ignoreUpdate')}
          </button>
        )}
        {found !== undefined && ignored && (
          <span className={css.hint} data-update-ignored>{t('ignoredUpdate')}</span>
        )}
        {found !== undefined && ignored && (
          <button type="button" className={css.button} data-update-restore disabled={busy !== undefined} onClick={onRestore}>
            {t('restoreUpdate')}
          </button>
        )}
      </div>

      {busy === 'update' && (
        <div className={css.progressRow} role="status">
          <div className={css.progressTrack}>
            <div
              className={css.progressBar}
              style={progress.percent === undefined
                ? undefined
                : { [PROGRESS_VARIABLE]: String(progress.percent / 100) } as CSSProperties}
              data-indeterminate={progress.percent === undefined ? 'true' : undefined}
              data-update-progress={progress.percent === undefined ? 'indeterminate' : 'determinate'}
            />
          </div>
          <p className={css.hint}>{progressLabel(progress, t)}</p>
        </div>
      )}

      {error !== undefined && (
        <p className={css.error} role="alert" data-update-error>{error}</p>
      )}

      {restartRequired !== undefined ? (
        <div className={css.restartRow} data-update-restart-required="yes">
          <p>{t('updateRestartRequired', { version: restartRequired })}</p>
        </div>
      ) : dirty && (
        <div className={css.restartRow}>
          <p>{t('restartHint')}</p>
        </div>
      )}
    </section>
  )
}
