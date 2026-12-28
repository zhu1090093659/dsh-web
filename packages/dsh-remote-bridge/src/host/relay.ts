
import type { LiveActivityAddress, LiveActivityNotification, LiveActivitySender } from '../core/liveactivity.ts'
import type { PushAddress, PushNotification, PushRoute, PushSendResult, PushSender } from '../core/push.ts'

export const RELAY_DEFAULT_URL = 'https://account.chatwithai.icu'
export const RELAY_ENV = { url: 'DSH_REMOTE_BRIDGE_RELAY_URL' } as const
export const RELAY_PATH = '/v1/push/relay'
export const RELAY_TIMEOUT_MS = 10_000

export function relayUrlFromEnv(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env[RELAY_ENV.url]?.trim()
  if (configured === undefined || configured === '') return RELAY_DEFAULT_URL
  return configured.endsWith('/') ? configured.slice(0, -1) : configured
}

export interface RelayNotificationRequest {
  readonly event: PushNotification['st']
  readonly sessionId: string
  readonly hostTag?: string
  readonly approvalId?: string
  readonly questionKey?: string
  readonly category?: string
}

export interface RelayLiveActivityRequest {
  readonly event: 'live-activity'
  readonly sessionId: string
  readonly activityId: string
  readonly activityEvent: LiveActivityNotification['aps']['event']
  readonly contentState: LiveActivityNotification['aps']['content-state']
  readonly dismiss?: boolean
}

export function buildRelayNotification(notification: PushNotification): RelayNotificationRequest {
  return {
    event: notification.st,
    sessionId: notification.s,
    ...(notification.hostTag === undefined || notification.hostTag === '' ? {} : { hostTag: notification.hostTag }),
    ...(notification.approvalId === undefined || notification.approvalId === '' ? {} : { approvalId: notification.approvalId }),
    ...(notification.questionKey === undefined || notification.questionKey === '' ? {} : { questionKey: notification.questionKey }),
    ...(notification.aps.category === undefined || notification.aps.category === '' ? {} : { category: notification.aps.category }),
  }
}

export function buildRelayLiveActivity(
  target: LiveActivityAddress,
  notification: LiveActivityNotification,
): RelayLiveActivityRequest | undefined {
  if (target.sessionId === undefined) return undefined
  return {
    event: 'live-activity',
    sessionId: target.sessionId,
    activityId: target.activityId,
    activityEvent: notification.aps.event,
    contentState: notification.aps['content-state'],
    ...(notification.aps['dismissal-date'] === undefined ? {} : { dismiss: true }),
  }
}

export interface RelayAnswer {
  readonly ok?: boolean
  readonly delivered?: number
  readonly dead?: number
}

export type RelayFetch = (
  url: string,
  init: {
    readonly method: string
    readonly headers: Readonly<Record<string, string>>
    readonly body: string
    readonly signal: AbortSignal
  },
) => Promise<{ readonly status: number; text(): Promise<string> }>

export interface RelaySenderOptions {
  readonly url: string
  readonly fetch?: RelayFetch
  readonly timeoutMs?: number
}

export class RelaySender implements PushSender, LiveActivitySender {
  readonly #url: string
  readonly #fetch: RelayFetch
  readonly #timeoutMs: number

  constructor(options: RelaySenderOptions) {
    this.#url = options.url
    this.#fetch = options.fetch ?? ((url, init) => globalThis.fetch(url, init))
    this.#timeoutMs = options.timeoutMs ?? RELAY_TIMEOUT_MS
  }

  async send(target: PushAddress, notification: PushNotification): Promise<PushSendResult> {
    if (target.relayToken === undefined || target.relayToken === '') {
      return { ok: false, reason: 'this device row holds no relay token' }
    }
    return await this.#post(target.relayToken, buildRelayNotification(notification))
  }

  async sendLiveActivity(target: LiveActivityAddress, notification: LiveActivityNotification): Promise<PushSendResult> {
    if (target.relayToken === undefined || target.relayToken === '') {
      return { ok: false, reason: 'this device row holds no relay token' }
    }
    const body = buildRelayLiveActivity(target, notification)
    if (body === undefined) return { ok: false, reason: 'this card names no session, so the relay has nothing to address' }
    return await this.#post(target.relayToken, body)
  }

  async #post(token: string, body: RelayNotificationRequest | RelayLiveActivityRequest): Promise<PushSendResult> {
    let status: number
    let text: string
    try {
      const response = await this.#fetch(`${this.#url}${RELAY_PATH}`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
          accept: 'application/json',
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(this.#timeoutMs),
      })
      status = response.status
      text = await response.text()
    } catch (error) {


      return { ok: false, reason: `relay request failed: ${String(error)}` }
    }
    if (status === 401) return { ok: false, status, reason: 'unauthorized' }
    if (status !== 200) return { ok: false, status, reason: `relay answered ${String(status)}` }
    const answer = parseAnswer(text)
    if (answer === undefined || answer.ok !== true) return { ok: false, status, reason: 'the relay answered no usable result' }
    if ((answer.delivered ?? 0) > 0) return { ok: true, status }
    if ((answer.dead ?? 0) > 0) return { ok: false, status, dead: true, reason: 'the relay retired this registration' }
    return { ok: false, status, reason: 'the relay delivered to no device' }
  }
}


function parseAnswer(text: string): RelayAnswer | undefined {
  try {
    const parsed: unknown = JSON.parse(text)
    if (typeof parsed !== 'object' || parsed === null) return undefined
    return parsed as RelayAnswer
  } catch {
    return undefined
  }
}











export function pushRouteOf(localKey: boolean, relayArmed: boolean): PushRoute {
  if (localKey) return 'direct'
  return relayArmed ? 'relay' : 'off'
}


export interface PushChannelDescription {
  readonly route: PushRoute

  readonly keyId?: string

  readonly teamId?: string

  readonly relayUrl?: string
}










export function pushChannelLine(description: PushChannelDescription): string {
  if (description.route === 'direct') return `push: direct (APNs key ${description.keyId ?? '?'} of team ${description.teamId ?? '?'})`
  if (description.route === 'relay') return `push: relay (${description.relayUrl ?? RELAY_DEFAULT_URL})`
  return `push: off (no APNs key on this machine and no paired device holds a relay token)`
}
