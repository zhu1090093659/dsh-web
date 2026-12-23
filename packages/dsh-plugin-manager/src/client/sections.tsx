import { useSyncExternalStore, type ReactNode } from 'react'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { DisplayText } from '../core/builtin.ts'
import { BuiltinPlugins } from './BuiltinPlugins.tsx'
import { getRemoteSnapshot, subscribeRemote } from './native-faces.ts'
import css from './plugin-manager.module.css'

export const PLUGIN_SECTION_ID = 'plugin-manager-groups'
export const BUILTIN_GROUP_ENTRY_ID = 'builtin-plugins'
export const PRESETS_GROUP_ENTRY_ID = 'agent-presets'

export interface PluginSectionDetailOwner {
  readonly entryId: string
  readonly selectEntry: (entryId: string) => void
}

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface SlotMap {
    'plugins.section.detail': {
      kind: 'keyed'
      scope: 'root'
      owner: PluginSectionDetailOwner
    }
  }
}

export interface PluginSectionEntryLike {
  readonly id: string
  readonly label: string
  readonly enabled?: boolean
}

export interface PluginSectionSnapshotLike {
  readonly label: string
  readonly entries: readonly PluginSectionEntryLike[]
}

interface HostObservableLike<T> {
  getSnapshot(): T
  subscribe(listener: () => void): () => void
}

export interface PluginSectionRegistryLike {
  register(registration: {
    readonly id: string
    readonly order?: number
    readonly source: HostObservableLike<PluginSectionSnapshotLike>
  }): () => void
}

interface PluginNavigationLike {
  openSection?(sectionId: string, entryId: string): void
}

export type PluginSectionDetailViewProps =
  PropsLocale<'settings.pluginManager'>
  & PluginSectionDetailOwner
  & {
    readonly resolveText: (text: DisplayText) => string
    readonly openGroup: (entryId: string) => boolean
  }

export function isPluginGroupEntryId(entryId: string): boolean {
  return entryId === BUILTIN_GROUP_ENTRY_ID || entryId === PRESETS_GROUP_ENTRY_ID
}

/**
 * Open a contributed group entry through the official `pluginNavigation.openSection`
 * service when the host publishes it. Returns false when unavailable or throwing,
 * so callers can fall back to the slot's `selectEntry` or legacy `plugins.tab` DOM.
 */
export function openPluginSection(ctx: { get(name: string): unknown }, entryId: string): boolean {
  if (!isPluginGroupEntryId(entryId)) return false
  let nav: PluginNavigationLike | undefined
  try {
    nav = ctx.get('pluginNavigation') as PluginNavigationLike | undefined
  } catch {
    return false
  }
  if (nav === undefined || typeof nav.openSection !== 'function') return false
  try {
    nav.openSection(PLUGIN_SECTION_ID, entryId)
    return true
  } catch {
    return false
  }
}

export function createPluginSectionSource(
  translate: (key: 'sectionGroupLabel' | 'builtinGroup' | 'presetGroup') => string,
  locale?: { subscribe?(listener: () => void): () => void },
): HostObservableLike<PluginSectionSnapshotLike> & { dispose(): void } {
  let snapshot: PluginSectionSnapshotLike | undefined
  const listeners = new Set<() => void>()
  const rebuild = (): PluginSectionSnapshotLike => ({
    label: translate('sectionGroupLabel'),
    entries: [
      { id: BUILTIN_GROUP_ENTRY_ID, label: translate('builtinGroup'), enabled: true },
      { id: PRESETS_GROUP_ENTRY_ID, label: translate('presetGroup'), enabled: true },
    ],
  })
  const invalidate = (): void => {
    snapshot = undefined
    for (const listener of [...listeners]) listener()
  }
  const unsubscribeLocale = typeof locale?.subscribe === 'function'
    ? locale.subscribe(invalidate)
    : undefined
  return {
    getSnapshot: () => {
      snapshot ??= rebuild()
      return snapshot
    },
    subscribe: (listener: () => void) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    dispose: () => {
      unsubscribeLocale?.()
      listeners.clear()
    },
  }
}

/**
 * Detail occupant for `plugins.section.detail` keyed by `PLUGIN_SECTION_ID`.
 * Related-entry buttons prefer `pluginNavigation.openSection` and fall back to
 * owner `selectEntry` when that service is absent.
 */
export function PluginManagerSectionDetail(props: PluginSectionDetailViewProps): ReactNode {
  const { entryId, selectEntry, t, resolveText, openGroup } = props
  const remote = useSyncExternalStore(subscribeRemote, getRemoteSnapshot)
  const view = entryId === PRESETS_GROUP_ENTRY_ID ? 'presets' : entryId === BUILTIN_GROUP_ENTRY_ID ? 'plugins' : undefined
  if (view === undefined) return null
  const openRelated = (target: string): void => {
    if (!openGroup(target)) selectEntry(target)
  }
  return (
    <div data-plugin-section-view={view}>
      <div className={css.actionRow} data-plugin-section-nav="">
        <button
          type="button"
          className={css.button}
          aria-pressed={view === 'plugins'}
          data-group-entry={BUILTIN_GROUP_ENTRY_ID}
          onClick={() => { openRelated(BUILTIN_GROUP_ENTRY_ID) }}
        >
          {t('builtinGroup')}
        </button>
        <button
          type="button"
          className={css.button}
          aria-pressed={view === 'presets'}
          data-group-entry={PRESETS_GROUP_ENTRY_ID}
          onClick={() => { openRelated(PRESETS_GROUP_ENTRY_ID) }}
        >
          {t('presetGroup')}
        </button>
      </div>
      <BuiltinPlugins remote={remote} t={t} resolveText={resolveText} view={view} />
    </div>
  )
}
