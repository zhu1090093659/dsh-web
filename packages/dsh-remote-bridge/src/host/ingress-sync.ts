// Change only the matched rule's service port after proving every other document byte is unchanged and the target belongs to this host.

import { createHash } from 'node:crypto'
import { lanIPv4Addresses } from './lan.ts'

// Send the API token only to this Cloudflare origin.
export const CLOUDFLARE_API_ORIGIN = 'https://api.cloudflare.com'

export type JsonObject = Record<string, unknown>

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function ingressConfigUrl(accountId: string, tunnelId: string): string {
  return `${CLOUDFLARE_API_ORIGIN}/client/v4/accounts/${encodeURIComponent(accountId)}/cfd_tunnel/${encodeURIComponent(tunnelId)}/configurations`
}









export function hostnameOf(publicBaseUrl: string | undefined): string | undefined {
  if (publicBaseUrl === undefined || publicBaseUrl.trim() === '') return undefined
  try {
    const url = new URL(publicBaseUrl)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined
    const hostname = url.hostname.toLowerCase()
    if (hostname === '' || hostname.includes('*')) return undefined
    return hostname
  } catch {
    return undefined
  }
}











export function serviceWithPort(service: string, port: number): string | undefined {
  if (!Number.isInteger(port) || port < 1 || port > 65_535) return undefined
  const match = /^(https?:\/\/)([^/?#]*)([\s\S]*)$/.exec(service)
  if (match === null) return undefined
  const scheme = match[1] as string
  const authority = match[2] as string
  const rest = match[3] as string
  const at = authority.lastIndexOf('@')
  const userinfo = at >= 0 ? authority.slice(0, at + 1) : ''
  const hostPart = authority.slice(at + 1)
  let host: string
  if (hostPart.startsWith('[')) {
    const end = hostPart.indexOf(']')
    if (end < 0) return undefined
    host = hostPart.slice(0, end + 1)
    const after = hostPart.slice(end + 1)
    if (after !== '' && !/^:\d*$/.test(after)) return undefined
  } else {
    const colon = hostPart.lastIndexOf(':')
    const after = colon >= 0 ? hostPart.slice(colon) : ''
    if (after !== '' && !/^:\d*$/.test(after)) return undefined
    host = colon >= 0 ? hostPart.slice(0, colon) : hostPart
  }
  if (host === '' || host === '[]') return undefined
  return `${scheme}${userinfo}${host}:${String(port)}${rest}`
}







export function serviceHostOf(service: string): string | undefined {
  const match = /^(https?:\/\/)([^/?#]*)([\s\S]*)$/.exec(service)
  if (match === null) return undefined
  const authority = match[2] as string
  const hostPart = authority.slice(authority.lastIndexOf('@') + 1)
  if (hostPart.startsWith('[')) {
    const end = hostPart.indexOf(']')
    return end < 0 ? undefined : hostPart.slice(0, end + 1)
  }
  const colon = hostPart.lastIndexOf(':')
  const host = colon >= 0 ? hostPart.slice(0, colon) : hostPart
  return host === '' ? undefined : host
}

// Strip userinfo from audit output while preserving it in the document written back.








export function redactServiceUserinfo(service: string): string {
  const match = /^(https?:\/\/)([^/?#]*)([\s\S]*)$/.exec(service)
  if (match === null) return service
  const scheme = match[1] as string
  const authority = match[2] as string
  const rest = match[3] as string
  const at = authority.lastIndexOf('@')
  return at < 0 ? service : `${scheme}${authority.slice(at + 1)}${rest}`
}


function isIpv4Octet(segment: string): boolean {
  return /^\d{1,3}$/.test(segment) && Number(segment) <= 255
}

// Retarget only loopback or this machine's LAN addresses; another host's service is a conflict.









export function isRetargetableHost(host: string, lanHosts: readonly string[] = []): boolean {
  const bare = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host
  const name = bare.toLowerCase()
  if (name === '') return false
  if (name === 'localhost' || name === '::1') return true
  // Validate every loopback octet so malformed addresses cannot retarget a service.


  const octets = name.split('.')
  if (octets.length === 4 && octets[0] === '127' && octets.every(isIpv4Octet)) return true
  return lanHosts.some(candidate => candidate.toLowerCase() === name)
}


const STRIPPED_SERVICE = '\u0000remote-web-ui:ingress-service\u0000'









export function withoutTargetService(document: unknown, ruleIndex: number): string {
  const copy = structuredClone(document) as JsonObject
  const ingress = copy.ingress
  if (Array.isArray(ingress)) {
    const rule = ingress[ruleIndex]
    if (isJsonObject(rule)) rule.service = STRIPPED_SERVICE
  }
  return JSON.stringify(copy)
}


export type IngressConflictCode =
  | 'hostname'
  | 'config-shape'
  | 'ingress-shape'
  | 'rule-shape'
  | 'wildcard'
  | 'missing'
  | 'duplicate'
  | 'no-catch-all'
  | 'service-shape'
  | 'service-host'


export interface IngressTarget {

  hostname: string

  port: number





  allowedHosts?: readonly string[]
}


export type IngressPlan =
  | {
    outcome: 'unchanged'
    hostname: string
    ruleIndex: number
    ruleCount: number
    service: string
  }
  | {
    outcome: 'apply'
    hostname: string
    ruleIndex: number
    ruleCount: number
    from: string
    to: string

    document: JsonObject
  }
  | {
    outcome: 'conflict'
    code: IngressConflictCode
    hostname: string
    detail: string
  }

// Refuse any document shape that cannot prove a single service-port change.
















export function planIngressUpdate(config: unknown, target: IngressTarget): IngressPlan {
  const conflict = (code: IngressConflictCode, detail: string): IngressPlan => ({ outcome: 'conflict', code, hostname: target.hostname, detail })
  if (!isJsonObject(config)) return conflict('config-shape', 'the tunnel configuration is not an object')
  const ingress = config.ingress
  if (!Array.isArray(ingress)) return conflict('config-shape', 'the tunnel configuration carries no ingress array')
  if (ingress.length === 0) return conflict('no-catch-all', 'the ingress list is empty, so it has no catch-all rule')
  let matches = 0
  let matchIndex: number | undefined
  for (let index = 0; index < ingress.length; index += 1) {
    const rule = ingress[index]
    if (!isJsonObject(rule)) return conflict('rule-shape', `ingress rule ${String(index)} is not an object`)
    const hostname = rule.hostname
    if (hostname === undefined) continue
    if (typeof hostname !== 'string') return conflict('rule-shape', `ingress rule ${String(index)} carries a hostname that is not a string`)
    if (hostname.includes('*')) {
      return conflict('wildcard', `ingress rule ${String(index)} uses the wildcard hostname ${JSON.stringify(hostname)}, which this sync never matches`)
    }
    if (hostname.toLowerCase() === target.hostname) {
      matches += 1
      matchIndex = index
    }
  }
  const last = ingress[ingress.length - 1]
  if (!isJsonObject(last) || typeof last.hostname === 'string') {
    return conflict('no-catch-all', 'the last ingress rule carries a hostname, so the list has no catch-all')
  }
  if (matches === 0) return conflict('missing', `no ingress rule names ${target.hostname}`)
  if (matches > 1 || matchIndex === undefined) {
    return conflict('duplicate', `${String(matches)} ingress rules name ${target.hostname}, so this sync cannot tell which one it owns`)
  }
  const rule = ingress[matchIndex]
  if (!isJsonObject(rule)) return conflict('rule-shape', `ingress rule ${String(matchIndex)} is not an object`)
  const service = rule.service
  if (typeof service !== 'string' || service === '') {
    return conflict('service-shape', `ingress rule ${String(matchIndex)} carries no service string`)
  }
  const serviceHost = serviceHostOf(service)
  if (serviceHost === undefined) {
    return conflict('service-shape', `ingress rule ${String(matchIndex)} service ${JSON.stringify(redactServiceUserinfo(service))} is not an http(s) origin this sync can retarget`)
  }



  if (!isRetargetableHost(serviceHost, target.allowedHosts ?? [])) {
    return conflict('service-host', `ingress rule ${String(matchIndex)} points at ${JSON.stringify(serviceHost)}, which is neither loopback nor one of this machine's LAN addresses`)
  }
  const next = serviceWithPort(service, target.port)
  if (next === undefined) {
    return conflict('service-shape', `ingress rule ${String(matchIndex)} service ${JSON.stringify(redactServiceUserinfo(service))} is not an http(s) origin this sync can retarget`)
  }
  if (next === service) {
    return { outcome: 'unchanged', hostname: target.hostname, ruleIndex: matchIndex, ruleCount: ingress.length, service: redactServiceUserinfo(service) }
  }
  const document = structuredClone(config) as JsonObject
  const rules = document.ingress as unknown[]
  const cloned = rules[matchIndex]
  if (!isJsonObject(cloned)) return conflict('rule-shape', `ingress rule ${String(matchIndex)} is not an object`)
  cloned.service = next
  if (withoutTargetService(config, matchIndex) !== withoutTargetService(document, matchIndex)) {
    return conflict('config-shape', 'the rewrite would touch a part of the document outside the target rule service')
  }
  return {
    outcome: 'apply',
    hostname: target.hostname,
    ruleIndex: matchIndex,
    ruleCount: ingress.length,


    from: redactServiceUserinfo(service),
    to: redactServiceUserinfo(next),
    document,
  }
}








export function configOfEnvelope(body: unknown): JsonObject | undefined {
  if (!isJsonObject(body)) return undefined
  const result = body.result
  if (!isJsonObject(result)) return undefined
  const config = result.config
  return isJsonObject(config) ? config : undefined
}








export function errorsOfEnvelope(body: unknown): string | undefined {
  if (!isJsonObject(body)) return undefined
  const errors = body.errors
  if (!Array.isArray(errors)) return undefined
  const messages: string[] = []
  for (const entry of errors) {
    if (!isJsonObject(entry)) continue
    const message = entry.message
    if (typeof message === 'string' && message !== '') messages.push(message)
  }
  return messages.length === 0 ? undefined : messages.join(' ')
}


export interface IngressHttpRequest {
  method: 'GET' | 'PUT'
  url: string
  headers: Record<string, string>
  body?: string
}


export interface IngressHttpResponse {
  status: number

  body: unknown
}


export type IngressFetch = (request: IngressHttpRequest) => Promise<IngressHttpResponse>

// Refuse to send the account token to any origin except the Cloudflare API.





export const defaultIngressFetch: IngressFetch = async (request) => {
  if (!request.url.startsWith(`${CLOUDFLARE_API_ORIGIN}/`)) {
    throw new Error('remote-web-ui: refusing to send the Cloudflare API token outside api.cloudflare.com')
  }
  const response = await fetch(request.url, {
    method: request.method,
    headers: request.headers,
    ...(request.body !== undefined ? { body: request.body } : {}),
  })
  const text = await response.text()
  let body: unknown
  if (text === '') {
    body = undefined
  } else {
    try {
      body = JSON.parse(text) as unknown
    } catch {
      body = text
    }
  }
  return { status: response.status, body }
}


export interface IngressTimer {
  setTimeout(fn: () => void, ms: number): unknown
  clearTimeout(handle: unknown): void
}


export type IngressSyncState = 'off' | 'waiting' | 'applied' | 'failed' | 'conflict'

// Audit frames exclude the token, account id and response body.




export interface IngressSyncFrame {
  state: IngressSyncState

  hostname?: string

  port?: number

  service?: string

  previousService?: string

  ruleCount?: number

  ruleIndex?: number

  changed?: boolean

  code?: string

  detail?: string

  at: number
}


export interface IngressSyncInput {

  enabled: boolean

  hostname: string | undefined

  port: number | undefined

  token: string | undefined

  accountId: string | undefined

  tunnelId: string | undefined
}


export interface IngressSyncOptions {

  fetch?: IngressFetch

  now?: () => number

  debounceMs?: number

  retryBaseMs?: number

  maxRetries?: number

  timer?: IngressTimer




  lanHosts?: () => readonly string[]

  onFrame?: (frame: IngressSyncFrame) => void
}


export const DEFAULT_INGRESS_DEBOUNCE_MS = 300

export const DEFAULT_INGRESS_RETRY_BASE_MS = 500

export const DEFAULT_INGRESS_MAX_RETRIES = 2


const nodeTimer: IngressTimer = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (handle) => { clearTimeout(handle as Parameters<typeof clearTimeout>[0]) },
}


function tidy(text: string): string {
  return text.length <= 240 ? text : `${text.slice(0, 237)}...`
}


function errorsText(body: unknown): string {
  const errors = errorsOfEnvelope(body)
  return errors === undefined ? '' : ` (${tidy(errors)})`
}









export function sameIngressFrame(a: IngressSyncFrame, b: IngressSyncFrame): boolean {
  return a.state === b.state && a.hostname === b.hostname && a.port === b.port
    && a.service === b.service && a.previousService === b.previousService
    && a.ruleCount === b.ruleCount && a.ruleIndex === b.ruleIndex
    && a.changed === b.changed && a.code === b.code && a.detail === b.detail
}

// Digest the token for dedupe without placing the credential in keys, frames or logs.







function tokenDigest(token: string): string {
  return createHash('sha256').update(token).digest('hex').slice(0, 16)
}












function settleKeyOf(hostname: string, port: number, accountId: string, tunnelId: string, token: string): string {
  return `${hostname}|${String(port)}|${accountId}|${tunnelId}|${tokenDigest(token)}`
}


function missingConfig(input: IngressSyncInput): string[] {
  const missing: string[] = []
  if (input.token === undefined || input.token === '') missing.push('cfApiToken')
  if (input.accountId === undefined || input.accountId === '') missing.push('cfAccountId')
  if (input.tunnelId === undefined || input.tunnelId === '') missing.push('cfTunnelId')
  return missing
}


export interface IngressSettingsSlice {

  enabled: boolean

  ingressSync?: boolean

  autoTunnel?: boolean

  publicBaseUrl?: string

  cfApiToken?: string

  cfAccountId?: string

  cfTunnelId?: string
}


function blankToUndefined(value: string | undefined): string | undefined {
  if (value === undefined) return undefined
  const trimmed = value.trim()
  return trimmed === '' ? undefined : trimmed
}











export function livePortOf(port: number | undefined): number | undefined {
  return typeof port === 'number' && Number.isFinite(port) ? port : undefined
}












export function ingressInputOf(value: IngressSettingsSlice, port: number | undefined): IngressSyncInput {
  return {
    enabled: value.enabled && value.ingressSync === true && value.autoTunnel !== true,
    hostname: hostnameOf(value.publicBaseUrl),


    port: livePortOf(port),
    token: blankToUndefined(value.cfApiToken),
    accountId: blankToUndefined(value.cfAccountId),
    tunnelId: blankToUndefined(value.cfTunnelId),
  }
}


type RequestFailure = { ok: false; code: string; detail: string }

// Guard scheduling by generation so a superseded run cannot write or report an applied change.










export class IngressSync {
  private readonly http: IngressFetch
  private readonly now: () => number
  private readonly debounceMs: number
  private readonly retryBaseMs: number
  private readonly maxRetries: number
  private readonly timer: IngressTimer
  private readonly onFrame: (frame: IngressSyncFrame) => void
  private readonly lanHosts: () => readonly string[]

  private current: IngressSyncFrame
  private input: IngressSyncInput | undefined
  private generation = 0
  private pending = false
  private debounce: unknown

  private chain: Promise<void> = Promise.resolve()

  private running = false

  private emitted = false

  private settledKey: string | undefined

  private readonly waits = new Set<{ handle: unknown; resolve: () => void }>()
  private disposed = false




  constructor(options: IngressSyncOptions = {}) {
    this.http = options.fetch ?? defaultIngressFetch
    this.now = options.now ?? (() => Date.now())
    this.debounceMs = options.debounceMs ?? DEFAULT_INGRESS_DEBOUNCE_MS
    this.retryBaseMs = options.retryBaseMs ?? DEFAULT_INGRESS_RETRY_BASE_MS
    this.maxRetries = options.maxRetries ?? DEFAULT_INGRESS_MAX_RETRIES
    this.timer = options.timer ?? nodeTimer
    this.onFrame = options.onFrame ?? (() => undefined)
    this.lanHosts = options.lanHosts ?? lanIPv4Addresses
    this.current = { state: 'off', at: this.now() }
  }


  get frame(): IngressSyncFrame {
    return this.current
  }







  schedule(input: IngressSyncInput): void {
    if (this.disposed) return
    this.input = input
    if (!input.enabled) {
      this.invalidate()
      this.publish({ state: 'off', at: this.now() })
      return
    }
    if (input.hostname === undefined) {



      this.invalidate()
      this.publish({
        state: 'failed',
        code: 'hostname',
        detail: 'ingress sync needs publicBaseUrl to name the fixed public hostname of the named tunnel',
        at: this.now(),
      })
      return
    }
    const port = input.port



    if (typeof port !== 'number' || !Number.isFinite(port)) {
      // Invalidate the in-flight run so it cannot write without the current port.


      this.invalidate()
      this.publish({ state: 'waiting', hostname: input.hostname, at: this.now() })
      return
    }
    const missing = missingConfig(input)
    if (missing.length > 0) {
      this.invalidate()
      this.publish({
        state: 'failed',
        code: 'not-configured',
        hostname: input.hostname,
        port,
        detail: `ingress sync is on but these settings are empty: ${missing.join(', ')}`,
        at: this.now(),
      })
      return
    }
    const key = settleKeyOf(input.hostname, port, input.accountId ?? '', input.tunnelId ?? '', input.token ?? '')
    if (key === this.settledKey && this.current.state === 'applied') return
    this.generation += 1
    this.pending = true
    this.publish({ state: 'waiting', hostname: input.hostname, port, at: this.now() })
    this.armDebounce()
  }






  settled(): Promise<void> {
    return this.chain
  }


  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.generation += 1
    this.pending = false
    this.input = undefined
    this.settledKey = undefined
    this.cancelDebounce()
    this.cancelWaits()
  }









  private invalidate(): void {
    this.generation += 1
    this.pending = false
    this.settledKey = undefined
    this.cancelDebounce()
  }

  private armDebounce(): void {
    this.cancelDebounce()
    this.debounce = this.timer.setTimeout(() => {
      this.debounce = undefined
      this.pump()
    }, this.debounceMs)
  }

  private cancelDebounce(): void {
    if (this.debounce === undefined) return
    this.timer.clearTimeout(this.debounce)
    this.debounce = undefined
  }







  private pump(): void {
    if (this.running) {
      this.pending = true
      return
    }
    this.running = true
    this.chain = this.chain.then(async () => {
      try {
        if (this.disposed) return
        do {
          this.pending = false
          await this.run(this.generation)
        } while (this.pending && !this.disposed)
      } finally {
        this.running = false
      }
    }).catch((error: unknown) => {
      // Absorb unexpected failures at the request seam instead of creating an unhandled rejection.

      console.warn(`remote-web-ui: ingress sync run failed (${error instanceof Error ? error.message : String(error)})`)
    })
  }


  private async run(generation: number): Promise<void> {
    const input = this.input
    if (this.disposed || generation !== this.generation) return
    if (input === undefined || !input.enabled) return
    const hostname = input.hostname
    const port = input.port
    const token = input.token
    const accountId = input.accountId
    const tunnelId = input.tunnelId
    if (hostname === undefined || port === undefined) return
    if (token === undefined || accountId === undefined || tunnelId === undefined) return
    const url = ingressConfigUrl(accountId, tunnelId)
    // Read the live LAN list per run so network changes cannot leave stale ownership checks.

    const target: IngressTarget = { hostname, port, allowedHosts: this.lanHosts() }


    const key = settleKeyOf(hostname, port, accountId, tunnelId, token)
    const audit = (extra: Omit<IngressSyncFrame, 'at' | 'hostname' | 'port'> & Partial<IngressSyncFrame>): IngressSyncFrame => ({
      hostname,
      port,
      ...extra,
      at: this.now(),
    })

    const read = await this.send('GET', url, token, generation)
    if (this.disposed || generation !== this.generation) return
    if (!read.ok) {


      if (read.code === 'stale' || read.code === 'disposed') return
      this.publish(audit({ state: 'failed', code: read.code, detail: tidy(read.detail) }))
      return
    }
    const config = configOfEnvelope(read.response.body)
    if (config === undefined) {
      this.publish(audit({
        state: 'failed',
        code: 'config-shape',
        detail: tidy(`the Cloudflare API answered without a tunnel configuration${errorsText(read.response.body)}`),
      }))
      return
    }
    const plan = planIngressUpdate(config, target)
    if (plan.outcome === 'conflict') {
      this.publish(audit({ state: 'conflict', code: plan.code, detail: tidy(plan.detail) }))
      return
    }
    if (plan.outcome === 'unchanged') {
      this.converged(key, audit({
        state: 'applied',
        changed: false,
        service: plan.service,
        ruleCount: plan.ruleCount,
        ruleIndex: plan.ruleIndex,
      }))
      return
    }
    // Recheck the generation immediately before the only write.

    if (this.disposed || generation !== this.generation) return
    const write = await this.send('PUT', url, token, generation, { config: plan.document })
    if (this.disposed || generation !== this.generation) return
    if (!write.ok) {
      if (write.code === 'stale' || write.code === 'disposed') return
      const state = write.code === 'write-rejected' ? 'conflict' : 'failed'
      this.publish(audit({ state, code: write.code, detail: tidy(write.detail) }))
      return
    }
    // A disagreement is a conflict; this module is not the tunnel document's writer.

    const verify = await this.send('GET', url, token, generation)
    if (this.disposed || generation !== this.generation) return
    if (!verify.ok) {
      if (verify.code === 'stale' || verify.code === 'disposed') return
      this.publish(audit({
        state: 'failed',
        code: verify.code,
        detail: tidy(`the write succeeded but its verification read failed: ${verify.detail}`),
        service: plan.to,
        previousService: plan.from,
        ruleCount: plan.ruleCount,
        ruleIndex: plan.ruleIndex,
        changed: true,
      }))
      return
    }
    const verified = configOfEnvelope(verify.response.body)
    const check = verified === undefined ? undefined : planIngressUpdate(verified, target)
    if (check === undefined || check.outcome !== 'unchanged') {
      this.publish(audit({
        state: 'conflict',
        code: 'verify-mismatch',
        detail: tidy('the tunnel configuration read back does not hold the applied service; another writer may own this document, so it is not rewritten'),
        service: plan.to,
        previousService: plan.from,
        ruleCount: plan.ruleCount,
        ruleIndex: plan.ruleIndex,
        changed: true,
      }))
      return
    }
    this.converged(key, audit({
      state: 'applied',
      changed: true,
      service: plan.to,
      previousService: plan.from,
      ruleCount: plan.ruleCount,
      ruleIndex: plan.ruleIndex,
    }))
  }


  private converged(key: string, frame: IngressSyncFrame): void {
    if (this.disposed) return
    this.settledKey = key
    this.publish(frame)
  }






  private publish(frame: IngressSyncFrame): void {
    if (this.disposed) return
    if (this.emitted && sameIngressFrame(this.current, frame)) return
    this.current = frame
    this.emitted = true
    this.onFrame(frame)
  }












  private async send(
    method: 'GET' | 'PUT',
    url: string,
    token: string,
    generation: number,
    body?: JsonObject,
  ): Promise<{ ok: true; response: IngressHttpResponse } | RequestFailure> {
    const headers: Record<string, string> = {
      authorization: `Bearer ${token}`,
      accept: 'application/json',
    }
    if (body !== undefined) headers['content-type'] = 'application/json'
    const payload = body === undefined ? undefined : JSON.stringify(body)
    let retries = 0
    let code = 'network'
    let detail = 'the request could not be made'
    for (;;) {
      if (this.disposed) return { ok: false, code: 'disposed', detail: 'the sync was disposed' }
      if (generation !== this.generation) {
        return { ok: false, code: 'stale', detail: 'a newer schedule superseded this request' }
      }
      let response: IngressHttpResponse | undefined
      try {
        response = await this.http({
          method,
          url,
          headers,
          ...(payload !== undefined ? { body: payload } : {}),
        })
      } catch (error) {
        response = undefined
        code = 'network'
        detail = error instanceof Error ? error.message : String(error)
      }
      if (response !== undefined) {
        const status = response.status
        if (status === 401) return { ok: false, code: 'unauthorized', detail: 'the Cloudflare API rejected the token (401)' }
        if (status === 403) return { ok: false, code: 'forbidden', detail: `the Cloudflare API refused this credential for the tunnel (403)${errorsText(response.body)}` }
        if (status < 400) return { ok: true, response }
        if (status !== 429 && status < 500) {
          return {
            ok: false,
            code: method === 'PUT' ? 'write-rejected' : 'http',
            detail: `the Cloudflare API answered ${String(status)}${errorsText(response.body)}`,
          }
        }
        code = 'http'
        detail = `the Cloudflare API answered ${String(status)}${errorsText(response.body)}`
      }
      if (retries >= this.maxRetries) return { ok: false, code, detail }
      retries += 1
      await this.wait(this.retryBaseMs * 2 ** (retries - 1))
    }
  }









  private wait(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const entry: { handle: unknown; resolve: () => void } = { handle: undefined, resolve }



      this.waits.add(entry)
      entry.handle = this.timer.setTimeout(() => {
        this.waits.delete(entry)
        resolve()
      }, ms)
    })
  }


  private cancelWaits(): void {
    for (const entry of [...this.waits]) {
      this.waits.delete(entry)
      this.timer.clearTimeout(entry.handle)
      entry.resolve()
    }
  }
}
