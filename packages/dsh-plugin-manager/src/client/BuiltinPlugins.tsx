// Built-in rows are Loader entries minus rows contributed by installed bundles.
// Presets stay read-only because only a Loader context can evaluate !!js conditions.

import { useEffect, useId, useRef, useState, useSyncExternalStore } from 'react'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import { Switch } from '@deepseek-ai/dsh-client-ui-primitives/client'
import {
  builtinCategoryOf,
  readChangeResult,
  readRemoteAnswer,
  selectBuiltinEntries,
  type AgentPreset,
  type AgentPresetRow,
  type BuiltinCategory,
  type BuiltinRow,
  type BundleFacts,
  type DisplayText,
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
  & { readonly view?: 'plugins' | 'presets' }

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
  & { resolveText: BuiltinPluginsInjected['resolveText'] }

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
const BUILTIN_CATEGORIES = [
  { id: 'all', label: 'builtinCategoryAll' },
  { id: 'enabled', label: 'builtinCategoryEnabled' },
  { id: 'disabled', label: 'builtinCategoryDisabled' },
  { id: 'conversation', label: 'builtinCategoryConversation' },
  { id: 'models', label: 'builtinCategoryModels' },
  { id: 'tools', label: 'builtinCategoryTools' },
  { id: 'data', label: 'builtinCategoryData' },
  { id: 'interface', label: 'builtinCategoryInterface' },
  { id: 'runtime', label: 'builtinCategoryRuntime' },
  { id: 'other', label: 'builtinCategoryOther' },
] as const satisfies readonly { readonly id: BuiltinCategory; readonly label: string }[]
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
  row: { readonly meta?: { readonly title?: DisplayText }; readonly moduleName: string },
  resolveText: BuiltinPluginsInjected['resolveText'],
): string {
  const title = row.meta?.title
  if (title === undefined) return row.moduleName
  const resolved = resolveText(title)
  return resolved === '' ? row.moduleName : resolved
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
  const [category, setCategory] = useState<BuiltinCategory>('all')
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
  const categoryCounts: Record<BuiltinCategory, number> = {
    all: rows.length, enabled: rows.filter(row => row.enabled).length, disabled: rows.filter(row => !row.enabled).length,
    conversation: 0, models: 0, tools: 0, data: 0, interface: 0, runtime: 0, other: 0,
  }
  for (const row of rows) categoryCounts[builtinCategoryOf(row)] += 1
  const categoryRows = category === 'all'
    ? rows
    : category === 'enabled'
      ? rows.filter(row => row.enabled)
      : category === 'disabled'
        ? rows.filter(row => !row.enabled)
        : rows.filter(row => builtinCategoryOf(row) === category)
  const activeCategory = BUILTIN_CATEGORIES.find(item => item.id === category) ?? BUILTIN_CATEGORIES[0]
  const filteredRows = normalizedQuery === ''
    ? categoryRows
    : categoryRows.filter(row => [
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

  return (
    <section
      className={css.builtinGroup}
      data-dsh-plugin="plugin-manager"
      data-dsh-part="builtin-group"
      data-builtin-state={state.kind}
      data-builtin-bundles={state.kind === 'ready' ? state.bundles : undefined}
      data-builtin-scope={scope}
      data-builtin-category={category}
      aria-busy={state.kind === 'loading'}
    >
      <aside className={css.builtinRail}>
        <div className={css.builtinRailHead}>
          <h3 className={css.builtinTitle}>{t('builtinGroup')}</h3>
          {ready !== undefined && ready.bundles === 'confirmed' && <span className={css.builtinCount}>{rows.length}</span>}
        </div>
        <nav className={css.builtinNav} aria-label={t('builtinCategoriesLabel')}>
          {BUILTIN_CATEGORIES.map(item => (
            <button
              key={item.id}
              type="button"
              className={css.builtinNavItem}
              data-builtin-category={item.id}
              aria-current={category === item.id ? 'true' : undefined}
              onClick={() => { setCategory(item.id); setPage(1) }}
            >
              <span>{t(item.label)}</span>
              <span className={css.builtinNavCount}>{categoryCounts[item.id]}</span>
            </button>
          ))}
        </nav>
      </aside>
      <div className={css.builtinBody}>
      <div className={css.builtinHead}>
        <h3 className={css.builtinPaneTitle}>{t(activeCategory.label)}</h3>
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
        <p className={css.hint} role="status">{query.trim() === '' ? t('builtinCategoryEmpty') : t('builtinSearchEmpty')}</p>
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
      </div>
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
      data-has-layout={state.kind === 'ready' && selectedPreset !== undefined ? 'true' : undefined}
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
