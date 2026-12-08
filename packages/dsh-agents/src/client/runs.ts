import { t } from './locales.ts'
import type { RunRecord } from '../protocol.ts'

/** Tone only reinforces the glyph and text label. */
export type StatusTone = 'pending' | 'active' | 'success' | 'error'

export const RUN_HISTORY_LIMIT = 20

export function latestRunFor(runs: readonly RunRecord[], teamId: string, memberId: string): RunRecord | undefined {
  let latest: RunRecord | undefined
  for (const run of runs) {
    if (run.teamId !== teamId || run.memberId !== memberId) continue
    if (latest === undefined || run.createdAt >= latest.createdAt) latest = run
  }
  return latest
}

/** Records without kind predate squad runs and are member runs. */
export function runKindOf(run: RunRecord): 'squad' | 'member' {
  return run.kind === 'squad' ? 'squad' : 'member'
}

export function squadRunsOf(runs: readonly RunRecord[], teamId: string, limit = RUN_HISTORY_LIMIT): RunRecord[] {
  return runs
    .filter(run => run.teamId === teamId)
    .sort((left, right) => right.createdAt - left.createdAt)
    .slice(0, limit)
}

export function newestSquadRun(runs: readonly RunRecord[], teamId: string): RunRecord | undefined {
  let newest: RunRecord | undefined
  for (const run of runs) {
    if (run.teamId !== teamId || runKindOf(run) !== 'squad') continue
    if (newest === undefined || run.createdAt > newest.createdAt) newest = run
  }
  return newest
}

export function runStatusLabel(run: RunRecord): string {
  if (run.status === 'settled') return t('member.status.settled')
  if (run.status === 'failed') return t('member.status.failed')
  return t('member.status.running')
}

export function runStatusTone(run: RunRecord): StatusTone {
  if (run.status === 'settled') return 'success'
  if (run.status === 'failed') return 'error'
  return 'active'
}

const timeFormatters = new Map<string, Intl.DateTimeFormat>()

function timeFormatterFor(lang: string): Intl.DateTimeFormat {
  let cached = timeFormatters.get(lang)
  if (cached === undefined) {
    cached = new Intl.DateTimeFormat(lang === '' ? undefined : lang, { dateStyle: 'short', timeStyle: 'short' })
    if (timeFormatters.size >= 16) timeFormatters.clear()
    timeFormatters.set(lang, cached)
  }
  return cached
}

export function runTimeIso(run: RunRecord): string {
  if (!Number.isFinite(run.createdAt)) return ''
  const date = new Date(run.createdAt)
  return Number.isNaN(date.getTime()) ? '' : date.toISOString()
}

export function runTimeLabel(run: RunRecord): string {
  if (!Number.isFinite(run.createdAt)) return ''
  const lang = typeof document === 'undefined' ? '' : document.documentElement.lang
  try {
    return timeFormatterFor(lang).format(run.createdAt)
  } catch {
    return runTimeIso(run)
  }
}
