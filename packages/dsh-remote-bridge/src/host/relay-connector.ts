
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { dshHome } from './dsh-home.ts'
import {
  claimRelayLease,
  relayClaimRetryOf,
  relayControlEndpointOf,
  releaseRelayLease,
  type RelayClaim,
  type RelayClaimOutcome,
  type RelayClaimRequest,
  type RelayConnectorMode,
} from './relay-control.ts'
import type { RelayIdentity } from './relay-registry.ts'
import { createTunnelChildGuard } from './tunnel-orphan.ts'
import { TunnelManager, type TunnelInfo } from './tunnel.ts'

export function namedTunnelChildRecordFile(home: string = dshHome()): string {
  return join(home, 'remote-web-ui-tunnel-child-named.json')
}

export function readPluginVersion(): string | undefined {
  for (const candidate of ['../package.json', '../../package.json']) {
    try {
      const parsed = JSON.parse(readFileSync(new URL(candidate, import.meta.url), 'utf8')) as { version?: unknown }
      if (typeof parsed.version === 'string' && parsed.version !== '') return parsed.version
    } catch {
    }
  }
  return undefined
}

export function relayClaimKeyOf(port: number | undefined, target: string | undefined): string | undefined {
  if (port === undefined) return undefined
  return String(port) + '|' + (target ?? '')
}

export interface NamedRelayConnector {
  start(token: string, hostname: string): void
  stop(): void
  readonly info: TunnelInfo
}

export function createNamedRelayConnector(options: { manager?: TunnelManager } = {}): NamedRelayConnector {
  const manager = options.manager ?? new TunnelManager({
    healthCheckIntervalMs: 0,
    orphan: createTunnelChildGuard({ file: namedTunnelChildRecordFile() }),
  })
  return {
    start(token: string, hostname: string): void {
      manager.start({ kind: 'named', token, publicUrl: 'https://' + hostname })
    },
    stop(): void {
      manager.stop()
    },
    get info(): TunnelInfo {
      return manager.info
    },
  }
}

export type RelayPairState =
  | { state: 'idle' }
  | { state: 'claiming' }
  | { state: 'claimed'; mode: RelayConnectorMode; hostname: string }
  | { state: 'failed'; error: string }

export interface RelayBridgeStart {
  claim: RelayClaim
  identity: RelayIdentity
  port: number
}

export interface RelayConnectorPairOptions {
  claim?: (request: RelayClaimRequest) => Promise<RelayClaimOutcome>
  startNamed?: (token: string, hostname: string) => void
  stopNamed?: () => void
  startBridge?: (start: RelayBridgeStart) => void
  stopBridge?: () => void
  release?: (identity: RelayIdentity) => Promise<void>
  controlUrl?: string
  onState?: (state: RelayPairState) => void
  baseDelayMs?: number
  maxDelayMs?: number
  timerFn?: (fn: () => void, ms: number) => { unref?: () => void }
}

export class RelayConnectorPair {
  private stateValue: RelayPairState = { state: 'idle' }
  private leaseValue: RelayClaim | undefined
  private attempts = 0
  private timer: { unref?: () => void } | undefined
  private disposed = false

  constructor(
    private readonly identity: RelayIdentity,
    private readonly options: RelayConnectorPairOptions = {},
  ) {}

  get state(): RelayPairState {
    return this.stateValue
  }

  get served(): RelayConnectorMode | undefined {
    return this.leaseValue?.mode
  }

  get lease(): RelayClaim | undefined {
    return this.leaseValue
  }

  async start(input: { port: number; pluginVersion?: string }): Promise<RelayClaim | undefined> {
    // A pending retry must not resurrect a disposed connector.
    if (this.disposed) return undefined
    this.clearTimer()
    this.setState({ state: 'claiming' })
    const claimFn = this.options.claim
      ?? ((request: RelayClaimRequest) => claimRelayLease(request, { url: relayControlEndpointOf('claim', this.options.controlUrl) }))
    let outcome: RelayClaimOutcome
    try {
      outcome = await claimFn({
        id: this.identity.id,
        secret: this.identity.secret,
        newSecret: this.identity.fresh === true ? this.identity.secret : undefined,
        port: input.port,
        pluginVersion: input.pluginVersion,
      })
    } catch (error) {
      outcome = { ok: false, status: 0, error: error instanceof Error ? error.message : String(error) }
    }
    if (this.disposed) return undefined
    if (outcome.ok) {
      this.identity.fresh = false
      this.attempts = 0
      this.leaseValue = outcome.claim
      this.startNamed(outcome.claim)
      this.startBridge(outcome.claim, input.port)
      this.setState({ state: 'claimed', mode: outcome.claim.mode, hostname: outcome.claim.hostname })
      return outcome.claim
    }
    this.setState({ state: 'failed', error: outcome.error })
    const retry = relayClaimRetryOf(outcome, this.attempts, {
      baseDelayMs: this.options.baseDelayMs,
      maxDelayMs: this.options.maxDelayMs,
    })
    if (retry.refreshIdentity) this.identity.fresh = true
    if (retry.retry) this.scheduleRetry(input, retry.delayMs)
    return undefined
  }

  async release(): Promise<void> {
    const releaseFn = this.options.release
      ?? ((identity: RelayIdentity) => releaseRelayLease(identity, { url: relayControlEndpointOf('release', this.options.controlUrl) }))
    try {
      await releaseFn(this.identity)
    } catch {
    }
    this.stopNamed()
  }

  dispose(): void {
    this.disposed = true
    this.clearTimer()
    this.stopNamed()
    this.setState({ state: 'idle' })
  }

  private startNamed(claim: RelayClaim): void {
    const startNamed = this.options.startNamed
    if (startNamed === undefined || claim.tunnel === undefined) return
    try {
      startNamed(claim.tunnel.token, claim.hostname)
    } catch (error) {
      // A connector spawn failure must not lose the accepted lease.
      console.warn('remote-bridge: the named connector could not start (' + (error instanceof Error ? error.message : String(error)) + ')')
    }
  }

  private stopNamed(): void {
    try {
      this.options.stopNamed?.()
    } catch {
    }
    try {
      this.options.stopBridge?.()
    } catch {
    }
  }

  private startBridge(claim: RelayClaim, port: number): void {
    const startBridge = this.options.startBridge
    if (startBridge === undefined || claim.bridge === undefined) return
    try {
      startBridge({ claim, identity: this.identity, port })
    } catch (error) {
      // A bridge start failure must not lose the accepted lease.
      console.warn('remote-bridge: the bridge connector could not start (' + (error instanceof Error ? error.message : String(error)) + ')')
    }
  }

  private scheduleRetry(input: { port: number; pluginVersion?: string }, delayMs: number): void {
    if (this.disposed) return
    this.attempts += 1
    const timerFn = this.options.timerFn ?? ((fn: () => void, ms: number) => {
      const timer = setTimeout(fn, ms)
      timer.unref?.()
      return timer
    })
    this.timer = timerFn(() => {
      this.timer = undefined
      void this.start(input)
    }, delayMs)
    this.timer.unref?.()
  }

  private clearTimer(): void {
    if (this.timer === undefined) return
    clearTimeout(this.timer as unknown as NodeJS.Timeout)
    this.timer = undefined
  }

  private setState(state: RelayPairState): void {
    this.stateValue = state
    try {
      this.options.onState?.(state)
    } catch {
      // Observer failures must not break the lease lifecycle.
    }
  }
}
