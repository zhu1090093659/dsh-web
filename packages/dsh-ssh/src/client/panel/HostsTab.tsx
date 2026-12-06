




import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import type { SshApi } from '../api.ts'
import type { ImportSkipBlock, ImportSkipReason, SshPanelHostSummary, TestResult } from '../../protocol.ts'
import type { SshKey } from '../locales.ts'
import { errorMessage, tt } from './helpers.ts'
import { HostFormDialog } from './HostFormDialog.tsx'
import css from './panel.module.css'


export interface HostsTabProps {
  api: SshApi

  onConnect: (alias: string) => void
}


type DialogState = { mode: 'create' } | { mode: 'edit'; host: SshPanelHostSummary }


const IMPORT_SKIP_LIMIT = 8

/** Keep skip reasons statically typed as locale keys. */
const IMPORT_REASON_KEY: Record<ImportSkipReason, SshKey> = {
  wildcard: 'import.reason.wildcard',
  existing: 'import.reason.existing',
  match: 'import.reason.match',
  invalid: 'import.reason.invalid',
}


export type HostGroupBy = 'none' | 'environment' | 'tags'


export interface HostGroup {
  /** Environment name, one tag, or the empty ungrouped bucket. */
  key: string
  hosts: SshPanelHostSummary[]
}

/**
 * A multi-tag host appears in every tag group. Groups sort alphabetically, the
 * empty bucket sorts last, and host order within a group follows the API.
 */
export function groupHosts(hosts: SshPanelHostSummary[], groupBy: HostGroupBy): HostGroup[] {
  if (groupBy === 'none') return [{ key: '', hosts }]
  const buckets = new Map<string, SshPanelHostSummary[]>()
  const push = (key: string, host: SshPanelHostSummary): void => {
    const bucket = buckets.get(key)
    if (bucket === undefined) buckets.set(key, [host])
    else bucket.push(host)
  }
  for (const host of hosts) {
    if (groupBy === 'environment') {
      push(host.environment ?? '', host)
    } else if (host.tags.length === 0) {
      push('', host)
    } else {
      for (const tag of host.tags) push(tag, host)
    }
  }
  return [...buckets.entries()]
    .sort(([a], [b]) => (a === '' ? 1 : b === '' ? -1 : a.localeCompare(b)))
    .map(([key, group]) => ({ key, hosts: group }))
}


export function HostsTab({ api, onConnect }: HostsTabProps) {
  const [hosts, setHosts] = useState<SshPanelHostSummary[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [search, setSearch] = useState('')
  const [testingAliases, setTestingAliases] = useState<ReadonlySet<string>>(() => new Set())
  const [testResults, setTestResults] = useState<Record<string, TestResult>>({})
  const [importing, setImporting] = useState(false)
  const [notice, setNotice] = useState<string | null>(null)

  const [importSkips, setImportSkips] = useState<ImportSkipBlock[]>([])
  const [dialog, setDialog] = useState<DialogState | null>(null)
  const [groupBy, setGroupBy] = useState<HostGroupBy>('none')
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({})
  const [testingGroup, setTestingGroup] = useState<string | null>(null)
  const seqRef = useRef(0)
  // A late load settlement must not set state after unmount; the sequence check only orders overlapping loads.
  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])

  const load = useCallback(async (query?: string): Promise<void> => {
    const seq = ++seqRef.current
    try {
      const list = await api.listHosts(query)
      if (!mountedRef.current || seq !== seqRef.current) return
      setHosts(list)
      setError(null)
    } catch (cause) {
      if (!mountedRef.current || seq !== seqRef.current) return
      setError(errorMessage(cause))
    }
  }, [api])


  const loadedApiRef = useRef<SshApi | null>(null)
  useEffect(() => {
    const query = search.trim()
    const normalized = query === '' ? undefined : query
    if (loadedApiRef.current !== api) {
      loadedApiRef.current = api
      void load(normalized)
      return
    }
    const timer = setTimeout(() => {
      void load(normalized)
    }, 300)
    return () => { clearTimeout(timer) }
  }, [api, search, load])

  const reloadCurrent = (): void => {
    const query = search.trim()
    void load(query === '' ? undefined : query)
  }

  // Guard every async state path: a promise may settle after the tab unmounts.
  const runTest = async (alias: string): Promise<void> => {
    if (!mountedRef.current) return
    setTestingAliases(prev => {
      const next = new Set(prev)
      next.add(alias)
      return next
    })
    try {
      const result = await api.testHost(alias)
      if (!mountedRef.current) return
      setTestResults(prev => ({ ...prev, [alias]: result }))
    } catch (cause) {
      if (!mountedRef.current) return
      setTestResults(prev => ({ ...prev, [alias]: { ok: false, error: errorMessage(cause) } }))
    } finally {
      if (mountedRef.current) {
        setTestingAliases(prev => {
          if (!prev.has(alias)) return prev
          const next = new Set(prev)
          next.delete(alias)
          return next
        })
      }
    }
  }

  const deleteHost = async (alias: string): Promise<void> => {
    if (!window.confirm(tt('hosts.deleteConfirm', { alias }))) return
    try {
      await api.deleteHost(alias)
      if (!mountedRef.current) return
      reloadCurrent()
    } catch (cause) {
      if (!mountedRef.current) return
      setError(errorMessage(cause))
    }
  }


  const testGroup = async (group: HostGroup): Promise<void> => {
    if (!mountedRef.current) return
    setTestingGroup(group.key)
    try {
      await Promise.all(group.hosts.map(host => runTest(host.alias)))
    } finally {
      if (mountedRef.current) setTestingGroup(null)
    }
  }

  const importConfig = async (): Promise<void> => {
    if (!mountedRef.current) return
    setImporting(true)
    try {
      const result = await api.importSshConfig()
      if (!mountedRef.current) return
      setNotice(tt('hosts.imported', { parsed: result.parsed, added: result.added, skipped: result.skipped }))
      setImportSkips(result.skippedBlocks)
      reloadCurrent()
    } catch (cause) {
      if (!mountedRef.current) return
      setError(errorMessage(cause))
    } finally {
      if (mountedRef.current) setImporting(false)
    }
  }

  const renderHostRow = (host: SshPanelHostSummary): ReactNode => {
    const test = testResults[host.alias]
    const testing = testingAliases.has(host.alias)
    return (
      <tr key={host.alias}>
        <td className={css.mono}>{host.alias}</td>
        <td className={css.mono}>
          {host.host}:{host.port}
          {host.proxyCommand !== undefined && (
            <span className={css.badge} data-kind="proxy" title={host.proxyCommand}>{tt('hosts.proxyBadge')}</span>
          )}
          {host.forwardAgent === true && (
            <span className={css.badge} data-kind="forward-agent" title={tt('hosts.forwardAgentHint')}>{tt('hosts.forwardAgentBadge')}</span>
          )}
        </td>
        <td>{host.user}</td>
        <td><span className={css.badge} data-kind={host.auth}>{host.auth === 'key' ? tt('form.auth.key') : host.auth === 'password' ? tt('form.auth.password') : tt('form.auth.agent')}</span></td>
        <td className={css.cellMuted}>{host.environment ?? ''}</td>
        <td className={css.cellMuted}>{host.tags.join(', ')}</td>
        <td className={css.cellMuted}>{host.description ?? ''}</td>
        <td>
          <div className={css.actions}>
            <button type="button" className={css.linkButton} disabled={testing} onClick={() => { void runTest(host.alias) }}>
              {testing ? tt('hosts.testing') : tt('hosts.test')}
            </button>
            {testing && <span className={css.spinner} aria-hidden="true" />}
            {test !== undefined && (
              <span className={css.inlineTest} data-status={test.ok ? 'ok' : 'fail'}>
                {test.ok ? tt('hosts.testOk', { latency: test.latencyMs ?? 0 }) : tt('hosts.testFail', { error: test.error ?? '' })}
              </span>
            )}
            <button type="button" className={css.linkButton} onClick={() => { setDialog({ mode: 'edit', host }) }}>{tt('hosts.edit')}</button>
            <button type="button" className={css.linkButton} data-danger onClick={() => { void deleteHost(host.alias) }}>{tt('hosts.delete')}</button>
            <button type="button" className={css.ghostButton} onClick={() => { onConnect(host.alias) }}>{tt('hosts.connected')}</button>
          </div>
        </td>
      </tr>
    )
  }

  const renderHostTable = (rows: SshPanelHostSummary[]): ReactNode => (
    <table className={css.table}>
      <thead>
        <tr>
          <th>{tt('hosts.col.alias')}</th>
          <th>{tt('hosts.col.host')}</th>
          <th>{tt('hosts.col.user')}</th>
          <th>{tt('hosts.col.auth')}</th>
          <th>{tt('hosts.col.environment')}</th>
          <th>{tt('hosts.col.tags')}</th>
          <th>{tt('hosts.col.description')}</th>
          <th>{tt('hosts.col.actions')}</th>
        </tr>
      </thead>
      <tbody>
        {rows.map(renderHostRow)}
      </tbody>
    </table>
  )

  const groups = hosts === null ? [] : groupHosts(hosts, groupBy)

  return (
    <div className={css.fillBody}>
      <div className={css.toolbar}>
        <input className={css.search} type="search" placeholder={tt('hosts.search')} value={search} onChange={event => { setSearch(event.target.value) }} />
        <select
          className={css.groupBySelect}
          aria-label={tt('hosts.groupBy.label')}
          value={groupBy}
          onChange={event => { setGroupBy(event.target.value as HostGroupBy) }}
        >
          <option value="none">{tt('hosts.groupBy.none')}</option>
          <option value="environment">{tt('hosts.groupBy.environment')}</option>
          <option value="tags">{tt('hosts.groupBy.tags')}</option>
        </select>
        <div className={css.toolbarSpacer} />
        <button type="button" className={css.primaryButton} onClick={() => { setDialog({ mode: 'create' }) }}>{tt('hosts.add')}</button>
        <button type="button" className={css.ghostButton} disabled={importing} onClick={() => { void importConfig() }}>{importing ? tt('common.loading') : tt('hosts.import')}</button>
      </div>
      {notice !== null && <div className={css.banner} data-kind="ok">{notice}</div>}
      {notice !== null && importSkips.length > 0 && (
        <ul className={css.importSkips}>
          {importSkips.slice(0, IMPORT_SKIP_LIMIT).map(block => (
            <li key={block.name} className={css.importSkipRow}>
              <span className={css.mono}>{block.name}</span>
              <span className={css.cellMuted}>{tt(IMPORT_REASON_KEY[block.reason])}</span>
            </li>
          ))}
          {importSkips.length > IMPORT_SKIP_LIMIT && (
            <li className={css.importSkipRow}>
              <span className={css.cellMuted}>{tt('import.more', { count: importSkips.length - IMPORT_SKIP_LIMIT })}</span>
            </li>
          )}
        </ul>
      )}
      {error !== null && <div className={css.banner} data-kind="error">{tt('common.error', { error })}</div>}
      {hosts === null && error === null && <div className={css.loading}>{tt('common.loading')}</div>}
      {hosts !== null && hosts.length === 0 && <div className={css.empty}>{tt('hosts.empty')}</div>}
      {hosts !== null && hosts.length > 0 && groupBy === 'none' && (
        <div className={css.tableWrap}>
          {renderHostTable(hosts)}
        </div>
      )}
      {hosts !== null && hosts.length > 0 && groupBy !== 'none' && (
        <div className={css.tableWrap}>
          {groups.map(group => {
            const isCollapsed = collapsed[group.key] === true
            const label = group.key === ''
              ? (groupBy === 'tags' ? tt('hosts.group.noTags') : tt('hosts.group.ungrouped'))
              : group.key
            return (
              <section key={group.key} className={css.groupSection}>
                <div className={css.groupHeader}>
                  <button
                    type="button"
                    className={css.groupToggle}
                    aria-expanded={!isCollapsed}
                    onClick={() => { setCollapsed(prev => ({ ...prev, [group.key]: !isCollapsed })) }}
                  >
                    <span className={css.groupChevron} data-collapsed={isCollapsed || undefined} aria-hidden="true" />
                    <span className={css.groupName}>{label}</span>
                    <span className={css.groupCount}>{tt('hosts.group.count', { count: group.hosts.length })}</span>
                  </button>
                  <button
                    type="button"
                    className={css.linkButton}
                    disabled={testingGroup === group.key}
                    onClick={() => { void testGroup(group) }}
                  >
                    {testingGroup === group.key ? tt('hosts.testing') : tt('hosts.group.testAll')}
                  </button>
                </div>
                {!isCollapsed && renderHostTable(group.hosts)}
              </section>
            )
          })}
        </div>
      )}
      {dialog !== null && (
        <HostFormDialog
          api={api}
          editing={dialog.mode === 'edit' ? dialog.host : null}
          onClose={() => { setDialog(null) }}
          onSaved={() => { setDialog(null); reloadCurrent() }}
        />
      )}
    </div>
  )
}
