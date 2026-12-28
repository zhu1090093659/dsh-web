

import { questionPushCategory, shouldDeliverPushTo, type PushPreferences } from './push-prefs.ts'

export type PushEvent = 'turn-end' | 'turn-error' | 'question' | 'approval'
export type { PushPreferences } from './push-prefs.ts'
export type PushPlatform = 'ios' | 'android'

export type PushRoute = 'direct' | 'relay' | 'off'

export const PUSH_DEDUPE_MS = 30_000
export const PUSH_STARTUP_QUIET_MS = 20_000
export const PUSH_DONE_SIGNAL_LIMIT = 512
export const PUSH_SESSION_INTERVAL_MS = 10_000
export const PUSH_GLOBAL_PER_MINUTE = 30
export const PUSH_DEEP_LINK_PREFIX = 'whale://session/'
export const PUSH_APPROVAL_CATEGORY = 'dev.dsh.Whale.category.approval'
export const PUSH_ALERT_TITLE = 'DSH'

export interface PushAddress {
  readonly deviceToken: string
  readonly environment: 'sandbox' | 'production'
  readonly bundle: string
  readonly locale?: string
  readonly relayToken?: string
  readonly platform?: PushPlatform
  readonly pushPrefs?: PushPreferences
}

export interface PushNotification {
  readonly aps: {
    readonly alert: { readonly title: string }
    readonly sound: 'default'
    readonly category?: string
  }
  readonly s: string
  readonly st: PushEvent
  readonly url: string
  readonly hostTag?: string
  readonly approvalId?: string
  readonly questionKey?: string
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

export interface PlatformPushSenderOptions {
  readonly apns?: PushSender
  readonly fcm?: PushSender
  readonly relay?: PushSender
}

/** Routes each device by its own registration platform so an Android token never reaches APNs and vice versa. */
export class PlatformPushSender implements PushSender {
  readonly #options: PlatformPushSenderOptions

  constructor(options: PlatformPushSenderOptions) {
    this.#options = options
  }

  async send(target: PushAddress, notification: PushNotification): Promise<PushSendResult> {
    if (target.platform === 'android') {
      if (this.#options.fcm !== undefined) return await this.#options.fcm.send(target, notification)
      if (this.#options.relay !== undefined) return await this.#options.relay.send(target, notification)
      return { ok: false, reason: 'no FCM or relay push route is configured for this device' }
    }
    if (this.#options.apns !== undefined) return await this.#options.apns.send(target, notification)
    if (this.#options.relay !== undefined) return await this.#options.relay.send(target, notification)
    return { ok: false, reason: 'no APNs or relay push route is configured for this device' }
  }
}

export interface PushSignalMeta {
  readonly eventSeq?: number
  readonly turn?: number
  readonly approvalId?: string
  readonly questionKey?: string
}

export function pushSignalKey(sessionId: string, meta?: PushSignalMeta): string | undefined {
  if (meta === undefined) return undefined
  if (meta.turn !== undefined && Number.isFinite(meta.turn)) return `turn:${sessionId}:${meta.turn}`
  if (meta.eventSeq !== undefined && Number.isFinite(meta.eventSeq)) return `seq:${sessionId}:${meta.eventSeq}`
  return undefined
}

export interface PushNotifierOptions {
  readonly targets: () => readonly PushAddress[]
  readonly sender?: PushSender
  readonly available?: () => boolean
  readonly mode?: PushRoute
  readonly now?: () => number
  readonly log?: (message: string) => void
  readonly dedupeMs?: number
  readonly sessionIntervalMs?: number
  readonly globalPerMinute?: number
  readonly startedAt?: number
  readonly startupQuietMs?: number
  readonly isViewed?: (sessionId: string) => boolean
  readonly hostTag?: string
  readonly timeZone?: string
  readonly preferenceOf?: (target: PushAddress) => PushPreferences | undefined
  readonly retire?: (target: PushAddress, failure: PushDeliveryFailure) => void
}

export interface PushPayloadExtras {
  readonly hostTag?: string
  readonly approvalId?: string
  readonly questionKey?: string
}

export function buildPushNotification(event: PushEvent, sessionId: string, extras: PushPayloadExtras = {}): PushNotification {
  const category = event === 'approval'
    ? PUSH_APPROVAL_CATEGORY
    : event === 'question' && extras.questionKey !== undefined && extras.questionKey !== ''
      ? questionPushCategory(extras.questionKey)
      : undefined
  return {
    aps: {
      alert: { title: PUSH_ALERT_TITLE },
      sound: 'default',
      ...(category === undefined ? {} : { category }),
    },
    s: sessionId,
    st: event,
    url: `${PUSH_DEEP_LINK_PREFIX}${sessionId}`,
    ...(extras.hostTag === undefined || extras.hostTag === '' ? {} : { hostTag: extras.hostTag }),
    ...(extras.approvalId === undefined || extras.approvalId === '' ? {} : { approvalId: extras.approvalId }),
    ...(extras.questionKey === undefined || extras.questionKey === '' ? {} : { questionKey: extras.questionKey }),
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
  #startedAt: number | undefined
  readonly #doneSignals = new Map<string, number>()

  readonly #dedupe = new Map<string, number>()

  readonly #sessions = new Map<string, number>()

  #recent: number[] = []

  constructor(options: PushNotifierOptions) {
    this.#options = options
    this.#now = options.now ?? (() => Date.now())
    this.#log = options.log ?? (() => undefined)
    this.#startedAt = options.startedAt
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












  // Kept for connection fan-out compatibility; workspace names never enter push payloads.
  noteSessions(_rows: readonly { readonly id: string; readonly cwd?: string }[]): void {}

  // Deliver on a fresh microtask so notification I/O never blocks the frame path.













  notify(event: PushEvent, sessionId: string, onReport?: (report: PushDeliveryReport) => void, meta?: PushSignalMeta): void {
    if (!this.enabled) return
    try {
      this.#announce(event, sessionId, onReport, meta)
    } catch (error) {


      this.#log(`push ${event} for ${sessionId} could not be prepared: ${String(error)}`)
    }
  }


  #announce(event: PushEvent, sessionId: string, onReport?: (report: PushDeliveryReport) => void, meta?: PushSignalMeta): void {
    const sender = this.#options.sender
    if (sender === undefined) return



    const candidates = perToken(this.#options.targets())
    if (candidates.length === 0) return
    const now = this.#now()
    const targets = candidates.filter(target => this.#allowsTarget(target, event, sessionId, now))
    if (targets.length === 0) return
    if (!this.#admit(event, sessionId, now, meta)) return
    const notification = buildPushNotification(event, sessionId, {
      ...(meta?.approvalId === undefined ? {} : { approvalId: meta.approvalId }),
      ...(meta?.questionKey === undefined ? {} : { questionKey: meta.questionKey }),
      ...(this.#options.hostTag === undefined ? {} : { hostTag: this.#options.hostTag }),
    })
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
          if (this.#options.retire !== undefined) {
            try {
              this.#options.retire(target, {
                deviceToken: target.deviceToken,
                ...(result.status === undefined ? {} : { status: result.status }),
                ...(result.reason === undefined ? {} : { reason: result.reason }),
                ...(result.dead === true ? { dead: true } : {}),
              })
            } catch (error) {
              this.#log(`push retire hook failed: ${String(error)}`)
            }
          }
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


  #allowsTarget(target: PushAddress, event: PushEvent, sessionId: string, now: number): boolean {
    const prefs = this.#options.preferenceOf === undefined
      ? target.pushPrefs
      : this.#options.preferenceOf(target) ?? target.pushPrefs
    if (prefs === undefined) return true
    return shouldDeliverPushTo(event, sessionId, prefs, now, this.#options.timeZone) === undefined
  }

  #admit(event: PushEvent, sessionId: string, now: number, meta?: PushSignalMeta): boolean {
    const dedupeMs = this.#options.dedupeMs ?? PUSH_DEDUPE_MS
    const sessionMs = this.#options.sessionIntervalMs ?? PUSH_SESSION_INTERVAL_MS
    const perMinute = this.#options.globalPerMinute ?? PUSH_GLOBAL_PER_MINUTE
    this.#prune(now, dedupeMs)
    const doneEvent = event === 'turn-end' || event === 'turn-error'
    if (doneEvent) {
      if (this.#isViewed(sessionId)) return false
      const startupMs = this.#options.startupQuietMs ?? 0
      if (startupMs > 0) {
        const startedAt = this.#startedAt ?? (this.#startedAt = now)
        if (now - startedAt < startupMs) return false
      }
    }
    const signalKey = doneEvent ? pushSignalKey(sessionId, meta) : undefined
    if (signalKey !== undefined && this.#doneSignals.has(signalKey)) return false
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
    if (signalKey !== undefined) {
      this.#doneSignals.set(signalKey, now)
      while (this.#doneSignals.size > PUSH_DONE_SIGNAL_LIMIT) {
        const oldest = this.#doneSignals.keys().next().value
        if (oldest === undefined) break
        this.#doneSignals.delete(oldest)
      }
    }
    return true
  }


  #isViewed(sessionId: string): boolean {
    const isViewed = this.#options.isViewed
    if (isViewed === undefined) return false
    try {
      return isViewed(sessionId) === true
    } catch {
      return false
    }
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

}
