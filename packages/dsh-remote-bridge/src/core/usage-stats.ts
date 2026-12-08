
import { failureText } from './gateway-errors.ts'

export const STATS_DAYS_DEFAULT = 14

export const STATS_DAYS_MAX = 60

export const STATS_CACHE_TTL_MS = 30_000

export const STATS_CACHE_LIMIT = 8

const DAY_MS = 86_400_000

export interface UsageBuckets {
  readonly input: number
  readonly output: number
  readonly cacheRead: number
  readonly cacheWrite: number
  readonly reasoning: number
}

export interface UsageDayBucket extends UsageBuckets {
  readonly day: string
}

export interface UsageObservedSpend {
  readonly cny: number
  readonly since: number
}

export interface UsageStatsView {
  readonly updatedAt: number
  readonly today: UsageBuckets
  readonly month: UsageBuckets
  readonly days: UsageDayBucket[]
  readonly observedSpend?: UsageObservedSpend
}

export interface UsageStatsUnsupported {
  readonly unsupported: 'no-usage-plugin' | 'probe-failed'
  readonly reason?: string
}

export type UsageStatsAnswer = UsageStatsView | UsageStatsUnsupported

export type UsageStatsOutcome =
  | { readonly kind: 'answer'; readonly body: unknown }
  | { readonly kind: 'missing' }
  | { readonly kind: 'failed'; readonly reason: string }

export interface UsageStatsTransport {
  overview(): Promise<UsageStatsOutcome>
  day(day: string): Promise<UsageStatsOutcome>
}

export interface UsageStatsReaderOptions {
  readonly transport: () => UsageStatsTransport | undefined
  readonly now: () => number
  readonly log: (message: string) => void
  readonly ttlMs?: number
}

interface OverviewFacts {
  readonly updatedAt: number
  readonly todayKey: string
  readonly today: UsageBuckets
  readonly rows: Map<string, UsageBuckets>
  readonly availableDays: readonly string[]
  readonly observedSpend?: UsageObservedSpend
}

export class UsageStatsReader {
  readonly #options: UsageStatsReaderOptions
  readonly #cache = new Map<number, { readonly at: number; readonly answer: UsageStatsAnswer }>()
  readonly #inFlight = new Map<number, Promise<UsageStatsAnswer>>()

  constructor(options: UsageStatsReaderOptions) {
    this.#options = options
  }

  async stats(days: number): Promise<UsageStatsAnswer> {
    const window = clampStatsDays(days)
    const cached = this.#cache.get(window)
    if (cached !== undefined && this.#options.now() - cached.at < this.#ttl()) return cached.answer
    const running = this.#inFlight.get(window)
    if (running !== undefined) return await running
    const settle = (answer: UsageStatsAnswer): UsageStatsAnswer => {
      this.#remember(window, answer)
      this.#inFlight.delete(window)
      return answer
    }
    const read = this.#read(window)
      .then(settle, (error: unknown) => settle({ unsupported: 'probe-failed', reason: failureText(error) }))
    this.#inFlight.set(window, read)
    return await read
  }

  async #read(window: number): Promise<UsageStatsAnswer> {
    const transport = this.#transport()
    if (transport === undefined) return { unsupported: 'probe-failed', reason: 'no host usage route' }
    const overview = await transport.overview()
    if (overview.kind === 'missing') return { unsupported: 'no-usage-plugin' }
    if (overview.kind === 'failed') return { unsupported: 'probe-failed', reason: overview.reason }
    const facts = overviewFactsOf(overview.body)
    if (facts === undefined) return { unsupported: 'probe-failed', reason: 'unrecognized overview shape' }
    const filled = await this.#fill(transport, facts, window)
    if (typeof filled === 'string') return { unsupported: 'probe-failed', reason: filled }
    return {
      updatedAt: facts.updatedAt,
      today: facts.today,
      month: monthBucketsOf(filled, facts.todayKey),
      days: windowDaysOf(filled, facts.todayKey, window),
      ...(facts.observedSpend === undefined ? {} : { observedSpend: facts.observedSpend }),
    }
  }

  async #fill(transport: UsageStatsTransport, facts: OverviewFacts, window: number): Promise<Map<string, UsageBuckets> | string> {
    const rows = new Map(facts.rows)
    const oldest = shiftDay(facts.todayKey, -(window - 1))
    const month = facts.todayKey.slice(0, 7)
    const wanted = facts.availableDays.filter(day => !rows.has(day)
      && ((day >= oldest && day <= facts.todayKey) || day.startsWith(month)))
    if (wanted.length === 0) return rows
    const answers = await Promise.all(wanted.map(async day => ({ day, outcome: await transport.day(day) })))
    for (const { day, outcome } of answers) {
      if (outcome.kind === 'failed') return outcome.reason
      if (outcome.kind === 'missing') return `the day route is missing ${day}`
      const buckets = dayBucketsOf(outcome.body)
      if (buckets === undefined) return `unrecognized day shape for ${day}`
      rows.set(day, buckets)
    }
    return rows
  }


  #transport(): UsageStatsTransport | undefined {
    try {
      return this.#options.transport()
    } catch (error) {
      this.#options.log(`the host usage routes could not be resolved: ${failureText(error)}`)
      return undefined
    }
  }


  #remember(window: number, answer: UsageStatsAnswer): void {
    this.#cache.delete(window)
    this.#cache.set(window, { at: this.#options.now(), answer })
    while (this.#cache.size > STATS_CACHE_LIMIT) {
      const oldest = this.#cache.keys().next()
      if (oldest.done === true) return
      this.#cache.delete(oldest.value)
    }
  }


  #ttl(): number {
    return this.#options.ttlMs ?? STATS_CACHE_TTL_MS
  }
}






export function clampStatsDays(days: number): number {
  if (!Number.isFinite(days)) return STATS_DAYS_DEFAULT
  return Math.min(STATS_DAYS_MAX, Math.max(1, Math.floor(days)))
}


function emptyBuckets(): UsageBuckets {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 }
}


function addBuckets(left: UsageBuckets, right: UsageBuckets): UsageBuckets {
  return {
    input: left.input + right.input,
    output: left.output + right.output,
    cacheRead: left.cacheRead + right.cacheRead,
    cacheWrite: left.cacheWrite + right.cacheWrite,
    reasoning: left.reasoning + right.reasoning,
  }
}









function bucketsOfTotals(value: unknown): UsageBuckets | undefined {
  if (!isRecord(value)) return undefined
  const input = countOf(value.inputTokens)
  const output = countOf(value.outputTokens)
  const cacheRead = countOf(value.cacheReadTokens)
  const cacheWrite = countOf(value.cacheWriteTokens)
  const reasoning = countOf(value.reasoningTokens)
  if (input === undefined || output === undefined || cacheRead === undefined || cacheWrite === undefined || reasoning === undefined) return undefined
  return { input, output, cacheRead, cacheWrite, reasoning }
}


function dayBucketsOf(body: unknown): UsageBuckets | undefined {
  if (!isRecord(body)) return undefined
  return bucketsOfTotals(isRecord(body.day) ? body.day.totals : undefined)
}


function countOf(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined
}


function overviewFactsOf(body: unknown): OverviewFacts | undefined {
  if (!isRecord(body)) return undefined
  const updatedAt = countOf(body.updatedAt)
  const usage = isRecord(body.usage) ? body.usage : undefined
  if (updatedAt === undefined || usage === undefined) return undefined
  const today = isRecord(usage.today) ? usage.today : undefined
  const todayKey = typeof today?.date === 'string' ? today.date : undefined
  const todayBuckets = bucketsOfTotals(today?.totals)
  if (todayKey === undefined || !isDayKey(todayKey) || todayBuckets === undefined) return undefined
  const rows = new Map<string, UsageBuckets>()
  const listed = usage.days
  if (!Array.isArray(listed)) return undefined
  for (const row of listed) {
    if (!isRecord(row) || typeof row.date !== 'string' || !isDayKey(row.date)) return undefined
    const buckets = bucketsOfTotals(row.totals)
    if (buckets === undefined) return undefined
    rows.set(row.date, buckets)
  }
  const availableDays: string[] = []
  if (Array.isArray(usage.availableDays)) {
    for (const day of usage.availableDays) if (typeof day === 'string' && isDayKey(day)) availableDays.push(day)
  }
  const spend = isRecord(usage.observedSpend) ? usage.observedSpend : undefined
  const cny = countOf(spend?.cny)
  const since = countOf(spend?.since)
  const observedSpend = cny === undefined || since === undefined ? undefined : { cny, since }
  return {
    updatedAt,
    todayKey,
    today: todayBuckets,
    rows,
    availableDays,
    ...(observedSpend === undefined ? {} : { observedSpend }),
  }
}


function windowDaysOf(rows: Map<string, UsageBuckets>, todayKey: string, window: number): UsageDayBucket[] {
  const oldest = shiftDay(todayKey, -(window - 1))
  const days: UsageDayBucket[] = []
  for (let index = 0; index < window; index += 1) {
    const day = shiftDay(oldest, index)
    days.push({ day, ...(rows.get(day) ?? emptyBuckets()) })
  }
  return days
}


function monthBucketsOf(rows: Map<string, UsageBuckets>, todayKey: string): UsageBuckets {
  const month = todayKey.slice(0, 7)
  let total = emptyBuckets()
  for (const [day, buckets] of rows) if (day.startsWith(month)) total = addBuckets(total, buckets)
  return total
}









export function shiftDay(day: string, delta: number): string {
  const number = dayNumberOf(day)
  if (number === undefined) return day
  const shifted = new Date(number + delta * DAY_MS)
  const year = shifted.getUTCFullYear()
  const month = `${shifted.getUTCMonth() + 1}`.padStart(2, '0')
  const date = `${shifted.getUTCDate()}`.padStart(2, '0')
  return `${year}-${month}-${date}`
}






export function isDayKey(value: string): boolean {
  return dayNumberOf(value) !== undefined
}


function dayNumberOf(value: string): number | undefined {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return undefined
  const year = Number(value.slice(0, 4))
  const month = Number(value.slice(5, 7))
  const date = Number(value.slice(8, 10))
  const ms = Date.UTC(year, month - 1, date)
  const parsed = new Date(ms)
  if (parsed.getUTCFullYear() !== year || parsed.getUTCMonth() !== month - 1 || parsed.getUTCDate() !== date) return undefined
  return ms
}


function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
