
import { createHash, createPrivateKey, sign, type KeyObject } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { connect, type ClientHttp2Session } from 'node:http2'
import type { LiveActivityAddress, LiveActivityNotification, LiveActivitySender } from '../core/liveactivity.ts'
import type { PushAddress, PushNotification, PushSendResult, PushSender } from '../core/push.ts'

export const APNS_PRODUCTION_AUTHORITY = 'api.push.apple.com'
export const APNS_SANDBOX_AUTHORITY = 'api.sandbox.push.apple.com'
export const APNS_DEVICE_PATH = '/3/device/'
export const APNS_LIVE_ACTIVITY_TOPIC_SUFFIX = '.push-type.liveactivity'
export const APNS_TOKEN_TTL_MS = 45 * 60 * 1000
export const APNS_TIMEOUT_MS = 10_000
export const APNS_ENV = {
  keyFile: 'DSH_REMOTE_BRIDGE_APNS_KEY_FILE',
  keyId: 'DSH_REMOTE_BRIDGE_APNS_KEY_ID',
  teamId: 'DSH_REMOTE_BRIDGE_APNS_TEAM_ID',
} as const

export interface ApnsConfig {
  readonly keyFile: string
  readonly keyId: string
  readonly teamId: string
}

export function apnsConfigFromEnv(env: NodeJS.ProcessEnv = process.env): ApnsConfig | undefined {
  const keyFile = env[APNS_ENV.keyFile]?.trim()
  const keyId = env[APNS_ENV.keyId]?.trim()
  const teamId = env[APNS_ENV.teamId]?.trim()
  if (keyFile === undefined || keyFile === '' || keyId === undefined || keyId === '' || teamId === undefined || teamId === '') return undefined
  return { keyFile, keyId, teamId }
}

export function base64Url(value: Buffer | string): string {
  return Buffer.from(value).toString('base64url')
}

// APNs rejects extra claims, so keep the provider token to alg, kid, iss and iat.
export function es256Jwt(input: {
  readonly key: KeyObject
  readonly keyId: string
  readonly teamId: string
  readonly issuedAt?: number
}): string {
  const header = base64Url(JSON.stringify({ alg: 'ES256', kid: input.keyId }))
  const claims = base64Url(JSON.stringify({ iss: input.teamId, iat: Math.floor((input.issuedAt ?? Date.now()) / 1000) }))
  const signingInput = `${header}.${claims}`
  // APNs requires the raw r||s signature encoding.

  const signature = sign('sha256', Buffer.from(signingInput, 'utf8'), { key: input.key, dsaEncoding: 'ieee-p1363' })
  return `${signingInput}.${base64Url(signature)}`
}


export interface ApnsRequestSpec {
  readonly authority: string
  readonly path: string
  readonly headers: Readonly<Record<string, string>>
}

// Use the registration bundle as apns-topic and keep alert pushes typed as alert.










export function apnsCollapseIdOf(notification: Pick<PushNotification, 's' | 'st'>): string {
  return 'dsh.' + createHash('sha256').update(notification.st + ':' + notification.s).digest('hex').slice(0, 48)
}

export function apnsRequestSpec(target: PushAddress, jwt: string, notification?: Pick<PushNotification, 's' | 'st'>): ApnsRequestSpec {
  return {
    authority: target.environment === 'production' ? APNS_PRODUCTION_AUTHORITY : APNS_SANDBOX_AUTHORITY,
    path: `${APNS_DEVICE_PATH}${target.deviceToken}`,
    headers: {
      authorization: `bearer ${jwt}`,
      'apns-topic': target.bundle,
      'apns-push-type': 'alert',
      'apns-priority': '10',
      ...(notification !== undefined ? { 'apns-collapse-id': apnsCollapseIdOf(notification) } : {}),
      'content-type': 'application/json',
    },
  }
}






export function liveActivityTopicOf(bundle: string): string {
  return bundle.endsWith(APNS_LIVE_ACTIVITY_TOPIC_SUFFIX) ? bundle : `${bundle}${APNS_LIVE_ACTIVITY_TOPIC_SUFFIX}`
}

// Live Activity updates expire immediately so a delayed push cannot overwrite current state.











export function liveActivityRequestSpec(target: LiveActivityAddress, jwt: string): ApnsRequestSpec {
  return {
    authority: target.environment === 'production' ? APNS_PRODUCTION_AUTHORITY : APNS_SANDBOX_AUTHORITY,
    path: `${APNS_DEVICE_PATH}${target.token}`,
    headers: {
      authorization: `bearer ${jwt}`,
      'apns-topic': liveActivityTopicOf(target.bundle),
      'apns-push-type': 'liveactivity',
      'apns-priority': '10',
      'apns-expiration': '0',
      'content-type': 'application/json',
    },
  }
}


function apnsReason(text: string): string {
  try {
    const parsed: unknown = JSON.parse(text)
    if (typeof parsed === 'object' && parsed !== null) {
      const reason = (parsed as { reason?: unknown }).reason
      if (typeof reason === 'string' && reason !== '') return reason
    }
  } catch {

  }
  return text.slice(0, 200)
}

export interface ApnsSenderOptions {
  readonly config: ApnsConfig
  readonly log?: (message: string) => void

  readonly now?: () => number
  readonly timeoutMs?: number

  readonly connect?: (authority: string) => ClientHttp2Session
}

// Delivery failures resolve as data because callers run on frame paths that must not observe APNs.






export class ApnsSender implements PushSender, LiveActivitySender {
  readonly #config: ApnsConfig
  readonly #log: (message: string) => void
  readonly #now: () => number
  readonly #timeoutMs: number
  readonly #dial: (authority: string) => ClientHttp2Session
  #key: Promise<KeyObject> | undefined
  #token: { readonly value: string; readonly mintedAt: number } | undefined

  constructor(options: ApnsSenderOptions) {
    this.#config = options.config
    this.#log = options.log ?? (() => undefined)
    this.#now = options.now ?? (() => Date.now())
    this.#timeoutMs = options.timeoutMs ?? APNS_TIMEOUT_MS
    this.#dial = options.connect ?? (authority => connect(`https://${authority}`))
  }

  async send(target: PushAddress, notification: PushNotification): Promise<PushSendResult> {
    let jwt: string
    try {
      jwt = await this.#providerToken()
    } catch (error) {
      return { ok: false, reason: `signing key unusable: ${String(error)}` }
    }
    return await this.#post(apnsRequestSpec(target, jwt, notification), JSON.stringify(notification))
  }








  async sendLiveActivity(target: LiveActivityAddress, notification: LiveActivityNotification): Promise<PushSendResult> {
    let jwt: string
    try {
      jwt = await this.#providerToken()
    } catch (error) {
      return { ok: false, reason: `signing key unusable: ${String(error)}` }
    }
    return await this.#post(liveActivityRequestSpec(target, jwt), JSON.stringify(notification))
  }

  // Close each HTTP/2 session after its response because APNs exposes no reusable session here.










  async #post(spec: ApnsRequestSpec, body: string): Promise<PushSendResult> {
    const authority = spec.authority
    return await new Promise<PushSendResult>((resolve) => {
      let settled = false
      let timer: NodeJS.Timeout | undefined
      const finish = (result: PushSendResult): void => {
        if (settled) return
        settled = true
        if (timer !== undefined) clearTimeout(timer)
        try {
          session.close()
        } catch {

        }
        resolve(result)
      }
      let session: ClientHttp2Session
      try {
        session = this.#dial(authority)
      } catch (error) {
        resolve({ ok: false, reason: `connect failed: ${String(error)}` })
        return
      }
      timer = setTimeout(() => { finish({ ok: false, reason: `no answer within ${this.#timeoutMs} ms` }) }, this.#timeoutMs)
      timer.unref?.()
      session.on('error', (error: Error) => { finish({ ok: false, reason: String(error) }) })
      session.on('close', () => { finish({ ok: false, reason: 'the connection closed before APNs answered' }) })
      let status = 0
      let text = ''
      try {
        const stream = session.request({ ':method': 'POST', ':path': spec.path, ...spec.headers })
        stream.setEncoding('utf8')
        stream.on('response', (headers) => { status = Number(headers[':status'] ?? 0) })
        stream.on('data', (chunk: string) => { text += chunk })
        stream.on('error', (error: Error) => { finish({ ok: false, reason: String(error) }) })
        stream.on('end', () => {
          finish(status === 200 ? { ok: true, status } : { ok: false, status, reason: apnsReason(text) })
        })
        stream.end(body)
      } catch (error) {
        finish({ ok: false, reason: `request failed: ${String(error)}` })
      }
    })
  }


  async #providerToken(): Promise<string> {
    const now = this.#now()
    if (this.#token !== undefined && now - this.#token.mintedAt < APNS_TOKEN_TTL_MS) return this.#token.value
    this.#key ??= readFile(this.#config.keyFile, 'utf8').then(pem => createPrivateKey({ key: pem, format: 'pem' }))
    const key = await this.#key
    const value = es256Jwt({ key, keyId: this.#config.keyId, teamId: this.#config.teamId, issuedAt: now })
    this.#token = { value, mintedAt: now }
    this.#log(`minted an APNs provider token for key ${this.#config.keyId}`)
    return value
  }
}
