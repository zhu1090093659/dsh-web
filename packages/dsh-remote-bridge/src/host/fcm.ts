// Direct Firebase Cloud Messaging HTTP v1 sender (data-only, Android high priority).
// Service-account credentials come only from environment variables and never enter logs or client payloads.

import { createPrivateKey, sign, type KeyObject } from 'node:crypto'
import type { PushAddress, PushNotification, PushSendResult, PushSender } from '../core/push.ts'

export const FCM_ENV = {
  projectId: 'DSH_REMOTE_BRIDGE_FCM_PROJECT_ID',
  clientEmail: 'DSH_REMOTE_BRIDGE_FCM_CLIENT_EMAIL',
  privateKey: 'DSH_REMOTE_BRIDGE_FCM_PRIVATE_KEY',
} as const

export const FCM_OAUTH_SCOPE = 'https://www.googleapis.com/auth/firebase.messaging'
export const FCM_OAUTH_TOKEN_URL = 'https://oauth2.googleapis.com/token'
export const FCM_SEND_TIMEOUT_MS = 10_000
export const FCM_TOKEN_SKEW_MS = 60_000
export const FCM_TTL = '30s'

export interface FcmConfig {
  readonly projectId: string
  readonly clientEmail: string
  readonly privateKey: string
  readonly tokenUrl?: string
}

export function fcmConfigFromEnv(env: NodeJS.ProcessEnv = process.env): FcmConfig | undefined {
  const projectId = env[FCM_ENV.projectId]?.trim()
  const clientEmail = env[FCM_ENV.clientEmail]?.trim()
  const rawKey = env[FCM_ENV.privateKey]?.trim()
  if (projectId === undefined || projectId === '' || clientEmail === undefined || clientEmail === '' || rawKey === undefined || rawKey === '') return undefined
  return { projectId, clientEmail, privateKey: rawKey.replace(/\\n/g, '\n') }
}

function base64Url(value: Buffer | string): string {
  return Buffer.from(value).toString('base64url')
}

export function fcmBodyText(event: PushNotification['st']): string {
  switch (event) {
    case 'turn-end': return '回合结束'
    case 'turn-error': return '回合异常结束'
    case 'question': return '有待回答的问题'
    case 'approval': return '有待确认的审批'
  }
}

export interface FcmDataPayload {
  readonly message: {
    readonly token: string
    readonly data: Readonly<Record<string, string>>
    readonly android: { readonly priority: 'HIGH'; readonly ttl: string }
  }
}

/** Data-only payload matching §40.3 plus whitelisted hostTag / approvalId / questionKey / category metadata. */
export function buildFcmPayload(target: PushAddress, notification: PushNotification): FcmDataPayload {
  return {
    message: {
      token: target.deviceToken,
      data: {
        s: notification.s,
        st: notification.st,
        url: notification.url,
        title: notification.aps.alert.title,
        body: fcmBodyText(notification.st),
        ...(notification.hostTag === undefined || notification.hostTag === '' ? {} : { hostTag: notification.hostTag }),
        ...(notification.approvalId === undefined || notification.approvalId === '' ? {} : { approvalId: notification.approvalId }),
        ...(notification.questionKey === undefined || notification.questionKey === '' ? {} : { questionKey: notification.questionKey }),
        ...(notification.aps.category === undefined || notification.aps.category === '' ? {} : { category: notification.aps.category }),
      },
      android: { priority: 'HIGH', ttl: FCM_TTL },
    },
  }
}

export type FcmFetch = (url: string, init: { method: string; headers: Record<string, string>; body: string; signal: AbortSignal }) => Promise<{ status: number; text(): Promise<string> }>

export interface FcmSenderOptions {
  readonly config: FcmConfig
  readonly fetch?: FcmFetch
  readonly now?: () => number
  readonly timeoutMs?: number
  readonly log?: (message: string) => void
}

function errorCodeOfFcm(text: string): { reason: string; dead: boolean } {
  try {
    const parsed = JSON.parse(text) as { error?: { status?: unknown; details?: unknown } } | null
    const error = parsed?.error
    if (error !== undefined && error !== null) {
      if (Array.isArray(error.details)) {
        for (const detail of error.details) {
          const code = (detail as { errorCode?: unknown } | null)?.errorCode
          if (typeof code === 'string' && /^[A-Z_]{1,64}$/.test(code)) {
            return { reason: code, dead: code === 'UNREGISTERED' || code === 'NOT_FOUND' }
          }
        }
      }
      if (typeof error.status === 'string' && /^[A-Z_]{1,64}$/.test(error.status)) {
        return { reason: error.status, dead: error.status === 'NOT_FOUND' }
      }
    }
  } catch {
    // Non-JSON FCM failure body: report only the status code.
  }
  return { reason: 'fcm-error', dead: false }
}

export class FcmSender implements PushSender {
  readonly #config: FcmConfig
  readonly #fetch: FcmFetch
  readonly #now: () => number
  readonly #timeoutMs: number
  readonly #log: (message: string) => void
  #key: KeyObject | undefined
  #token: { value: string; expiresAt: number } | undefined
  #tokenFlight: Promise<string | undefined> | undefined

  constructor(options: FcmSenderOptions) {
    this.#config = options.config
    this.#fetch = options.fetch ?? (async (url, init) => await globalThis.fetch(url, init))
    this.#now = options.now ?? (() => Date.now())
    this.#timeoutMs = options.timeoutMs ?? FCM_SEND_TIMEOUT_MS
    this.#log = options.log ?? (() => undefined)
  }

  async send(target: PushAddress, notification: PushNotification): Promise<PushSendResult> {
    const token = await this.#accessToken()
    if (token === undefined) return { ok: false, reason: 'fcm oauth token exchange failed' }
    try {
      const response = await this.#fetch(`https://fcm.googleapis.com/v1/projects/${encodeURIComponent(this.#config.projectId)}/messages:send`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify(buildFcmPayload(target, notification)),
        signal: AbortSignal.timeout(this.#timeoutMs),
      })
      const text = await response.text()
      if (response.status === 200) return { ok: true, status: 200 }
      const failure = errorCodeOfFcm(text)
      this.#log(`fcm push for ${notification.s} refused: status ${String(response.status)} ${failure.reason}`)
      return { ok: false, status: response.status, reason: failure.reason, ...(failure.dead ? { dead: true } : {}) }
    } catch (error) {
      this.#log(`fcm push request failed: ${error instanceof Error ? error.name : 'error'}`)
      return { ok: false, reason: 'fcm request failed' }
    }
  }

  #accessToken(): Promise<string | undefined> {
    if (this.#token !== undefined && this.#token.expiresAt - FCM_TOKEN_SKEW_MS > this.#now()) return Promise.resolve(this.#token.value)
    if (this.#tokenFlight !== undefined) return this.#tokenFlight
    this.#tokenFlight = this.#exchangeToken().finally(() => { this.#tokenFlight = undefined })
    return this.#tokenFlight
  }

  async #exchangeToken(): Promise<string | undefined> {
    try {
      const iat = Math.floor(this.#now() / 1000)
      const header = base64Url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }))
      const claims = base64Url(JSON.stringify({
        iss: this.#config.clientEmail,
        scope: FCM_OAUTH_SCOPE,
        aud: this.#config.tokenUrl ?? FCM_OAUTH_TOKEN_URL,
        iat,
        exp: iat + 3_600,
      }))
      const input = `${header}.${claims}`
      this.#key ??= createPrivateKey(this.#config.privateKey)
      const signature = sign('sha256', Buffer.from(input, 'utf8'), this.#key).toString('base64url')
      const body = new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        assertion: `${input}.${signature}`,
      }).toString()
      const response = await this.#fetch(this.#config.tokenUrl ?? FCM_OAUTH_TOKEN_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
        body,
        signal: AbortSignal.timeout(this.#timeoutMs),
      })
      if (response.status !== 200) {
        this.#log(`fcm oauth token endpoint answered ${String(response.status)}`)
        return undefined
      }
      const parsed = JSON.parse(await response.text()) as { access_token?: unknown; expires_in?: unknown } | null
      if (parsed === null || typeof parsed.access_token !== 'string' || parsed.access_token === '') return undefined
      const ttlSeconds = typeof parsed.expires_in === 'number' && Number.isFinite(parsed.expires_in) ? parsed.expires_in : 3_600
      this.#token = { value: parsed.access_token, expiresAt: this.#now() + ttlSeconds * 1_000 }
      return parsed.access_token
    } catch (error) {
      this.#log(`fcm oauth exchange failed: ${error instanceof Error ? error.name : 'error'}`)
      return undefined
    }
  }
}