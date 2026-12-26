
import { failureText } from './gateway-errors.ts'
import type { JobRoster } from './jobs.ts'
import type { LiveActivityNotifier } from './liveactivity.ts'
import { pushEventOfTurnEnd, type PushEvent, type PushNotifier, type PushSignalMeta } from './push.ts'
import { wireArgs, type BridgeGateway, type GatewayPeer } from './wire.ts'

export const TURN_END_QUIET_REPORT_MS = 600_000

export const TURN_END_QUIET_INTERVAL_MS = 5_000

export const TURN_END_QUIET_PROBE_TIMEOUT_MS = 15_000

// Bound remembered phone-prompted sessions so a long-lived bridge cannot grow without limit.
export const TURN_END_PHONE_PROMPTED_MAX = 5_000

export interface QuietAnswer {
  readonly quiet: boolean
  readonly busy?: string
  readonly subagent?: boolean
}

export type QuietProbe = (sessionId: string) => Promise<QuietAnswer>

export interface TurnEndQuietOptions {
  readonly push?: PushNotifier
  readonly liveActivity?: LiveActivityNotifier
  readonly probe?: QuietProbe
  readonly now?: () => number
  readonly log?: (message: string) => void
  readonly reportAfterMs?: number
  readonly intervalMs?: number
  readonly phonePromptLimit?: number
}

interface Waiting {
  readonly sessionId: string
  event: PushEvent
  reason: string
  meta?: PushSignalMeta
  readonly registeredAt: number
  check: NodeJS.Timeout | undefined
  report: NodeJS.Timeout | undefined
  busy: string | undefined
  asking: number
  deadline: NodeJS.Timeout | undefined
}

export class TurnEndQuietGate {
  readonly #options: TurnEndQuietOptions
  readonly #now: () => number
  readonly #log: (message: string) => void
  readonly #waiting = new Map<string, Waiting>()
  readonly #phonePrompted = new Set<string>()
  readonly #phonePromptLimit: number
  #asked = 0
  #disposed = false

  constructor(options: TurnEndQuietOptions) {
    this.#options = options
    this.#now = options.now ?? (() => Date.now())
    this.#log = options.log ?? (() => undefined)
    this.#phonePromptLimit = Math.max(1, Math.min(options.phonePromptLimit ?? TURN_END_PHONE_PROMPTED_MAX, TURN_END_PHONE_PROMPTED_MAX))
  }

  get enabled(): boolean {
    if (this.#disposed) return false
    return this.#options.push?.enabled === true || this.#options.liveActivity?.enabled === true
  }

  get held(): number {
    return this.#waiting.size
  }

  noteTurnEnd(sessionId: string, reason: string, meta?: PushSignalMeta): void {
    if (!this.enabled) return
    try {
      this.#register(sessionId, reason, meta)
    } catch (error) {
      this.#log(`turn-end for ${sessionId} could not be held: ${failureText(error)}`)
    }
  }










  notePhonePrompt(sessionId: string): void {
    if (sessionId === '') return



    if (this.#phonePrompted.has(sessionId)) return
    this.#phonePrompted.add(sessionId)
    while (this.#phonePrompted.size > this.#phonePromptLimit) {
      const oldest = this.#phonePrompted.values().next().value
      if (oldest === undefined) break
      this.#phonePrompted.delete(oldest)
    }
  }










  noteTurnStarted(sessionId: string): void {
    if (this.#waiting.size === 0) return
    const waiting = this.#waiting.get(sessionId)
    if (waiting === undefined) return
    this.#forget(waiting)
    this.#log(`turn-end dropped session=${sessionId} reason=new-turn`)
  }


  dispose(): void {
    if (this.#disposed) return
    this.#disposed = true
    for (const waiting of [...this.#waiting.values()]) this.#forget(waiting)
    this.#waiting.clear()
    this.#phonePrompted.clear()
  }


  #register(sessionId: string, reason: string, meta?: PushSignalMeta): void {
    const held = this.#waiting.get(sessionId)
    if (held !== undefined) {
      if (meta !== undefined) held.meta = meta



      held.event = pushEventOfTurnEnd(reason)
      held.reason = reason
      this.#log(`turn-end registered session=${sessionId} event=${held.event} replaces=held`)
      return
    }
    const now = this.#now()
    const waiting: Waiting = {
      sessionId,
      event: pushEventOfTurnEnd(reason),
      ...(meta === undefined ? {} : { meta }),
      reason,
      registeredAt: now,
      check: undefined,
      report: undefined,
      deadline: undefined,
      busy: undefined,
      asking: 0,
    }
    this.#waiting.set(sessionId, waiting)
    if (this.#options.probe === undefined) {
      this.#deliver(waiting)
      return
    }
    this.#log(`turn-end registered session=${sessionId} event=${waiting.event}`)
    const report = setTimeout(() => {
      waiting.report = undefined
      this.#stillWaiting(waiting)
    }, Math.max(0, this.#options.reportAfterMs ?? TURN_END_QUIET_REPORT_MS))
    // Pending quiet checks must not keep the host process alive.

    report.unref?.()
    waiting.report = report
    this.#arm(waiting)
  }


  #arm(waiting: Waiting): void {
    if (this.#disposed || this.#waiting.get(waiting.sessionId) !== waiting) return


    const interval = Math.max(1, this.#options.intervalMs ?? TURN_END_QUIET_INTERVAL_MS)
    const timer = setTimeout(() => {
      waiting.check = undefined
      this.#check(waiting)
    }, interval)
    timer.unref?.()
    waiting.check = timer
  }

  // Ask one host question at a time and bound it so a missing answer cannot silence the channel.








  #check(waiting: Waiting): void {
    if (this.#disposed || this.#waiting.get(waiting.sessionId) !== waiting) return
    const probe = this.#options.probe
    if (probe === undefined || waiting.asking !== 0) return
    // Mint a fresh generation per question so an abandoned answer cannot settle a later one.


    const generation = ++this.#asked
    waiting.asking = generation
    void Promise.resolve()
      .then(async (): Promise<QuietAnswer | undefined> => {
        if (this.#disposed || this.#waiting.get(waiting.sessionId) !== waiting) return undefined
        if (waiting.asking !== generation) return undefined



        const deadline = setTimeout(() => {
          waiting.deadline = undefined
          if (this.#disposed || this.#waiting.get(waiting.sessionId) !== waiting) return



          if (waiting.asking !== generation) return
          waiting.asking = 0



          waiting.busy = 'unreadable'
          this.#log(`turn-end quiet check unreadable session=${waiting.sessionId} after=${TURN_END_QUIET_PROBE_TIMEOUT_MS}ms`)
          this.#arm(waiting)
        }, TURN_END_QUIET_PROBE_TIMEOUT_MS)
        // Pending host probes must not keep the host process alive.

        deadline.unref?.()
        waiting.deadline = deadline
        return await probe(waiting.sessionId)
      })
      .then((answer) => {


        if (answer === undefined || waiting.asking !== generation) return
        waiting.asking = 0
        this.#dropDeadline(waiting)
        if (this.#disposed || this.#waiting.get(waiting.sessionId) !== waiting) return



        if (answer.subagent === true && !this.#phonePrompted.has(waiting.sessionId)) {
          this.#forget(waiting)
          this.#log(`turn-end dropped session=${waiting.sessionId} reason=subagent-not-prompted`)
          return
        }
        if (answer.quiet) {
          this.#deliver(waiting)
          return
        }



        waiting.busy = answer.busy ?? 'unstated'
        this.#arm(waiting)
      })
      .catch((error: unknown) => {
        if (waiting.asking !== generation) return
        waiting.asking = 0
        this.#dropDeadline(waiting)
        if (this.#disposed || this.#waiting.get(waiting.sessionId) !== waiting) return


        waiting.busy = 'unreadable'
        this.#log(`turn-end quiet check failed session=${waiting.sessionId}: ${failureText(error)}`)
        this.#arm(waiting)
      })
  }


  #dropDeadline(waiting: Waiting): void {
    if (waiting.deadline !== undefined) clearTimeout(waiting.deadline)
    waiting.deadline = undefined
  }





  #stillWaiting(waiting: Waiting): void {
    if (this.#disposed || this.#waiting.get(waiting.sessionId) !== waiting) return
    const waited = this.#now() - waiting.registeredAt
    this.#log(`turn-end still waiting session=${waiting.sessionId} waited=${waited}ms busy=${waiting.busy ?? 'unanswered'}, nothing announced`)
  }








  #deliver(waiting: Waiting): void {
    this.#forget(waiting)
    const sessionId = waiting.sessionId
    const waited = this.#now() - waiting.registeredAt
    this.#log(`turn-end quiet session=${sessionId} waited=${waited}ms event=${waiting.event}`)
    try {
      this.#options.push?.notify(waiting.event, sessionId, undefined, waiting.meta)
    } catch (error) {
      this.#log(`turn-end ${waiting.event} for ${sessionId} could not be sent: ${failureText(error)}`)
    }
    try {


      this.#options.liveActivity?.noteTurnEnd(sessionId, waiting.reason)
    } catch (error) {
      this.#log(`turn-end card for ${sessionId} could not be ended: ${failureText(error)}`)
    }
  }


  #forget(waiting: Waiting): void {
    if (waiting.check !== undefined) clearTimeout(waiting.check)
    if (waiting.report !== undefined) clearTimeout(waiting.report)
    this.#dropDeadline(waiting)
    waiting.check = undefined
    waiting.report = undefined


    waiting.asking = 0
    if (this.#waiting.get(waiting.sessionId) === waiting) this.#waiting.delete(waiting.sessionId)
  }
}


export interface SessionQuietProbeOptions {

  readonly gateway: BridgeGateway

  readonly peer: GatewayPeer

  readonly jobs: JobRoster
}

// Throw on unreadable host state; unavailable evidence is not proof that work is quiet.











export function sessionQuietProbe(options: SessionQuietProbeOptions): QuietProbe {
  return async (sessionId: string): Promise<QuietAnswer> => {
    const value = await options.gateway.invoke({
      namespace: 'session',
      method: 'list',
      args: wireArgs('session', 'list', {}),
      peer: options.peer,
    })
    const items = typeof value === 'object' && value !== null ? (value as { items?: unknown }).items : undefined
    if (!Array.isArray(items)) throw new Error('session/list returned no item table')
    const running = new Set<string>()
    const parents = new Map<string, string>()
    let subagent: true | undefined
    for (const item of items) {
      if (typeof item !== 'object' || item === null) continue
      const row = item as { sessionId?: unknown; running?: unknown; parentSessionId?: unknown; origin?: unknown }
      if (typeof row.sessionId !== 'string' || row.sessionId === '') continue
      if (row.running === true) running.add(row.sessionId)
      if (typeof row.parentSessionId === 'string' && row.parentSessionId !== '') parents.set(row.sessionId, row.parentSessionId)


      if (row.sessionId === sessionId && row.origin === 'subagent') subagent = true
    }
    // A leaf waits for its siblings, so quietness is decided at the family root.



    const root = familyRootOf(sessionId, parents)
    const family = new Set<string>([root])
    for (const id of parents.keys()) if (descendsFrom(id, root, parents)) family.add(id)
    if (running.has(sessionId)) return { quiet: false, busy: 'session-running', ...(subagent === undefined ? {} : { subagent }) }
    for (const id of running) {
      if (id === sessionId || !family.has(id)) continue


      const side = descendsFrom(id, sessionId, parents) ? 'descendant' : 'ancestor'
      return { quiet: false, busy: `${side}-running(${id})`, ...(subagent === undefined ? {} : { subagent }) }
    }
    for (const id of family) {
      const roster = options.jobs.read(id)


      if (roster === undefined) continue
      for (const job of roster.jobs) {



        if (job.ownerSessionId === undefined || !family.has(job.ownerSessionId)) continue



        if (job.finishedAt === undefined) return { quiet: false, busy: `job-live(${job.id})`, ...(subagent === undefined ? {} : { subagent }) }
      }
    }
    return { quiet: true, ...(subagent === undefined ? {} : { subagent }) }
  }
}


function familyRootOf(sessionId: string, parents: ReadonlyMap<string, string>): string {
  const walked = new Set<string>([sessionId])
  let root = sessionId
  let cursor = parents.get(sessionId)
  while (cursor !== undefined && !walked.has(cursor)) {
    root = cursor
    walked.add(cursor)
    cursor = parents.get(cursor)
  }
  return root
}


function descendsFrom(sessionId: string, ancestorId: string, parents: ReadonlyMap<string, string>): boolean {
  const walked = new Set<string>([sessionId])
  let cursor = parents.get(sessionId)
  while (cursor !== undefined && !walked.has(cursor)) {
    if (cursor === ancestorId) return true
    walked.add(cursor)
    cursor = parents.get(cursor)
  }
  return false
}
