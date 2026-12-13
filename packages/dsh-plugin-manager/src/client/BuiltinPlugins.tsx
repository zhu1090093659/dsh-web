// Built-in rows are Loader entries minus rows contributed by installed bundles.
// Presets stay read-only because only a Loader context can evaluate !!js conditions.

import { useEffect, useId, useRef, useState } from 'react'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots/client'
import { Switch } from '@deepseek-ai/dsh-client-ui-primitives/client'
import {
  readChangeResult,
  readRemoteAnswer,
  selectBuiltinEntries,
  type AgentPreset,
  type AgentPresetRow,
  type BuiltinRow,
  type BundleFacts,
  type DisplayText,
  type PluginFacts,
  type PluginInventory,
  type WriteState,
} from '../core/builtin.ts'
import type { ManagerFace, RemoteSnapshot } from './native-faces.ts'
import css from './plugin-manager.module.css'

export interface BuiltinPluginsInjected {
  remote: RemoteSnapshot
  resolveText: (text: DisplayText) => string
}

export type BuiltinPluginsProps =
  & PropsLocale<'settings.pluginManager'>
  & BuiltinPluginsInjected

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
  const { t, remote, resolveText } = props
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
  const listId = useId()

  const ready = state.kind === 'ready' ? state : undefined
  const rows = ready === undefined ? [] : scope === 'all' ? ready.allRows : ready.rows
  const ownedCount = ready === undefined ? 0 : ready.allRows.length - ready.rows.length
  const presets = ready === undefined ? [] : ready.presets
  const normalizedQuery = query.trim().toLowerCase()
  const filteredRows = normalizedQuery === ''
    ? rows
    : rows.filter(row => [
      rowTitle(row, resolveText),
      row.moduleName,
      row.entryId,
      row.ownedBy ?? '',
    ].some(text => text.toLowerCase().includes(normalizedQuery)))
  const pageCount = Math.max(1, Math.ceil(filteredRows.length / BUILTIN_PAGE_SIZE))
  const currentPage = Math.min(page, pageCount)
  const pageStart = (currentPage - 1) * BUILTIN_PAGE_SIZE
  const visibleRows = filteredRows.slice(pageStart, pageStart + BUILTIN_PAGE_SIZE)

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
        <ul className={css.builtinList} id={listId}>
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
      {filteredRows.length > BUILTIN_PAGE_SIZE && (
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

      {presets.length > 0 && (
        <section className={css.presetGroup} data-dsh-part="preset-group">
          <h4 className={css.presetTitle}>{t('presetGroup')}</h4>
          <ul className={css.presetList}>
            {presets.map(preset => (
              <li
                key={preset.id}
                className={css.presetCard}
                data-dsh-part="preset"
                data-preset-id={preset.id}
                data-default={preset.isDefault ? 'yes' : 'no'}
              >
                <details
                  className={css.presetDetails}
                  open={preset.broken === undefined ? undefined : true}
                >
                  <summary className={css.presetHead}>
                    <span className={css.presetName}>{preset.name ?? preset.id}</span>
                    {preset.isDefault && <span className={css.presetTag}>{t('presetDefault')}</span>}
                    {preset.broken === undefined && (
                      <span className={css.presetCount}>
                        {t('presetSummary', {
                          total: String(preset.rows.length),
                          on: String(presetEnabledCount(preset)),
                        })}
                      </span>
                    )}
                    <span className={css.presetChevron} aria-hidden="true" />
                  </summary>
                  <div className={css.presetBody}>
                    {preset.broken === undefined ? (
                      <ul className={css.presetRows}>
                        {preset.rows.map((row, index) => (
                          <li
                            key={row.entryId ?? `${preset.id}:${String(index)}`}
                            className={css.presetRow}
                            data-dsh-part="preset-row"
                            data-preset-state={presetRowState(row)}
                          >
                            <span className={css.presetRowName}>{row.moduleName}</span>
                            <span className={css.presetRowState}>{presetRowText(row, t)}</span>
                          </li>
                        ))}
                      </ul>
                    ) : (
                      <p className={css.hint}>{t('presetBroken', { reason: preset.broken })}</p>
                    )}
                  </div>
                </details>
              </li>
            ))}
          </ul>
        </section>
      )}
    </section>
  )
}
