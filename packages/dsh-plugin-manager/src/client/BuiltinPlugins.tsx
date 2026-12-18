// Built-in rows are Loader entries minus rows contributed by installed bundles.
// Presets stay read-only because only a Loader context can evaluate !!js conditions.

import { useEffect, useId, useRef, useState, useSyncExternalStore } from 'react'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import { Switch } from '@deepseek-ai/dsh-client-ui-primitives/client'
import {
  readChangeResult,
  readRemoteAnswer,
  selectBuiltinEntries,
  installedBundleSource,
  type AgentPreset,
  type AgentPresetRow,
  type BuiltinRow,
  type BundleFacts,
  type DisplayText,
  type InstalledBundleSource,
  type PluginFacts,
  type PluginInventory,
  type WriteState,
} from '../core/builtin.ts'
import { getRemoteSnapshot, subscribeRemote, type ManagerFace, type RemoteSnapshot } from './native-faces.ts'
import css from './plugin-manager.module.css'

export interface BuiltinPluginsInjected {
  remote: RemoteSnapshot
  resolveText: (text: DisplayText) => string
}

export type BuiltinPluginsProps =
  & PropsLocale<'settings.pluginManager'>
  & BuiltinPluginsInjected
  & { readonly view?: 'plugins' | 'presets' | 'installed'; readonly openPackage?: (name: string) => void }

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface SlotMap {
    // The official 0.3.0-rc.4 page registers this tab seat at runtime; keep the observed shape local to avoid a host import.
    'plugins.tab': {
      kind: 'list'
      scope: 'root'
      owner: Record<string, never>
    }
  }
}

export type BuiltinPluginsTabProps =
  & PropsRuntime<'plugins.tab'>
  & PropsLocale<'settings.pluginManager'>
  & { resolveText: BuiltinPluginsInjected['resolveText']; openPackage?: (name: string) => void }

export function BuiltinPluginsTab(props: BuiltinPluginsTabProps) {
  const remote = useSyncExternalStore(subscribeRemote, getRemoteSnapshot)
  return <BuiltinPlugins {...props} remote={remote} />
}

export type AgentPresetsProps = BuiltinPluginsProps

export function AgentPresets(props: AgentPresetsProps) {
  return <BuiltinPlugins {...props} view="presets" />
}

export function AgentPresetsTab(props: BuiltinPluginsTabProps) {
  const remote = useSyncExternalStore(subscribeRemote, getRemoteSnapshot)
  return <AgentPresets {...props} remote={remote} />
}

export type InstalledBundlesProps = BuiltinPluginsProps

export function InstalledBundles(props: InstalledBundlesProps) {
  return <BuiltinPlugins {...props} view="installed" />
}

export function InstalledBundlesTab(props: BuiltinPluginsTabProps) {
  const remote = useSyncExternalStore(subscribeRemote, getRemoteSnapshot)
  return <InstalledBundles {...props} remote={remote} />
}

type GroupState =
  | { readonly kind: 'loading' }
  | { readonly kind: 'unavailable' }
  | { readonly kind: 'failed'; readonly code: string }
  | {
    readonly kind: 'ready'
    readonly rows: readonly BuiltinRow[]
    readonly allRows: readonly BuiltinRow[]
    readonly presets: readonly AgentPreset[]
    readonly bundles: 'confirmed' | 'unconfirmed'
    readonly installedBundles: readonly (BundleFacts & { readonly name: string })[]
  }

interface Notice {
  readonly tone: 'error' | 'note'
  readonly text: string
}

const REFUSAL_KEYS = {
  'management-required': 'builtinReasonManagementRequired',
  'unaddressable': 'builtinReasonUnaddressable',
} as const

const RESTART_KEYS = {
  'no-hmr': 'builtinRestartNoHmr',
  'package-moved': 'builtinRestartPackageMoved',
  'host-module': 'builtinRestartHostModule',
  'unmanaged-plugin': 'builtinRestartUnmanagedPlugin',
  'module-comparison': 'builtinRestartModuleComparison',
} as const

type Translate = BuiltinPluginsProps['t']

// Host diagnostics may contain absolute paths, so only the manager's generic code reaches the UI.
const FALLBACK_CODE = 'operation-error'

const BUILTIN_PAGE_SIZE = 20
// Viewport space above the grid and below it (header, search, pagination, and safe bottom breathing room).
const BUILTIN_PAGE_VIEWPORT_RESERVE = 222

/** Fill complete grid rows on roomy displays without shrinking the ordinary 20-card page. */
export function adaptiveBuiltinPageSize(columns: number, rowHeight: number, rowGap: number, viewportHeight: number): number {
  if (!Number.isFinite(columns) || columns < 1 || !Number.isFinite(rowHeight) || rowHeight <= 0 || !Number.isFinite(viewportHeight) || viewportHeight <= 0) {
    return BUILTIN_PAGE_SIZE
  }
  const gap = Number.isFinite(rowGap) && rowGap >= 0 ? rowGap : 10
  const rows = Math.floor((viewportHeight - BUILTIN_PAGE_VIEWPORT_RESERVE) / (rowHeight + gap))
  return Math.max(BUILTIN_PAGE_SIZE, columns * Math.max(0, rows))
}

function warnFailure(what: string, error: unknown): void {
  console.warn(`plugin-manager: ${what}`, error)
}

// Unknown manager codes stay verbatim instead of being guessed.
function refusalText(code: string, t: Translate): string {
  const key = REFUSAL_KEYS[code as keyof typeof REFUSAL_KEYS]
  return key === undefined ? code : t(key)
}

function writeReason(write: WriteState, t: Translate): string {
  if (write === 'writable') return ''
  if (write === 'unknown') return t('builtinReasonUnknown')
  return refusalText(write, t)
}

function restartReason(reason: string | undefined, t: Translate): string {
  if (reason === undefined) return t('builtinRestartUnnamed')
  const key = RESTART_KEYS[reason as keyof typeof RESTART_KEYS]
  return key === undefined ? t('builtinRestartUnnamed') : t(key)
}

function rowTitle(
  row: { readonly meta?: { readonly title?: DisplayText }; readonly moduleName?: string; readonly name?: string },
  resolveText: BuiltinPluginsInjected['resolveText'],
): string {
  const fallback = row.moduleName ?? row.name ?? ''
  const title = row.meta?.title
  if (title === undefined) return fallback
  const resolved = resolveText(title)
  return resolved === '' ? fallback : resolved
}

function presetRowState(row: AgentPresetRow): 'on' | 'off' | 'conditional' {
  if (row.enabled === 'conditional') return 'conditional'
  return row.enabled ? 'on' : 'off'
}

function presetRowText(row: AgentPresetRow, t: Translate): string {
  if (row.enabled === 'conditional') {
    return row.condition === undefined
      ? t('presetRowConditionalUnnamed')
      : t('presetRowConditional', { condition: row.condition })
  }
  return row.enabled ? t('presetRowOn') : t('presetRowOff')
}

function presetEnabledCount(preset: AgentPreset): number {
  return preset.rows.filter(row => row.enabled === true).length
}

function presetEnabledRatio(preset: AgentPreset): number {
  return preset.rows.length === 0 ? 0 : Math.round(presetEnabledCount(preset) / preset.rows.length * 100)
}

// An unread manager row is locked, never assumed writable.
async function readList<T>(read: () => Promise<unknown>): Promise<T | undefined> {
  try {
    const answer = readRemoteAnswer<T>(await read())
    if (!answer.ok) return undefined
    return Array.isArray(answer.value) ? answer.value as T : undefined
  } catch (error) {
    warnFailure('built-in group list read failed', error)
    return undefined
  }
}

// A malformed inventory answer is a failure, not an empty snapshot.
function isInventory(value: unknown): value is PluginInventory {
  return typeof value === 'object'
    && value !== null
    && Array.isArray((value as { entries?: unknown }).entries)
}

async function readGroup(remote: RemoteSnapshot): Promise<GroupState> {
  const inventoryFace = remote.inventory
  if (inventoryFace === null) return { kind: 'unavailable' }
  try {
    const answer = readRemoteAnswer<PluginInventory>(await inventoryFace.list())
    if (!answer.ok) return { kind: 'failed', code: answer.code ?? FALLBACK_CODE }
    if (!isInventory(answer.value)) return { kind: 'failed', code: FALLBACK_CODE }
    const inventory = answer.value
    const manager: ManagerFace | null = remote.manager
    const [plugins, bundles] = await Promise.all([
      manager === null ? Promise.resolve(undefined) : readList<readonly PluginFacts[]>(() => manager.listPlugins()),
      manager === null ? Promise.resolve(undefined) : readList<readonly BundleFacts[]>(() => manager.listBundles({})),
    ])
    const selection = selectBuiltinEntries(inventory, bundles, plugins)
    return {
      kind: 'ready',
      rows: selection.rows,
      allRows: selection.allRows,
      bundles: selection.bundles,
      presets: Array.isArray(inventory.agentPresets) ? inventory.agentPresets : [],
      installedBundles: (bundles ?? []).filter((bundle): bundle is BundleFacts & { readonly name: string } => bundle.installed !== false && typeof bundle.name === 'string' && bundle.name !== ''),
    }
  } catch (error) {
    // Guard the whole read so a malformed snapshot settles instead of leaving the effect pending.
    warnFailure('built-in group read failed', error)
    return { kind: 'failed', code: FALLBACK_CODE }
  }
}

export function BuiltinPlugins(props: BuiltinPluginsProps) {
  const { t, remote, resolveText, view = 'plugins' } = props
  const [state, setState] = useState<GroupState>({ kind: 'loading' })
  const [reload, setReload] = useState(0)
  const [pending, setPending] = useState<{ entryId: string; enabled: boolean } | undefined>(undefined)
  // A synchronous guard prevents two activations in one frame.
  const writingRef = useRef(false)
  const [notice, setNotice] = useState<Notice | undefined>(undefined)

  // Keep current rows until the re-read lands so a toggle does not collapse the list.
  useEffect(() => {
    let live = true
    void readGroup(remote).then(state => {
      if (live) setState(state)
    })
    return () => { live = false }
  }, [remote, reload])

  const [scope, setScope] = useState<'default' | 'all'>('default')
  const [query, setQuery] = useState('')
  const [page, setPage] = useState(1)
  const [pageSize, setPageSize] = useState(BUILTIN_PAGE_SIZE)
  const listId = useId()
  const listRef = useRef<HTMLUListElement>(null)

  const ready = state.kind === 'ready' ? state : undefined
  const rows = ready === undefined ? [] : scope === 'all' ? ready.allRows : ready.rows
  const ownedCount = ready === undefined ? 0 : ready.allRows.length - ready.rows.length
  const presets = ready === undefined ? [] : [...ready.presets].sort((left, right) => Number(right.isDefault) - Number(left.isDefault))
  const normalizedQuery = query.trim().toLowerCase()
  const filteredRows = normalizedQuery === ''
    ? rows
    : rows.filter(row => [
      rowTitle(row, resolveText),
      row.moduleName,
      row.entryId,
      row.ownedBy ?? '',
    ].some(text => text.toLowerCase().includes(normalizedQuery)))
  const pageCount = Math.max(1, Math.ceil(filteredRows.length / pageSize))
  const currentPage = Math.min(page, pageCount)
  const pageStart = (currentPage - 1) * pageSize
  const visibleRows = filteredRows.slice(pageStart, pageStart + pageSize)

  // Measure the actual grid rather than guessing breakpoints, so folded rows and locale-driven height changes stay aligned.
  useEffect(() => {
    const list = listRef.current
    if (list === null) return
    const measure = () => {
      const style = getComputedStyle(list)
      const columns = style.gridTemplateColumns.split(' ').filter(token => token !== '' && token !== 'none').length
      const firstRow = list.firstElementChild
      if (firstRow === null) return
      const next = adaptiveBuiltinPageSize(
        columns,
        firstRow.getBoundingClientRect().height,
        Number.parseFloat(style.rowGap),
        window.innerHeight,
      )
      setPageSize(previous => previous === next ? previous : next)
    }
    measure()
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(measure)
    observer?.observe(list)
    window.addEventListener('resize', measure)
    return () => {
      observer?.disconnect()
      window.removeEventListener('resize', measure)
    }
  }, [rows.length, state.kind])

  // A denser page must not strand the reader on a later page number after a resize.
  useEffect(() => { setPage(1) }, [pageSize])

  // Count label collisions before paging so neither half of a duplicate pair is hidden.
  const labels = new Map<string, string>()
  const labelCounts = new Map<string, number>()
  for (const row of filteredRows) {
    const title = rowTitle(row, resolveText)
    const label = `${title}\u0000${title === row.moduleName ? row.entryId : row.moduleName}`
    labels.set(row.entryId, label)
    labelCounts.set(label, (labelCounts.get(label) ?? 0) + 1)
  }
  const collides = (entryId: string): boolean => (labelCounts.get(labels.get(entryId) ?? '') ?? 0) > 1

  // Re-read after every write so the switch reflects the Loader, not the click.
  const toggle = (row: BuiltinRow, next: boolean): void => {
    const manager = remote.manager
    if (manager === null || row.write !== 'writable' || writingRef.current) return
    writingRef.current = true
    setPending({ entryId: row.entryId, enabled: next })
    setNotice(undefined)
    void (async () => {
      let outcome
      try {
        outcome = readChangeResult(await manager.setPluginEnabled(row.entryId, next))
      } catch (error) {
        warnFailure('built-in group write failed', error)
        outcome = { ok: false as const, code: FALLBACK_CODE }
      }
      writingRef.current = false
      setPending(undefined)
      if (!outcome.ok) {
        setNotice({
          tone: 'error',
          text: t(next ? 'builtinFailedEnable' : 'builtinFailedDisable', { reason: refusalText(outcome.code, t) }),
        })
        return
      }
      // A resolved write may still be restart-required or overridden; the re-read decides the visible state.
      setNotice(outcome.application === 'restart-required'
        ? { tone: 'note', text: t('builtinRestartRequired', { reason: restartReason(outcome.restartReason, t) }) }
        : outcome.application === 'overridden'
          ? { tone: 'note', text: t('builtinOverridden', { name: rowTitle(row, resolveText) }) }
          : undefined)
      setReload(token => token + 1)
    })()
  }

  if (view === 'presets') return <PresetWorkspace state={state} presets={presets} t={t} resolveText={resolveText} />
  if (view === 'installed') {
    return <InstalledBundlesWorkspace state={state} t={t} resolveText={resolveText} openPackage={props.openPackage} />
  }

  return (
    <section
      className={css.builtinGroup}
      data-dsh-plugin="plugin-manager"
      data-dsh-part="builtin-group"
      data-builtin-state={state.kind}
      data-builtin-bundles={state.kind === 'ready' ? state.bundles : undefined}
      data-builtin-scope={scope}
      aria-busy={state.kind === 'loading'}
    >
      <div className={css.builtinHead}>
        <h3 className={css.builtinTitle}>{t('builtinGroup')}</h3>
        {ready !== undefined && ready.bundles === 'confirmed' && (
          <span className={css.builtinCount} data-builtin-count={filteredRows.length}>{filteredRows.length}</span>
        )}
        {ownedCount > 0 && (
          <button
            type="button"
            className={css.builtinScope}
            data-dsh-part="builtin-scope"
            aria-expanded={scope === 'all'}
            aria-controls={listId}
            onClick={() => {
              setScope(scope === 'all' ? 'default' : 'all')
              setPage(1)
            }}
          >
            {t(scope === 'all' ? 'builtinScopeCollapse' : 'builtinScopeExpand', { count: String(ownedCount) })}
          </button>
        )}
      </div>

      {state.kind === 'loading' && <p className={css.hint} role="status">{t('builtinReading')}</p>}
      {state.kind === 'unavailable' && <p className={css.hint}>{t('builtinUnavailable')}</p>}
      {state.kind === 'failed' && (
        <p className={css.error} role="alert">{t('builtinFailed', { reason: state.code })}</p>
      )}
      {state.kind === 'ready' && state.bundles === 'unconfirmed' && (
        <p className={css.hint} data-builtin-unconfirmed>{t('builtinUnconfirmed')}</p>
      )}
      {notice !== undefined && (
        <p
          className={notice.tone === 'error' ? css.error : css.hint}
          role={notice.tone === 'error' ? 'alert' : 'status'}
          data-dsh-part="builtin-notice"
          data-notice-tone={notice.tone}
        >
          {notice.text}
        </p>
      )}
      {ready !== undefined && rows.length === 0 && <p className={css.hint}>{t('builtinEmpty')}</p>}

      {rows.length > 0 && (
        <div className={css.builtinTools}>
          <input
            className={css.builtinSearch}
            type="search"
            value={query}
            spellCheck={false}
            autoComplete="off"
            aria-label={t('builtinSearchLabel')}
            aria-controls={listId}
            placeholder={t('builtinSearchPlaceholder')}
            data-builtin-search
            onChange={(event) => {
              setQuery(event.target.value)
              setPage(1)
            }}
            onKeyDown={(event) => {
              if (event.key === 'Escape' && query !== '') {
                setQuery('')
                setPage(1)
              }
            }}
          />
        </div>
      )}
      {rows.length > 0 && filteredRows.length === 0 && (
        <p className={css.hint} role="status">{t('builtinSearchEmpty')}</p>
      )}

      {rows.length > 0 && (
        <ul className={css.builtinList} id={listId} ref={listRef}>
          {visibleRows.map(row => {
            const title = rowTitle(row, resolveText)
            const reason = writeReason(row.write, t)
            const locked = row.write !== 'writable'
            const checked = pending?.entryId === row.entryId ? pending.enabled : row.enabled
            return (
              <li
                key={row.entryId}
                className={css.builtinRow}
                data-dsh-part="builtin-row"
                data-entry-id={row.entryId}
                data-write={row.write}
                data-owned-by={row.ownedBy}
              >
                <span className={css.builtinMain}>
                  <span className={css.builtinName}>{title}</span>
                  <span className={css.builtinModule}>
                    {title === row.moduleName ? row.entryId : row.moduleName}
                  </span>
                  {collides(row.entryId) && (
                    <span className={css.builtinModule} data-entry-revealed={row.entryId}>{row.entryId}</span>
                  )}
                  {row.ownedBy !== undefined && row.ownedBy !== '' && (
                    <span className={css.builtinOwner} data-dsh-part="builtin-owner">
                      {t('builtinOwnedBy', { name: row.ownedBy })}
                    </span>
                  )}
                  {locked && <span className={css.builtinReason}>{reason}</span>}
                </span>
                <Switch
                  checked={checked}
                  label={t('builtinToggle', { name: title })}
                  disabled={locked || pending !== undefined || remote.manager === null}
                  {...locked ? { title: reason } : {}}
                  onChange={next => { toggle(row, next) }}
                />
              </li>
            )
          })}
        </ul>
      )}
      {filteredRows.length > pageSize && (
        <div className={css.builtinPagination} data-dsh-part="pagination">
          <button
            type="button"
            className={css.button}
            disabled={currentPage === 1}
            onClick={() => { setPage(currentPage - 1) }}
          >
            {t('builtinPagePrevious')}
          </button>
          <span className={css.builtinPageInfo} aria-live="polite">
            {t('builtinPageInfo', {
              page: String(currentPage),
              pages: String(pageCount),
              count: String(filteredRows.length),
            })}
          </span>
          <button
            type="button"
            className={css.button}
            disabled={currentPage === pageCount}
            onClick={() => { setPage(currentPage + 1) }}
          >
            {t('builtinPageNext')}
          </button>
        </div>
      )}

    </section>
  )
}

interface PresetWorkspaceProps {
  readonly state: GroupState
  readonly presets: readonly AgentPreset[]
  readonly t: BuiltinPluginsProps['t']
  readonly resolveText: BuiltinPluginsInjected['resolveText']
}

function PresetWorkspace({ state, presets, t, resolveText }: PresetWorkspaceProps) {
  const [chosenId, setChosenId] = useState<string | undefined>(undefined)
  const detailTitleId = useId()
  const selectedPreset = presets.find(preset => preset.id === chosenId) ?? presets[0]

  return (
    <section
      className={css.presetWorkspace}
      data-dsh-part="preset-group"
      data-builtin-state={state.kind}
      data-selected-preset={selectedPreset?.id}
      aria-busy={state.kind === 'loading'}
    >
      {state.kind === 'loading' && <p className={css.hint} role="status">{t('presetReading')}</p>}
      {state.kind === 'unavailable' && <p className={css.presetEmpty}>{t('presetUnavailable')}</p>}
      {state.kind === 'failed' && (
        <p className={css.error} role="alert">{t('presetFailed', { reason: state.code })}</p>
      )}
      {state.kind === 'ready' && presets.length === 0 && (
        <p className={css.presetEmpty} role="status">{t('presetEmpty')}</p>
      )}
      {state.kind === 'ready' && selectedPreset !== undefined && (
        <div className={css.presetLayout}>
          <aside className={css.presetRail}>
            <div className={css.presetHeading}>
              <h3 className={css.presetTitle}>{t('presetGroup')}</h3>
              <span className={css.builtinCount} data-preset-count={presets.length}>{presets.length}</span>
            </div>
            <nav className={css.presetNav} aria-label={t('presetSelect')}>
              {presets.map(preset => {
                const active = preset.id === selectedPreset.id
                const ratio = presetEnabledRatio(preset)
                return (
                  <button
                    key={preset.id}
                    type="button"
                    className={css.presetNavItem}
                    data-dsh-part="preset"
                    data-preset-id={preset.id}
                    data-default={preset.isDefault ? 'yes' : 'no'}
                    aria-current={active ? 'true' : undefined}
                    aria-controls={detailTitleId}
                    onClick={() => { setChosenId(preset.id) }}
                  >
                    <span className={css.presetNavTop}>
                      <span className={css.presetName}>{preset.name ?? preset.id}</span>
                      {preset.isDefault && <span className={css.presetTag}>{t('presetDefault')}</span>}
                    </span>
                    {preset.broken === undefined ? (
                      <>
                        <span className={css.presetNavSummary}>
                          {t('presetSummary', {
                            total: String(preset.rows.length),
                            on: String(presetEnabledCount(preset)),
                          })}
                        </span>
                        <span className={css.presetMeter} aria-hidden="true">
                          <span
                            className={css.presetMeterFill}
                            data-preset-ratio={String(ratio)}
                            style={{ width: `${String(ratio)}%` }}
                          />
                        </span>
                      </>
                    ) : (
                      <span className={css.presetNavBroken}>{t('presetBroken', { reason: preset.broken })}</span>
                    )}
                  </button>
                )
              })}
            </nav>
          </aside>
          <section className={css.presetDetail} aria-labelledby={detailTitleId} data-dsh-part="preset-detail">
            <header className={css.presetDetailHead}>
              <div className={css.presetDetailTitleRow}>
                <h3 id={detailTitleId} className={css.presetDetailTitle}>{selectedPreset.name ?? selectedPreset.id}</h3>
                {selectedPreset.isDefault && <span className={css.presetTag}>{t('presetDefault')}</span>}
              </div>
              {selectedPreset.broken === undefined && (
                <>
                  <span className={css.presetDetailSummary}>
                    {t('presetSummary', {
                      total: String(selectedPreset.rows.length),
                      on: String(presetEnabledCount(selectedPreset)),
                    })}
                  </span>
                  <span className={css.presetDetailMeter} aria-hidden="true">
                    <span
                      className={css.presetDetailMeterFill}
                      data-preset-ratio={String(presetEnabledRatio(selectedPreset))}
                      style={{ width: `${String(presetEnabledRatio(selectedPreset))}%` }}
                    />
                  </span>
                </>
              )}
            </header>
            <div className={css.presetDetailBody}>
              {selectedPreset.broken === undefined ? (
                <ul className={css.presetRows}>
                  {selectedPreset.rows.map((row, index) => {
                    const title = rowTitle(row, resolveText)
                    const details = [row.moduleName, row.entryId ?? ''].filter((value, position, values) =>
                      value !== '' && value !== title && values.indexOf(value) === position)
                    return (
                      <li
                        key={row.entryId ?? `${selectedPreset.id}:${String(index)}`}
                        className={css.presetRow}
                        data-dsh-part="preset-row"
                        data-preset-state={presetRowState(row)}
                      >
                        <span className={css.presetRowMain}>
                          <span className={css.presetRowName}>{title}</span>
                          {details.length > 0 && <span className={css.presetRowModule}>{details.join(' · ')}</span>}
                        </span>
                        <span className={css.presetRowState}>{presetRowText(row, t)}</span>
                      </li>
                    )
                  })}
                </ul>
              ) : (
                <p className={css.presetBroken} role="alert">{t('presetBroken', { reason: selectedPreset.broken })}</p>
              )}
            </div>
          </section>
        </div>
      )}
    </section>
  )
}

type InstalledSort = 'name' | 'enabled-first' | 'source'
type InstalledCategory = 'all' | 'pinned' | 'enabled' | 'disabled' | InstalledBundleSource

interface InstalledPreferences {
  readonly pinned: readonly string[]
  readonly sort: InstalledSort
}

const INSTALLED_PREFERENCES_KEY = 'dsh-plugin-manager.installed-bundles.v1'

function readInstalledPreferences(): InstalledPreferences {
  try {
    if (typeof localStorage === 'undefined') return { pinned: [], sort: 'name' }
    const raw = JSON.parse(localStorage.getItem(INSTALLED_PREFERENCES_KEY) ?? 'null') as { pinned?: unknown; sort?: unknown } | null
    const sort: InstalledSort = raw?.sort === 'enabled-first' || raw?.sort === 'source' ? raw.sort : 'name'
    const pinned = Array.isArray(raw?.pinned) ? raw.pinned.filter((name): name is string => typeof name === 'string' && name !== '') : []
    return { pinned: [...new Set(pinned)], sort }
  } catch {
    return { pinned: [], sort: 'name' }
  }
}

function saveInstalledPreferences(preferences: InstalledPreferences): void {
  try { localStorage.setItem(INSTALLED_PREFERENCES_KEY, JSON.stringify(preferences)) } catch { /* private mode or storage policy */ }
}

const INSTALLED_CATEGORIES = [
  { id: 'all', label: 'installedCategoryAll' },
  { id: 'pinned', label: 'installedCategoryPinned' },
  { id: 'enabled', label: 'installedCategoryEnabled' },
  { id: 'disabled', label: 'installedCategoryDisabled' },
  { id: 'official', label: 'installedSourceOfficial' },
  { id: 'third-party', label: 'installedSourceThirdParty' },
  { id: 'local', label: 'installedSourceLocal' },
] as const

const INSTALLED_SORTS = [
  { id: 'name', label: 'installedSortName' },
  { id: 'enabled-first', label: 'installedSortEnabled' },
  { id: 'source', label: 'installedSortSource' },
] as const

const INSTALLED_SOURCE_LABELS: Record<InstalledBundleSource, 'installedSourceOfficial' | 'installedSourceThirdParty' | 'installedSourceLocal'> = {
  official: 'installedSourceOfficial',
  'third-party': 'installedSourceThirdParty',
  local: 'installedSourceLocal',
}

interface InstalledBundlesWorkspaceProps {
  readonly state: GroupState
  readonly t: BuiltinPluginsProps['t']
  readonly resolveText: BuiltinPluginsInjected['resolveText']
  readonly openPackage?: (name: string) => void
}

function bundleDescription(bundle: BundleFacts, resolveText: BuiltinPluginsInjected['resolveText']): string {
  if (bundle.meta?.description !== undefined) {
    const resolved = resolveText(bundle.meta.description)
    if (resolved !== '') return resolved
  }
  return bundle.description ?? ''
}

function InstalledBundlesWorkspace({ state, t, resolveText, openPackage }: InstalledBundlesWorkspaceProps) {
  const [preferences, setPreferences] = useState(readInstalledPreferences)
  const [category, setCategory] = useState<InstalledCategory>('all')
  const [query, setQuery] = useState('')
  const headingId = useId()
  const listId = useId()

  useEffect(() => { saveInstalledPreferences(preferences) }, [preferences])

  const installed = state.kind === 'ready' ? state.installedBundles : []
  const pinned = new Set(preferences.pinned)
  const counts: Record<InstalledCategory, number> = { all: installed.length, pinned: 0, enabled: 0, disabled: 0, official: 0, 'third-party': 0, local: 0 }
  for (const bundle of installed) {
    const source = installedBundleSource(bundle)
    if (pinned.has(bundle.name)) counts.pinned += 1
    counts[bundle.enabled === true ? 'enabled' : 'disabled'] += 1
    counts[source] += 1
  }

  const normalizedQuery = query.trim().toLocaleLowerCase()
  const matches = installed.filter(bundle => {
    const source = installedBundleSource(bundle)
    if (
      (category === 'pinned' && !pinned.has(bundle.name))
      || (category === 'enabled' && bundle.enabled !== true)
      || (category === 'disabled' && bundle.enabled === true)
      || (category === 'official' && source !== 'official')
      || (category === 'third-party' && source !== 'third-party')
      || (category === 'local' && source !== 'local')
    ) return false
    if (normalizedQuery === '') return true
    return [
      rowTitle(bundle, resolveText),
      bundle.name,
      bundle.version ?? '',
      bundleDescription(bundle, resolveText),
      t(INSTALLED_SOURCE_LABELS[source]),
      t(bundle.enabled === true ? 'installedStateEnabled' : 'installedStateDisabled'),
    ].some(value => value.toLocaleLowerCase().includes(normalizedQuery))
  })

  const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' })
  const visible = [...matches].sort((left, right) => {
    const pinnedOrder = Number(pinned.has(right.name)) - Number(pinned.has(left.name))
    if (pinnedOrder !== 0) return pinnedOrder
    if (preferences.sort === 'enabled-first') {
      const enabledOrder = Number(right.enabled === true) - Number(left.enabled === true)
      if (enabledOrder !== 0) return enabledOrder
    }
    if (preferences.sort === 'source') {
      const rank: Record<InstalledBundleSource, number> = { official: 0, 'third-party': 1, local: 2 }
      const sourceOrder = rank[installedBundleSource(left)] - rank[installedBundleSource(right)]
      if (sourceOrder !== 0) return sourceOrder
    }
    return collator.compare(rowTitle(left, resolveText), rowTitle(right, resolveText))
  })

  const activeCategory = INSTALLED_CATEGORIES.find(item => item.id === category) ?? INSTALLED_CATEGORIES[0]

  return (
    <section
      className={css.installedWorkspace}
      data-dsh-part="installed-group"
      data-installed-state={state.kind}
      data-installed-category={category}
      data-installed-sort={preferences.sort}
      aria-busy={state.kind === 'loading'}
    >
      {state.kind === 'loading' && <p className={css.hint} role="status">{t('installedReading')}</p>}
      {state.kind === 'unavailable' && <p className={css.presetEmpty}>{t('installedUnavailable')}</p>}
      {state.kind === 'failed' && <p className={css.error} role="alert">{t('installedFailed', { reason: state.code })}</p>}
      {state.kind === 'ready' && installed.length === 0 && <p className={css.presetEmpty} role="status">{t('installedEmpty')}</p>}
      {state.kind === 'ready' && installed.length > 0 && (
        <div className={css.installedLayout}>
          <aside className={css.installedRail}>
            <div className={css.installedHeading}>
              <h3 className={css.installedTitle}>{t('installedGroup')}</h3>
              <span className={css.builtinCount}>{installed.length}</span>
            </div>
            <nav className={css.installedNav} aria-label={t('installedCategoriesLabel')}>
              {INSTALLED_CATEGORIES.map(item => (
                <button
                  key={item.id}
                  type="button"
                  className={css.installedNavItem}
                  data-installed-category={item.id}
                  aria-current={category === item.id ? 'true' : undefined}
                  onClick={() => { setCategory(item.id) }}
                >
                  <span>{t(item.label)}</span>
                  <span className={css.installedNavCount}>{counts[item.id]}</span>
                </button>
              ))}
            </nav>
          </aside>
          <section className={css.installedPane} aria-labelledby={headingId}>
            <header className={css.installedHead}>
              <div className={css.installedTitleRow}>
                <h3 id={headingId} className={css.installedPaneTitle}>{t(activeCategory.label)}</h3>
                <span className={css.builtinCount} data-installed-count={visible.length}>{visible.length}</span>
              </div>
              <div className={css.installedTools}>
                <input
                  className={css.installedSearch}
                  type="search"
                  value={query}
                  spellCheck={false}
                  autoComplete="off"
                  aria-label={t('installedSearchLabel')}
                  aria-controls={listId}
                  placeholder={t('installedSearchPlaceholder')}
                  data-installed-search
                  onChange={event => { setQuery(event.target.value) }}
                />
                <select
                  className={css.installedSort}
                  aria-label={t('installedSortLabel')}
                  value={preferences.sort}
                  onChange={event => {
                    const sort = event.target.value as InstalledSort
                    setPreferences(current => ({ ...current, sort }))
                  }}
                >
                  {INSTALLED_SORTS.map(item => <option key={item.id} value={item.id}>{t(item.label)}</option>)}
                </select>
              </div>
            </header>
            {visible.length === 0 ? (
              <p className={css.installedEmpty} role="status">{query.trim() === '' ? t('installedCategoryEmpty') : t('installedSearchEmpty')}</p>
            ) : (
              <ul className={css.installedGrid} id={listId}>
                {visible.map(bundle => {
                  const source = installedBundleSource(bundle)
                  const isPinned = pinned.has(bundle.name)
                  const title = rowTitle(bundle, resolveText)
                  const description = bundleDescription(bundle, resolveText)
                  return (
                    <li
                      key={bundle.name}
                      className={css.installedCard}
                      data-dsh-part="installed-bundle"
                      data-bundle-name={bundle.name}
                      data-bundle-source={source}
                      data-bundle-enabled={bundle.enabled === true ? 'yes' : 'no'}
                      data-bundle-pinned={isPinned ? 'yes' : 'no'}
                    >
                      <div className={css.installedCardHead}>
                        <div className={css.installedIdentity}>
                          <h4 className={css.installedName}>{title}</h4>
                          <span className={css.installedPackage}>{bundle.name}{bundle.version === undefined ? '' : ` · v${bundle.version}`}</span>
                        </div>
                        <button
                          type="button"
                          className={css.installedPin}
                          aria-pressed={isPinned}
                          aria-label={t(isPinned ? 'installedUnpin' : 'installedPin', { name: title })}
                          onClick={() => {
                            setPreferences(current => ({
                              ...current,
                              pinned: current.pinned.includes(bundle.name)
                                ? current.pinned.filter(name => name !== bundle.name)
                                : [...current.pinned, bundle.name],
                            }))
                          }}
                        >{t(isPinned ? 'installedUnpinAction' : 'installedPinAction')}</button>
                      </div>
                      <p className={css.installedDescription}>{description === '' ? t('installedNoDescription') : description}</p>
                      <div className={css.installedCardFoot}>
                        <span className={css.installedBadges}>
                          <span className={css.installedState} data-state={bundle.enabled === true ? 'on' : 'off'}>{t(bundle.enabled === true ? 'installedStateEnabled' : 'installedStateDisabled')}</span>
                          <span className={css.installedSource} data-source={source}>{t(INSTALLED_SOURCE_LABELS[source])}</span>
                        </span>
                        {openPackage !== undefined && (
                          <button type="button" className={css.installedOpen} onClick={() => { openPackage(bundle.name) }}>{t('installedOpen')}</button>
                        )}
                      </div>
                    </li>
                  )
                })}
              </ul>
            )}
          </section>
        </div>
      )}
    </section>
  )
}
