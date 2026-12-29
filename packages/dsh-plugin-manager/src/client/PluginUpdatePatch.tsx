import { useEffect, useState } from 'react'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { InstallProgressItem, PluginUpdateItem, PluginUpdateResult } from '../core/protocol.ts'
import type { IgnoredPluginUpdate } from '../core/updates.ts'
import { loadIgnoredUpdates, saveIgnoredUpdates } from './ignored-updates.ts'
import css from './plugin-manager.module.css'

function ignoredForPackage(packageName: string | undefined): IgnoredPluginUpdate[] {
  if (packageName === undefined) return []
  return loadIgnoredUpdates().filter(entry => entry.id === packageName)
}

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
    // Keep per-bundle recovery on plugins.detail.section alongside the official Versions section.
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

// Only a blocked row with hostVersion was compared; an absent hostVersion means unverified.
export type DshGate = 'open' | 'below-minimum' | 'unverified'

export function dshGateOf(item: Pick<PluginUpdateItem, 'compatible' | 'hostVersion'> | undefined): DshGate {
  if (item?.compatible !== false) return 'open'
  return item.hostVersion === undefined ? 'unverified' : 'below-minimum'
}

// The official Versions section handles per-bundle updates; this strip only lets users restore locally ignored versions.
export function PluginUpdatePatch(props: PluginUpdatePatchProps) {
  const { t, subject } = props
  const name = subject.kind === 'bundle' ? subject.pkg.name : undefined
  const installed = subject.kind === 'bundle' && subject.pkg.installed
  const [storedIgnored, setStoredIgnored] = useState<IgnoredPluginUpdate[]>(() => ignoredForPackage(name))

  useEffect(() => {
    setStoredIgnored(ignoredForPackage(name))
  }, [name])

  if (name === undefined || !installed || storedIgnored.length === 0) return null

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
