import { useEffect, useId, useRef, useState, type ReactNode } from 'react'
import { compareReleaseVersions, isNewerRelease, isReleaseVersion, type UsageApplyJob, type UsagePrefetchState } from '../core/update.ts'
import {
  NOTE_AREA_ORDER,
  canonicalNoteCategory,
  type UpdateNoteEntry,
  type UsageNoteTable,
  type UsageUpdateNoteCategory,
  type UsageUpdateNoteNotice,
} from '../core/update-notes.ts'
import { dictionary, t, zh } from './locales.ts'
import styles from './usage.module.css'

export const USAGE_UPDATE_PREFETCH_POLL_MS = 3_000
export const USAGE_UPDATE_APPLY_POLL_MS = 1_000
export const USAGE_UPDATE_RESTART_POLL_MS = 1_500
export const USAGE_UPDATE_APPLY_TIMEOUT_MS = 8 * 60 * 1_000
export const USAGE_UPDATE_RELOADED_JOB_KEY = 'dsh-usage.update.reloadedJob'
export const USAGE_UPDATE_POLL_NOT_FOUND_LIMIT = 15
const NOTES_FETCH_TIMEOUT_MS = 30_000
const APPLY_POST_TIMEOUT_MS = 60_000
const RESTART_CONFIRM_TIMEOUT_MS = 3 * 60_000

let fallbackReloadedJobId: string | null = null

export function markJobReloadedOnce(jobId: string): boolean {
  if (jobId === '' || typeof window === 'undefined') return false
  try {
    if (window.sessionStorage.getItem(USAGE_UPDATE_RELOADED_JOB_KEY) === jobId) return false
    window.sessionStorage.setItem(USAGE_UPDATE_RELOADED_JOB_KEY, jobId)
    return true
  } catch {
    if (fallbackReloadedJobId === jobId) return false
    fallbackReloadedJobId = jobId
    return true
  }
}

type NotesState =
  | { status: 'loading' }
  | { status: 'error'; error: string }
  | {
      status: 'ready'
      categories: UsageUpdateNoteCategory[]
      notices: UsageUpdateNoteNotice[]
      missing: string[]
      truncated: boolean
      versionCount?: number
      versionFrom?: string
    }

interface LiveUpdateInfo {
  target: string | null
  prefetch: UsagePrefetchState
  npmLatest?: string | null
  requiresDsh?: string
  hostVersion?: string
}

interface RestartPlanWire {
  mode: 'relaunch' | 'systemd' | 'shell' | 'desktop' | 'manual'
  unit?: string
}

type RestartViewState =
  | { status: 'idle' }
  | { status: 'loading' }
  | { status: 'manual-fallback' }
  | { status: 'plan'; plan: RestartPlanWire; error?: string }
  | { status: 'restarting'; plan?: RestartPlanWire; error?: string }

export interface UsageUpdateDialogProps {
  current: string
  latest: string
  target: string | null
  prefetch?: UsagePrefetchState
  npmLatest?: string | null
  requiresDsh?: string
  hostVersion?: string
  locale?: { subscribe(listener: () => void): () => void }
  hostname?: string
  protocol?: string
  onClose: () => void
  onReload?: () => void
  initialJob?: UsageApplyJob | null
  onJobChange?: (job: UsageApplyJob | null) => void
}

export function isBrowserLoopbackHost(hostname: string = typeof window !== 'undefined' ? window.location.hostname : ''): boolean {
  const normalized = hostname.toLowerCase()
  return normalized === 'localhost' || normalized === '127.0.0.1' || normalized === '[::1]' || normalized === '::1'
}

export function isDesktopAppPage(hostname: string, protocol: string): boolean {
  return protocol.toLowerCase() === 'dsh-app:' && hostname.toLowerCase() === 'app'
}

export function canApplyFromBrowser(hostname: string, protocol: string): boolean {
  return isBrowserLoopbackHost(hostname) || isDesktopAppPage(hostname, protocol)
}

function parsePrefetchState(value: unknown): UsagePrefetchState {
  return value === 'downloading' || value === 'ready' || value === 'failed' || value === 'idle' ? value : 'idle'
}

function parseTableSide(value: unknown): { headers: string[]; rows: string[][] } | undefined {
  if (value === null || typeof value !== 'object') return undefined
  const raw = value as { headers?: unknown; rows?: unknown }
  if (!Array.isArray(raw.headers) || !raw.headers.every(h => typeof h === 'string') || !Array.isArray(raw.rows)) return undefined
  const rows: string[][] = []
  for (const row of raw.rows) {
    if (!Array.isArray(row)) return undefined
    rows.push(row.map(cell => typeof cell === 'string' ? cell : String(cell ?? '')))
  }
  return { headers: raw.headers as string[], rows }
}

function parseTable(value: unknown): UsageNoteTable | undefined {
  if (value === null || typeof value !== 'object') return undefined
  const raw = value as { align?: unknown; zh?: unknown; en?: unknown }
  const zh = parseTableSide(raw.zh)
  const en = parseTableSide(raw.en)
  if (zh === undefined || en === undefined) return undefined
  const align: UsageNoteTable['align'] = []
  if (Array.isArray(raw.align)) {
    for (const a of raw.align) align.push(a === 'left' || a === 'center' || a === 'right' ? a : '')
  }
  return { align, zh, en }
}

function parseNoteEntry(value: unknown): UpdateNoteEntry | undefined {
  if (value === null || typeof value !== 'object') return undefined
  const raw = value as Record<string, unknown>
  if (typeof raw.version !== 'string' || typeof raw.zh !== 'string' || typeof raw.en !== 'string') return undefined
  const table = parseTable(raw.table)
  return {
    version: raw.version,
    zh: raw.zh,
    en: raw.en,
    ...(typeof raw.area === 'string' && raw.area !== '' ? { area: raw.area } : {}),
    ...(table !== undefined ? { table } : {}),
    ...(raw.tableAlone === true ? { tableAlone: true } : {}),
  }
}

function parseNotesPayload(value: unknown): Extract<NotesState, { status: 'ready' }> | undefined {
  if (value === null || typeof value !== 'object') return undefined
  const body = value as Record<string, unknown>
  if (body.ok === false) return undefined
  const categories: UsageUpdateNoteCategory[] = []
  if (Array.isArray(body.categories)) {
    for (const item of body.categories) {
      if (item === null || typeof item !== 'object') continue
      const raw = item as { key?: unknown; zhTitle?: unknown; enTitle?: unknown; items?: unknown }
      if (typeof raw.key !== 'string' || typeof raw.zhTitle !== 'string' || typeof raw.enTitle !== 'string' || !Array.isArray(raw.items)) continue
      const items = raw.items.map(parseNoteEntry).filter((entry): entry is UpdateNoteEntry => entry !== undefined)
      if (items.length > 0) categories.push({ key: raw.key, zhTitle: raw.zhTitle, enTitle: raw.enTitle, items })
    }
  } else if (body.groups !== null && typeof body.groups === 'object') {
    const rawGroups = body.groups as Record<string, unknown>
    const fallbackDefs = [
      ['feat', 'New features'],
      ['improve', 'Improvements'],
      ['fix', 'Bug fixes'],
      ['other', 'Other changes'],
    ] as const
    for (const [key, alias] of fallbackDefs) {
      const list = rawGroups[key]
      if (!Array.isArray(list)) continue
      const items = list.map(parseNoteEntry).filter((entry): entry is UpdateNoteEntry => entry !== undefined)
      if (items.length > 0) categories.push({ key, zhTitle: canonicalNoteCategory(alias, 'zh').title, enTitle: canonicalNoteCategory(alias, 'en').title, items })
    }
  } else {
    return undefined
  }
  const notices: UsageUpdateNoteNotice[] = []
  if (Array.isArray(body.notices)) {
    for (const item of body.notices) {
      if (item === null || typeof item !== 'object') continue
      const notice = item as { version?: unknown; text?: unknown }
      if (typeof notice.version === 'string' && typeof notice.text === 'string' && notice.text !== '') {
        notices.push({ version: notice.version, text: notice.text })
      }
    }
  }
  const missing = Array.isArray(body.missing) ? body.missing.filter((v): v is string => typeof v === 'string') : []
  return {
    status: 'ready',
    categories,
    notices,
    missing,
    truncated: body.truncated === true,
    ...(typeof body.versionCount === 'number' && Number.isFinite(body.versionCount) ? { versionCount: body.versionCount } : {}),
    ...(typeof body.versionFrom === 'string' ? { versionFrom: body.versionFrom } : {}),
  }
}

function NoteTableView(props: { table: UsageNoteTable; isZh: boolean }): ReactNode {
  const { table, isZh } = props
  const side = isZh ? table.zh : table.en
  const fallback = isZh ? table.en : table.zh
  const headers = side.headers.length > 0 ? side.headers : fallback.headers
  const rows = side.rows.length > 0 ? side.rows : fallback.rows
  const alignOf = (index: number): { textAlign: 'left' | 'center' | 'right' } | undefined => {
    const value = table.align[index]
    return value === 'left' || value === 'center' || value === 'right' ? { textAlign: value } : undefined
  }
  return (
    <div className={styles.updateTableWrap}>
      <table className={styles.updateTable}>
        <thead>
          <tr>{headers.map((header, index) => <th key={index} style={alignOf(index)}>{header}</th>)}</tr>
        </thead>
        <tbody>
          {rows.map((row, rowIndex) => (
            <tr key={rowIndex}>{headers.map((_, colIndex) => <td key={colIndex} style={alignOf(colIndex)}>{row[colIndex] ?? ''}</td>)}</tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

function parseRestartPlan(value: unknown): RestartPlanWire | undefined {
  if (value === null || typeof value !== 'object') return undefined
  const restart = (value as { restart?: unknown }).restart
  if (restart === null || typeof restart !== 'object') return undefined
  const mode = (restart as { mode?: unknown }).mode
  if (mode !== 'relaunch' && mode !== 'systemd' && mode !== 'shell' && mode !== 'desktop' && mode !== 'manual') return undefined
  const unit = (restart as { unit?: unknown }).unit
  return typeof unit === 'string' ? { mode, unit } : { mode }
}

function areaLabelKey(key: string): string {
  return 'usage.update.area.' + key
}

function categoryBlocks(cat: UsageUpdateNoteCategory): Array<{ area?: string; items: UpdateNoteEntry[] }> {
  const grouped = cat.items.some(item => item.area !== undefined)
  if (!grouped) return [{ items: cat.items }]
  const blocks: Array<{ area?: string; items: UpdateNoteEntry[] }> = []
  for (const area of NOTE_AREA_ORDER) {
    const items = cat.items.filter(item => (item.area ?? 'other') === area)
    if (items.length > 0) blocks.push({ area, items })
  }
  return blocks
}

interface OutlineItem {
  id: string
  kind: 'cat' | 'area'
  catKey: string
  area?: string
  label: string
  count?: number
}

function prefersReducedMotion(): boolean {
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches
}


export function UsageUpdateDialog(props: UsageUpdateDialogProps): ReactNode {
  const { current, latest, locale, onClose } = props
  const titleId = useId()
  const dialogRef = useRef<HTMLDivElement | null>(null)
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose
  const onReloadRef = useRef(props.onReload)
  onReloadRef.current = props.onReload
  const onJobChangeRef = useRef(props.onJobChange)
  onJobChangeRef.current = props.onJobChange
  const reloadOnceRef = useRef(false)
  const applyLockRef = useRef(false)
  const restartLockRef = useRef(false)
  const doneHandledRef = useRef<string | null>(null)
  const planRequestedForRef = useRef<string | null>(null)

  const [, setLocaleTick] = useState(0)
  const [notes, setNotes] = useState<NotesState>({ status: 'loading' })
  const [notesRetry, setNotesRetry] = useState(0)
  const [live, setLive] = useState<LiveUpdateInfo>({
    target: props.target,
    prefetch: props.prefetch ?? 'idle',
    ...(props.npmLatest !== undefined ? { npmLatest: props.npmLatest } : {}),
    ...(props.requiresDsh !== undefined ? { requiresDsh: props.requiresDsh } : {}),
    ...(props.hostVersion !== undefined ? { hostVersion: props.hostVersion } : {}),
  })
  const [job, setJob] = useState<UsageApplyJob | null>(props.initialJob ?? null)
  const [restartView, setRestartView] = useState<RestartViewState>({ status: 'idle' })
  const [activeOutlineId, setActiveOutlineId] = useState<string | null>(null)
  const notesPaneRef = useRef<HTMLDivElement | null>(null)
  const anchorMapRef = useRef(new Map<string, HTMLElement>())
  const aimOutlineIdRef = useRef<string | null>(null)

  useEffect(() => {
    onJobChangeRef.current?.(job)
  }, [job])

  useEffect(() => locale?.subscribe(() => setLocaleTick(tick => tick + 1)), [locale])

  useEffect(() => {
    dialogRef.current?.focus()
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') onCloseRef.current()
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [])

  useEffect(() => {
    let active = true
    const controller = new AbortController()
    const timeout = window.setTimeout(() => controller.abort(), NOTES_FETCH_TIMEOUT_MS)
    setNotes({ status: 'loading' })
    void (async () => {
      try {
        const response = await fetch('api/dsh-usage/update/notes', { cache: 'no-store', signal: controller.signal })
        const body: unknown = await response.json().catch(() => undefined)
        if (!active) return
        if (!response.ok) {
          const message = body !== null && typeof body === 'object' && typeof (body as { error?: unknown }).error === 'string'
            ? (body as { error: string }).error
            : `HTTP ${String(response.status)}`
          setNotes({ status: 'error', error: message })
          return
        }
        const parsed = parseNotesPayload(body)
        if (parsed === undefined) {
          setNotes({ status: 'error', error: 'invalid release notes payload' })
          return
        }
        setNotes(parsed)
      } catch (error) {
        if (active) setNotes({ status: 'error', error: error instanceof Error ? error.message : String(error) })
      } finally {
        window.clearTimeout(timeout)
      }
    })()
    return () => {
      active = false
      window.clearTimeout(timeout)
      controller.abort()
    }
  }, [notesRetry])

  useEffect(() => {
    let disposed = false
    let inFlight = false
    const timer = window.setInterval(() => {
      if (inFlight) return
      inFlight = true
      void (async () => {
        try {
          const response = await fetch('api/dsh-usage/update', { cache: 'no-store' })
          if (!response.ok) return
          const body = await response.json() as Record<string, unknown>
          if (disposed || body === null || typeof body !== 'object') return
          setLive(prev => ({
            target: typeof body.target === 'string' ? body.target : body.target === null ? null : prev.target,
            prefetch: typeof body.prefetch === 'string' ? parsePrefetchState(body.prefetch) : prev.prefetch,
            ...(typeof body.npmLatest === 'string' || body.npmLatest === null ? { npmLatest: body.npmLatest } : {}),
            ...(typeof body.requiresDsh === 'string' ? { requiresDsh: body.requiresDsh } : {}),
            ...(typeof body.hostVersion === 'string' ? { hostVersion: body.hostVersion } : {}),
          }))
        } catch {
        } finally {
          inFlight = false
        }
      })()
    }, USAGE_UPDATE_PREFETCH_POLL_MS)
    return () => {
      disposed = true
      window.clearInterval(timer)
    }
  }, [])

  useEffect(() => {
    let active = true
    void (async () => {
      try {
        const response = await fetch('api/dsh-usage/update/apply', { cache: 'no-store' })
        if (!response.ok) return
        const body = await response.json() as { job?: UsageApplyJob | null }
        if (!active || body === null || body.job === undefined || body.job === null) return
        const candidate = body.job
        if (candidate.id === '') return
        const resumable = candidate.phase === 'running'
          || (candidate.phase === 'done' && candidate.restartRequired === true)
        if (!resumable) return
        setJob(prev => prev !== null ? prev : candidate)
      } catch {
      }
    })()
    return () => {
      active = false
    }
  }, [latest])

  const runningJobId = job !== null && job.phase === 'running' && job.id !== '' ? job.id : null
  useEffect(() => {
    if (runningJobId === null) return
    let stopped = false
    let inFlight = false
    const timer = window.setInterval(() => {
      if (stopped || inFlight) return
      inFlight = true
      void (async () => {
        try {
          const response = await fetch(`api/dsh-usage/update/apply?id=${encodeURIComponent(runningJobId)}`, { cache: 'no-store' })
          if (!response.ok) return
          const body = await response.json() as { job?: UsageApplyJob | null }
          if (stopped || body === null || body.job === undefined || body.job === null) return
          if (body.job.id !== runningJobId) return
          setJob(prev => prev !== null && prev.phase === 'done' ? prev : body.job!)
        } catch {
        } finally {
          inFlight = false
        }
      })()
    }, USAGE_UPDATE_APPLY_POLL_MS)
    return () => {
      stopped = true
      window.clearInterval(timer)
    }
  }, [runningJobId])

  const isRestartDone = job !== null && job.phase === 'done' && job.restartRequired === true

  useEffect(() => {
    if (job === null || job.phase !== 'done') return
    if (doneHandledRef.current === job.id) return
    doneHandledRef.current = job.id
    if (job.restartRequired !== true && markJobReloadedOnce(job.id)) {
      reloadOnceRef.current = true
      if (onReloadRef.current !== undefined) onReloadRef.current()
      else window.location.reload()
    }
  }, [job])

  useEffect(() => {
    if (!isRestartDone || job === null) return
    if (planRequestedForRef.current === job.id) return
    planRequestedForRef.current = job.id
    let active = true
    setRestartView({ status: 'loading' })
    void (async () => {
      try {
        const response = await fetch('api/plugin-manager/restart', { cache: 'no-store' })
        if (!active) return
        if (response.status === 200) {
          const body: unknown = await response.json().catch(() => undefined)
          const plan = parseRestartPlan(body)
          if (plan !== undefined) {
            setRestartView({ status: 'plan', plan })
            return
          }
        }
        setRestartView({ status: 'manual-fallback' })
      } catch {
        if (active) setRestartView({ status: 'manual-fallback' })
      }
    })()
    return () => {
      active = false
    }
  }, [isRestartDone, job])

  const isRestarting = restartView.status === 'restarting'
  const activeTargetVersion = job?.targetVersion
  useEffect(() => {
    if (!isRestarting) return
    let stopped = false
    let inFlight = false
    const deadline = Date.now() + RESTART_CONFIRM_TIMEOUT_MS
    const timer = window.setInterval(() => {
      if (stopped || inFlight) return
      if (Date.now() >= deadline) {
        stopped = true
        window.clearInterval(timer)
        restartLockRef.current = false
        setRestartView(prev => prev.status === 'restarting'
          ? { status: 'plan', plan: prev.plan ?? { mode: 'manual' }, error: t('usage.update.restartError', { error: t('usage.update.applyTimeout') }) }
          : prev)
        return
      }
      inFlight = true
      void (async () => {
        try {
          const response = await fetch('api/dsh-usage/update', { cache: 'no-store' })
          if (stopped || !response.ok) return
          const body: unknown = await response.json().catch(() => undefined)
          if (stopped) return
          const runningCurrent = body !== null && typeof body === 'object' && typeof (body as { current?: unknown }).current === 'string' ? (body as { current: string }).current : undefined
          if (activeTargetVersion !== undefined && runningCurrent === activeTargetVersion) {
            stopped = true
            window.clearInterval(timer)
            if (!reloadOnceRef.current) {
              reloadOnceRef.current = true
              if (onReloadRef.current !== undefined) onReloadRef.current()
              else window.location.reload()
            }
          }
        } catch {
        } finally {
          inFlight = false
        }
      })()
    }, USAGE_UPDATE_RESTART_POLL_MS)
    return () => {
      stopped = true
      window.clearInterval(timer)
    }
  }, [isRestarting, activeTargetVersion])

  const startApply = async (): Promise<void> => {
    if (applyLockRef.current || (job !== null && job.phase === 'running')) return
    applyLockRef.current = true
    doneHandledRef.current = null
    const applyTarget = live.target ?? props.target ?? ''
    const applyVersion = job?.targetVersion ?? latest
    setJob({ id: '', phase: 'running', target: applyTarget, targetVersion: applyVersion })
    try {
      const response = await fetch('api/dsh-usage/update/apply', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
        cache: 'no-store',
        signal: AbortSignal.timeout(APPLY_POST_TIMEOUT_MS),
      })
      const body = await response.json().catch(() => ({})) as { job?: UsageApplyJob; error?: string }
      if (response.ok && body.job !== undefined && typeof body.job.id === 'string') {
        setJob(body.job)
      } else {
        setJob({ id: '', phase: 'error', target: applyTarget, targetVersion: applyVersion, error: body.error ?? `HTTP ${String(response.status)}` })
      }
    } catch (error) {
      setJob({ id: '', phase: 'error', target: applyTarget, targetVersion: applyVersion, error: error instanceof Error ? error.message : String(error) })
    } finally {
      applyLockRef.current = false
    }
  }

  const confirmRestart = async (): Promise<void> => {
    if (restartLockRef.current || restartView.status !== 'plan' || restartView.plan.mode === 'manual') return
    restartLockRef.current = true
    const plan = restartView.plan
    setRestartView({ status: 'loading' })
    try {
      const response = await fetch('api/plugin-manager/restart', { method: 'POST', cache: 'no-store' })
      const body: unknown = await response.json().catch(() => undefined)
      if (!response.ok) {
        const detail = body !== null && typeof body === 'object' && typeof (body as { error?: unknown }).error === 'string'
          ? (body as { error: string }).error
          : `HTTP ${String(response.status)}`
        restartLockRef.current = false
        setRestartView({ status: 'plan', plan, error: t('usage.update.restartError', { error: detail }) })
        return
      }
      const returnedPlan = parseRestartPlan(body)
      if ((returnedPlan?.mode ?? plan.mode) === 'manual') {
        restartLockRef.current = false
        setRestartView({ status: 'plan', plan: { mode: 'manual' } })
        return
      }
      setRestartView({ status: 'restarting', plan: returnedPlan ?? plan })
    } catch (error) {
      restartLockRef.current = false
      setRestartView({ status: 'plan', plan, error: t('usage.update.restartError', { error: error instanceof Error ? error.message : String(error) }) })
    }
  }

  const isZh = dictionary() === zh
  const npmMismatch = typeof live.npmLatest === 'string' && isReleaseVersion(live.npmLatest) && isNewerRelease(latest, live.npmLatest)
  const prefetchText = live.prefetch === 'downloading'
    ? t('usage.update.prefetch.downloading')
    : live.prefetch === 'ready'
      ? t('usage.update.prefetch.ready')
      : live.prefetch === 'failed'
        ? t('usage.update.prefetch.failed')
        : null
  const pageHostname = props.hostname ?? (typeof window !== 'undefined' ? window.location.hostname : '')
  const pageProtocol = props.protocol ?? (typeof window !== 'undefined' ? window.location.protocol : '')
  const desktopPage = isDesktopAppPage(pageHostname, pageProtocol)
  const canApply = live.target !== null && canApplyFromBrowser(pageHostname, pageProtocol)

  const renderRestartBody = (): ReactNode => {
    if (restartView.status === 'loading' || restartView.status === 'idle') {
      return <p className={styles.updateMeta} data-update-state="restart-loading">{t('usage.update.restartPlanLoading')}</p>
    }
    if (restartView.status === 'manual-fallback') {
      return <p className={styles.updateRestartText} data-update-state="restart-manual-fallback">{t(desktopPage ? 'usage.update.restartPlanDesktopManual' : 'usage.update.restartManualFallback')}</p>
    }
    if (restartView.status === 'restarting') {
      return <p className={styles.updateRestartText} data-update-state="restarting">{t('usage.update.restarting')}</p>
    }
    const { plan } = restartView
    const text = plan.mode === 'systemd'
      ? t('usage.update.restartPlanSystemd', { unit: plan.unit ?? '' })
      : plan.mode === 'relaunch'
        ? t('usage.update.restartPlanRelaunch')
          : plan.mode === 'shell'
            ? t('usage.update.restartPlanShell')
            : plan.mode === 'desktop'
              ? t('usage.update.restartPlanDesktopApp')
              : t(desktopPage ? 'usage.update.restartPlanDesktopManual' : 'usage.update.restartPlanManual')
    return (
      <>
        <p className={styles.updateRestartText} data-restart-mode={plan.mode}>{text}</p>
        {restartView.error !== undefined && <div role="alert" className={styles.updateError}>{restartView.error}</div>}
      </>
    )
  }

  const renderRestartFooter = (): ReactNode => {
    if (restartView.status === 'plan' && restartView.plan.mode !== 'manual') {
      return (
        <>
          <button type="button" className={styles.updateSecondaryButton} data-update-action="close" onClick={onClose}>
            {t('usage.update.close')}
          </button>
          <button type="button" className={styles.updatePrimaryButton} data-update-action="restart" onClick={() => { void confirmRestart() }}>
            {t('usage.update.restartConfirm')}
          </button>
        </>
      )
    }
    if (restartView.status === 'restarting') {
      return (
        <>
          <button type="button" className={styles.updateSecondaryButton} data-update-action="close" onClick={onClose}>
            {t('usage.update.close')}
          </button>
          <button type="button" className={styles.updatePrimaryButton} data-update-action="restart" disabled>
            {t('usage.update.restarting')}
          </button>
        </>
      )
    }
    return (
      <button type="button" className={styles.updatePrimaryButton} data-update-action="close" onClick={onClose}>
        {t('usage.update.close')}
      </button>
    )
  }

  const setAnchor = (id: string, el: HTMLElement | null): void => {
    if (el === null) anchorMapRef.current.delete(id)
    else anchorMapRef.current.set(id, el)
  }

  const readyNotes = notes.status === 'ready' ? notes : null
  const outlineItems: OutlineItem[] = []
  if (readyNotes !== null) {
    for (const cat of readyNotes.categories) {
      outlineItems.push({
        id: 'cat:' + cat.key,
        kind: 'cat',
        catKey: cat.key,
        label: isZh ? cat.zhTitle : cat.enTitle,
        count: cat.items.length,
      })
      const blocks = categoryBlocks(cat)
      if (blocks.length > 1 || blocks[0]?.area !== undefined) {
        for (const block of blocks) {
          if (block.area === undefined) continue
          outlineItems.push({
            id: 'area:' + cat.key + ':' + block.area,
            kind: 'area',
            catKey: cat.key,
            area: block.area,
            label: t(areaLabelKey(block.area)),
          })
        }
      }
    }
  }
  const currentOutlineId = activeOutlineId !== null && outlineItems.some(item => item.id === activeOutlineId)
    ? activeOutlineId
    : outlineItems[0]?.id ?? null
  const currentOutlineItem = outlineItems.find(item => item.id === currentOutlineId)

  const handleOutlineClick = (item: OutlineItem): void => {
    aimOutlineIdRef.current = item.id
    setActiveOutlineId(item.id)
    const container = notesPaneRef.current
    const target = anchorMapRef.current.get(item.id)
    if (container === null || target === undefined) return
    const top = container.scrollTop + target.getBoundingClientRect().top - container.getBoundingClientRect().top - 8
    if (typeof container.scrollTo === 'function') container.scrollTo({ top: Math.max(0, top), behavior: prefersReducedMotion() ? 'auto' : 'smooth' })
  }

  const handleNotesScroll = (): void => {
    if (aimOutlineIdRef.current !== null) return
    const container = notesPaneRef.current
    if (container === null || outlineItems.length === 0) return
    const rect = container.getBoundingClientRect()
    const line = rect.top + 32
    const atBottom = container.scrollTop > 0 && container.scrollTop + container.clientHeight >= container.scrollHeight - 2
    let nextId = outlineItems[0]!.id
    for (const item of outlineItems) {
      const el = anchorMapRef.current.get(item.id)
      if (el === undefined) continue
      const y = el.getBoundingClientRect().top
      if (y <= line || (atBottom && y < rect.bottom)) nextId = item.id
      else if (!atBottom) break
    }
    if (nextId !== currentOutlineId) setActiveOutlineId(nextId)
  }

  const renderItemList = (items: UpdateNoteEntry[]): ReactNode => (
    <ul className={styles.updateList}>
      {items.map((item, index) => {
        const text = isZh ? item.zh : item.en
        if (item.tableAlone && item.table !== undefined) {
          return (
            <li className={styles.updateTableOnlyItem} key={item.version + '-' + index}>
              <NoteTableView table={item.table} isZh={isZh} />
              {item.version !== '' && <span className={styles.updateVersionTag}>{'v' + item.version}</span>}
            </li>
          )
        }
        return (
          <li className={styles.updateItem} key={item.version + '-' + index}>
            {text !== '' && <span className={styles.updateItemText}>{text}</span>}
            {item.version !== '' && <span className={styles.updateVersionTag}>{'v' + item.version}</span>}
            {item.table !== undefined && <NoteTableView table={item.table} isZh={isZh} />}
          </li>
        )
      })}
    </ul>
  )

  const renderNotesBody = (ready: Extract<NotesState, { status: 'ready' }>): ReactNode => {
    const versions = [...new Set(ready.categories.flatMap(cat => cat.items.map(item => item.version)).filter(v => v !== ''))]
      .sort((a, b) => compareReleaseVersions(a, b) ?? (a < b ? -1 : a > b ? 1 : 0))
    const spanCount = ready.versionCount ?? versions.length
    const spanFrom = ready.versionFrom ?? versions[0] ?? current
    const spanTo = job?.targetVersion ?? latest
    const hasItems = ready.categories.some(cat => cat.items.length > 0)
    const pinCategory = currentOutlineItem !== undefined
      ? ready.categories.find(cat => cat.key === currentOutlineItem.catKey)
      : undefined
    const pinKind = pinCategory !== undefined
      ? (isZh ? pinCategory.zhTitle : pinCategory.enTitle)
      : (currentOutlineItem?.label ?? '')
    const pinArea = currentOutlineItem !== undefined && currentOutlineItem.kind === 'area' ? currentOutlineItem.label : undefined

    return (
      <>
        <div className={styles.updatePin} data-update-pin="true" aria-hidden="true">
          <span className={styles.updatePinKind}>{pinKind}</span>
          {pinArea !== undefined && <span className={styles.updatePinArea}>{pinArea}</span>}
        </div>
        {hasItems && (
          <p className={styles.updateSpanSummary} data-update-versions-span="true">
            {t('usage.update.versionsSpan', { count: spanCount, range: 'v' + spanFrom + ' – v' + spanTo })}
          </p>
        )}
        {ready.notices.length > 0 && (
          <details className={styles.updateNotices}>
            <summary className={styles.updateNoticesSummary}>{t('usage.update.noticesTitle')}</summary>
            <div className={styles.updateNoticesBody}>
              {ready.notices.map((notice, index) => (
                <div className={styles.updateNoticeItem} key={notice.version + '-' + index}>
                  <p className={styles.updateNoticeText}>{notice.text}</p>
                  <span className={styles.updateVersionTag}>{'v' + notice.version}</span>
                </div>
              ))}
            </div>
          </details>
        )}
        {!hasItems && ready.notices.length === 0 && ready.missing.length === 0 && (
          <p className={styles.updateMeta}>{t('usage.update.notesEmpty')}</p>
        )}
        {ready.categories.map(cat => {
          const blocks = categoryBlocks(cat)
          return (
            <section className={styles.updateGroup} data-update-group={cat.key} key={cat.key}>
              <h3 ref={el => setAnchor('cat:' + cat.key, el)} className={styles.updateGroupTitle}>
                <span>{isZh ? cat.zhTitle : cat.enTitle}</span>
                <span className={styles.updateGroupCount}>{cat.items.length}</span>
              </h3>
              {(blocks.length > 1 || blocks[0]?.area !== undefined)
                ? (
                  <div className={styles.updateTopicList}>
                    {blocks.map(block => block.area !== undefined && (
                      <div className={styles.updateTopicBlock} data-update-topic={block.area} key={block.area}>
                        <h4
                          ref={el => setAnchor('area:' + cat.key + ':' + block.area, el)}
                          className={styles.updateTopicTitle}
                        >
                          {t(areaLabelKey(block.area))}
                        </h4>
                        {renderItemList(block.items)}
                      </div>
                    ))}
                  </div>
                )
                : renderItemList(cat.items)}
            </section>
          )
        })}
        {ready.missing.length > 0 && (
          <p className={styles.updateMeta} data-update-missing="true">{t('usage.update.missing', { versions: ready.missing.map(v => 'v' + v).join(', ') })}</p>
        )}
        {ready.truncated && (
          <p className={styles.updateMeta} data-update-truncated="true">{t('usage.update.truncated')}</p>
        )}
      </>
    )
  }

  const renderUpdateNav = (): ReactNode => (
    <nav className={styles.updateNav} aria-label={t('usage.update.navLabel')} data-update-nav="true">
      {outlineItems.map(item => (
        <button
          type="button"
          key={item.id}
          className={item.kind === 'area' ? styles.updateNavSubButton : styles.updateNavButton}
          data-update-nav-id={item.id}
          data-update-nav-group={item.kind === 'cat' ? item.catKey : undefined}
          data-update-nav-sub={item.kind === 'area' && item.area !== undefined ? item.catKey + ':' + item.area : undefined}
          aria-current={item.id === currentOutlineId ? 'location' : undefined}
          aria-pressed={item.id === currentOutlineId}
          onClick={() => handleOutlineClick(item)}
        >
          <span className={styles.updateNavTitle}>{item.label}</span>
          {item.count !== undefined && <span className={styles.updateNavCount}>{item.count}</span>}
        </button>
      ))}
    </nav>
  )

  return (
    <div
      className={styles.updateOverlay}
      data-update-overlay="true"
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose()
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className={styles.updateDialog}
        data-update-dialog="true"
        tabIndex={-1}
      >
        <div className={styles.updateDialogHeader}>
          <div className={styles.updateHeaderText}>
            <h2 id={titleId} className={styles.updateDialogTitle}>{t('usage.update.titleTo', { version: job?.targetVersion ?? latest })}</h2>
            <p className={styles.updateDialogSubtitle}>{t('usage.update.sinceVersion', { current: `v${current}` })}</p>
          </div>
          <button type="button" className={styles.updateCloseButton} aria-label={t('usage.update.closeDialog')} onClick={onClose}>
            <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden="true">
              <path d="m4 4 8 8m0-8-8 8" />
            </svg>
          </button>
        </div>
        <div className={isRestartDone ? styles.updateDialogBody : styles.updateSplitBody}>
          {isRestartDone
            ? renderRestartBody()
            : (
              <>
                {renderUpdateNav()}
                <div
                  ref={notesPaneRef}
                  className={styles.updateNotesPane}
                  data-update-notes-pane="true"
                  onScroll={handleNotesScroll}
                  onWheel={() => { aimOutlineIdRef.current = null }}
                  onTouchStart={() => { aimOutlineIdRef.current = null }}
                >
                  {npmMismatch && (
                    <p className={styles.updateCompatHint} data-update-npm-latest={live.npmLatest ?? undefined}>
                      {live.requiresDsh !== undefined && live.hostVersion !== undefined
                        ? t('usage.update.npmLatestMismatch', { npmLatest: live.npmLatest, requiresDsh: live.requiresDsh, hostVersion: live.hostVersion, latest })
                        : t('usage.update.npmLatestMismatchShort', { npmLatest: live.npmLatest, latest })}
                    </p>
                  )}
                  {notes.status === 'loading' && <p className={styles.updateMeta} data-update-notes="loading">{t('usage.update.notesLoading')}</p>}
                  {notes.status === 'error' && (
                    <div className={styles.updateNotesErrorBlock}>
                      <div role="alert" className={styles.updateError}>{t('usage.error', { error: notes.error })}</div>
                      <button type="button" className={styles.updateSecondaryButton} data-update-action="notes-retry" onClick={() => setNotesRetry(value => value + 1)}>
                        {t('usage.retry')}
                      </button>
                    </div>
                  )}
                  {notes.status === 'ready' && renderNotesBody(notes)}
                </div>
              </>
            )}
        </div>
        <div className={styles.updateDialogFooter} data-update-footer="true">
          {!isRestartDone && (prefetchText !== null || job?.phase === 'running' || job?.phase === 'error') && (
            <div className={styles.updateFooterStatus} data-update-footer-status="true">
              {prefetchText !== null && (
                <p className={styles.updatePrefetch} data-prefetch-state={live.prefetch}>{prefetchText}</p>
              )}
              {job?.phase === 'running' && (
                <p className={styles.updateMeta} role="status">{t('usage.update.applying')}</p>
              )}
              {job?.phase === 'error' && (
                <div role="alert" className={styles.updateError} data-update-error="apply">{job.error ?? ''}</div>
              )}
            </div>
          )}
          {job?.warning !== undefined && job.warning !== '' && (
            <p className={styles.updateMeta} role="status" data-update-warning="true">{job.warning}</p>
          )}
          <div className={styles.updateFooterActions}>
          {isRestartDone
            ? renderRestartFooter()
            : !canApply
              ? (
                <>
                  <p className={styles.updateBlockedReason} data-update-blocked={live.target === null ? 'target' : 'remote'}>
                    {t(live.target === null ? 'usage.update.applyUnavailableTarget' : 'usage.update.applyLoopbackOnly')}
                  </p>
                  <button type="button" className={styles.updateSecondaryButton} data-update-action="close" onClick={onClose}>
                    {t('usage.update.later')}
                  </button>
                </>
              )
              : (
                <>
                  <button type="button" className={styles.updateSecondaryButton} data-update-action="close" onClick={onClose}>
                    {t('usage.update.later')}
                  </button>
                  {job?.phase === 'error'
                    ? (
                      <button type="button" className={styles.updatePrimaryButton} data-update-action="apply" onClick={() => { void startApply() }}>
                        {t('usage.retry')}
                      </button>
                    )
                    : job?.phase === 'running'
                      ? (
                        <button type="button" className={styles.updatePrimaryButton} data-update-action="apply" disabled>
                          {t('usage.update.applying')}
                        </button>
                      )
                      : (
                        <button type="button" className={styles.updatePrimaryButton} data-update-action="apply" onClick={() => { void startApply() }}>
                          {t('usage.update.apply')}
                        </button>
                      )}
                </>
              )}
          </div>
        </div>
      </div>
    </div>
  )
}
