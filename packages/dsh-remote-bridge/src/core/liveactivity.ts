
import type { PushSendResult } from './push.ts'
import { pushEventOfTurnEnd } from './push.ts'

export type SessionActivityPhase = 'running' | 'waitingForAnswer' | 'failed' | 'ended'

export type LiveActivityEvent = 'update' | 'end'

export const APPLE_REFERENCE_OFFSET_SECONDS = 978_307_200

export const LIVE_ACTIVITY_STALE_SECONDS = 90

export const LIVE_ACTIVITY_INTERVAL_MS = 5_000

export const LIVE_ACTIVITY_PER_MINUTE = 30

export const LIVE_ACTIVITY_OPTION_LIMIT = 2

export const LIVE_ACTIVITY_ROW_LIMIT = 3

export const LIVE_ACTIVITY_ROW_NAME_MAX = 48

export const LIVE_ACTIVITY_TRACKED = 64

export const ACTIVITY_STATUS_LINE = {
  running: 'Running',
  waitingForAnswer: 'Waiting for your answer',
  failed: 'Stopped',
  ended: 'Turn finished',
} as const

export function statusLineOf(phase: SessionActivityPhase): string {
  return ACTIVITY_STATUS_LINE[phase]
}

const RELEVANCE_SCORE: Readonly<Record<SessionActivityPhase, number>> = {
  waitingForAnswer: 100,
  failed: 90,
  running: 60,
  ended: 10,
}

export interface ActivityRow {
  readonly name: string
  readonly status: string
  readonly phase: SessionActivityPhase
}

export interface SessionActivityState {
  readonly phase: SessionActivityPhase
  readonly statusLine: string
  readonly questionHeader?: string
  readonly optionLabels?: readonly string[]
  readonly asOf: number
  readonly runningCount: number
  readonly rows?: readonly ActivityRow[]
}

export interface LiveActivityNotification {
  readonly aps: {
    readonly timestamp: number
    readonly event: LiveActivityEvent
    readonly 'content-state': SessionActivityState
    readonly 'stale-date': number
    readonly 'relevance-score': number
    readonly 'dismissal-date'?: number
  }
}

export interface LiveActivityStateInput {
  readonly event: LiveActivityEvent
  readonly phase: SessionActivityPhase
  readonly statusLine: string
  readonly questionHeader?: string
  readonly optionLabels?: readonly string[]
  readonly runningCount: number
  readonly rows?: readonly ActivityRow[]
  readonly now: number
  readonly dismiss?: boolean
}

export function relevanceScoreOf(phase: SessionActivityPhase): number {
  return RELEVANCE_SCORE[phase]
}

function contentStateOf(input: LiveActivityStateInput): SessionActivityState {
  const labels = input.optionLabels === undefined
    ? undefined
    : input.optionLabels.filter(label => label !== '').slice(0, LIVE_ACTIVITY_OPTION_LIMIT)
  return {
    phase: input.phase,
    statusLine: input.statusLine,
    ...(input.questionHeader === undefined || input.questionHeader === '' ? {} : { questionHeader: input.questionHeader }),
    ...(labels === undefined || labels.length === 0 ? {} : { optionLabels: labels }),
    asOf: input.now / 1000 - APPLE_REFERENCE_OFFSET_SECONDS,
    runningCount: Math.max(1, Math.trunc(input.runningCount)),
    // Append new keys after the frozen fields so older clients decode the original state unchanged.
    ...(input.rows === undefined ? {} : { rows: input.rows.slice(0, LIVE_ACTIVITY_ROW_LIMIT) }),
  }
}

export function buildLiveActivityNotification(input: LiveActivityStateInput): LiveActivityNotification {
  const timestamp = Math.floor(input.now / 1000)
  return {
    aps: {
      timestamp,
      event: input.event,
      'content-state': contentStateOf(input),
      'stale-date': timestamp + LIVE_ACTIVITY_STALE_SECONDS,
      'relevance-score': relevanceScoreOf(input.phase),
      ...(input.event === 'end' && input.dismiss === true ? { 'dismissal-date': timestamp } : {}),
    },
  }
}

export interface LiveActivityAddress {
  readonly activityId: string
  readonly token: string
  readonly sessionId?: string
  readonly environment: 'sandbox' | 'production'
  readonly bundle: string
  readonly relayToken?: string
}

export interface LiveActivitySender {
  sendLiveActivity(target: LiveActivityAddress, notification: LiveActivityNotification): Promise<PushSendResult>
}

export interface ActivityRosterRow {
  readonly id: string
  readonly agentRunning?: boolean
  readonly title?: string
  readonly updatedAt?: number
}

interface Waiting {
  readonly statusLine: string
  readonly questionHeader?: string
  readonly optionLabels?: readonly string[]
}

export interface LiveActivityNotifierOptions {
  readonly targets: () => readonly LiveActivityAddress[]
  readonly sender?: LiveActivitySender
  readonly available?: () => boolean
  readonly now?: () => number
  readonly log?: (message: string) => void
  readonly retire?: (activityId: string, token: string) => Promise<boolean> | boolean | void
  readonly intervalMs?: number
  readonly perMinute?: number
}

export class LiveActivityNotifier {
  readonly #options: LiveActivityNotifierOptions
  readonly #now: () => number
  readonly #log: (message: string) => void
  #running = new Set<string>()
  #listed = new Set<string>()
  #known = new Set<string>()
  #titles = new Map<string, string>()
  #sessionUpdatedAt = new Map<string, number>()
  readonly #waiting = new Map<string, Waiting>()
  readonly #content = new Map<string, string>()
  readonly #updated = new Map<string, number>()
  #recent: number[] = []
  readonly #unaddressed = new Set<string>()

  constructor(options: LiveActivityNotifierOptions) {
    this.#options = options
    this.#now = options.now ?? (() => Date.now())
    this.#log = options.log ?? (() => undefined)
  }

  get enabled(): boolean {
    if (this.#options.sender === undefined) return false
    const available = this.#options.available
    if (available === undefined) return true
    try {
      return available()
    } catch {
      return false
    }
  }

  noteRoster(rows: readonly ActivityRosterRow[]): void {
    if (!this.enabled) return
    try {
      this.#listed = new Set()
      this.#running = new Set()
      // Replace cached titles wholesale so a renamed session cannot keep its old label.
      this.#titles = new Map()
      this.#sessionUpdatedAt = new Map()
      for (const row of rows) {
        this.#listed.add(row.id)
        this.#known.add(row.id)
        if (row.title !== undefined) this.#titles.set(row.id, row.title)
        this.#sessionUpdatedAt.set(row.id, row.updatedAt ?? 0)
        if (row.agentRunning === true) this.#running.add(row.id)
      }
      const runningCount = this.#running.size
      if (runningCount === 0) return
      for (const sessionId of this.#running) {
        if (this.#waiting.has(sessionId)) continue
        this.#emit(sessionId, {
          event: 'update',
          phase: 'running',
          statusLine: statusLineOf('running'),
          runningCount,
        })
      }
    } catch (error) {
      this.#log(`live activity could not be prepared from a roster: ${String(error)}`)
    }
  }













  noteTurnEnd(sessionId: string, reason: string): void {
    if (!this.enabled) return
    try {
      this.#waiting.delete(sessionId)
      this.#running.delete(sessionId)
      const completed = pushEventOfTurnEnd(reason) === 'turn-end'
      this.#emit(sessionId, {
        event: 'end',
        phase: completed ? 'ended' : 'failed',
        statusLine: statusLineOf(completed ? 'ended' : 'failed'),
        runningCount: this.#running.size,
        ...(this.#known.has(sessionId) && !this.#listed.has(sessionId) ? { dismiss: true } : {}),
      })
    } catch (error) {
      this.#log(`live activity end for ${sessionId} could not be prepared: ${String(error)}`)
    }
  }











  noteQuestion(sessionId: string, question: { readonly header?: string; readonly optionLabels?: readonly string[] }): void {
    if (!this.enabled) return
    try {
      const header = question.header === '' ? undefined : question.header
      const labels = question.optionLabels?.filter(label => label !== '').slice(0, LIVE_ACTIVITY_OPTION_LIMIT)


      const waiting: Waiting = {
        statusLine: statusLineOf('waitingForAnswer'),
        ...(header === undefined ? {} : { questionHeader: header }),
        ...(labels === undefined || labels.length === 0 ? {} : { optionLabels: labels }),
      }
      this.#waiting.set(sessionId, waiting)
      this.#emit(sessionId, { event: 'update', phase: 'waitingForAnswer', runningCount: this.#running.size, ...waiting })
    } catch (error) {
      this.#log(`live activity question for ${sessionId} could not be prepared: ${String(error)}`)
    }
  }









  noteApproval(sessionId: string): void {
    if (!this.enabled) return
    try {
      const waiting: Waiting = { statusLine: statusLineOf('waitingForAnswer') }
      this.#waiting.set(sessionId, waiting)
      this.#emit(sessionId, { event: 'update', phase: 'waitingForAnswer', runningCount: this.#running.size, ...waiting })
    } catch (error) {
      this.#log(`live activity approval for ${sessionId} could not be prepared: ${String(error)}`)
    }
  }











  noteSettled(sessionId: string): void {
    if (!this.enabled) return
    if (!this.#waiting.has(sessionId)) return
    try {
      this.#waiting.delete(sessionId)
      if (!this.#running.has(sessionId)) return
      this.#emit(sessionId, {
        event: 'update',
        phase: 'running',
        statusLine: statusLineOf('running'),
        runningCount: this.#running.size,
      })
    } catch (error) {
      this.#log(`live activity resume for ${sessionId} could not be prepared: ${String(error)}`)
    }
  }










  #targetsFor(sessionId: string): readonly LiveActivityAddress[] {
    const matched: LiveActivityAddress[] = []
    for (const target of this.#options.targets()) {
      if (target.sessionId === undefined) {
        if (this.#unaddressed.has(target.activityId)) continue
        this.#unaddressed.add(target.activityId)
        this.#log(`live activity ${target.activityId} names no session and is never pushed to`)
        while (this.#unaddressed.size > LIVE_ACTIVITY_TRACKED) {
          const oldest = this.#unaddressed.keys().next()
          if (oldest.done === true) break
          this.#unaddressed.delete(oldest.value)
        }
        continue
      }
      if (target.sessionId === sessionId) matched.push(target)
    }
    return matched
  }
















  #rowsFor(): readonly ActivityRow[] {
    const rows: ActivityRow[] = []
    for (const [id, waiting] of this.#waiting) {
      if (rows.length >= LIVE_ACTIVITY_ROW_LIMIT) return rows
      this.#appendRow(rows, id, waiting.statusLine, 'waitingForAnswer')
    }
    for (const id of this.#runningByRecency()) {
      if (rows.length >= LIVE_ACTIVITY_ROW_LIMIT) return rows
      if (this.#waiting.has(id)) continue
      this.#appendRow(rows, id, statusLineOf('running'), 'running')
    }
    return rows
  }












  #appendRow(rows: ActivityRow[], sessionId: string, status: string, phase: SessionActivityPhase): void {
    const name = this.#nameOf(sessionId)
    if (name === '') return
    rows.push({ name, status, phase })
  }


  #runningByRecency(): readonly string[] {
    return [...this.#running].sort((left, right) => {
      const recency = (this.#sessionUpdatedAt.get(right) ?? 0) - (this.#sessionUpdatedAt.get(left) ?? 0)
      return recency !== 0 ? recency : (left < right ? -1 : left > right ? 1 : 0)
    })
  }


  #nameOf(sessionId: string): string {
    return normalizeActivityRowName(this.#titles.get(sessionId) ?? '')
  }


  #emit(sessionId: string, state: {
    readonly event: LiveActivityEvent
    readonly phase: SessionActivityPhase
    readonly statusLine: string
    readonly questionHeader?: string
    readonly optionLabels?: readonly string[]
    readonly runningCount: number
    readonly dismiss?: boolean
  }): void {
    const sender = this.#options.sender
    if (sender === undefined) return
    const targets = this.#targetsFor(sessionId)
    if (targets.length === 0) return
    const now = this.#now()



    const notification = buildLiveActivityNotification({ ...state, rows: this.#rowsFor(), now })
    const content = contentKeyOf(notification.aps['content-state'])
    for (const target of targets) {
      if (!this.#admits(target.activityId, content, state.event, now)) continue
      void Promise.resolve()
        .then(async () => await sender.sendLiveActivity(target, notification))
        .then((result) => { if (!result.ok) this.#failed(target, state.event, result) })
        .catch((error: unknown) => {
          this.#log(`live activity ${state.event} for ${target.activityId} failed: ${String(error)}`)
        })
    }
  }





  #admits(activityId: string, content: string, event: LiveActivityEvent, now: number): boolean {
    if (this.#content.get(activityId) === content) return false
    if (event === 'update') {
      const interval = this.#options.intervalMs ?? LIVE_ACTIVITY_INTERVAL_MS
      const last = this.#updated.get(activityId)
      if (last !== undefined && now - last < interval) return false
    }
    this.#recent = this.#recent.filter(at => now - at < 60_000)
    if (this.#recent.length >= (this.#options.perMinute ?? LIVE_ACTIVITY_PER_MINUTE)) return false
    this.#recent.push(now)


    this.#content.delete(activityId)
    this.#content.set(activityId, content)
    if (event === 'update') this.#updated.set(activityId, now)
    while (this.#content.size > LIVE_ACTIVITY_TRACKED) {
      const oldest = this.#content.keys().next()
      if (oldest.done === true) break
      this.#content.delete(oldest.value)
      this.#updated.delete(oldest.value)
    }
    return true
  }


  #failed(target: LiveActivityAddress, event: LiveActivityEvent, result: PushSendResult): void {
    const reason = result.reason ?? ''
    this.#log(`live activity ${event} for ${target.activityId} was not delivered (${result.status ?? '-'} ${reason === '' ? 'no reason' : reason})`)
    const dead = result.dead === true || result.status === 410 || reason === 'Unregistered' || reason === 'BadDeviceToken'
    if (!dead) return
    const retire = this.#options.retire
    if (retire === undefined) return
    void Promise.resolve()
      .then(async () => await retire(target.activityId, target.token))
      .then((dropped) => {
        if (dropped === false) this.#log(`live activity token for ${target.activityId} was dead but matched no device row`)
      })
      .catch((error: unknown) => {
        this.#log(`live activity token for ${target.activityId} could not be dropped: ${String(error)}`)
      })
  }
}












export function contentKeyOf(state: SessionActivityState): string {
  return JSON.stringify([
    state.phase,
    state.statusLine,
    state.questionHeader ?? null,
    state.optionLabels ?? null,
    state.runningCount,
    state.rows ?? null,
  ])
}


const TRAILING_SEPARATOR = /[\s·\-/\\]+$/u







const TRAILING_GROUP = /[(（][^()（）]*[)）]$/u


const PATH_SEPARATOR = /[/\\]/u


const CLOSING_BRACKET = /[)）]/u










function isPathGroup(group: string): boolean {
  const body = group.slice(1, -1).trim()
  return body === '' || PATH_SEPARATOR.test(body)
}






function stripTrailingPathGroups(text: string): string {
  let next = text
  for (;;) {
    const group = TRAILING_GROUP.exec(next)
    if (group === null || !isPathGroup(group[0])) return next
    next = next.slice(0, group.index).trim()
  }
}











function cutUnclosedPathTail(text: string): string {
  const opened = Math.max(text.lastIndexOf('('), text.lastIndexOf('（'))
  if (opened < 0) return text
  const body = text.slice(opened + 1)
  if (CLOSING_BRACKET.test(body)) return text
  if (!PATH_SEPARATOR.test(body)) return text
  return text.slice(0, opened).trim()
}


function bracketDepth(text: string): number {
  let depth = 0
  for (const character of text) {
    if (character === '(' || character === '（') depth += 1
    else if (character === ')' || character === '）') depth -= 1
  }
  return depth
}










function trimDanglingBracket(text: string): string {
  let next = text
  for (;;) {
    const last = next.slice(-1)
    if (last === '(' || last === '（') {
      next = next.slice(0, -1).trim()
      continue
    }
    if ((last === ')' || last === '）') && bracketDepth(next) < 0) {
      next = next.slice(0, -1).trim()
      continue
    }
    return next
  }
}











function cleanRowNameTail(text: string): string {
  let next = text
  for (let round = 0; round < 8; round += 1) {
    const before = next
    next = stripTrailingPathGroups(cutUnclosedPathTail(next.replace(/\s+/gu, ' ').trim()))
    next = next.replace(TRAILING_SEPARATOR, '').trim()
    next = trimDanglingBracket(next)
    if (next === before) break
  }
  return next
}




















export function normalizeActivityRowName(title: string): string {
  const cleaned = cleanRowNameTail(title)
  const points = Array.from(cleaned)
  if (points.length <= LIVE_ACTIVITY_ROW_NAME_MAX) return cleaned

  return cleanRowNameTail(points.slice(0, LIVE_ACTIVITY_ROW_NAME_MAX).join(''))
}
