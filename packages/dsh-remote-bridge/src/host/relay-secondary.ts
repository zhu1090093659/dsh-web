
import { join } from 'node:path'
import { dshHome } from './dsh-home.ts'
import {
  claimRelayLease,
  releaseRelayLease,
  relayControlEndpointOf,
  RELAY_GRANT_INVALID,
  RELAY_TIER_REQUIRED,
  type RelayClaimOutcome,
  type RelayClaimRequest,
} from './relay-control.ts'
import { RelayConnectorPair, type RelayBridgeStart, type RelayPairState } from './relay-connector.ts'
import type { RelayIdentity } from './relay-registry.ts'

const SECOND_LEASE_REFUSED: ReadonlySet<string> = new Set<string>([RELAY_TIER_REQUIRED, RELAY_GRANT_INVALID, 'auth-failed'])

const SECOND_LEASE_RELEASED: ReadonlySet<string> = new Set<string>([RELAY_TIER_REQUIRED, RELAY_GRANT_INVALID])

// Refresh well inside the relay's 24-hour claim window so a downgrade is noticed before the lease goes stale.
export const SECONDARY_CLAIM_REFRESH_MS = 6 * 60 * 60 * 1000

const ATTACH_REFUSED_RE = /(?:refused with|upgrade answered)\s+40[13]\b/

export function relaySecondaryBridgeStateFile(home: string = dshHome()): string {
  return join(home, 'remote-web-ui-relay-bridge-secondary.json')
}

export interface RelaySecondaryMeetingPoint {
  readonly controlUrl: string
  readonly publicSuffix: string
}

export function relaySecondaryOf(config: {
  readonly relaySecondaryControlUrl?: string
  readonly relaySecondaryPublicSuffix?: string
}): RelaySecondaryMeetingPoint | undefined {
  const controlUrl = config.relaySecondaryControlUrl?.trim()
  const suffix = config.relaySecondaryPublicSuffix?.trim()
  if (controlUrl === undefined || controlUrl === '') return undefined
  if (suffix === undefined || suffix === '') return undefined
  return { controlUrl, publicSuffix: suffix.startsWith('.') ? suffix : '.' + suffix }
}

export function relaySecondaryOriginOf(identity: RelayIdentity, publicSuffix: string): string {
  return 'wss://' + identity.id + publicSuffix
}

export interface RelaySecondaryOptions {
  readonly identity: RelayIdentity
  readonly controlUrl: string
  readonly publicSuffix: string
  grant: () => string | undefined
  port: () => number | undefined
  pluginVersion?: () => string | undefined
  startBridge?: (start: RelayBridgeStart) => void
  stopBridge?: () => void
  claim?: (request: RelayClaimRequest) => Promise<RelayClaimOutcome>
  release?: (identity: RelayIdentity) => Promise<void>
  onState?: (state: RelayPairState) => void
  baseDelayMs?: number
  maxDelayMs?: number
  timerFn?: (fn: () => void, ms: number) => { unref?: () => void }
  refreshMs?: number
  refreshTimer?: (tick: () => void, ms: number) => () => void
  log?: (message: string) => void
}

export class RelaySecondaryHalf {
  readonly #options: RelaySecondaryOptions
  readonly #pair: RelayConnectorPair
  #held = false
  #claimedFor: string | undefined
  #stopRefresh: (() => void) | undefined
  #bridgeEndpoint: string | undefined
  #disposed = false

  constructor(options: RelaySecondaryOptions) {
    this.#options = options
    const claim = options.claim ?? (async (request: RelayClaimRequest) => await claimRelayLease(
      request,
      { url: relayControlEndpointOf('claim', options.controlUrl) },
    ))
    this.#pair = new RelayConnectorPair(options.identity, {
      claim: async request => {
        const grant = options.grant()
        return await claim({ ...request, ...(grant === undefined ? {} : { grant }) })
      },
      release: options.release ?? (async identity => {
        await releaseRelayLease(identity, { url: relayControlEndpointOf('release', options.controlUrl) })
      }),
      // Do not restart a healthy connector on refresh; restart only when its endpoint moves or it stopped.
      ...(options.startBridge === undefined ? {} : {
        startBridge: (start: RelayBridgeStart) => {
          const endpoint = start.claim.bridge?.endpoint
          if (endpoint !== undefined && endpoint === this.#bridgeEndpoint) return
          this.#bridgeEndpoint = endpoint
          options.startBridge?.(start)
        },
      }),
      ...(options.stopBridge === undefined ? {} : {
        stopBridge: () => {
          this.#bridgeEndpoint = undefined
          options.stopBridge?.()
        },
      }),
      ...(options.baseDelayMs === undefined ? {} : { baseDelayMs: options.baseDelayMs }),
      ...(options.maxDelayMs === undefined ? {} : { maxDelayMs: options.maxDelayMs }),
      ...(options.timerFn === undefined ? {} : { timerFn: options.timerFn }),
      onState: state => { this.#observe(state) },
    })
  }

  get state(): RelayPairState {
    return this.#pair.state
  }

  claim(): boolean {
    if (this.#disposed) return false
    const port = this.#options.port()
    if (port === undefined) return false
    const key = this.#keyOf(port)
    if (this.#claimedFor === key) return false
    this.#claimedFor = key
    this.#logFailure(this.#start(port))
    return true
  }

  async grantReceived(): Promise<void> {
    if (this.#disposed) return
    const port = this.#options.port()
    if (port === undefined) return
    this.#claimedFor = this.#keyOf(port)
    await this.#start(port)
  }

  // Re-claim only a connector refusal; network failures remain on connector backoff.
  connectorFailed(error: string): void {
    if (this.#disposed || !this.#held) return
    if (!ATTACH_REFUSED_RE.test(error)) return
    const port = this.#options.port()
    if (port === undefined) return
    this.#claimedFor = this.#keyOf(port)
    this.#logFailure(this.#start(port))
  }

  // Announce the second origin only while its lease is held.
  origin(): string | undefined {
    return this.#held ? relaySecondaryOriginOf(this.#options.identity, this.#options.publicSuffix) : undefined
  }

  // Release only the second control-plane lease and connector.
  async release(): Promise<void> {
    this.#held = false
    this.#stopRefreshNow()
    await this.#pair.release()
  }

  dispose(): void {
    this.#disposed = true
    this.#held = false
    this.#stopRefreshNow()
    this.#pair.dispose()
  }

  #logFailure(attempt: Promise<void>): void {
    void attempt.catch((error: unknown) => {
      this.#options.log?.('the second meeting point claim did not land: '
        + (error instanceof Error ? error.message : String(error)))
    })
  }

  #keyOf(port: number): string {
    return String(port) + '|' + (this.#options.grant() ?? '')
  }

  async #start(port: number): Promise<void> {
    const version = this.#options.pluginVersion?.()
    await this.#pair.start({ port, ...(version === undefined ? {} : { pluginVersion: version }) })
  }

  #observe(state: RelayPairState): void {
    if (state.state === 'claimed') {
      this.#held = true
      this.#armRefresh()
    } else if (state.state === 'idle') {
      this.#held = false
      this.#stopRefreshNow()
    } else if (state.state === 'failed' && SECOND_LEASE_REFUSED.has(state.error)) {
      this.#held = false
      this.#stopRefreshNow()
      if (SECOND_LEASE_RELEASED.has(state.error)) {
        void this.#releaseSecondLease()
      }
    }
    try {
      this.#options.onState?.(state)
    } catch {
      // Observer failures must not break the lease lifecycle.
    }
  }

  #armRefresh(): void {
    if (this.#stopRefresh !== undefined || this.#disposed) return
    const ms = this.#options.refreshMs ?? SECONDARY_CLAIM_REFRESH_MS
    const start = this.#options.refreshTimer ?? ((tick: () => void, every: number) => {
      const timer = setInterval(tick, every)
      // The retry loop must not keep the host process alive.
      timer.unref?.()
      return () => { clearInterval(timer) }
    })
    this.#stopRefresh = start(() => { this.#logFailure(this.#refresh()) }, ms)
  }

  #stopRefreshNow(): void {
    const stop = this.#stopRefresh
    if (stop === undefined) return
    this.#stopRefresh = undefined
    try {
      stop()
    } catch (error) {
      this.#options.log?.('the second meeting point refresh could not be cancelled: '
        + (error instanceof Error ? error.message : String(error)))
    }
  }

  async #refresh(): Promise<void> {
    if (this.#disposed || !this.#held) return
    const port = this.#options.port()
    if (port === undefined) return
    this.#claimedFor = this.#keyOf(port)
    await this.#start(port)
  }

  async #releaseSecondLease(): Promise<void> {
    try {
      await this.#pair.release()
    } catch (error) {
      this.#options.log?.('the second meeting point lease could not be released: '
        + (error instanceof Error ? error.message : String(error)))
    }
  }
}

export function createRelaySecondaryHalf(options: RelaySecondaryOptions): RelaySecondaryHalf {
  return new RelaySecondaryHalf(options)
}
