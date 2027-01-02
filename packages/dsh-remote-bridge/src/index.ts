
import type { IncomingMessage } from 'node:http'
import { hostname } from 'node:os'
import { join } from 'node:path'
import type { Duplex } from 'node:stream'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-api-gateway'
import type {} from '@deepseek-ai/dsh-host-webserver'
import type {} from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-user-approval'
import { ApprovalRegistry } from './core/approvals.ts'
import type { ConnectionAuth } from './core/connection.ts'
import { DeviceRoster } from './core/devices.ts'
import { createRemoteBridgeFace, RemoteBridgeRegistry, REMOTE_BRIDGE_SERVICE } from './core/extension.ts'
import { JobRoster, type JobRegistryFace } from './core/jobs.ts'
import { ModelEffortPreferences } from './core/model-efforts.ts'
import { busyEnterBehavior } from './core/prompt-mode.ts'
import { BridgeHub } from './core/hub.ts'
import { createOwnerPeer } from './core/owner-peer.ts'
import { PairingService, createAeadSecretLookup } from './core/pairing.ts'
import { LiveActivityNotifier } from './core/liveactivity.ts'
import { PUSH_STARTUP_QUIET_MS, PlatformPushSender, PushNotifier, type PushRoute } from './core/push.ts'
import { FcmSender, fcmConfigFromEnv } from './host/fcm.ts'
import { createRouteCatalog } from './host/route-catalog.ts'
import { startDirectQUIC, type DesktopQUIC } from './host/direct-quic.ts'
import { advertiseRoute } from './host/route-mdns.ts'
import { startMappedRoute, type MappedRoute } from './host/route-nat.ts'
import { SessionFocusTracker } from './host/session-focus.ts'
import { QuestionClaims } from './core/questions.ts'
import { UiCards } from './core/ui.ts'
import { WS_PATH } from './core/protocol.ts'
import { SessionMeta, type SessionStoreFace, type SessionTitleFace, type WorkspacesFace } from './core/session-meta.ts'
import { sessionQuietProbe, TURN_END_QUIET_REPORT_MS, TurnEndQuietGate } from './core/turn-end-quiet.ts'
import { SessionPermissions, type ApprovalPolicyFace, type PermissionPresetsFace, type SandboxPolicyFace } from './core/session-permissions.ts'
import { selectionOf, modelSelectionOf, type RelayTierFace } from './core/connection.ts'
import {
  UsageService,
  type CredentialStoreFace,
  type DeepSeekAccountFace,
  type DeepSeekAuthFace,
  type SessionRosterFace,
  type SessionRouteFace,
  type SettingsFace,
} from './core/usage.ts'
import { UsageStatsReader } from './core/usage-stats.ts'
import { wireArgs, type GatewayPeer } from './core/wire.ts'
import { dshHome } from './host/dsh-home.ts'
import { ApnsSender, apnsConfigFromEnv } from './host/apns.ts'
import { pushChannelLine, pushRouteOf, RelaySender, relayUrlFromEnv, type PushChannelDescription } from './host/relay.ts'
import { StandingWatchers } from './host/watchers.ts'
import { LoopbackSquads } from './host/squads.ts'
import { mountOnce } from './mount-once.ts'
import { makePairTokenRoute } from './host/routes.ts'
import { createUiPresentTool } from './host/ui-tools.ts'
import { hostWebOrigin, LoopbackUsage } from './host/usage-stats.ts'
import { ensureFirewallRule, firewallSummary, removeFirewallRule, type FirewallSummary } from './host/firewall.ts'
import { bindUrlHostOf, isWildcardLiteral, wildcardBindSupported, type ConfigSchemaFactory } from './host/host-bind-capability.ts'
import { createIngressGate, type IngressGate } from './host/ingress-gate.ts'
import { edgeOriginOfHeaders, isStandaloneEdgeHeaders, isUntrustedRelayOrigin } from './host/edge-origin.ts'
import { StandaloneRelayManager, makeStandaloneManagementRoutes } from './host/standalone-relay.ts'
import { IngressSync, ingressInputOf, livePortOf, type IngressSyncInput } from './host/ingress-sync.ts'
import { lanIPv4Addresses } from './host/lan.ts'
import {
  firewallActionNeeded,
  forwardPlanOf,
  privateLanCandidates,
  isLanReachableBind,
  type AppliedFirewallState,
  type ForwardPlan,
  type ForwardStopReason,
  type LanBindCapability,
  type StartupFacts,
} from './host/lan-bind-plan.ts'
import { removeManagedBlock, type LegacyBlockCleanup } from './host/lan-bind.ts'
import { LanForwarder, type LanForwardState } from './host/lan-forward.ts'
import { createRelayBridgeRunner, type RelayBridgeState } from './host/relay-bridge-connector.ts'
import {
  RELAY_CONTROL_URL,
  relayControlEndpointOf,
  releaseRelayLease,
  type RelayClaim,
  type RelayConnectorMode,
} from './host/relay-control.ts'
import {
  createNamedRelayConnector,
  readPluginVersion,
  RelayConnectorPair,
  relayClaimKeyOf,
  type RelayBridgeStart,
  type RelayConnectorPairOptions,
  type RelayPairState,
} from './host/relay-connector.ts'
import {
  loadRelayIdentity,
  readExistingRelayIdentity,
  RELAY_BASE_SUFFIX,
  RelayRegistrar,
  unregisterRelay,
  type RelayIdentity,
  type RelayState,
} from './host/relay-registry.ts'
import {
  createRelaySecondaryHalf,
  relaySecondaryBridgeStateFile,
  relaySecondaryOf,
  type RelaySecondaryHalf,
} from './host/relay-secondary.ts'
import { TunnelPool, tunnelCopies, type TunnelPhase } from './host/tunnel.ts'
import { tunnelPlanOf, type TunnelPlan } from './host/tunnel-plan.ts'
import { hasQueryToken, isWebSocketUpgrade, presentedTokenOf, readSecWebSocketKey, refuseUpgrade, serveUpgrade } from './host/websocket.ts'

export const name = 'remote-bridge'

export const inject = ['typertGateway', 'webServer', 'tools']

export const ROSTER_PATH = 'remote-bridge/devices.json'

export const EFFORT_PATH = 'remote-bridge/model-efforts.json'

export const TURN_END_QUIET_MAX_ENV = 'DSH_REMOTE_BRIDGE_TURN_END_QUIET_MAX_MS'

export function turnEndQuietMaxWait(env: NodeJS.ProcessEnv = process.env): number {
  const configured = Number(env[TURN_END_QUIET_MAX_ENV])
  return Number.isFinite(configured) && configured > 0 ? configured : TURN_END_QUIET_REPORT_MS
}

function localTimeZone(): string | undefined {
  try {
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone
    return zone === '' ? undefined : zone
  } catch {
    return undefined
  }
}

function makeUpgradeHandler(hub: BridgeHub, roster: DeviceRoster, log: (message: string) => void, pairing: PairingService, requireDeviceAead = false, quic?: DesktopQUIC, standaloneInboundAllowed?: () => boolean, standaloneActiveNow?: () => boolean) {
  return async (req: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> => {
    if (!isWebSocketUpgrade(req)) {
      refuseUpgrade(socket, 400, 'Bad Request')
      return
    }
    const key = readSecWebSocketKey(req)
    if (key === undefined) {
      refuseUpgrade(socket, 400, 'Bad Request')
      return
    }
    const standaloneIngress = isStandaloneEdgeHeaders(req.headers)
    if (standaloneIngress && standaloneInboundAllowed?.() !== true) {
      refuseUpgrade(socket, 403, 'Forbidden')
      return
    }
    const publicIngress = standaloneActiveNow?.() === true || requireDeviceAead || standaloneIngress || isUntrustedRelayOrigin(edgeOriginOfHeaders(req.headers))
    if (publicIngress && hasQueryToken(req.url)) {
      refuseUpgrade(socket, 403, 'Forbidden')
      return
    }
    try {
      await roster.load()
    } catch (error) {
      log(`could not read the device roster: ${String(error)}`)
      refuseUpgrade(socket, 503, 'Service Unavailable')
      return
    }
    if (publicIngress) {
      const lookup = createAeadSecretLookup(pairing, roster)
      let deviceId: string | undefined
      serveUpgrade({
        socket,
        ...(quic ? { quic } : {}),
        secWebSocketKey: key,
        head,
        hub,
        standalone: standaloneIngress,
        aead: {
          required: true,
          resolveSecret: (rid) => {
            const match = lookup(rid)
            if (match?.deviceId !== undefined) deviceId = match.deviceId
            return match?.secret
          },
        },
        resolveAeadAuth: () => (deviceId === undefined ? undefined : { deviceId, aeadDevice: true }),
      })
      return
    }
    const token = presentedTokenOf(req)
    const device = token === undefined ? undefined : roster.authenticate(token)
    const auth: ConnectionAuth | undefined = device === undefined ? undefined : { deviceId: device.deviceId }
    const lookup = createAeadSecretLookup(pairing, roster)
    let deviceIdFromAead: string | undefined
    serveUpgrade({
      socket,
      ...(quic ? { quic } : {}),
      secWebSocketKey: key,
      head,
      hub,
      ...(auth === undefined ? {} : { auth }),
      aead: {
        required: false,
        resolveSecret: (rid) => {
          const match = lookup(rid)
          deviceIdFromAead = match?.deviceId
          return match?.secret
        },
      },
      resolveAeadAuth: () => (deviceIdFromAead === undefined ? undefined : { deviceId: deviceIdFromAead, aeadDevice: true }),
    })
  }
}

















function sessionMetaFaces(ctx: Context) {
  const registry = ctx.get('workspaceRegistry') as WorkspacesFace | undefined
  return {
    sessions: ctx.get('sessions') as SessionStoreFace | undefined,
    titles: ctx.get('sessionTitle') as SessionTitleFace | undefined,
    archive: registry,
    workspaces: registry,
  }
}














function sessionRoster(ctx: Context, peer: GatewayPeer, log: (message: string) => void): SessionRosterFace {
  return {
    ids: async (): Promise<readonly string[] | undefined> => {
      try {
        const value = await ctx.typertGateway.invoke({
          namespace: 'session',
          method: 'list',
          args: wireArgs('session', 'list', {}),
          peer,
        })
        const items = typeof value === 'object' && value !== null ? (value as { items?: unknown }).items : undefined
        if (!Array.isArray(items)) return undefined
        const ids: string[] = []
        for (const item of items) {
          const id = typeof item === 'object' && item !== null ? (item as { sessionId?: unknown }).sessionId : undefined
          if (typeof id === 'string' && id !== '') ids.push(id)
        }
        return ids
      } catch (error) {
        log(`the host session roster could not be read: ${String(error)}`)
        return undefined
      }
    },
  }
}













function sessionRoute(ctx: Context, peer: GatewayPeer, log: (message: string) => void): SessionRouteFace {
  const invoke = async (namespace: string, method: string, args: Readonly<Record<string, unknown>>): Promise<unknown> => await ctx.typertGateway.invoke({
    namespace,
    method,
    args: wireArgs(namespace, method, args),
    peer,
  })
  return {
    current: async (sessionId: string) => {
      try {
        const folded = modelSelectionOf(await invoke('session', 'projections', { sessionId }))
        const selected = folded.next ?? folded.lastUsed


        const fallback = selected === undefined ? selectionOf(catalogDefaultOf(await invoke('models', 'catalog', {}))) : undefined
        const answer = selected ?? fallback
        return answer === undefined ? undefined : { provider: answer.provider, model: answer.model }
      } catch (error) {
        log(`the route of session ${sessionId} could not be read: ${String(error)}`)
        return undefined
      }
    },
  }
}


function catalogDefaultOf(value: unknown): unknown {
  return typeof value === 'object' && value !== null ? (value as { default?: unknown }).default : undefined
}














function optionalService<T>(ctx: Context, name: string): T | undefined {
  try {
    return ctx.get(name as never) as T | undefined
  } catch {
    return undefined
  }
}

function usageFaces(ctx: Context, peer: GatewayPeer, log: (message: string) => void) {
  return {
    sessions: optionalService<SessionStoreFace>(ctx, 'sessions'),
    roster: sessionRoster(ctx, peer, log),
    credentials: optionalService<CredentialStoreFace>(ctx, 'credentials'),
    settings: optionalService<SettingsFace>(ctx, 'settings'),
    route: sessionRoute(ctx, peer, log),
    deepseekAuth: optionalService<DeepSeekAuthFace>(ctx, 'deepseekAuth'),
    deepseekAccount: optionalService<DeepSeekAccountFace>(ctx, 'deepseekAccount'),
  }
}













function permissionFaces(ctx: Context) {
  return {
    sessions: ctx.get('sessions') as SessionStoreFace | undefined,
    presets: ctx.get('permissionPresets') as PermissionPresetsFace | undefined,
    sandbox: ctx.get('sandboxPolicy') as SandboxPolicyFace | undefined,
    approval: ctx.get('approval') as ApprovalPolicyFace | undefined,
  }
}












function jobFaces(ctx: Context) {
  return {
    jobs: ctx.get('jobs') as JobRegistryFace | undefined,
  }
}

export const HOST_TAG_ENV = 'DSH_REMOTE_BRIDGE_HOST_TAG'

export function bridgeHostTag(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const configured = env[HOST_TAG_ENV]?.trim()
  if (configured !== undefined && configured !== '') return configured.slice(0, 128)
  try {
    const name = hostname().trim()
    return name === '' ? undefined : name.slice(0, 128)
  } catch {
    return undefined
  }
}

function headerLineageOf(header: Record<string, unknown>): { readonly parentSessionId?: string; readonly origin?: string } {
  const origin = typeof header.origin === 'string' ? header.origin : undefined
  const parentSessionId = origin === 'subagent' && typeof header.parentSession === 'string' && header.parentSession !== ''
    ? header.parentSession
    : undefined
  return { ...(origin === undefined ? {} : { origin }), ...(parentSessionId === undefined ? {} : { parentSessionId }) }
}

/** Resolves a session's durable parent from live session headers or cold sessionPersistence.stat headers (real host services). */
export function sessionLineageOf(ctx: Context): (sessionId: string) => Promise<{ readonly parentSessionId?: string; readonly origin?: string } | undefined> {
  return async (sessionId: string) => {
    const liveStore = optionalService<{ get?(id: string): { header?: Record<string, unknown> } | undefined }>(ctx, 'sessions')
    const liveHeader = liveStore?.get?.(sessionId)?.header
    if (liveHeader !== undefined) return headerLineageOf(liveHeader)
    const persistence = optionalService<{ stat?(id: string, options?: { signal?: AbortSignal }): Promise<{ header?: Record<string, unknown> } | undefined> }>(ctx, 'sessionPersistence')
    if (typeof persistence?.stat !== 'function') return undefined
    const stored = await persistence.stat(sessionId, { signal: AbortSignal.timeout(5_000) })
    return stored?.header === undefined ? undefined : headerLineageOf(stored.header)
  }
}

/** Non-invoking endpoint mount check against the host Typert local descriptor registry; defaults to probing via RPC. */
export function endpointMounted(ctx: Context, endpoint: string): boolean {
  try {
    const typert = (ctx as unknown as { typert?: { local?: { get?: (key: string) => unknown } } }).typert
    const getter = typert?.local?.get
    if (typeof getter !== 'function') return true
    return getter.call(typert?.local, endpoint) !== undefined
  } catch {
    return true
  }
}













export interface Config {

  relay?: boolean

  autoTunnel?: boolean

  tunnelToken?: string

  publicBaseUrl?: string

  profile?: string

  lanBind?: boolean
  transportMdns?: boolean
  transportNat?: boolean

  ingressSync?: boolean

  cfApiToken?: string

  cfAccountId?: string

  cfTunnelId?: string


  relayControlUrl?: string


  relayPublicSuffix?: string


  relaySecondaryControlUrl?: string


  relaySecondaryPublicSuffix?: string

  relaySchedule?: boolean
}

export interface ResolvedBridgeConfig {
  relay: boolean
  autoTunnel: boolean
  tunnelToken: string | undefined
  publicBaseUrl: string | undefined
  profile: string
  lanBind: boolean | undefined
  transportMdns?: boolean
  transportNat?: boolean
  ingressSync: boolean
  cfApiToken: string | undefined
  cfAccountId: string | undefined
  cfTunnelId: string | undefined
  relayControlUrl: string
  relayPublicSuffix: string
  relaySecondaryControlUrl: string | undefined
  relaySecondaryPublicSuffix: string | undefined
}

function configFieldsOf(raw: unknown): Record<string, unknown> {
  return typeof raw === 'object' && raw !== null ? raw as Record<string, unknown> : {}
}

function booleanField(fields: Record<string, unknown>, key: string, fallback: boolean): boolean {
  const value = fields[key]
  if (typeof value === 'boolean') return value
  if (value === 'true') return true
  if (value === 'false') return false
  return fallback
}

function optionalBooleanField(fields: Record<string, unknown>, key: string): boolean | undefined {
  const value = fields[key]
  if (typeof value === 'boolean') return value
  if (value === 'true') return true
  if (value === 'false') return false
  return undefined
}

function optionalTextField(fields: Record<string, unknown>, key: string): string | undefined {
  const value = fields[key]
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed === '' ? undefined : trimmed
}

export function resolveBridgeConfig(raw: unknown, env: NodeJS.ProcessEnv = process.env): ResolvedBridgeConfig {
  const fields = configFieldsOf(raw)
  return {
    relay: booleanField(fields, 'relay', true),
    autoTunnel: booleanField(fields, 'autoTunnel', false),
    tunnelToken: optionalTextField(fields, 'tunnelToken'),
    publicBaseUrl: optionalTextField(fields, 'publicBaseUrl'),
    profile: optionalTextField(fields, 'profile') ?? (env.DSH_PROFILE?.trim() || 'desktop'),
    lanBind: optionalBooleanField(fields, 'lanBind'),
    ...(booleanField(fields, 'transportMdns', false) ? { transportMdns: true } : {}),
    ...(booleanField(fields, 'transportNat', false) ? { transportNat: true } : {}),
    ingressSync: booleanField(fields, 'ingressSync', false),
    cfApiToken: optionalTextField(fields, 'cfApiToken'),
    cfAccountId: optionalTextField(fields, 'cfAccountId'),
    cfTunnelId: optionalTextField(fields, 'cfTunnelId'),
    relayControlUrl: optionalTextField(fields, 'relayControlUrl') ?? RELAY_CONTROL_URL,
    relayPublicSuffix: optionalTextField(fields, 'relayPublicSuffix') ?? RELAY_BASE_SUFFIX,
    relaySecondaryControlUrl: optionalTextField(fields, 'relaySecondaryControlUrl'),
    relaySecondaryPublicSuffix: optionalTextField(fields, 'relaySecondaryPublicSuffix'),
  }
}

export const PORT_SETTLE_RETRY_MS = 1_000

export interface PortSettleTimer {
  setTimeout(fn: () => void, ms: number): unknown
  clearTimeout(handle: unknown): void
}

export interface PortSettleRetry {
  request(): boolean
  reset(): void
  dispose(): void
  readonly pending: boolean
}

const nodePortSettleTimer: PortSettleTimer = {
  setTimeout(fn: () => void, ms: number): unknown {
    const handle = setTimeout(fn, ms)
    handle.unref()
    return handle
  },
  clearTimeout(handle: unknown): void {
    clearTimeout(handle as NodeJS.Timeout)
  },
}

export function createPortSettleRetry(options: {
  onRetry: () => void
  retryMs?: number
  timer?: PortSettleTimer
  warn?: (message: string) => void
}): PortSettleRetry {
  const retryMs = options.retryMs ?? PORT_SETTLE_RETRY_MS
  const timer = options.timer ?? nodePortSettleTimer
  let handle: unknown
  let armed = false
  let disposed = false
  let warned = false
  const clear = (): void => {
    if (!armed) return
    armed = false
    timer.clearTimeout(handle)
    handle = undefined
  }
  return {
    request(): boolean {
      if (disposed || armed) return false
      if (!warned) {
        warned = true
        options.warn?.('the web server port is not bound yet — the tunnel, the lease and the LAN edge are planned once it settles')
      }
      armed = true
      handle = timer.setTimeout(() => {
        armed = false
        handle = undefined
        if (!disposed) options.onRetry()
      }, retryMs)
      return true
    },
    reset(): void {
      clear()
      warned = false
    },
    dispose(): void {
      disposed = true
      clear()
    },
    get pending(): boolean {
      return armed
    },
  }
}

export interface BridgeWiringFacts {
  readonly config: ResolvedBridgeConfig
  readonly gatePort: number | undefined
  readonly startupHost?: string
  readonly candidates?: readonly string[]
  readonly wildcardSupported?: boolean
  readonly remoteArmed?: boolean
  readonly standaloneActive?: boolean
}

export interface BridgeWiringPlan {
  readonly awaitPort: boolean
  readonly tunnel: TunnelPlan | undefined
  readonly claim: boolean
  readonly forward: ForwardPlan
  readonly ingress: IngressSyncInput
}

export function relayScheduleEnabledOf(rawConfig: unknown, env: NodeJS.ProcessEnv = process.env): boolean {
  const envValue = env.DSH_REMOTE_RELAY_SCHEDULE?.trim().toLowerCase()
  if (envValue !== undefined && envValue !== '') return envValue === 'on' || envValue === '1' || envValue === 'true' || envValue === 'yes'
  return booleanField(configFieldsOf(rawConfig), 'relaySchedule', true)
}

export function bridgeWiringPlanOf(facts: BridgeWiringFacts): BridgeWiringPlan {
  const config = facts.config
  const gatePort = facts.gatePort
  const capability: LanBindCapability = {
    wildcardSupported: facts.wildcardSupported === true,
    candidates: [...(facts.candidates ?? [])],
  }
  return {
    awaitPort: gatePort === undefined,
    tunnel: facts.standaloneActive === true ? undefined : (gatePort === undefined && config.autoTunnel ? undefined : tunnelPlanOf(config, gatePort)),
    claim: config.relay && facts.standaloneActive !== true && gatePort !== undefined
      && (facts.remoteArmed !== false || tunnelPlanOf(config, gatePort).mode !== 'off'),
    forward: forwardPlanOf(config.lanBind, facts.startupHost, capability),
    ingress: ingressInputOf({
      enabled: facts.standaloneActive !== true,
      ingressSync: config.ingressSync,
      autoTunnel: config.autoTunnel,
      ...(config.publicBaseUrl === undefined ? {} : { publicBaseUrl: config.publicBaseUrl }),
      ...(config.cfApiToken === undefined ? {} : { cfApiToken: config.cfApiToken }),
      ...(config.cfAccountId === undefined ? {} : { cfAccountId: config.cfAccountId }),
      ...(config.cfTunnelId === undefined ? {} : { cfTunnelId: config.cfTunnelId }),
    }, gatePort),
  }
}

export interface LeaseClaimer {
  claim(port: number | undefined, target?: string): boolean
  readonly key: string | undefined
  dispose(): void
}

export function createLeaseClaimer(options: {
  start: (input: { port: number }) => Promise<unknown>
  log?: (message: string) => void
}): LeaseClaimer {
  let claimedFor: string | undefined
  let disposed = false
  return {
    claim(port: number | undefined, target?: string): boolean {
      const key = relayClaimKeyOf(port, target)
      if (disposed || key === undefined || port === undefined) return false
      if (claimedFor === key) return false
      claimedFor = key
      Promise.resolve()
        .then(async () => await options.start({ port }))
        .catch((error: unknown) => {
          options.log?.('the lease claim did not land: ' + (error instanceof Error ? error.message : String(error)))
        })
      return true
    },
    get key(): string | undefined {
      return claimedFor
    },
    dispose(): void {
      disposed = true
    },
  }
}

export interface LeaseConnectorWants {
  readonly named: boolean
  readonly bridge: boolean
}

export function leaseConnectorWants(plan: TunnelPlan | undefined, claim: RelayClaim): LeaseConnectorWants {
  return {
    named: plan?.mode === 'quick' && claim.tunnel !== undefined,
    bridge: claim.bridge !== undefined,
  }
}

export function leaseConnectorSeams(options: {
  plan: () => TunnelPlan | undefined
  startNamed: (token: string, hostname: string) => void
  startBridge: (start: RelayBridgeStart) => void
  stopNamed?: () => void
  stopBridge?: () => void
  log?: (message: string) => void
}): RelayConnectorPairOptions {
  return {
    startNamed(token: string, hostname: string): void {
      if (!leaseConnectorWants(options.plan(), { mode: 'named', hostname, tunnel: { id: '', token } }).named) {
        options.log?.('the lease names a tunnel but the plan runs none — no second cloudflared is started')
        return
      }
      options.startNamed(token, hostname)
    },
    startBridge(start: RelayBridgeStart): void {
      options.startBridge(start)
    },
    ...(options.stopNamed === undefined ? {} : { stopNamed: options.stopNamed }),
    ...(options.stopBridge === undefined ? {} : { stopBridge: options.stopBridge }),
  }
}


export interface RelayAnnounceFacts {
  readonly relay: boolean
  readonly mode: TunnelPlan['mode'] | undefined
  readonly url: string | undefined
}

export function relayAnnounceTargetOf(facts: RelayAnnounceFacts): string | undefined {
  if (!facts.relay || facts.mode !== 'quick') return undefined
  const url = facts.url?.trim()
  return url === undefined || url === '' ? undefined : url
}

export interface RelayAnnouncer {
  sync(facts: RelayAnnounceFacts): void
  readonly registered: string | undefined
  dispose(unregister?: boolean): void
}

export function createRelayAnnouncer(options: {
  identity: () => RelayIdentity | undefined
  registrar?: (identity: RelayIdentity, onState: (state: RelayState) => void) => RelayRegistrar
  controlUrl?: string
  publicSuffix?: string
  log?: (message: string) => void
}): RelayAnnouncer {
  const build = options.registrar
    ?? ((identity: RelayIdentity, onState: (state: RelayState) => void) => new RelayRegistrar(identity, onState, {
      registerUrl: relayControlEndpointOf('register', options.controlUrl),
      unregisterUrl: relayControlEndpointOf('unregister', options.controlUrl),
      publicSuffix: options.publicSuffix,
    }))
  let registrar: RelayRegistrar | undefined
  let attempted: string | undefined
  let registered: string | undefined
  let disposed = false

  const ensure = (): RelayRegistrar | undefined => {
    if (registrar !== undefined) return registrar
    const identity = options.identity()
    if (identity === undefined) return undefined
    registrar = build(identity, (state: RelayState) => {
      if (state.state !== 'running' && state.state !== 'registering') registered = undefined
    })
    return registrar
  }

  const withdraw = (live: RelayRegistrar): void => {
    void live.unregister().catch((error: unknown) => {
      options.log?.('the relay registry row could not be withdrawn: '
        + (error instanceof Error ? error.message : String(error)))
    })
  }

  return {
    sync(facts: RelayAnnounceFacts): void {
      if (disposed) return
      if (!facts.relay) {
        const live = registrar
        registrar = undefined
        attempted = undefined
        registered = undefined
        if (live === undefined) return
        withdraw(live)
        live.dispose()
        return
      }
      const target = relayAnnounceTargetOf(facts)
      if (target === undefined || target === attempted) return
      const live = ensure()
      if (live === undefined) return
      attempted = target
      void live.announce(target).then((base) => {
        if (base !== undefined) registered = target
      }).catch((error: unknown) => {
        options.log?.('the relay registration did not land: '
          + (error instanceof Error ? error.message : String(error)))
      })
    },
    get registered(): string | undefined {
      return registered
    },
    dispose(unregister = false): void {
      if (disposed) return
      disposed = true
      const live = registrar
      registrar = undefined
      attempted = undefined
      registered = undefined
      if (live === undefined) return
      if (unregister) withdraw(live)
      live.dispose()
    },
  }
}


export interface RelayHalfSwitch {
  off(): void
  dispose(): void
}

export function createRelayHalfSwitch(parts: {
  announcer: RelayAnnouncer
  pair?: () => { release(): Promise<void>; dispose(): void } | undefined
  log?: (message: string) => void
}): RelayHalfSwitch {
  let retired = false
  return {
    off(): void {
      if (retired) return
      retired = true
      parts.announcer.sync({ relay: false, mode: undefined, url: undefined })
      const pair = parts.pair?.()
      if (pair === undefined) return
      void Promise.resolve()
        .then(async () => { await pair.release() })
        .catch((error: unknown) => {
          parts.log?.('the relay lease could not be released: '
            + (error instanceof Error ? error.message : String(error)))
        })
        .finally(() => { pair.dispose() })
    },
    dispose(): void {
      if (retired) return
      retired = true
      parts.announcer.dispose()
    },
  }
}

export interface LivePublicOriginFacts {
  readonly lease: { readonly mode: RelayConnectorMode; readonly hostname: string } | undefined
  readonly registered: string | undefined
  readonly tunnel: { readonly phase: TunnelPhase; readonly url?: string } | undefined
}

export function livePublicOriginOf(facts: LivePublicOriginFacts): string | undefined {
  const lease = facts.lease
  if (lease !== undefined && (lease.mode !== 'quick' || facts.registered !== undefined)) {
    return 'https://' + lease.hostname
  }
  const tunnel = facts.tunnel
  return tunnel !== undefined && tunnel.phase === 'running' ? tunnel.url : undefined
}

export function lanOriginOf(forward: LanForwardState | undefined): { address: string; port: number } | undefined {
  if (forward === undefined || !forward.listening) return undefined
  const address = forward.address?.trim()
  const port = forward.port
  if (address === undefined || address === '' || port === undefined || !Number.isFinite(port)) return undefined
  return { address, port }
}

export function lanBindCapabilityOf(configOf?: ConfigSchemaFactory): LanBindCapability {
  return { wildcardSupported: wildcardBindSupported(configOf), candidates: lanIPv4Addresses() }
}

export function lanBasesOf(host: string | undefined, port: number): { address: string; base: string }[] {
  if (typeof host !== 'string' || !isLanReachableBind(host)) return []
  const addresses = isWildcardLiteral(host)
    ? lanIPv4Addresses()
    : [bindUrlHostOf(host)].filter((address): address is string => address !== undefined && address !== '')
  return addresses.map(address => ({ address, base: 'http://' + address + ':' + String(port) }))
}

export interface LanBindFrameInput {
  profile: string
  setting: boolean | undefined
  blockHost: string | undefined
  bindHost: string | undefined
  forward: LanForwardState
  forwardReason: ForwardStopReason | undefined
  legacyBlockRemoved: boolean
  port: number | undefined
  wildcardSupported: boolean
  candidates: string[]
  startupHost: string | undefined
}

export function lanBindFrameOf(
  input: LanBindFrameInput,
  firewallOf: (port: number, lanOn: boolean) => FirewallSummary = firewallSummary,
): Record<string, unknown> {
  const capability: LanBindCapability = {
    wildcardSupported: input.wildcardSupported,
    candidates: input.candidates,
  }
  const plan = forwardPlanOf(input.setting, input.startupHost, capability)
  const reachHost = input.forward.listening ? input.forward.address : input.bindHost
  return {
    profile: input.profile,
    setting: input.setting ?? null,
    blockHost: input.blockHost ?? null,
    bindHost: reachHost,
    localBindHost: input.bindHost ?? null,
    port: input.port,
    lanUrls: input.port !== undefined
      ? lanBasesOf(reachHost, input.port).map(entry => entry.base)
      : [],
    firewall: input.port !== undefined
      ? firewallOf(input.port, isLanReachableBind(reachHost))
      : { ok: true, managed: false },
    platform: process.platform,
    desiredHost: plan.host ?? null,
    wildcardSupported: input.wildcardSupported,
    supportedHosts: input.candidates,
    lanBlocked: plan.reason === 'no-address',
    pendingRestart: false,
    legacyBlockRemoved: input.legacyBlockRemoved,
    forward: {
      listening: input.forward.listening,
      host: input.forward.address ?? null,
      port: input.forward.port ?? null,
      reason: input.forward.listening ? null : (input.forwardReason ?? null),
      error: input.forward.error ?? null,
    },
  }
}

export interface LegacyBlockCleaner {
  run(): void
  readonly cleanup: LegacyBlockCleanup | undefined
}

export function createLegacyBlockCleaner(options: {
  profile: () => string
  remove?: (profile: string) => LegacyBlockCleanup
  defer?: (fn: () => void) => void
  log?: (message: string) => void
}): LegacyBlockCleaner {
  const remove = options.remove ?? ((profile: string): LegacyBlockCleanup => removeManagedBlock(profile))
  const defer = options.defer ?? ((fn: () => void): void => { setImmediate(fn) })
  let started = false
  let cleanup: LegacyBlockCleanup | undefined
  return {
    run(): void {
      if (started) return
      started = true
      defer(() => {
        try {
          cleanup = remove(options.profile())
        } catch (error) {
          options.log?.('the legacy lan-bind block could not be removed: ' + (error instanceof Error ? error.message : String(error)))
        }
      })
    },
    get cleanup(): LegacyBlockCleanup | undefined {
      return cleanup
    },
  }
}

export interface BridgeIngressStack {
  readonly ingress?: { dispose(): void }
  readonly forwarder?: { stop(): unknown }
  readonly connectors?: { dispose(): void }
  readonly tunnel?: { dispose(): void }
  readonly gate?: { stop(): void }
}

export function disposeBridgeStack(stack: BridgeIngressStack, log?: (message: string) => void): string[] {
  const steps: [keyof BridgeIngressStack, () => void][] = [
    ['ingress', () => { stack.ingress?.dispose() }],
    ['forwarder', () => {
      void Promise.resolve()
        .then(async () => await stack.forwarder?.stop())
        .catch((reason: unknown) => {
          log?.('the LAN forwarder did not stop cleanly: '
            + (reason instanceof Error ? reason.message : String(reason)))
        })
    }],
    ['connectors', () => { stack.connectors?.dispose() }],
    ['tunnel', () => { stack.tunnel?.dispose() }],
    ['gate', () => { stack.gate?.stop() }],
  ]
  const released: string[] = []
  for (const [name, release] of steps) {
    if (stack[name] === undefined) continue
    try {
      release()
    } catch (error) {
      log?.('the ingress stack member ' + name + ' did not release cleanly: ' + (error instanceof Error ? error.message : String(error)))
    }
    released.push(name)
  }
  return released
}

function webServerFacts(server: { getOrigin?: () => string; port?: number }): { host: string; port: number | undefined } {
  const port = livePortOf(server.port)
  let host = '127.0.0.1'
  try {
    const name = new URL(server.getOrigin?.() ?? '').hostname
    if (name !== '' && !isWildcardLiteral(name)) host = name
  } catch {
  }
  return { host, port }
}

function hostService<T>(ctx: Context, name: string): T | undefined {
  const get = (ctx as { get?: (key: string) => unknown }).get
  return typeof get === 'function' ? get.call(ctx, name) as T | undefined : undefined
}

function relayIdentityOf(profile: string, log: (message: string) => void): RelayIdentity | undefined {
  try {
    return loadRelayIdentity(profile)
  } catch (error) {
    log('the relay identity could not be read, so the relay half stays off: ' + String(error))
    return undefined
  }
}

function existingRelayIdentityOf(profile: string, log: (message: string) => void): RelayIdentity | undefined {
  try {
    return readExistingRelayIdentity(profile)
  } catch (error) {
    log('the relay identity could not be read, so the previous registration stays as it is: ' + String(error))
    return undefined
  }
}

export async function retireStaleRelayHalfOf(parts: {
  identity: RelayIdentity
  controlUrl?: string
  log?: (message: string) => void
}): Promise<void> {
  try {
    await unregisterRelay(parts.identity, relayControlEndpointOf('unregister', parts.controlUrl))
  } catch (error) {
    parts.log?.('the previous relay registration could not be withdrawn: '
      + (error instanceof Error ? error.message : String(error)))
  }
  try {
    await releaseRelayLease(parts.identity, { url: relayControlEndpointOf('release', parts.controlUrl) })
  } catch (error) {
    parts.log?.('the previous relay lease could not be released: '
      + (error instanceof Error ? error.message : String(error)))
  }
}

export function relayStateLine(state: RelayPairState): string | undefined {
  if (state.state === 'claimed') return 'claimed ' + state.mode + ' ' + state.hostname
  if (state.state === 'failed') return 'failed ' + state.error
  return undefined
}

export function relayBridgeStateLine(state: RelayBridgeState): string | undefined {
  if (state.state === 'connected') return 'connected ' + state.instance
  if (state.state === 'failed') return 'failed ' + state.error
  return undefined
}

export function createDedupedStateLogger<T>(
  prefix: string,
  lineOf: (state: T) => string | undefined,
  log: (message: string) => void,
): (state: T) => void {
  let lastLine: string | undefined
  return (state: T): void => {
    const line = lineOf(state)
    if (line === undefined || line === lastLine) return
    lastLine = line
    log(prefix + line)
  }
}

function applyImpl(ctx: Context, config?: unknown): void {
  const log = (message: string): void => { console.log(`[remote-bridge] ${message}`) }

  const settings = resolveBridgeConfig(config)
  const standaloneShared: { gatePort?: number } = {}
  const standaloneHooks: { onActivate?: () => Promise<void> | void; onDeactivate?: () => Promise<void> | void } = {}
  let standaloneHubRef: BridgeHub | undefined
  const standaloneManager = new StandaloneRelayManager({
    profile: settings.profile,
    gatePort: () => standaloneShared.gatePort,
    hasUnconfirmedWrites: () => (standaloneHubRef?.unconfirmedWrites() ?? 0) > 0,
    relayScheduleEnabled: relayScheduleEnabledOf(config),
    onActivate: async () => { await standaloneHooks.onActivate?.() },
    onDeactivate: async () => { await standaloneHooks.onDeactivate?.() },
    log: message => { log('standalone relay: ' + message) },
  })
  const roster = new DeviceRoster({ file: join(dshHome(), ROSTER_PATH), log })


  const modelEfforts = new ModelEffortPreferences({ file: join(dshHome(), EFFORT_PATH), log })
  const pairing = new PairingService()
  const approvals = new ApprovalRegistry()



  const ownerPeer = createOwnerPeer(ctx)
  const questions = new QuestionClaims({ gateway: ctx.typertGateway, peer: ownerPeer, log })


  const ui = new UiCards()


  const jobs = new JobRoster({ faces: () => jobFaces(ctx), log })
  const sessionMeta = new SessionMeta(() => sessionMetaFaces(ctx), () => Date.now(), log)






  const usageRoutes = new LoopbackUsage({ origin: () => hostWebOrigin(ctx.webServer), log })
  const usageStats = new UsageStatsReader({ transport: () => usageRoutes, now: () => Date.now(), log })
  const usage = new UsageService({ faces: () => usageFaces(ctx, ownerPeer, log), now: () => Date.now(), stats: usageStats, log })





  const apns = apnsConfigFromEnv()
  const relayUrl = relayUrlFromEnv()



  const apnsSender = apns === undefined ? undefined : new ApnsSender({ config: apns, log })




  // Relay is constructed unconditionally (no I/O until called) so Android can ride the relay even when APNs is configured.
  const relaySender = new RelaySender({ url: relayUrl })
  const fcmConfig = fcmConfigFromEnv()
  const fcmSender = fcmConfig === undefined ? undefined : new FcmSender({ config: fcmConfig, log })
  const liveActivitySender = apnsSender ?? relaySender
  const pushSender = new PlatformPushSender({
    ...(apnsSender === undefined ? {} : { apns: apnsSender }),
    ...(fcmSender === undefined ? {} : { fcm: fcmSender }),
    relay: relaySender,
  })
  const pushMode: PushRoute = apnsSender === undefined ? 'relay' : 'direct'
  const relayArmed = (): boolean => roster.relayTargets().length > 0





  const pushTargets = () => roster.pushTargets().filter(({ push: registration }) => {
    if (registration.platform === 'android') return fcmSender !== undefined || (registration.relayToken !== undefined && registration.relayToken !== '')
    return apnsSender !== undefined || (registration.relayToken !== undefined && registration.relayToken !== '')
  })



  const pushChannelDescription = (): PushChannelDescription => {
    const route = pushRouteOf(apnsSender !== undefined, relayArmed())
    if (route === 'direct') return { route, ...(apns === undefined ? {} : { keyId: apns.keyId, teamId: apns.teamId }) }
    return route === 'relay' ? { route, relayUrl } : { route }
  }
  const pushStartedAt = Date.now()
  const hostTag = bridgeHostTag()
  const sessionFocus = new SessionFocusTracker(ctx, log)
  const push = new PushNotifier({
    startedAt: pushStartedAt,
    startupQuietMs: PUSH_STARTUP_QUIET_MS,
    isViewed: (sessionId: string) => sessionFocus.isViewed(sessionId),
    targets: () => pushTargets().map(({ push: registration, pushPrefs }) => ({
      deviceToken: registration.deviceToken,
      environment: registration.environment,
      bundle: registration.bundle,
      platform: registration.platform === 'android' ? 'android' : 'ios',
      ...(pushPrefs === undefined ? {} : { pushPrefs }),
      ...(registration.locale === undefined ? {} : { locale: registration.locale }),
      ...(registration.relayToken === undefined ? {} : { relayToken: registration.relayToken }),
    })),
    sender: pushSender,
    mode: pushMode,
    available: () => pushTargets().length > 0,
    hostTag,
    timeZone: localTimeZone(),
    retire: (target, failure) => {
      if (target.platform !== 'android' || failure.dead !== true) return
      void roster.removePush(target.deviceToken)
        .then(dropped => { if (dropped) watchers.sync() })
        .catch(() => undefined)
    },
    now: () => Date.now(),
    log,
  })




  const liveActivity = new LiveActivityNotifier({
    targets: () => pushTargets().flatMap(({ push: registration }) => (registration.liveActivityTokens ?? []).map(({ activityId, token, sessionId }) => ({
      activityId,
      token,


      ...(sessionId === undefined ? {} : { sessionId }),
      environment: registration.environment,
      bundle: registration.bundle,
      ...(registration.relayToken === undefined ? {} : { relayToken: registration.relayToken }),
    }))),
    sender: liveActivitySender,
    ...(apnsSender !== undefined ? {} : { available: relayArmed }),
    now: () => Date.now(),
    log,
    retire: async (activityId, token) => {
      const dropped = await roster.removeLiveActivityToken(activityId, token)


      if (dropped) watchers.sync()
      return dropped
    },
  })







  const turnEndQuiet = new TurnEndQuietGate({
    push,
    liveActivity,
    probe: sessionQuietProbe({ gateway: ctx.typertGateway, peer: ownerPeer, jobs }),
    reportAfterMs: turnEndQuietMaxWait(),
    log,
  })




  const watchedSessions = (): readonly string[] => {
    const sessions = new Set<string>()
    for (const { push: registration } of pushTargets()) {
      for (const token of registration.liveActivityTokens ?? []) {
        if (token.sessionId !== undefined) sessions.add(token.sessionId)
      }
    }
    return [...sessions]
  }
  const watchers = new StandingWatchers({
    gateway: ctx.typertGateway,
    peer: ownerPeer,
    sessions: watchedSessions,



    liveActivity,
    push,
    turnEndQuiet,
    log,
  })
  const permissions = new SessionPermissions(() => permissionFaces(ctx), log)








  const squads = new LoopbackSquads({
    origin: () => {
      try {
        return ctx.webServer.getOrigin()
      } catch {
        return undefined
      }
    },
    ledgerDirectory: () => join(dshHome(), 'dsh-agents'),
    log,
  })
  const extensions = new RemoteBridgeRegistry()










  const secondaryWiring = relaySecondaryOf(settings)
  const liveSecondary: { half?: RelaySecondaryHalf } = {}
  const relayFace: RelayTierFace | undefined = secondaryWiring === undefined || !settings.relay
    ? undefined
    : {
      origin: () => standaloneManager.isStandaloneActive() ? undefined : liveSecondary.half?.origin(),
      grantLanded: () => {
        if (standaloneManager.isStandaloneActive()) return


        void liveSecondary.half?.grantReceived().catch((error: unknown) => {
          log('the second meeting point claim did not land: '
            + (error instanceof Error ? error.message : String(error)))
        })
      },
    }



  const liveIngress: {
    tunnel?: TunnelPool
    pair?: RelayConnectorPair
    registered?: () => string | undefined

    forward?: () => LanForwardState

    armRelay?: () => void
  } = {}


  let pairingRequested = false
  const isRemoteArmed = (): boolean => pairingRequested || roster.devices().length > 0
  const wakeRelay = (): void => {
    pairingRequested = true
    liveIngress.armRelay?.()
  }

  let mappedRoute: MappedRoute | undefined
  const configuredDirect = process.env.DSH_REMOTE_DIRECT_ORIGINS ?? ''
  const routeCatalog = createRouteCatalog({
    file: join(dshHome(), 'remote-bridge', 'transport.pk8'),
    lan: () => lanOriginOf(liveIngress.forward?.()),
    get directOrigins() {
      const mapped = mappedRoute?.origin()
      return mapped === undefined ? configuredDirect : mapped + ',' + configuredDirect
    },
    tunnelOrigins: () => liveIngress.tunnel?.origins ?? [],
    log,
  })
  const hub = new BridgeHub({
    routeCatalog,
    standaloneProviderActive: () => standaloneManager.isStandaloneActive(),
    relayScheduleEnabled: () => standaloneManager.relayScheduleEnabled(),
    extensions,
    gateway: ctx.typertGateway,
    pairing,
    roster,
    modelEfforts,
    busyEnter: () => busyEnterBehavior(optionalService<SettingsFace>(ctx, 'settings')),
    approvals,
    questions,
    ui,
    jobs,
    sessionMeta,
    usage,
    permissions,
    ownerPeer,
    squads,
    push,
    liveActivity,
    turnEndQuiet,
    onPushRegistered: () => { watchers.sync() },
    lineageOf: sessionLineageOf(ctx),
    ops: {
      ...(hostTag === undefined ? {} : { hostTag }),
      hasEndpoint: (endpoint: string) => endpointMounted(ctx, endpoint),
      canDeleteSessions: () => sessionMeta.canDeleteSessions(),
      pushMode,
    },
    ...(relayFace === undefined ? {} : { relay: relayFace }),
    onDeviceEnrolled: () => { wakeRelay() },
    now: () => Date.now(),
    clientTimeZone: localTimeZone,
    log,
  })




  standaloneHubRef = hub
  if (typeof (ctx as { provide?: unknown }).provide === 'function') {
    ctx.provide(REMOTE_BRIDGE_SERVICE, createRemoteBridgeFace(extensions, hub))
  }









  const realtimeOrigin = (): string | undefined => livePublicOriginOf({
    lease: liveIngress.pair?.lease,
    registered: liveIngress.registered?.(),
    tunnel: liveIngress.tunnel?.info,
  })






  const lanOrigin = (): { address: string; port: number } | undefined => lanOriginOf(liveIngress.forward?.())

  let desktopQUIC: DesktopQUIC | undefined
  ctx.effect(() => {
    desktopQUIC = startDirectQUIC(process.env, log)
    const upgradeRoute: Parameters<typeof ctx.webServer.registerUpgrade>[0] & {
      readonly auth?: 'anonymous' | 'required' | 'deny'
    } = {
      path: WS_PATH,


      auth: 'anonymous',
      handler: makeUpgradeHandler(hub, roster, log, pairing, false, desktopQUIC, () => standaloneManager.pairFacts().ready, () => standaloneManager.isStandaloneActive()),
    }
    const disposeUpgrade = ctx.webServer.registerUpgrade(upgradeRoute)
    const disposeRoute = ctx.webServer.register(makePairTokenRoute({
      pairing,
      log,


      realtime: realtimeOrigin,
      lan: lanOrigin,
      onPairTokenIssued: () => { wakeRelay() },
      standalone: () => standaloneManager.pairFacts(),
    }))
    const disposeStandaloneRoutes = makeStandaloneManagementRoutes(standaloneManager).map(route => ctx.webServer.register(route))
    log(`protocol v1 listening on ${WS_PATH}`)



    void roster.load()
      .then(() => {
        watchers.sync()
        if (roster.devices().length > 0) liveIngress.armRelay?.()
      })
      .catch(() => undefined)
      .finally(() => { log(pushChannelLine(pushChannelDescription())) })
    return () => {
      disposeUpgrade()
      disposeRoute()
      for (const dispose of disposeStandaloneRoutes) dispose()
      sessionFocus.dispose()
      watchers.dispose()
      turnEndQuiet.dispose()
      hub.dispose()
      desktopQUIC?.stop()
      desktopQUIC = undefined
      jobs.dispose()
    }
  }, 'remote-bridge: protocol v1 routes')

  ctx.effect(() => () => { standaloneManager.dispose() }, 'remote-bridge: standalone relay')





  ctx.effect(() => {
    const disposeTool = ctx.tools.register(createUiPresentTool({
      present: async (card, signal) => await hub.present(card, signal),
    }))
    log('model tool ui_present registered')
    return () => { disposeTool() }
  }, 'remote-bridge: ui_present tool')





  ctx.effect(() => {
    const forwarder = new LanForwarder()

    liveIngress.forward = () => forwarder.snapshot()
    liveIngress.armRelay = () => {
      if (disposed || gatePort === undefined || !settings.relay || standaloneManager.isStandaloneActive()) return
      ensureRelay()
      claimer?.claim(gatePort, tunnel.info.url)


      void roster.load().then(() => secondary?.claim()).catch(() => undefined)
      liveIngress.pair = relayPair
    }
    const tunnel = new TunnelPool(tunnelCopies(process.env.DSH_REMOTE_TUNNEL_COPIES))
    const ingress = new IngressSync()

    const namedConnector = createNamedRelayConnector()

    const runner = createRelayBridgeRunner({
      onState: createDedupedStateLogger('relay bridge: ', relayBridgeStateLine, log),
    })
    const cleaner = createLegacyBlockCleaner({ profile: () => settings.profile, log })
    let plan: TunnelPlan | undefined
    let relayPair: RelayConnectorPair | undefined

    let secondary: RelaySecondaryHalf | undefined
    let claimer: LeaseClaimer | undefined
    let relayIdentity: RelayIdentity | undefined






    const identityOf = (): RelayIdentity | undefined => {
      relayIdentity ??= relayIdentityOf(settings.profile, log)
      return relayIdentity
    }




    const announcer = createRelayAnnouncer({
      identity: identityOf,
      controlUrl: settings.relayControlUrl,
      publicSuffix: settings.relayPublicSuffix,
      log,
    })



    const relayHalf = createRelayHalfSwitch({
      announcer,
      pair: () => {
        const halves = [relayPair, secondary].filter((half): half is RelayConnectorPair | RelaySecondaryHalf => half !== undefined)
        if (halves.length === 0) return undefined
        return {
          async release(): Promise<void> {
            for (const half of halves) await half.release()
          },
          dispose(): void {
            for (const half of halves) half.dispose()
          },
        }
      },
      log,
    })
    liveIngress.registered = () => announcer.registered


    tunnel.onPhase((info) => {
      announcer.sync({
        relay: settings.relay && !standaloneManager.isStandaloneActive(),
        mode: plan?.mode,
        url: info.phase === 'running' ? info.url : undefined,
      })
    })







    const ensureRelay = (): void => {
      if (relayPair !== undefined || claimer !== undefined || !settings.relay || standaloneManager.isStandaloneActive()) return
      const identity = identityOf()
      if (identity === undefined) return
      relayPair = new RelayConnectorPair(identity, {
        ...leaseConnectorSeams({
          plan: () => plan,
          startNamed: (token, hostname) => { namedConnector.start(token, hostname) },
          startBridge: (start) => { runner.start(start) },
          stopNamed: () => { namedConnector.stop() },
          stopBridge: () => { runner.stop() },
          log,
        }),
        controlUrl: settings.relayControlUrl,
        onState: createDedupedStateLogger('relay lease: ', relayStateLine, log),
      })
      claimer = createLeaseClaimer({
        start: async (input) => { await relayPair?.start({ port: input.port, pluginVersion: readPluginVersion() }) },
        log,
      })
      ensureSecondary(identity)
    }








    const ensureSecondary = (identity: RelayIdentity): void => {
      if (secondary !== undefined || secondaryWiring === undefined || standaloneManager.isStandaloneActive()) return

      const secondaryRunner = createRelayBridgeRunner({
        stateFile: relaySecondaryBridgeStateFile(),
        onState: (state) => {
          log('relay secondary bridge: ' + state.state + (state.state === 'failed' ? ' ' + state.error : ''))



          if (state.state === 'failed') secondary?.connectorFailed(state.error)
        },
      })
      secondary = createRelaySecondaryHalf({
        identity,
        controlUrl: secondaryWiring.controlUrl,
        publicSuffix: secondaryWiring.publicSuffix,
        grant: () => roster.relayGrant()?.grant,
        port: () => gatePort,
        pluginVersion: () => readPluginVersion(),
        startBridge: (start) => { secondaryRunner.start(start) },
        stopBridge: () => { secondaryRunner.stop() },
        onState: (state) => { log('relay secondary lease: ' + relayStateLine(state)) },
      })
      liveSecondary.half = secondary
    }
    let gate: IngressGate | undefined
    let gatePort: number | undefined
    let disposed = false
    let lastFirewall: AppliedFirewallState | undefined








    let stopDiscovery: (() => void) | undefined
    let forwardEpoch = 0
    let lanRenewal: NodeJS.Timeout | undefined
    const applyForward = (forward: ForwardPlan, wsPort: number, upstreamPort: number): void => {
      const epoch = ++forwardEpoch
      stopDiscovery?.()
      stopDiscovery = undefined
      mappedRoute?.stop()
      mappedRoute = undefined
      if (forward.host === undefined) {
        void forwarder.stop()
      } else {
        void forwarder.start(forward.host, wsPort, upstreamPort).then((state) => {
          if (disposed || epoch !== forwardEpoch) return
          if (settings.transportNat && state.listening && state.address) {
            mappedRoute = startMappedRoute({ address: state.address, env: process.env, log,
              upgrade: makeUpgradeHandler(hub, roster, log, pairing, true, desktopQUIC),
            })
          }
          if (settings.transportMdns && state.listening) {
            const endpoint = lanOriginOf(state)
            const directory = routeCatalog()
            if (endpoint && typeof directory?.hostIdentity === 'string' && Array.isArray(directory.candidates) &&
              directory.candidates.some(item => item.tier === 0)) {
              stopDiscovery = advertiseRoute({ ...endpoint, identity: directory.hostIdentity }, log)
            }
          }
          log(state.listening
            ? 'LAN edge listening on ' + String(state.address) + ':' + String(state.port)
              + ' -> gate ' + String(state.upstreamPort)
            : 'LAN edge could not listen on ' + forward.host + ' (' + (state.error ?? 'unknown error')
              + '); loopback access is unaffected')
        })
      }
      if (settings.lanBind === undefined) return
      const next: AppliedFirewallState = { enabled: settings.lanBind === true, port: wsPort }
      if (!firewallActionNeeded(lastFirewall, next)) return
      const ok = next.enabled ? ensureFirewallRule(next.port) : removeFirewallRule(next.port)
      if (ok) {
        lastFirewall = next
      } else {
        log('the host firewall rule could not be updated (admin rights required on managed platforms)')
      }
    }





    const applyPlan = (wsPort: number): void => {
      const port = gatePort
      if (port === undefined || disposed) return
      const startup = hostService<StartupFacts>(ctx, 'webStartup')
      const next = bridgeWiringPlanOf({
        config: settings,
        gatePort: port,
        ...(startup?.host === undefined ? {} : { startupHost: startup.host }),
        candidates: privateLanCandidates(lanIPv4Addresses()),
        wildcardSupported: wildcardBindSupported(),
        remoteArmed: isRemoteArmed(),
        standaloneActive: standaloneManager.isStandaloneActive(),
      })
      plan = next.tunnel
      if (standaloneManager.isStandaloneActive()) {
        plan = undefined
        tunnel.stop()
        announcer.sync({ relay: false, mode: undefined, url: undefined })
      } else if (next.tunnel === undefined) {
        log('autoTunnel is on but the web server port is not bound yet — the quick tunnel starts once it settles')
      } else if (next.tunnel.mode === 'quick') {

        tunnel.start(next.tunnel.targetUrl)
        for (const ignored of next.tunnel.ignored) log('autoTunnel is on — ignoring the configured ' + ignored)
      } else if (next.tunnel.mode === 'named') {
        tunnel.start({ kind: 'named', token: next.tunnel.token, publicUrl: next.tunnel.publicUrl })
      } else {
        tunnel.stop()
        if (settings.tunnelToken !== undefined) {
          log('tunnelToken is set but publicBaseUrl is missing or not a valid URL — the named tunnel stays off')
        }
      }
      if (settings.relay && !standaloneManager.isStandaloneActive()) {


        announcer.sync({ relay: true, mode: next.tunnel?.mode, url: tunnel.info.url })
        if (next.claim) {



          ensureRelay()
          claimer?.claim(port, tunnel.info.url)



          void roster.load().then(() => secondary?.claim()).catch(() => undefined)
        }
      } else if (!settings.relay) {

        relayHalf.off()
      }
      applyForward(next.forward, wsPort, port)
      clearInterval(lanRenewal)
      if (settings.lanBind && next.forward.reason !== 'host-bind') {
        lanRenewal = setInterval(() => {
          if (disposed) return
          const current = forwarder.snapshot()
          let candidates: string[]
          try { candidates = privateLanCandidates(lanIPv4Addresses(), current.address) } catch { return }
          const desired = forwardPlanOf(true, startup?.host, { candidates, wildcardSupported: false })
          if (desired.host === (current.listening ? current.address : undefined)) return
          applyForward(desired, wsPort, port)
        }, 15_000)
        lanRenewal.unref()
      }

      ingress.schedule(next.ingress)
      liveIngress.pair = relayPair
      liveIngress.tunnel = tunnel
    }


    const start = async (): Promise<void> => {
      const facts = webServerFacts(ctx.webServer)
      if (facts.port === undefined) {
        retry.request()
        return
      }
      retry.reset()
      if (gate === undefined) {
        const created = createIngressGate({ upstreamHost: facts.host, upstreamPort: facts.port })
        try {
          gatePort = (await created.start()).port
          gate = created
          log('ingress gate listening on 127.0.0.1:' + String(gatePort) + ' -> '
            + facts.host + ':' + String(facts.port) + ' (only ' + WS_PATH + ')')
        } catch (error) {
          log('the ingress gate could not start: ' + String(error))
          return
        }
      }
      if (disposed) return
      applyPlan(facts.port)
      standaloneShared.gatePort = gatePort
      void standaloneManager.recover().catch(() => { log('standalone relay recovery did not complete') })
    }





    const retireStaleRelayHalf = (): void => {
      if (settings.relay) return
      const identity = existingRelayIdentityOf(settings.profile, log)
      if (identity === undefined) return
      log('relay is off at mount — withdrawing the registration the previous mount left and releasing its lease')
      void retireStaleRelayHalfOf({ identity, controlUrl: settings.relayControlUrl, log })
    }

    const retry = createPortSettleRetry({ onRetry: () => { void start() }, warn: log })

    cleaner.run()

    const stopOfficialForStandalone = async (): Promise<void> => {
      const previousPair = relayPair
      relayPair = undefined
      claimer = undefined
      liveIngress.pair = undefined
      const previousSecondary = secondary
      secondary = undefined
      liveSecondary.half = undefined
      announcer.sync({ relay: false, mode: undefined, url: undefined })
      tunnel.stop()
      if (previousPair !== undefined) {
        try { await previousPair.release() } catch { }
        previousPair.dispose()
      }
      if (previousSecondary !== undefined) {
        try { await previousSecondary.release() } catch { }
        previousSecondary.dispose()
      }
    }
    const resumeOfficialAfterStandalone = async (): Promise<void> => {
      if (disposed) return
      const currentFacts = webServerFacts(ctx.webServer)
      if (currentFacts.port !== undefined) {
        applyPlan(currentFacts.port)
      } else {
        announcer.sync({ relay: settings.relay, mode: plan?.mode, url: tunnel.info.url })
        if (settings.relay && gatePort !== undefined) {
          ensureRelay()
          claimer?.claim(gatePort, tunnel.info.url)
        }
        liveIngress.pair = relayPair
      }
    }
    standaloneHooks.onActivate = stopOfficialForStandalone
    standaloneHooks.onDeactivate = resumeOfficialAfterStandalone

    retireStaleRelayHalf()
    void start()

    return () => {
      disposed = true
      standaloneShared.gatePort = undefined
      standaloneHooks.onActivate = undefined
      standaloneHooks.onDeactivate = undefined
      stopDiscovery?.()
      mappedRoute?.stop()
      mappedRoute = undefined
      clearInterval(lanRenewal)
      retry.dispose()
      liveIngress.pair = undefined
      liveIngress.tunnel = undefined
      liveIngress.registered = undefined
      liveIngress.forward = undefined
      liveIngress.armRelay = undefined


      relayHalf.dispose()


      const connectors = [relayPair, secondary].filter((half): half is RelayConnectorPair | RelaySecondaryHalf => half !== undefined)
      disposeBridgeStack({
        ingress,
        forwarder,
        ...(connectors.length === 0 ? {} : {
          connectors: {
            dispose: () => {
              for (const half of connectors) {
                try {
                  half.dispose()
                } catch (error) {
                  log('a relay half did not release cleanly: '
                    + (error instanceof Error ? error.message : String(error)))
                }
              }
            },
          },
        }),
        tunnel,
        ...(gate === undefined ? {} : { gate }),
      }, log)
    }
  }, 'remote-bridge: ingress stack')



  ctx.on('session/event', (session, event) => { usage.record(session.id, event) })
  ;(ctx as unknown as { on: (name: string, listener: (sessionId: unknown) => void) => unknown }).on('api-session/removed', (sessionId) => {
    if (typeof sessionId === 'string' && sessionId !== '') hub.forgetSession(sessionId)
  })
  ctx.on('approval/request', (request, next) => hub.approve(request, next))
  ;(ctx as unknown as { on: (name: string, listener: () => void) => void }).on('schedule/changed', () => { hub.noteScheduleChanged() })





  ctx.on('user-questions/request', (request, next) => hub.question(request, next), { prepend: true })
}







export const apply = mountOnce('@linxin666/dsh-remote-bridge', applyImpl)
