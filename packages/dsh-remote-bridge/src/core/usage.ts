// Probe balances only for the official DeepSeek origin with a readable credential; cache by provider and credential, and never reuse a stale value after a failed probe. Keep host-measured contextWindow distinct from model-declared modelContextWindow.

import { failureText } from './gateway-errors.ts'
import { METHOD_USAGE_BALANCE, METHOD_USAGE_SESSION } from './protocol.ts'
import type { SessionStoreFace } from './session-meta.ts'
import { STATS_DAYS_DEFAULT, type UsageStatsAnswer, type UsageStatsReader } from './usage-stats.ts'

export const USAGE_METHODS: ReadonlySet<string> = new Set([METHOD_USAGE_SESSION, METHOD_USAGE_BALANCE])

export const BYTES_PER_TOKEN = 4

export const USAGE_SESSIONS_MAX = 512

export const ROSTER_CACHE_TTL_MS = 5_000

export const BALANCE_CACHE_TTL_MS = 60_000

export const BALANCE_PROBE_TIMEOUT_MS = 10_000

export const BALANCE_CACHE_LIMIT = 64

export const MODEL_WINDOW_CACHE_TTL_MS = 600_000

export const MODEL_WINDOW_PROBE_TIMEOUT_MS = 5_000

export const MODEL_WINDOW_CACHE_LIMIT = 32

// Only routes for this origin may query the official balance endpoint.
export const DEEPSEEK_API_ORIGIN = 'https://api.deepseek.com'

const DEEPSEEK_BALANCE_URL = `${DEEPSEEK_API_ORIGIN}/user/balance`


const DEEPSEEK_ROUTES: ReadonlySet<string> = new Set(['deepseek', 'deepseek-official'])


const DEEPSEEK_ACCOUNT_ROUTE = 'deepseek-account'


const PI_AI_CREDENTIAL_SCOPE = 'llm-pi-ai'


const PI_AI_SETTINGS_NS = 'llm-pi-ai'


const DEEPSEEK_SETTINGS_NS = 'llm-deepseek'


const DEEPSEEK_API_KEY_ENV = 'DEEPSEEK_API_KEY'


const encoder = new TextEncoder()


export interface UsageEventLike {
  readonly type: string
  readonly data?: unknown
}


export interface UsageComposition {

  readonly system: number

  readonly tools: number

  readonly messages: number

  readonly estimated: true
}


export interface UsageSessionAnswer {

  readonly contextWindow?: number







  readonly modelContextWindow?: number

  readonly composition?: UsageComposition
}


export type UsageUnsupported = 'no-credential' | 'not-deepseek-route' | 'probe-failed'


export type UsageBalanceAnswer =
  | {
    readonly provider: string
    readonly currency: string
    readonly total: number
    readonly toppedUp: number
    readonly granted: number
    readonly updatedAt: number
  }
  | {
    readonly provider: string
    readonly unsupported: UsageUnsupported
    readonly reason?: string
  }


interface ParsedBalance {
  readonly currency: string
  readonly total: number
  readonly toppedUp: number
  readonly granted: number
}


interface SessionFacts {

  contextWindow?: number

  toolsBytes?: number

  systemBytes?: number

  messagesBytes: number

  sawMessages: boolean
}







export class UsageTracker {
  readonly #limit: number
  readonly #facts = new Map<string, SessionFacts>()




  constructor(limit = USAGE_SESSIONS_MAX) {
    this.#limit = limit
  }











  record(sessionId: string, event: UsageEventLike): void {
    if (sessionId === '' || typeof event?.type !== 'string') return
    const data = event.data
    switch (event.type) {
      case 'request/context': {
        const window = contextWindowOf(data)
        if (window === undefined) return
        this.#factsFor(sessionId).contextWindow = window
        return
      }
      case 'request/header': {


        const header = isRecord(data) ? data.header : undefined
        if (!isRecord(header)) return
        const tools = header.tools ?? []
        this.#factsFor(sessionId).toolsBytes = utf8Bytes(JSON.stringify(tools) ?? '')
        return
      }
      case 'system/message': {


        this.#factsFor(sessionId).systemBytes = utf8Bytes(messageText(messageOf(data)))
        return
      }
      case 'user/message':
      case 'assistant/message':
      case 'tool/result': {
        const facts = this.#factsFor(sessionId)
        facts.messagesBytes += utf8Bytes(messageText(messageOf(data)))
        facts.sawMessages = true
        return
      }
      default: return
    }
  }






  known(sessionId: string): boolean {
    return this.#facts.has(sessionId)
  }









  answer(sessionId: string): UsageSessionAnswer {
    const facts = this.#facts.get(sessionId)
    const composition = facts === undefined ? undefined : compositionOf(facts)
    if (facts?.contextWindow === undefined && composition === undefined) return {}
    return {
      ...(facts?.contextWindow === undefined ? {} : { contextWindow: facts.contextWindow }),
      ...(composition === undefined ? {} : { composition }),
    }
  }


  #factsFor(sessionId: string): SessionFacts {
    const existing = this.#facts.get(sessionId)
    if (existing !== undefined) return existing
    const fresh: SessionFacts = { messagesBytes: 0, sawMessages: false }
    this.#facts.set(sessionId, fresh)
    while (this.#facts.size > this.#limit) {
      const oldest = this.#facts.keys().next()
      if (oldest.done === true) break
      this.#facts.delete(oldest.value)
    }
    return fresh
  }
}


export interface CredentialStoreFace {
  readRecord(key: string): Promise<{ readonly kind?: string; readonly key?: string } | undefined>
  resolve(ref: string): Promise<{ readonly value?: string } | undefined>
}


export interface SettingsFace {
  get?(ns: string): unknown
  describe?(options?: unknown): readonly { readonly ns?: string; readonly value?: unknown }[]
}








export interface SessionRosterFace {




  ids(): Promise<readonly string[] | undefined>
}


export interface SessionRouteFace {








  current(sessionId: string): Promise<{ readonly provider: string; readonly model: string } | undefined>
}


export interface DeepSeekAuthFace {
  authorize(request: {
    readonly consumer: string
    readonly accepts: readonly ('account' | 'api-key')[]
    readonly billing: 'auto' | 'account' | 'api-key'
    readonly route?: string
    readonly destination: { readonly path: string }
  }, signal?: AbortSignal): Promise<{
    readonly kind: 'account' | 'api-key'
    readonly endpoint: string
    readonly headers: Readonly<Record<string, string>>
  } | undefined>
}


export interface DeepSeekAccountWalletFace {
  readonly currency: string
  readonly balance: string
}


export interface DeepSeekAccountFace {
  getState(): Promise<{ readonly status: 'signed-out' | 'credential-stored' }>
  getBalance(client: {
    readonly version: string
    readonly locale: string
    readonly timezoneOffsetSeconds: number
  }): Promise<
    | {
        readonly status: 'ready'
        readonly value: readonly DeepSeekAccountWalletFace[]
        readonly bonusWallets: readonly DeepSeekAccountWalletFace[]
      }
    | { readonly status: 'failed' }
    | null
  >
}


export interface UsageFaces {

  readonly sessions?: SessionStoreFace | undefined

  readonly roster?: SessionRosterFace | undefined

  readonly credentials?: CredentialStoreFace | undefined

  readonly settings?: SettingsFace | undefined

  readonly route?: SessionRouteFace | undefined

  readonly deepseekAuth?: DeepSeekAuthFace | undefined

  readonly deepseekAccount?: DeepSeekAccountFace | undefined
}


export type FetchFace = (
  url: string,
  init?: { readonly headers?: Record<string, string>; readonly signal?: AbortSignal },
) => Promise<{ readonly ok: boolean; readonly status: number; json(): Promise<unknown> }>


export interface UsageServiceOptions {

  readonly faces: () => UsageFaces

  readonly now: () => number

  readonly log: (message: string) => void

  readonly fetch?: FetchFace

  readonly ttlMs?: number

  readonly timeoutMs?: number

  readonly modelTimeoutMs?: number

  readonly stats?: UsageStatsReader
}







export class UsageService {
  readonly #options: UsageServiceOptions
  readonly #tracker = new UsageTracker()
  readonly #cache = new Map<string, { readonly at: number; readonly answer: UsageBalanceAnswer }>()
  readonly #inFlight = new Map<string, Promise<UsageBalanceAnswer>>()

  readonly #catalogs = new Map<string, { readonly at: number; readonly windows: ReadonlyMap<string, number> | undefined }>()
  readonly #catalogInFlight = new Map<string, Promise<ReadonlyMap<string, number> | undefined>>()

  #roster: { readonly at: number; readonly ids: ReadonlySet<string> | undefined } | undefined




  constructor(options: UsageServiceOptions) {
    this.#options = options
  }









  record(sessionId: string, event: UsageEventLike): void {
    this.#tracker.record(sessionId, event)
  }














  async session(sessionId: string): Promise<UsageSessionAnswer | undefined> {
    if (!this.#live(sessionId) && !this.#tracker.known(sessionId) && !(await this.#inRoster(sessionId))) return undefined
    const answer = this.#tracker.answer(sessionId)


    if (answer.contextWindow !== undefined) return answer
    const declared = await this.#modelContextWindow(sessionId)
    return declared === undefined ? answer : { ...answer, modelContextWindow: declared }
  }










  async stats(days?: number): Promise<UsageStatsAnswer> {
    const reader = this.#options.stats
    if (reader === undefined) return { unsupported: 'probe-failed', reason: 'no host usage route' }
    return await reader.stats(days ?? STATS_DAYS_DEFAULT)
  }









  async balance(provider: string): Promise<UsageBalanceAnswer> {
    const faces = this.#faces()
    if (provider === DEEPSEEK_ACCOUNT_ROUTE) {
      return await this.#accountBalance(provider, faces.deepseekAccount)
    }
    if (!DEEPSEEK_ROUTES.has(provider)) return { provider, unsupported: 'not-deepseek-route' }
    if (!officialRoute(provider, faces.settings)) return { provider, unsupported: 'not-deepseek-route' }
    const authorized = await this.#deepseekAuthOf(provider, faces)
    const credential = authorized === undefined ? await this.#credentialOf(provider, faces) : undefined
    if (authorized === undefined && credential === undefined) return { provider, unsupported: 'no-credential' }
    const identity = authorized !== undefined
      ? `${authorized.endpoint}\u0000${headerAuthFingerprint(authorized.headers)}`
      : fingerprint(credential as string)

    const cacheKey = `${provider}\u0000${identity}`
    const cached = this.#cache.get(cacheKey)
    if (cached !== undefined && this.#options.now() - cached.at < this.#ttl()) return cached.answer
    const running = this.#inFlight.get(cacheKey)
    if (running !== undefined) return await running
    const settle = (answer: UsageBalanceAnswer): UsageBalanceAnswer => {
      this.#remember(cacheKey, answer)
      this.#inFlight.delete(cacheKey)
      return answer
    }
    const probe = (authorized !== undefined
      ? this.#probeAuthorized(provider, authorized.endpoint, authorized.headers)
      : this.#probe(provider, credential as string))
      .then(settle, (error: unknown) => settle({ provider, unsupported: 'probe-failed', reason: failureText(error) }))
    this.#inFlight.set(cacheKey, probe)
    return await probe
  }


  #faces(): UsageFaces {
    try {
      return this.#options.faces()
    } catch (error) {
      this.#options.log(`the usage faces could not be resolved: ${failureText(error)}`)
      return {}
    }
  }


  async #inRoster(sessionId: string): Promise<boolean> {
    return (await this.#rosterIds())?.has(sessionId) === true
  }








  async #rosterIds(): Promise<ReadonlySet<string> | undefined> {
    const now = this.#options.now()
    if (this.#roster !== undefined && now - this.#roster.at < ROSTER_CACHE_TTL_MS) return this.#roster.ids
    let ids: ReadonlySet<string> | undefined
    try {
      const read = this.#faces().roster?.ids
      const listed = read === undefined ? undefined : await read()
      ids = listed === undefined ? undefined : new Set(listed)
    } catch (error) {
      this.#options.log(`the host session roster could not be read: ${failureText(error)}`)
      ids = undefined
    }
    this.#roster = { at: this.#options.now(), ids }
    return ids
  }


  #live(sessionId: string): boolean {
    try {
      return this.#faces().sessions?.get(sessionId) !== undefined
    } catch (error) {
      this.#options.log(`the live session "${sessionId}" could not be read: ${failureText(error)}`)
      return false
    }
  }








  async #credentialOf(provider: string, faces: UsageFaces): Promise<string | undefined> {
    const store = faces.credentials
    if (store === undefined) return undefined
    try {
      const record = await store.readRecord(`${PI_AI_CREDENTIAL_SCOPE}/${provider}`)
      if (record?.kind === 'api-key' && typeof record.key === 'string' && record.key !== '') return record.key
    } catch (error) {

      this.#options.log(`the pi-ai credential of route "${provider}" could not be read: ${failureText(error)}`)
    }
    const name = nonEmptyText(profileOf(faces.settings, provider)?.apiKeyEnv) ?? deepseekApiKeyEnv(faces.settings)
    try {
      const resolved = await store.resolve(name)
      if (typeof resolved?.value === 'string' && resolved.value !== '') return resolved.value
    } catch (error) {
      this.#options.log(`the credential reference "${name}" of route "${provider}" could not be resolved: ${failureText(error)}`)
    }
    return undefined
  }


  async #deepseekAuthOf(
    provider: string,
    faces: UsageFaces,
  ): Promise<{ readonly endpoint: string; readonly headers: Record<string, string> } | undefined> {
    const auth = faces.deepseekAuth
    if (auth === undefined || typeof auth.authorize !== 'function') return undefined
    try {
      const authorization = await auth.authorize({
        consumer: 'dsh-remote-bridge',
        accepts: ['api-key'],
        billing: 'api-key',
        route: provider,
        destination: { path: '/user/balance' },
      }, AbortSignal.timeout(this.#timeout()))
      if (authorization === undefined || authorization.kind !== 'api-key') return undefined
      if (originOf(authorization.endpoint) !== DEEPSEEK_API_ORIGIN) return undefined
      return { endpoint: authorization.endpoint, headers: { ...authorization.headers } }
    } catch (error) {
      this.#options.log(`deepseekAuth could not authorize route "${provider}": ${failureText(error)}`)
      return undefined
    }
  }


  async #accountBalance(provider: string, account: DeepSeekAccountFace | undefined): Promise<UsageBalanceAnswer> {
    if (account === undefined || typeof account.getState !== 'function' || typeof account.getBalance !== 'function') {
      return { provider, unsupported: 'not-deepseek-route' }
    }
    const cacheKey = `${provider}\u0000account`
    const cached = this.#cache.get(cacheKey)
    if (cached !== undefined && this.#options.now() - cached.at < this.#ttl()) return cached.answer
    const running = this.#inFlight.get(cacheKey)
    if (running !== undefined) return await running
    const settle = (answer: UsageBalanceAnswer): UsageBalanceAnswer => {
      this.#remember(cacheKey, answer)
      this.#inFlight.delete(cacheKey)
      return answer
    }
    const probe = (async (): Promise<UsageBalanceAnswer> => {
      try {
        const state = await account.getState()
        if (state.status !== 'credential-stored') return { provider, unsupported: 'no-credential' }
        const offsetMin = new Date().getTimezoneOffset()
        const outcome = await account.getBalance({
          version: '0.2.3',
          locale: 'zh-CN',
          timezoneOffsetSeconds: offsetMin === 0 ? 0 : -offsetMin * 60,
        })
        if (outcome === null) return { provider, unsupported: 'no-credential' }
        if (outcome.status === 'failed') return { provider, unsupported: 'probe-failed', reason: 'account balance query failed' }
        const parsed = parseAccountWallets(outcome.value, outcome.bonusWallets)
        return { provider, ...parsed, updatedAt: this.#options.now() }
      } catch (error) {
        return { provider, unsupported: 'probe-failed', reason: failureText(error) }
      }
    })().then(settle, (error: unknown) => settle({ provider, unsupported: 'probe-failed', reason: failureText(error) }))
    this.#inFlight.set(cacheKey, probe)
    return await probe
  }







  async #probe(provider: string, credential: string): Promise<UsageBalanceAnswer> {
    return await this.#probeAuthorized(provider, DEEPSEEK_BALANCE_URL, { authorization: `Bearer ${credential}` })
  }

  async #probeAuthorized(
    provider: string,
    endpoint: string,
    headers: Record<string, string>,
  ): Promise<UsageBalanceAnswer> {
    const call = this.#options.fetch ?? defaultFetch
    try {
      const response = await call(endpoint, {
        headers,
        signal: AbortSignal.timeout(this.#timeout()),
      })
      if (!response.ok) return { provider, unsupported: 'probe-failed', reason: `HTTP ${response.status}` }
      const body: unknown = await response.json().catch(() => undefined)
      const balance = parsedBalance(body)
      if (balance === undefined) return { provider, unsupported: 'probe-failed', reason: 'unrecognized response shape' }
      return { provider, ...balance, updatedAt: this.#options.now() }
    } catch (error) {
      return { provider, unsupported: 'probe-failed', reason: failureText(error) }
    }
  }











  async #modelContextWindow(sessionId: string): Promise<number | undefined> {
    const faces = this.#faces()
    const route = faces.route
    if (route === undefined) return undefined
    let selection: { readonly provider: string; readonly model: string } | undefined
    try {
      selection = await route.current(sessionId)
    } catch (error) {
      this.#options.log(`the route of session "${sessionId}" could not be read: ${failureText(error)}`)
      return undefined
    }
    if (selection === undefined) return undefined
    const baseURL = catalogBaseUrl(selection.provider, faces.settings)
    if (baseURL === undefined) return undefined
    const windows = await this.#catalogOf(`${selection.provider}\u0000${baseURL}`, baseURL, selection.provider, faces)
    return windows?.get(selection.model)
  }









  async #catalogOf(key: string, baseURL: string, provider: string, faces: UsageFaces): Promise<ReadonlyMap<string, number> | undefined> {
    const cached = this.#catalogs.get(key)
    if (cached !== undefined && this.#options.now() - cached.at < MODEL_WINDOW_CACHE_TTL_MS) return cached.windows
    const running = this.#catalogInFlight.get(key)
    if (running !== undefined) return await running
    const settle = (windows: ReadonlyMap<string, number> | undefined): ReadonlyMap<string, number> | undefined => {
      this.#rememberCatalog(key, windows)
      this.#catalogInFlight.delete(key)
      return windows
    }
    const read = this.#readCatalog(baseURL, provider, faces).then(settle, () => settle(undefined))
    this.#catalogInFlight.set(key, read)
    return await read
  }












  async #readCatalog(baseURL: string, provider: string, faces: UsageFaces): Promise<ReadonlyMap<string, number> | undefined> {
    const call = this.#options.fetch ?? defaultFetch
    const headers: Record<string, string> = { accept: 'application/json' }
    const credential = await this.#credentialOf(provider, faces)
    if (credential !== undefined) headers.authorization = `Bearer ${credential}`
    try {
      const response = await call(`${baseURL}/models`, {
        headers,
        signal: AbortSignal.timeout(this.#modelTimeout()),
      })
      if (!response.ok) return undefined
      const body: unknown = await response.json().catch(() => undefined)
      return catalogWindowsOf(body)
    } catch (error) {
      this.#options.log(`the model catalog of route "${provider}" could not be read: ${failureText(error)}`)
      return undefined
    }
  }


  #rememberCatalog(key: string, windows: ReadonlyMap<string, number> | undefined): void {
    this.#catalogs.delete(key)
    this.#catalogs.set(key, { at: this.#options.now(), windows })
    while (this.#catalogs.size > MODEL_WINDOW_CACHE_LIMIT) {
      const oldest = this.#catalogs.keys().next()
      if (oldest.done === true) return
      this.#catalogs.delete(oldest.value)
    }
  }


  #modelTimeout(): number {
    return this.#options.modelTimeoutMs ?? MODEL_WINDOW_PROBE_TIMEOUT_MS
  }


  #remember(cacheKey: string, answer: UsageBalanceAnswer): void {
    this.#cache.delete(cacheKey)
    this.#cache.set(cacheKey, { at: this.#options.now(), answer })
    while (this.#cache.size > BALANCE_CACHE_LIMIT) {
      const oldest = this.#cache.keys().next()
      if (oldest.done === true) return
      this.#cache.delete(oldest.value)
    }
  }


  #ttl(): number {
    return this.#options.ttlMs ?? BALANCE_CACHE_TTL_MS
  }


  #timeout(): number {
    return this.#options.timeoutMs ?? BALANCE_PROBE_TIMEOUT_MS
  }
}


const defaultFetch: FetchFace = (url, init) => globalThis.fetch(url, init)


function utf8Bytes(text: string): number {
  return text === '' ? 0 : encoder.encode(text).length
}







function tokensOf(bytes: number): number {
  return Math.floor(bytes / BYTES_PER_TOKEN)
}


function compositionOf(facts: SessionFacts): UsageComposition | undefined {
  if (facts.toolsBytes === undefined && facts.systemBytes === undefined && !facts.sawMessages) return undefined
  return {
    system: tokensOf(facts.systemBytes ?? 0),
    tools: tokensOf(facts.toolsBytes ?? 0),
    messages: tokensOf(facts.messagesBytes),
    estimated: true,
  }
}


function contextWindowOf(data: unknown): number | undefined {
  if (!isRecord(data)) return undefined
  const window = data.contextWindow
  return typeof window === 'number' && Number.isInteger(window) && window > 0 ? window : undefined
}


function messageOf(data: unknown): unknown {
  return isRecord(data) && isRecord(data.message) ? data.message : data
}







function messageText(message: unknown): string {
  const content = isRecord(message) ? message.content : undefined
  if (!Array.isArray(content)) return ''
  let text = ''
  for (const block of content) {
    if (typeof block === 'string') {
      text += block
      continue
    }
    if (!isRecord(block)) continue
    if (typeof block.text === 'string') {
      text += block.text
      continue
    }
    if (typeof block.arguments === 'string') text += block.arguments
  }
  return text
}









function officialRoute(provider: string, settings: SettingsFace | undefined): boolean {
  const configured = originOf(nonEmptyText(profileOf(settings, provider)?.baseURL) ?? deepseekBaseUrl(settings))
  return configured === undefined || configured === DEEPSEEK_API_ORIGIN
}












function catalogBaseUrl(provider: string, settings: SettingsFace | undefined): string | undefined {
  const configured = nonEmptyText(profileOf(settings, provider)?.baseURL)
    ?? (DEEPSEEK_ROUTES.has(provider) ? deepseekBaseUrl(settings) : undefined)
  const base = configured ?? (DEEPSEEK_ROUTES.has(provider) ? DEEPSEEK_API_ORIGIN : undefined)
  if (base === undefined) return undefined
  const trimmed = base.trim().replace(/\/+$/, '')
  return trimmed === '' ? undefined : trimmed
}










function catalogWindowsOf(body: unknown): ReadonlyMap<string, number> | undefined {
  const listed = Array.isArray(body)
    ? body
    : isRecord(body) && Array.isArray(body.data) ? body.data : undefined
  if (listed === undefined) return undefined
  const windows = new Map<string, number>()
  for (const entry of listed) {
    if (!isRecord(entry)) continue
    const id = nonEmptyText(entry.id)
    const window = declaredWindowOf(entry)
    if (id === undefined || window === undefined) continue
    windows.set(id, window)
  }
  return windows
}


function declaredWindowOf(entry: Record<string, unknown>): number | undefined {
  for (const name of ['context_length', 'context_window', 'max_input_tokens'] as const) {
    const value = entry[name]
    if (typeof value === 'number' && Number.isInteger(value) && value > 0) return value
  }
  return undefined
}


function originOf(baseURL: string | undefined): string | undefined {
  if (baseURL === undefined || baseURL.trim() === '') return undefined
  try {
    return new URL(baseURL).origin
  } catch {
    return undefined
  }
}


function profileOf(settings: SettingsFace | undefined, provider: string): Record<string, unknown> | undefined {
  const section = settingsSection(settings, PI_AI_SETTINGS_NS)
  if (!isRecord(section) || !isRecord(section.providers)) return undefined
  const profile = section.providers[provider]
  return isRecord(profile) ? profile : undefined
}


function deepseekApiKeyEnv(settings: SettingsFace | undefined): string {
  const section = settingsSection(settings, DEEPSEEK_SETTINGS_NS)
  return (isRecord(section) ? nonEmptyText(section.apiKeyEnv) : undefined) ?? DEEPSEEK_API_KEY_ENV
}


function deepseekBaseUrl(settings: SettingsFace | undefined): string | undefined {
  const section = settingsSection(settings, DEEPSEEK_SETTINGS_NS)
  return isRecord(section) ? nonEmptyText(section.baseURL) : undefined
}








export function settingsSection(settings: SettingsFace | undefined, ns: string): unknown {
  if (settings === undefined) return undefined
  try {
    if (typeof settings.get === 'function') {
      const value = settings.get(ns)
      if (value !== undefined) return unwrap(value)
    }
    if (typeof settings.describe === 'function') {
      const descriptors = settings.describe({ redactSecrets: false })
      if (Array.isArray(descriptors)) {
        const match = descriptors.find(entry => isRecord(entry) && entry.ns === ns)
        if (match !== undefined) return unwrap(match.value)
      }
    }
  } catch {

  }
  return undefined
}


function unwrap(value: unknown): unknown {
  let current = value
  for (let depth = 0; depth < 4; depth += 1) {
    if (!isRecord(current) || typeof current.get !== 'function') break
    current = (current as { get(): unknown }).get()
  }
  return current
}







function parsedBalance(body: unknown): ParsedBalance | undefined {
  if (!isRecord(body)) return undefined
  const infos = body.balance_infos
  if (!Array.isArray(infos) || infos.length === 0) return undefined
  const first = infos[0]
  if (!isRecord(first)) return undefined
  const currency = nonEmptyText(first.currency)
  const total = amount(first.total_balance)
  const toppedUp = amount(first.topped_up_balance)
  const granted = amount(first.granted_balance)
  if (currency === undefined || total === undefined || toppedUp === undefined || granted === undefined) return undefined
  return { currency, total, toppedUp, granted }
}


function amount(value: unknown): number | undefined {
  const parsed = typeof value === 'number'
    ? value
    : typeof value === 'string' && value.trim() !== '' ? Number(value) : Number.NaN
  return Number.isFinite(parsed) ? parsed : undefined
}


function parseAccountWallets(
  value: readonly DeepSeekAccountWalletFace[],
  bonusWallets: readonly DeepSeekAccountWalletFace[],
): ParsedBalance {
  const sum = (list: readonly DeepSeekAccountWalletFace[], target: string): { found: boolean; total: number } => {
    let found = false
    let total = 0
    for (const wallet of list) {
      if (wallet.currency.toUpperCase() !== target) continue
      const num = amount(wallet.balance)
      if (num === undefined) continue
      found = true
      total += num
    }
    return { found, total }
  }
  const cnyTopped = sum(value, 'CNY')
  const cnyBonus = sum(bonusWallets, 'CNY')
  if (cnyTopped.found || cnyBonus.found) {
    const toppedUp = Number(cnyTopped.total.toFixed(2))
    const granted = Number(cnyBonus.total.toFixed(2))
    return { currency: 'CNY', toppedUp, granted, total: Number((toppedUp + granted).toFixed(2)) }
  }
  const usdTopped = sum(value, 'USD')
  const usdBonus = sum(bonusWallets, 'USD')
  if (usdTopped.found || usdBonus.found) {
    const toppedUp = Number(usdTopped.total.toFixed(2))
    const granted = Number(usdBonus.total.toFixed(2))
    return { currency: 'USD', toppedUp, granted, total: Number((toppedUp + granted).toFixed(2)) }
  }
  return { currency: 'CNY', toppedUp: 0, granted: 0, total: 0 }
}


function headerAuthFingerprint(headers: Readonly<Record<string, string>>): string {
  const entries = Object.entries(headers)
    .map(([key, value]) => `${key.toLowerCase()}:${value}`)
    .sort()
  return fingerprint(entries.join('\n'))
}







function fingerprint(secret: string): string {
  let hash = 0x811c9dc5
  for (let index = 0; index < secret.length; index += 1) {
    hash ^= secret.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return hash.toString(16)
}


function nonEmptyText(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined
}


function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
