
import { basename } from 'node:path'

export type PushEvent = 'turn-end' | 'turn-error' | 'question' | 'approval'

export type PushRoute = 'direct' | 'relay' | 'off'

export const PUSH_DEDUPE_MS = 30_000
export const PUSH_SESSION_INTERVAL_MS = 10_000
export const PUSH_GLOBAL_PER_MINUTE = 30
export const PUSH_WORKSPACE_LIMIT = 512
export const PUSH_DEEP_LINK_PREFIX = 'whale://session/'
export const PUSH_APPROVAL_CATEGORY = 'dev.dsh.Whale.category.approval'

const PUSH_BODY: Readonly<Record<PushEvent, string>> = {
  'turn-end': '回合结束',
  'turn-error': '回合异常结束',
  question: '有待回答的问题',
  approval: '有待确认的审批',
}

export interface PushAddress {
  readonly deviceToken: string
  readonly environment: 'sandbox' | 'production'
  readonly bundle: string
  readonly locale?: string
  readonly relayToken?: string
}

export interface PushNotification {
  readonly aps: {
    readonly alert: { readonly title: string; readonly body: string }
    readonly sound: 'default'
    readonly category?: string
  }
  readonly w?: string
  readonly s: string
  readonly st: PushEvent
  readonly url: string
}

export interface PushSendResult {
  readonly ok: boolean
  readonly status?: number
  readonly reason?: string
  readonly dead?: boolean
}

export interface PushDeliveryFailure {
  readonly deviceToken: string
  readonly status?: number
  readonly reason?: string
  readonly dead?: boolean
}

export interface PushDeliveryReport {
  readonly delivered: number
  readonly failures: readonly PushDeliveryFailure[]
}

// Treat 410 Unregistered and 400 Unregistered or BadDeviceToken as permanent registration failures.
export function isDeadPushToken(failure: PushDeliveryFailure): boolean {
  if (failure.dead === true) return true
  const reason = failure.reason ?? ''
  if (reason === 'Unregistered' || reason === 'BadDeviceToken') return true
  return failure.status === 410
}

export interface PushSender {
  send(target: PushAddress, notification: PushNotification): Promise<PushSendResult>
}

export interface PushLabels {
  readonly title?: string
  readonly workspace?: string
}

export interface PushNotifierOptions {
  readonly targets: () => readonly PushAddress[]
  readonly sender?: PushSender
  readonly available?: () => boolean
  readonly mode?: PushRoute
  readonly titles?: (sessionId: string) => string | undefined
  readonly now?: () => number
  readonly log?: (message: string) => void
  readonly dedupeMs?: number
  readonly sessionIntervalMs?: number
  readonly globalPerMinute?: number
}

export function buildPushNotification(event: PushEvent, sessionId: string, labels: PushLabels = {}): PushNotification {
  const named = labels.title !== undefined && labels.title !== ''
  return {
    aps: {
      alert: { title: named ? labels.title as string : PUSH_BODY[event], body: PUSH_BODY[event] },
      sound: 'default',
      ...(event === 'approval' ? { category: PUSH_APPROVAL_CATEGORY } : {}),
    },
    ...(labels.workspace === undefined || labels.workspace === '' ? {} : { w: labels.workspace }),
    s: sessionId,
    st: event,
    url: `${PUSH_DEEP_LINK_PREFIX}${sessionId}`,
  }
}







export function pushEventOfTurnEnd(reason: string): PushEvent {
  return reason === 'completed' ? 'turn-end' : 'turn-error'
}










function perToken(targets: readonly PushAddress[]): PushAddress[] {
  const seen = new Set<string>()
  const kept: PushAddress[] = []
  for (const target of targets) {
    if (seen.has(target.deviceToken)) continue
    seen.add(target.deviceToken)
    kept.push(target)
  }
  return kept
}

// With no sender configured, read no target and arm no timer so the channel stays inert.







export class PushNotifier {
  readonly #options: PushNotifierOptions
  readonly #now: () => number
  readonly #log: (message: string) => void

  readonly #dedupe = new Map<string, number>()

  readonly #sessions = new Map<string, number>()

  #recent: number[] = []

  readonly #workspaces = new Map<string, string>()

  constructor(options: PushNotifierOptions) {
    this.#options = options
    this.#now = options.now ?? (() => Date.now())
    this.#log = options.log ?? (() => undefined)
  }








  get enabled(): boolean {
    return this.#available() && this.#options.sender !== undefined
  }


  get mode(): PushRoute {
    return this.#options.mode ?? 'direct'
  }


  #available(): boolean {
    const available = this.#options.available
    if (available === undefined) return true
    try {
      return available()
    } catch {
      return false
    }
  }












  noteSessions(rows: readonly { readonly id: string; readonly cwd?: string }[]): void {
    if (!this.enabled) return
    for (const row of rows) {
      if (row.cwd === undefined || row.cwd === '') continue
      const short = basename(row.cwd)
      if (short === '') continue
      this.#workspaces.delete(row.id)
      this.#workspaces.set(row.id, short)
    }
    while (this.#workspaces.size > PUSH_WORKSPACE_LIMIT) {
      const oldest = this.#workspaces.keys().next()
      if (oldest.done === true) break
      this.#workspaces.delete(oldest.value)
    }
  }

  // Deliver on a fresh microtask so notification I/O never blocks the frame path.













  notify(event: PushEvent, sessionId: string, onReport?: (report: PushDeliveryReport) => void): void {
    if (!this.enabled) return
    try {
      this.#announce(event, sessionId, onReport)
    } catch (error) {


      this.#log(`push ${event} for ${sessionId} could not be prepared: ${String(error)}`)
    }
  }


  #announce(event: PushEvent, sessionId: string, onReport?: (report: PushDeliveryReport) => void): void {
    const sender = this.#options.sender
    if (sender === undefined) return



    const targets = perToken(this.#options.targets())
    if (targets.length === 0) return
    const now = this.#now()
    if (!this.#admit(event, sessionId, now)) return
    const notification = buildPushNotification(event, sessionId, this.#labelsOf(sessionId))
    const failures: PushDeliveryFailure[] = []
    let delivered = 0
    let pending = targets.length
    // Report once after every delivery attempt settles so callers never act on a partial count.

    const settleOne = (failure: PushDeliveryFailure | undefined): void => {
      if (failure === undefined) delivered += 1
      else failures.push(failure)
      pending -= 1
      if (pending > 0 || onReport === undefined) return
      try {
        onReport({ delivered, failures })
      } catch (error) {
        this.#log(`push ${event} for ${sessionId} could not be reported: ${String(error)}`)
      }
    }
    for (const target of targets) {
      void Promise.resolve()
        .then(async () => await sender.send(target, notification))
        .then((result) => {
          if (result.ok) {
            settleOne(undefined)
            return
          }
          this.#log(`push ${event} for ${sessionId} was not delivered (${result.status ?? '-'} ${result.reason ?? 'no reason'})`)
          settleOne({
            deviceToken: target.deviceToken,
            ...(result.status === undefined ? {} : { status: result.status }),
            ...(result.reason === undefined ? {} : { reason: result.reason }),
            ...(result.dead === true ? { dead: true } : {}),
          })
        })
        .catch((error: unknown) => {
          this.#log(`push ${event} for ${sessionId} failed: ${String(error)}`)
          settleOne({ deviceToken: target.deviceToken })
        })
    }
  }


  #admit(event: PushEvent, sessionId: string, now: number): boolean {
    const dedupeMs = this.#options.dedupeMs ?? PUSH_DEDUPE_MS
    const sessionMs = this.#options.sessionIntervalMs ?? PUSH_SESSION_INTERVAL_MS
    const perMinute = this.#options.globalPerMinute ?? PUSH_GLOBAL_PER_MINUTE
    this.#prune(now, dedupeMs)
    const key = `${sessionId}|${event}`
    const lastSame = this.#dedupe.get(key)
    if (lastSame !== undefined && now - lastSame < dedupeMs) return false
    const lastSession = this.#sessions.get(sessionId)
    if (lastSession !== undefined && now - lastSession < sessionMs) return false
    this.#recent = this.#recent.filter(at => now - at < 60_000)
    if (this.#recent.length >= perMinute) return false
    this.#dedupe.set(key, now)
    this.#sessions.set(sessionId, now)
    this.#recent.push(now)
    return true
  }


  #prune(now: number, dedupeMs: number): void {
    if (this.#dedupe.size > 256) {
      for (const [key, at] of this.#dedupe) if (now - at >= dedupeMs) this.#dedupe.delete(key)
    }
    if (this.#sessions.size > 256) {
      const sessionMs = this.#options.sessionIntervalMs ?? PUSH_SESSION_INTERVAL_MS
      for (const [id, at] of this.#sessions) if (now - at >= sessionMs) this.#sessions.delete(id)
    }
  }

  #labelsOf(sessionId: string): PushLabels {
    let title: string | undefined
    try {
      title = this.#options.titles?.(sessionId)
    } catch {
      title = undefined
    }
    const workspace = this.#workspaces.get(sessionId)
    return {
      ...(title === undefined || title === '' ? {} : { title }),
      ...(workspace === undefined ? {} : { workspace }),
    }
  }
}
