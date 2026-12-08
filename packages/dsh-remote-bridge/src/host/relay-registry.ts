
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { dshHome } from './dsh-home.ts'
import { relayControlEndpointOf } from './relay-control.ts'

export const RELAY_REGISTER_URL = relayControlEndpointOf('register')
export const RELAY_UNREGISTER_URL = relayControlEndpointOf('unregister')
export const RELAY_BASE_SUFFIX = '.dsh-market.com'

export const RELAY_ID_RE = /^[a-z0-9]{16}$/
export const RELAY_SECRET_RE = /^[A-Za-z0-9_-]{43}$/

export interface RelayIdentity {
  id: string
  secret: string
  fresh?: boolean
}

export type RelayState =
  | { state: 'off' }
  | { state: 'registering' }
  | { state: 'running'; url: string }
  | { state: 'failed'; error: string }

export function relayIdentityFile(profile: string, home: string = dshHome()): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(profile)) {
    throw new Error(`relay registry: profile ${JSON.stringify(profile)} is not a safe path segment`)
  }
  return join(home, 'remote-web-ui-registry', `${profile}.json`)
}


export function generateRelayIdentity(random: (size: number) => Buffer = randomBytes): RelayIdentity {
  return {
    id: random(8).toString('hex'),
    secret: random(32).toString('base64url'),
    fresh: true,
  }
}






export function loadRelayIdentity(profile: string, home: string = dshHome(), random: (size: number) => Buffer = randomBytes): RelayIdentity {
  const file = relayIdentityFile(profile, home)
  try {
    if (existsSync(file)) {
      const parsed = JSON.parse(readFileSync(file, 'utf8')) as Partial<RelayIdentity>
      if (typeof parsed.id === 'string' && RELAY_ID_RE.test(parsed.id)
        && typeof parsed.secret === 'string' && RELAY_SECRET_RE.test(parsed.secret)) {

        return { id: parsed.id, secret: parsed.secret }
      }
      console.warn(`relay registry: ${file} is malformed — reminting the identity (paired devices must scan the QR once more)`)
    }
  } catch (error) {
    console.warn(`relay registry: could not read ${file} (${error instanceof Error ? error.message : String(error)}) — reminting`)
  }
  const identity = generateRelayIdentity(random)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, JSON.stringify({ id: identity.id, secret: identity.secret }, null, 2) + '\n', { mode: 0o600 })
  return identity
}













export function readExistingRelayIdentity(profile: string, home: string = dshHome()): RelayIdentity | undefined {
  const file = relayIdentityFile(profile, home)
  try {
    if (!existsSync(file)) return undefined
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as Partial<RelayIdentity>
    if (typeof parsed.id !== 'string' || !RELAY_ID_RE.test(parsed.id)) return undefined
    if (typeof parsed.secret !== 'string' || !RELAY_SECRET_RE.test(parsed.secret)) return undefined
    return { id: parsed.id, secret: parsed.secret }
  } catch {

    return undefined
  }
}


function registrationBody(identity: RelayIdentity, target: string): string {
  return JSON.stringify({
    id: identity.id,
    secret: identity.secret,
    new_secret: identity.fresh === true ? identity.secret : undefined,
    target,
  })
}


export async function unregisterRelay(
  identity: RelayIdentity,
  endpoint: string = RELAY_UNREGISTER_URL,
  fetchFn: typeof fetch = fetch,
): Promise<void> {
  await fetchFn(endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id: identity.id, secret: identity.secret }),
  })
}








export function relayBaseOf(identity: RelayIdentity, publicSuffix: string = RELAY_BASE_SUFFIX): string {
  return `https://${identity.id}${publicSuffix}`
}

export class RelayRegistrar {
  private timer: NodeJS.Timeout | undefined
  private attempts = 0
  private lastError: string | undefined
  private disposed = false

  constructor(
    private readonly identity: RelayIdentity,
    private readonly setState: (state: RelayState) => void,
    private readonly options: {
      fetchFn?: typeof fetch
      registerUrl?: string
      unregisterUrl?: string
      publicSuffix?: string
      baseDelayMs?: number
      maxDelayMs?: number
      timerFn?: (fn: () => void, ms: number) => NodeJS.Timeout
    } = {},
  ) {}

  get baseUrl(): string {
    return relayBaseOf(this.identity, this.options.publicSuffix)
  }

  get error(): string | undefined {
    return this.lastError
  }

  async announce(target: string): Promise<string | undefined> {
    // A pending retry timer must not resurrect a disposed registrar.
    if (this.disposed) return undefined
    if (this.timer !== undefined) {
      clearTimeout(this.timer)
      this.timer = undefined
    }
    this.setState({ state: 'registering' })
    try {
      const fetchFn = this.options.fetchFn ?? fetch
      const response = await fetchFn(this.options.registerUrl ?? RELAY_REGISTER_URL, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: registrationBody(this.identity, target),
      })
      if (!response.ok) {
        const detail = await response.json().catch(() => undefined)
        const error = detail && typeof detail.error === 'string' ? detail.error : `HTTP ${String(response.status)}`
        throw new Error(error)
      }

      this.identity.fresh = false
      this.attempts = 0
      this.lastError = undefined
      this.setState({ state: 'running', url: this.baseUrl })
      return this.baseUrl
    } catch (error) {
      this.lastError = error instanceof Error ? error.message : String(error)
      if (this.lastError === 'invalid-params' && this.identity.fresh !== true) {
        // Re-claim a lost row, but keep a 403 auth failure bound to the current secret.


        this.identity.fresh = true
      }
      this.setState({ state: 'failed', error: this.lastError })
      this.scheduleRetry(target)
      return undefined
    }
  }


  async unregister(): Promise<void> {
    await unregisterRelay(this.identity, this.options.unregisterUrl, this.options.fetchFn)
  }

  private scheduleRetry(target: string): void {
    if (this.disposed) return
    const base = this.options.baseDelayMs ?? 5_000
    const max = this.options.maxDelayMs ?? 60_000
    const delay = Math.min(base * 2 ** this.attempts, max)
    this.attempts += 1
    const timerFn = this.options.timerFn ?? ((fn: () => void, ms: number) => {
      const timer = setTimeout(fn, ms)
      timer.unref?.()
      return timer
    })
    this.timer = timerFn(() => {
      this.timer = undefined
      void this.announce(target)
    }, delay)
  }


  dispose(): void {
    this.disposed = true
    if (this.timer !== undefined) {
      clearTimeout(this.timer)
      this.timer = undefined
    }
    this.setState({ state: 'off' })
  }
}