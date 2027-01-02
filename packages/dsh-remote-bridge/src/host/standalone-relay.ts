import { randomBytes } from 'node:crypto'
import { lstatSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { dirname, join } from 'node:path'
import type { WebRoute } from '@deepseek-ai/dsh-host-webserver'
import { sameOriginLoopbackDenialOf } from '../core/loopback.ts'
import {
  STANDALONE_CLAIM_PATH,
  STANDALONE_HEALTH_PATH,
  STANDALONE_PIN_RE,
  STANDALONE_PROVIDER,
  STANDALONE_RELEASE_PATH,
  STANDALONE_INSTANCE_ID_RE,
  STANDALONE_LEASE_ID_RE,
  STANDALONE_ROUTE_ID_RE,
  STANDALONE_SECRET_RE,
  canonicalStandaloneOrigin,
  expectedStandaloneConnectorEndpoint,
  isCanonicalStandaloneOrigin,
  isStandaloneIpOrigin,
  parseStandaloneInvite,
  standaloneAuthorityOf,
  verifyStandaloneClaimResponse,
  verifyStandaloneHealthResponse,
  type VerifiedStandaloneClaim,
} from '../core/standalone.ts'
import { dshHome } from './dsh-home.ts'
import { generateRelayIdentity } from './relay-registry.ts'
import { RelayBridgeConnector, type RelayBridgeState, type RelayBridgeConnectorOptions } from './relay-bridge-connector.ts'
import {
  makeStandaloneWssSocketOpener,
  requestStandaloneJson,
  type StandaloneCaInput,
  type StandaloneJsonResponse,
} from './standalone-tls.ts'

export const STANDALONE_STATE_VERSION = 1
export const STANDALONE_REFRESH_MS = 6 * 60 * 60 * 1000
export const STANDALONE_ATTACH_TIMEOUT_MS = 15_000
export const STANDALONE_BASE_RETRY_MS = 30_000
export const STANDALONE_MAX_RETRY_MS = 300_000
export const STANDALONE_MAX_BODY_BYTES = 8 * 1024
export const STANDALONE_MAX_STATE_BYTES = 16 * 1024

export const STANDALONE_STATUS_PATH = '/remote-bridge/standalone'
export const STANDALONE_STAGE_PATH = '/remote-bridge/standalone/stage'
export const STANDALONE_CONFIRM_PATH = '/remote-bridge/standalone/confirm'
export const STANDALONE_CANCEL_PATH = '/remote-bridge/standalone/cancel'
export const STANDALONE_UNBIND_PATH = '/remote-bridge/standalone/unbind'

const ATTACH_AUTH_REFUSED_RE = /(?:refused with|upgrade answered) 40[13]\b/
const SAFE_DETAIL_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/

export type StandaloneProvider = typeof STANDALONE_PROVIDER | 'official'

export interface CompleteStoredLease {
  readonly id: string
  readonly secret: string
  readonly instanceId: string
  readonly publicOrigin: string
  readonly pin?: string
  readonly routeId: string
  readonly expiresAt: number
}

export interface PendingStoredLease {
  readonly id: string
  readonly secret: string
  readonly instanceId: string
  readonly publicOrigin: string
  readonly pin?: string
}

export interface StandalonePersistedState {
  readonly version: typeof STANDALONE_STATE_VERSION
  readonly activeProvider: StandaloneProvider
  readonly binding?: CompleteStoredLease
  readonly staged?: CompleteStoredLease
  readonly pending?: PendingStoredLease
}

export type StandalonePublicPhase =
  | 'idle'
  | 'verifying'
  | 'claiming'
  | 'attaching'
  | 'staged'
  | 'connected'
  | 'reconnecting'
  | 'expired'
  | 'failed'

export interface StandalonePublicLeaseView {
  readonly publicOrigin: string
  readonly instanceId: string
  readonly expiresAt: number
  readonly attached: boolean
  readonly leaseValid: boolean
}

export interface StandalonePublicStatus {
  readonly provider: StandaloneProvider
  readonly phase: StandalonePublicPhase
  readonly scheduleEnabled: boolean
  readonly active?: StandalonePublicLeaseView & { readonly routeId: string; readonly pin?: string }
  readonly staged?: StandalonePublicLeaseView
  readonly pending?: { readonly publicOrigin: string; readonly instanceId: string }
  readonly releasePending: boolean
  readonly writePending: boolean
  readonly error?: string
  readonly detail?: string
}

export interface StandaloneActionResult {
  readonly ok: boolean
  readonly code?: string
  readonly detail?: string
  readonly released?: boolean
  readonly status: StandalonePublicStatus
}

export interface StandalonePairFacts {
  readonly active: boolean
  readonly ready: boolean
  readonly publicOrigin?: string
  readonly routeId?: string
  readonly pin?: string
}

export interface StandaloneConnectorHandle {
  start(): void
  stop(): void
  readonly state: RelayBridgeState
}

export type StandaloneJsonTransport = (options: {
  readonly publicOrigin: string
  readonly path: string
  readonly method: 'GET' | 'PUT' | 'POST'
  readonly body?: string
  readonly pin?: string
  readonly timeoutMs?: number
  readonly maxBytes?: number
  readonly ca?: StandaloneCaInput
  readonly dialHost?: string
}) => Promise<StandaloneJsonResponse>

export interface StandaloneRelayManagerOptions {
  readonly profile: string
  readonly home?: string
  readonly now?: () => number
  readonly random?: (size: number) => Buffer
  readonly ca?: StandaloneCaInput
  readonly dialHost?: string
  readonly httpTimeoutMs?: number
  readonly releaseTimeoutMs?: number
  readonly attachTimeoutMs?: number
  readonly refreshMs?: number
  readonly baseRetryMs?: number
  readonly maxRetryMs?: number
  readonly relayScheduleEnabled?: boolean
  readonly gatePort?: () => number | undefined
  readonly hasUnconfirmedWrites?: () => boolean
  readonly onActivate?: () => Promise<void> | void
  readonly onDeactivate?: () => Promise<void> | void
  readonly connectorFactory?: (options: RelayBridgeConnectorOptions) => StandaloneConnectorHandle
  readonly requestJson?: StandaloneJsonTransport
  readonly log?: (message: string) => void
}

interface ConnectorSlot {
  handle?: StandaloneConnectorHandle
  attached: boolean
  gen: number
  key?: string
}

interface LeaseTimers {
  refresh?: NodeJS.Timeout
  retry?: NodeJS.Timeout
  expiry?: NodeJS.Timeout
}

type LeaseTarget = 'binding' | 'staged'
type ClaimAttempt =
  | { readonly kind: 'claimed'; readonly claim: VerifiedStandaloneClaim }
  | { readonly kind: 'refused'; readonly status: number; readonly error: string; readonly retryAfterMs?: number }
  | { readonly kind: 'invalid'; readonly code: string }

const TOP_STATE_KEYS = new Set(['version', 'activeProvider', 'binding', 'staged', 'pending'])

// Claim statuses 0, 429 and 5xx are ambiguous or temporary: the lease id may already occupy server capacity.
function isTransientClaimStatus(status: number): boolean {
  return status === 0 || status === 429 || status >= 500
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function safeDetail(value: unknown): string | undefined {
  return typeof value === 'string' && SAFE_DETAIL_RE.test(value) ? value : undefined
}

function validPin(value: unknown, publicOrigin: string): value is string | undefined {
  if (value === undefined) return true
  return typeof value === 'string' && STANDALONE_PIN_RE.test(value) && isStandaloneIpOrigin(publicOrigin)
}

function validIdentityFields(value: Record<string, unknown>): boolean {
  if (typeof value.id !== 'string' || !STANDALONE_LEASE_ID_RE.test(value.id)) return false
  if (typeof value.secret !== 'string' || !STANDALONE_SECRET_RE.test(value.secret)) return false
  if (typeof value.instanceId !== 'string' || !STANDALONE_INSTANCE_ID_RE.test(value.instanceId)) return false
  if (typeof value.publicOrigin !== 'string' || !isCanonicalStandaloneOrigin(value.publicOrigin)) return false
  return validPin(value.pin, value.publicOrigin)
}

function validCompleteLease(value: unknown): value is CompleteStoredLease {
  if (!isPlainObject(value) || !validIdentityFields(value)) return false
  if (typeof value.routeId !== 'string' || !STANDALONE_ROUTE_ID_RE.test(value.routeId)) return false
  return typeof value.expiresAt === 'number' && Number.isSafeInteger(value.expiresAt) && value.expiresAt > 0
}

function validPendingLease(value: unknown): value is PendingStoredLease {
  return isPlainObject(value) && validIdentityFields(value)
}

function leaseKeyOf(lease: { readonly id: string; readonly instanceId: string; readonly publicOrigin: string }): string {
  return lease.instanceId + '|' + lease.id + '|' + lease.publicOrigin
}

function cleanPinField(lease: { readonly pin?: string }): { pin?: string } {
  return lease.pin === undefined ? {} : { pin: lease.pin }
}

function validatePersistedState(value: unknown): StandalonePersistedState | undefined {
  if (!isPlainObject(value)) return undefined
  for (const key of Object.keys(value)) if (!TOP_STATE_KEYS.has(key)) return undefined
  if (value.version !== STANDALONE_STATE_VERSION) return undefined
  if (value.activeProvider !== 'official' && value.activeProvider !== STANDALONE_PROVIDER) return undefined
  if (value.binding !== undefined && !validCompleteLease(value.binding)) return undefined
  if (value.staged !== undefined && !validCompleteLease(value.staged)) return undefined
  if (value.pending !== undefined && !validPendingLease(value.pending)) return undefined
  if (value.staged !== undefined && value.pending !== undefined) return undefined
  if (value.activeProvider === STANDALONE_PROVIDER && value.binding === undefined) return undefined
  const binding = value.binding as CompleteStoredLease | undefined
  const staged = value.staged as CompleteStoredLease | undefined
  const pending = value.pending as PendingStoredLease | undefined
  return {
    version: STANDALONE_STATE_VERSION,
    activeProvider: value.activeProvider,
    ...(binding === undefined ? {} : { binding }),
    ...(staged === undefined ? {} : { staged }),
    ...(pending === undefined ? {} : { pending }),
  }
}

export function standaloneStateFile(profile: string, home: string = dshHome()): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(profile)) {
    throw new Error('standalone relay: profile is not a safe path segment')
  }
  return join(home, 'remote-web-ui-standalone', profile + '.json')
}

type StateDirStatus = 'ok' | 'missing' | 'unsafe'

// Directory checks never follow symlinks and never chmod an existing directory: unsafe mode requires manual repair.
function stateDirStatus(dir: string): StateDirStatus {
  const st = lstatSync(dir, { throwIfNoEntry: false })
  if (st === undefined) return 'missing'
  if (!st.isDirectory() || st.isSymbolicLink()) return 'unsafe'
  if (process.platform !== 'win32' && (st.mode & 0o077) !== 0) return 'unsafe'
  return 'ok'
}

function readPersistedFile(file: string): { state?: StandalonePersistedState; corrupt: boolean } {
  try {
    if (stateDirStatus(dirname(file)) === 'unsafe') return { corrupt: true }
    const stat = lstatSync(file, { throwIfNoEntry: false })
    if (stat === undefined) return { state: { version: STANDALONE_STATE_VERSION, activeProvider: 'official' }, corrupt: false }
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > STANDALONE_MAX_STATE_BYTES) return { corrupt: true }
    if (process.platform !== 'win32' && (stat.mode & 0o077) !== 0) return { corrupt: true }
    const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'))
    const state = validatePersistedState(parsed)
    return state === undefined ? { corrupt: true } : { state, corrupt: false }
  } catch {
    return { corrupt: true }
  }
}

function writePersistedFile(file: string, state: StandalonePersistedState): void {
  const dir = dirname(file)
  const before = stateDirStatus(dir)
  if (before === 'unsafe') throw new Error('standalone relay: state directory is not a private non-symlink directory')
  if (before === 'missing') mkdirSync(dir, { recursive: true, mode: 0o700 })
  if (stateDirStatus(dir) !== 'ok') throw new Error('standalone relay: state directory is not a private non-symlink directory')
  const existing = lstatSync(file, { throwIfNoEntry: false })
  if (existing !== undefined && (existing.isSymbolicLink() || !existing.isFile())) {
    throw new Error('standalone relay: state file path is not a regular file')
  }
  const tmp = file + '.' + String(process.pid) + '.' + randomBytes(4).toString('hex') + '.tmp'
  try {
    writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n', { flag: 'wx', mode: 0o600 })
    renameSync(tmp, file)
  } catch (error) {
    try { unlinkSync(tmp) } catch { }
    throw error
  }
}

function clearTimer(timer: NodeJS.Timeout | undefined): undefined {
  if (timer !== undefined) clearTimeout(timer)
  return undefined
}

export class StandaloneRelayManager {
  readonly #options: StandaloneRelayManagerOptions
  readonly #file: string
  readonly #now: () => number
  readonly #random: (size: number) => Buffer
  readonly #requestJson: StandaloneJsonTransport
  readonly #log: (message: string) => void
  #persisted: StandalonePersistedState = { version: STANDALONE_STATE_VERSION, activeProvider: 'official' }
  #corrupt = false
  #bindingSlot: ConnectorSlot = { attached: false, gen: 0 }
  #stagedSlot: ConnectorSlot = { attached: false, gen: 0 }
  #bindingTimers: LeaseTimers = {}
  #stagedTimers: LeaseTimers = {}
  #bindingRetryAttempt = 0
  #stagedRetryAttempt = 0
  #stagePhase: 'verifying' | 'claiming' | 'attaching' | undefined
  #lastError: string | undefined
  #lastDetail: string | undefined
  #haltedBinding = false
  #tail: Promise<unknown> = Promise.resolve()
  #disposed = false

  constructor(options: StandaloneRelayManagerOptions) {
    this.#options = options
    this.#file = standaloneStateFile(options.profile, options.home)
    this.#now = options.now ?? (() => Date.now())
    this.#random = options.random ?? randomBytes
    this.#log = options.log ?? (() => {})
    this.#requestJson = options.requestJson ?? (async request => await requestStandaloneJson({
      publicOrigin: request.publicOrigin,
      path: request.path,
      method: request.method,
      timeoutMs: request.timeoutMs ?? this.#options.httpTimeoutMs ?? 10_000,
      ...(request.body === undefined ? {} : { body: request.body }),
      ...(request.pin === undefined ? {} : { pin: request.pin }),
      ...(request.maxBytes === undefined ? {} : { maxBytes: request.maxBytes }),
      ...(this.#options.ca !== undefined ? { ca: this.#options.ca } : {}),
      ...(this.#options.dialHost !== undefined ? { dialHost: this.#options.dialHost } : {}),
    }))
    const loaded = readPersistedFile(this.#file)
    if (loaded.corrupt || loaded.state === undefined) {
      this.#corrupt = true
      this.#lastError = 'state-corrupt'
      this.#log('standalone relay state file is unreadable or unsafe; standalone mode stays inactive until reviewed')
    } else {
      this.#persisted = loaded.state
    }
  }

  get corrupt(): boolean { return this.#corrupt }

  isStandaloneActive(): boolean {
    return this.#corrupt || this.#persisted.activeProvider === STANDALONE_PROVIDER
  }

  writePending(): boolean {
    return this.#options.hasUnconfirmedWrites?.() === true
  }

  relayScheduleEnabled(): boolean {
    return this.#options.relayScheduleEnabled !== false
  }

  pairFacts(): StandalonePairFacts {
    if (!this.isStandaloneActive()) return { active: false, ready: false }
    const binding = this.#persisted.binding
    if (binding === undefined) return { active: true, ready: false }
    const ready = this.#leaseValid(binding) && this.#bindingSlot.attached && this.#bindingSlot.handle?.state.state === 'connected'
    return {
      active: true,
      ready,
      publicOrigin: binding.publicOrigin,
      routeId: binding.routeId,
      ...(binding.pin === undefined ? {} : { pin: binding.pin }),
    }
  }

  status(): StandalonePublicStatus {
    const provider: StandaloneProvider = this.#corrupt ? STANDALONE_PROVIDER : this.#persisted.activeProvider
    const binding = this.#persisted.binding
    const staged = this.#persisted.staged
    const activeBinding = binding !== undefined && provider === STANDALONE_PROVIDER
    let phase: StandalonePublicPhase
    if (this.#corrupt) phase = 'failed'
    else if (this.#stagePhase !== undefined) phase = this.#stagePhase
    else if (this.#lastError !== undefined) phase = 'failed'
    else if (activeBinding && binding !== undefined) {
      if (!this.#leaseValid(binding)) phase = 'expired'
      else if (this.#bindingSlot.attached) phase = 'connected'
      else phase = 'reconnecting'
    } else if (staged !== undefined) {
      phase = this.#stagedSlot.attached ? 'staged' : 'attaching'
    } else {
      phase = 'idle'
    }
    return {
      provider,
      phase,
      scheduleEnabled: this.relayScheduleEnabled(),
      ...(activeBinding && binding !== undefined ? {
        active: {
          publicOrigin: binding.publicOrigin,
          instanceId: binding.instanceId,
          expiresAt: binding.expiresAt,
          attached: this.#bindingSlot.attached,
          leaseValid: this.#leaseValid(binding),
          routeId: binding.routeId,
          ...(binding.pin === undefined ? {} : { pin: binding.pin }),
        },
      } : {}),
      ...(staged !== undefined ? {
        staged: {
          publicOrigin: staged.publicOrigin,
          instanceId: staged.instanceId,
          expiresAt: staged.expiresAt,
          attached: this.#stagedSlot.attached,
          leaseValid: this.#leaseValid(staged),
        },
      } : {}),
      ...(this.#persisted.pending !== undefined ? {
        pending: { publicOrigin: this.#persisted.pending.publicOrigin, instanceId: this.#persisted.pending.instanceId },
      } : {}),
      releasePending: binding !== undefined && provider === 'official',
      writePending: this.writePending(),
      ...(this.#lastError !== undefined ? { error: this.#lastError } : {}),
      ...(this.#lastDetail !== undefined ? { detail: this.#lastDetail } : {}),
    }
  }

  async recover(): Promise<void> {
    await this.#serialize(async () => {
      if (this.#disposed || this.#corrupt) return
      if (this.#persisted.activeProvider === STANDALONE_PROVIDER && this.#persisted.binding !== undefined) {
        const binding = this.#persisted.binding
        this.#armLeaseTimers('binding')
        if (this.#leaseValid(binding)) this.#ensureSlotConnector('binding', binding)
        else await this.#renewLease('binding')
      } else if (this.#persisted.activeProvider === 'official' && this.#persisted.binding !== undefined) {
        const leftover = this.#persisted.binding
        if (await this.#releaseRemote(leftover)) {
          const { binding: _releasedLeftover, ...rest } = this.#persisted
          this.#commitPersisted({ ...rest, version: STANDALONE_STATE_VERSION, activeProvider: 'official' })
        }
      }
      if (this.#persisted.staged !== undefined) {
        const staged = this.#persisted.staged
        if (this.#leaseValid(staged)) {
          this.#armLeaseTimers('staged')
          this.#ensureSlotConnector('staged', staged)
        } else {
          this.#stopSlot('staged')
          this.#clearLeaseTimers('staged')
          await this.#releaseRemote(staged)
          const { staged: _drop, ...rest } = this.#persisted
          this.#commitPersisted(rest)
        }
      } else if (this.#persisted.pending !== undefined) {
        await this.#recoverPending(this.#persisted.pending)
      }
    })
  }

  async stage(input: { readonly publicOrigin: unknown; readonly invite: unknown }): Promise<StandaloneActionResult> {
    return await this.#serialize(async () => {
      let result: StandaloneActionResult
      try { result = await this.#stageLocked(input) }
      finally { this.#stagePhase = undefined }
      return { ...result, status: this.status() }
    })
  }

  async confirm(): Promise<StandaloneActionResult> {
    return await this.#serialize(async () => await this.#confirmLocked())
  }

  async cancel(): Promise<StandaloneActionResult> {
    return await this.#serialize(async () => await this.#cancelLocked())
  }

  async unbind(): Promise<StandaloneActionResult> {
    return await this.#serialize(async () => await this.#unbindLocked())
  }

  dispose(): void {
    if (this.#disposed) return
    this.#disposed = true
    this.#stopSlot('binding')
    this.#stopSlot('staged')
    this.#clearLeaseTimers('binding')
    this.#clearLeaseTimers('staged')
  }

  #serialize<T>(task: () => Promise<T>): Promise<T> {
    const run = this.#tail.then(task, task)
    this.#tail = run.then(() => undefined, () => undefined)
    return run
  }

  #leaseValid(lease: { readonly expiresAt: number }): boolean {
    return Number.isSafeInteger(lease.expiresAt) && lease.expiresAt * 1000 > this.#now()
  }

  #commitPersisted(next: StandalonePersistedState): void {
    writePersistedFile(this.#file, next)
    this.#persisted = next
  }

  #newIdentityPair(): { id: string; secret: string } {
    const generated = generateRelayIdentity(this.#random)
    return { id: generated.id, secret: generated.secret }
  }

  async #stageLocked(input: { readonly publicOrigin: unknown; readonly invite: unknown }): Promise<StandaloneActionResult> {
    if (this.#disposed) return { ok: false, code: 'unavailable', status: this.status() }
    if (this.#corrupt) return { ok: false, code: 'state-corrupt', status: this.status() }
    this.#lastError = undefined
    this.#lastDetail = undefined
    const publicOrigin = canonicalStandaloneOrigin(typeof input.publicOrigin === 'string' ? input.publicOrigin.trim() : input.publicOrigin)
    if (publicOrigin === undefined) {
      this.#lastError = 'invalidOrigin'
      return { ok: false, code: 'invalidOrigin', status: this.status() }
    }
    const parsed = parseStandaloneInvite(input.invite, Math.floor(this.#now() / 1000))
    if (!parsed.ok) {
      const code = parsed.code === 'pin-origin' ? 'pinOrigin' : parsed.code === 'invalid-origin' ? 'invalidOrigin' : 'invalidInvite'
      this.#lastError = code
      return { ok: false, code, status: this.status() }
    }
    const invite = parsed.invite
    if (invite.publicOrigin !== publicOrigin) {
      this.#lastError = 'originMismatch'
      return { ok: false, code: 'originMismatch', status: this.status() }
    }

    const priorPending = this.#persisted.pending
    const samePending = priorPending !== undefined
      && priorPending.publicOrigin === publicOrigin
      && priorPending.instanceId === invite.instanceId
      && priorPending.pin === invite.pin
    if (this.#persisted.staged !== undefined || (priorPending !== undefined && !samePending)) {
      this.#lastError = 'draft-conflict'
      return { ok: false, code: 'draft-conflict', detail: 'cancel-staged-first', status: this.status() }
    }

    this.#stagePhase = 'verifying'
    const pinOpts = invite.pin === undefined ? {} : { pin: invite.pin }
    const health = await this.#requestJson({
      publicOrigin, path: STANDALONE_HEALTH_PATH, method: 'GET',
      timeoutMs: this.#options.httpTimeoutMs ?? 10_000,
      ...pinOpts,
    })
    if (this.#disposed) return { ok: false, code: 'unavailable', status: this.status() }
    if (!health.ok || health.status !== 200 || !verifyStandaloneHealthResponse(health.body, { instanceId: invite.instanceId, publicOrigin })) {
      this.#lastError = 'healthz'
      this.#lastDetail = health.ok ? 'identity-mismatch' : safeDetail(health.error)
      return { ok: false, code: 'healthz', ...(this.#lastDetail === undefined ? {} : { detail: this.#lastDetail }), status: this.status() }
    }
    if (!this.#leaseValid({ expiresAt: invite.expiresAt })) {
      this.#lastError = 'invalidInvite'
      return { ok: false, code: 'invalidInvite', status: this.status() }
    }

    const existingPending = this.#persisted.pending
    const reused = existingPending !== undefined
      && existingPending.publicOrigin === publicOrigin
      && existingPending.instanceId === invite.instanceId
      && existingPending.pin === invite.pin
    const pair = reused && existingPending !== undefined
      ? { id: existingPending.id, secret: existingPending.secret }
      : this.#newIdentityPair()
    const pending: PendingStoredLease = {
      id: pair.id,
      secret: pair.secret,
      instanceId: invite.instanceId,
      publicOrigin,
      ...(invite.pin === undefined ? {} : { pin: invite.pin }),
    }
    const beforePending = this.#persisted
    try {
      this.#commitPersisted({
        version: STANDALONE_STATE_VERSION,
        activeProvider: beforePending.activeProvider,
        ...(beforePending.binding === undefined ? {} : { binding: beforePending.binding }),
        pending,
      })
    } catch {
      this.#lastError = 'persist-failed'
      return { ok: false, code: 'persist-failed', status: this.status() }
    }

    this.#stagePhase = 'claiming'
    const claimOutcome = await this.#claimWithRecovery(pending, invite.invite, invite.expiresAt, reused)
    if (this.#disposed) return { ok: false, code: 'unavailable', status: this.status() }
    if (!claimOutcome.ok) {
      if (claimOutcome.kind === 'protocol') {
        this.#clearPendingIfSame(pending)
        this.#lastError = claimOutcome.code === 'origin-mismatch' || claimOutcome.code === 'identity-mismatch' ? 'originMismatch' : 'invalid-response'
        this.#lastDetail = safeDetail(claimOutcome.code)
      } else if (claimOutcome.status !== undefined && !isTransientClaimStatus(claimOutcome.status)) {
        // Deterministic HTTP refusal only: server authoritatively refused this lease request.
        this.#clearPendingIfSame(pending)
        this.#lastError = 'claim'
        this.#lastDetail = safeDetail(claimOutcome.error)
      } else {
        // Ambiguous or throttled (status 0, 429, 5xx): keep persisted id/secret so a later retry reconciles without invite.
        this.#lastError = 'claim'
        this.#lastDetail = safeDetail(claimOutcome.error) ?? (claimOutcome.status === 429 ? 'rate-limited' : 'network-ambiguous')
      }
      return { ok: false, code: this.#lastError, ...(this.#lastDetail === undefined ? {} : { detail: this.#lastDetail }), status: this.status() }
    }
    const stagedLease: CompleteStoredLease = {
      id: pending.id,
      secret: pending.secret,
      instanceId: pending.instanceId,
      publicOrigin: pending.publicOrigin,
      ...cleanPinField(pending),
      routeId: claimOutcome.claim.routeId,
      expiresAt: claimOutcome.claim.expiresAt,
    }

    this.#stopSlot('staged')
    this.#clearLeaseTimers('staged')
    const beforePersist = this.#persisted
    try {
      this.#commitPersisted({
        version: STANDALONE_STATE_VERSION,
        activeProvider: beforePersist.activeProvider,
        ...(beforePersist.binding === undefined ? {} : { binding: beforePersist.binding }),
        staged: stagedLease,
      })
    } catch {
      this.#lastError = 'persist-failed'
      return { ok: false, code: 'persist-failed', status: this.status() }
    }

    this.#stagePhase = 'attaching'
    this.#stagedRetryAttempt = 0
    this.#ensureSlotConnector('staged', stagedLease)
    this.#armLeaseTimers('staged')
    const attached = await this.#waitForAttach('staged', stagedLease)
    if (this.#disposed) return { ok: false, code: 'unavailable', status: this.status() }
    if (!attached) {
      this.#lastError = 'attachTimeout'
      return { ok: false, code: 'attachTimeout', status: this.status() }
    }
    this.#lastError = undefined
    this.#lastDetail = undefined
    return { ok: true, status: this.status() }
  }

  #clearPendingIfSame(pending: PendingStoredLease): void {
    const current = this.#persisted.pending
    if (current === undefined || current.id !== pending.id || current.secret !== pending.secret) return
    const { pending: _drop, ...rest } = this.#persisted
    try { this.#commitPersisted(rest) } catch { this.#lastError = 'persist-failed' }
  }
  #attemptClaim(pending: PendingStoredLease, inviteSecret: string | undefined): Promise<ClaimAttempt> {
    return (async () => {
      const response = await this.#requestJson({
        publicOrigin: pending.publicOrigin,
        path: STANDALONE_CLAIM_PATH,
        method: 'PUT',
        body: JSON.stringify({
          instanceId: pending.instanceId,
          id: pending.id,
          secret: pending.secret,
          ...(inviteSecret === undefined ? {} : { invite: inviteSecret }),
        }),
        timeoutMs: this.#options.httpTimeoutMs ?? 10_000,
        ...(pending.pin === undefined ? {} : { pin: pending.pin }),
      })
      if (response.ok && response.status === 200) {
        const verified = verifyStandaloneClaimResponse(response.body, {
          instanceId: pending.instanceId,
          publicOrigin: pending.publicOrigin,
          id: pending.id,
          nowSec: Math.floor(this.#now() / 1000),
        })
        if (verified.ok) return { kind: 'claimed' as const, claim: verified.claim }
        return { kind: 'invalid' as const, code: verified.code }
      }
      const retryAfterMs = response.ok ? undefined : response.retryAfterMs
      return {
        kind: 'refused' as const,
        status: response.status,
        error: response.ok ? 'http-' + String(response.status) : response.error,
        ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
      }
    })()
  }

  async #claimWithRecovery(
    pending: PendingStoredLease,
    inviteSecret: string,
    inviteExpiresAt: number,
    reused: boolean,
  ): Promise<{ ok: true; claim: VerifiedStandaloneClaim } | { ok: false; kind: 'refused' | 'protocol'; status?: number; error?: string; code?: string }> {
    const transient = (r: ClaimAttempt): boolean => r.kind === 'refused' && isTransientClaimStatus(r.status)
    const wrap = (r: ClaimAttempt): { ok: true; claim: VerifiedStandaloneClaim } | { ok: false; kind: 'refused' | 'protocol'; status?: number; error?: string; code?: string } => {
      if (r.kind === 'claimed') return { ok: true, claim: r.claim }
      if (r.kind === 'invalid') return { ok: false, kind: 'protocol', code: r.code }
      return { ok: false, kind: 'refused', status: r.status, error: r.error }
    }

    if (reused) {
      const renewal = await this.#attemptClaim(pending, undefined)
      if (renewal.kind !== 'refused') return wrap(renewal)
      // Only an explicit 404 unknown-id proves this lease id is absent; 0, 5xx and 429 never fall back to the invite.
      const missing = renewal.status === 404 && renewal.error === 'unknown-id'
      if (!missing) return wrap(renewal)
      if (this.#now() >= inviteExpiresAt * 1000) return wrap(renewal)
    }
    const first = await this.#attemptClaim(pending, inviteSecret)
    if (first.kind !== 'refused' || !transient(first)) return wrap(first)
    const renewal = await this.#attemptClaim(pending, undefined)
    if (renewal.kind !== 'refused') return wrap(renewal)
    if (renewal.status === 404 && renewal.error === 'unknown-id' && this.#now() < inviteExpiresAt * 1000) {
      return wrap(await this.#attemptClaim(pending, inviteSecret))
    }
    return wrap(renewal)
  }

  async #recoverPending(pending: PendingStoredLease): Promise<void> {
    const pinOpts = pending.pin === undefined ? {} : { pin: pending.pin }
    const health = await this.#requestJson({
      publicOrigin: pending.publicOrigin,
      path: STANDALONE_HEALTH_PATH,
      method: 'GET',
      timeoutMs: this.#options.httpTimeoutMs ?? 10_000,
      ...pinOpts,
    })
    if (this.#disposed) return
    if (!health.ok || health.status !== 200) {
      // Non-200 or failed health responses (0, 429, 5xx, redirects) never drop a possibly claimed pending identity.
      return
    }
    if (!verifyStandaloneHealthResponse(health.body, { instanceId: pending.instanceId, publicOrigin: pending.publicOrigin })) {
      // Only a 200 health body proving a different instance/origin drops pending before any secret is sent.
      this.#clearPendingIfSame(pending)
      return
    }
    const result = await this.#attemptClaim(pending, undefined)
    if (this.#disposed) return
    if (result.kind !== 'claimed') {
      const deterministicRefusal = result.kind === 'refused' && !isTransientClaimStatus(result.status)
      if (result.kind === 'invalid' || deterministicRefusal) this.#clearPendingIfSame(pending)
      return
    }
    const staged: CompleteStoredLease = {
      id: pending.id,
      secret: pending.secret,
      instanceId: pending.instanceId,
      publicOrigin: pending.publicOrigin,
      ...cleanPinField(pending),
      routeId: result.claim.routeId,
      expiresAt: result.claim.expiresAt,
    }
    this.#commitPersisted({
      version: STANDALONE_STATE_VERSION,
      activeProvider: this.#persisted.activeProvider,
      ...(this.#persisted.binding === undefined ? {} : { binding: this.#persisted.binding }),
      staged,
    })
    this.#ensureSlotConnector('staged', staged)
    this.#armLeaseTimers('staged')
  }
  async #confirmLocked(): Promise<StandaloneActionResult> {
    if (this.#disposed || this.#corrupt) return { ok: false, code: this.#corrupt ? 'state-corrupt' : 'unavailable', status: this.status() }
    if (this.writePending()) return { ok: false, code: 'write-pending', status: this.status() }
    const staged = this.#persisted.staged
    if (staged === undefined || !this.#leaseValid(staged) || !this.#stagedSlot.attached
      || this.#stagedSlot.handle === undefined || this.#stagedSlot.handle.state.state !== 'connected') {
      return { ok: false, code: 'notStaged', status: this.status() }
    }
    const previousBinding = this.#persisted.binding
    try {
      this.#commitPersisted({
        version: STANDALONE_STATE_VERSION,
        activeProvider: STANDALONE_PROVIDER,
        binding: staged,
      })
    } catch {
      this.#lastError = 'persist-failed'
      return { ok: false, code: 'persist-failed', status: this.status() }
    }

    this.#clearLeaseTimers('staged')
    this.#clearLeaseTimers('binding')
    this.#stopSlot('binding')
    this.#bindingSlot = this.#stagedSlot
    this.#stagedSlot = { attached: false, gen: 0 }
    this.#stagedRetryAttempt = 0
    this.#bindingRetryAttempt = 0
    this.#haltedBinding = false
    this.#lastError = undefined
    this.#lastDetail = undefined
    this.#armLeaseTimers('binding')

    try {
      await this.#options.onActivate?.()
    } catch {
      this.#log('standalone relay is saved as active, but ending previous forwarding reported an error')
    }
    let oldReleased: boolean | undefined
    if (previousBinding !== undefined && leaseKeyOf(previousBinding) !== leaseKeyOf(staged)) {
      oldReleased = await this.#releaseRemote(previousBinding)
    }
    return {
      ok: true,
      ...(oldReleased === undefined ? {} : { released: oldReleased }),
      ...(oldReleased === false ? { detail: 'release-unconfirmed' } : {}),
      status: this.status(),
    }
  }

  async #cancelLocked(): Promise<StandaloneActionResult> {
    if (this.#corrupt) return { ok: false, code: 'state-corrupt', status: this.status() }
    const staged = this.#persisted.staged
    const pending = this.#persisted.pending
    this.#stopSlot('staged')
    this.#clearLeaseTimers('staged')
    const previous = this.#persisted
    try {
      this.#commitPersisted({
        version: STANDALONE_STATE_VERSION,
        activeProvider: previous.activeProvider,
        ...(previous.binding === undefined ? {} : { binding: previous.binding }),
      })
    } catch {
      this.#lastError = 'persist-failed'
      return { ok: false, code: 'persist-failed', status: this.status() }
    }
    let released = true
    if (staged !== undefined) released = (await this.#releaseRemote(staged)) && released
    if (pending !== undefined) released = (await this.#releaseRemote(pending)) && released
    if (!released) {
      this.#lastError = 'release-unconfirmed'
      this.#lastDetail = undefined
      return { ok: true, released: false, detail: 'release-unconfirmed', status: this.status() }
    }
    this.#lastError = undefined
    this.#lastDetail = undefined
    return { ok: true, released: true, status: this.status() }
  }

  async #unbindLocked(): Promise<StandaloneActionResult> {
    if (this.writePending()) return { ok: false, code: 'write-pending', status: this.status() }
    if (this.#corrupt) {
      // Explicit acknowledged user unbind is the only path that may reset a corrupt local file, without any release secret.
      try {
        this.#commitPersisted({ version: STANDALONE_STATE_VERSION, activeProvider: 'official' })
      } catch {
        return { ok: false, code: 'persist-failed', status: this.status() }
      }
      this.#corrupt = false
      this.#lastError = undefined
      this.#lastDetail = undefined
      try { await this.#options.onDeactivate?.() } catch { this.#log('corrupt standalone state was reset locally, but resuming the previous provider reported an error') }
      return { ok: true, released: false, detail: 'state-reset-unreleased', status: this.status() }
    }
    const binding = this.#persisted.binding
    const staged = this.#persisted.staged
    const pending = this.#persisted.pending
    const wasActive = this.#persisted.activeProvider === STANDALONE_PROVIDER
    this.#stopSlot('binding')
    this.#clearLeaseTimers('binding')
    this.#stopSlot('staged')
    this.#clearLeaseTimers('staged')
    this.#haltedBinding = false
    this.#bindingRetryAttempt = 0
    this.#stagedRetryAttempt = 0

    let released = true
    if (binding !== undefined) released = await this.#releaseRemote(binding)
    if (staged !== undefined) released = (await this.#releaseRemote(staged)) && released
    if (pending !== undefined) released = (await this.#releaseRemote(pending)) && released

    try {
      this.#commitPersisted({
        version: STANDALONE_STATE_VERSION,
        activeProvider: 'official',
        ...(binding !== undefined && !released ? { binding } : {}),
      })
    } catch {
      this.#lastError = 'persist-failed'
      return { ok: false, code: 'persist-failed', status: this.status() }
    }
    this.#lastError = released ? undefined : 'release-unconfirmed'
    this.#lastDetail = undefined
    if (wasActive || this.#options.onDeactivate !== undefined) {
      try {
        await this.#options.onDeactivate?.()
      } catch {
        this.#log('standalone relay stopped, but resuming the previous provider reported an error')
      }
    }
    return released
      ? { ok: true, released: true, status: this.status() }
      : { ok: true, released: false, detail: 'release-unconfirmed', status: this.status() }
  }

  #leaseOf(target: LeaseTarget): CompleteStoredLease | undefined {
    return target === 'binding' ? this.#persisted.binding : this.#persisted.staged
  }

  #slotOf(target: LeaseTarget): ConnectorSlot {
    return target === 'binding' ? this.#bindingSlot : this.#stagedSlot
  }

  #timersOf(target: LeaseTarget): LeaseTimers {
    return target === 'binding' ? this.#bindingTimers : this.#stagedTimers
  }

  #setRetryAttempt(target: LeaseTarget, value: number): void {
    if (target === 'binding') this.#bindingRetryAttempt = value
    else this.#stagedRetryAttempt = value
  }

  #retryAttemptOf(target: LeaseTarget): number {
    return target === 'binding' ? this.#bindingRetryAttempt : this.#stagedRetryAttempt
  }

  #ensureSlotConnector(target: LeaseTarget, lease: CompleteStoredLease): void {
    const slot = this.#slotOf(target)
    const key = leaseKeyOf(lease)
    if (slot.handle !== undefined && slot.key === key) return
    this.#stopSlot(target)
    const port = this.#options.gatePort?.()
    if (port === undefined || !Number.isInteger(port) || port < 1 || port > 65535) {
      this.#lastError = 'gate-unavailable'
      return
    }
    const factory = this.#options.connectorFactory ?? ((connectorOptions: RelayBridgeConnectorOptions) => new RelayBridgeConnector(connectorOptions))
    const opener = makeStandaloneWssSocketOpener({
      ...(lease.pin === undefined ? {} : { pin: lease.pin }),
      ...(this.#options.ca !== undefined ? { ca: this.#options.ca } : {}),
      ...(this.#options.dialHost !== undefined ? { dialHost: this.#options.dialHost } : {}),
    })
    const gen = slot.gen + 1
    slot.gen = gen
    let handle: StandaloneConnectorHandle
    try {
      handle = factory({
        endpoint: expectedStandaloneConnectorEndpoint(lease.publicOrigin),
        id: lease.id,
        secret: lease.secret,
        hostname: standaloneAuthorityOf(lease.publicOrigin),
        upstream: 'http://127.0.0.1:' + String(port),
        standalone: true,
        openTlsSocket: opener,
        allowInbound: () => this.#bindingSlot === slot && this.pairFacts().ready,
        ...(this.#options.httpTimeoutMs !== undefined ? { upgradeTimeoutMs: Math.max(this.#options.httpTimeoutMs, 1_000) } : {}),
        onState: state => { this.#onConnectorState(slot, gen, handle, state) },
      })
    } catch {
      this.#lastError = 'connector-failed'
      return
    }
    slot.handle = handle
    slot.key = key
    slot.attached = false
    try {
      handle.start()
    } catch {
      this.#stopSlotObject(slot)
      this.#lastError = 'connector-failed'
    }
  }

  #onConnectorState(slot: ConnectorSlot, gen: number, handle: StandaloneConnectorHandle, state: RelayBridgeState): void {
    if (slot.gen !== gen || slot.handle !== handle || this.#disposed) return
    const target: LeaseTarget = slot === this.#bindingSlot ? 'binding' : 'staged'
    const current = this.#leaseOf(target)
    if (current === undefined) { this.#stopSlotObject(slot); return }
    if (state.state === 'connected') {
      if (state.instance !== current.id || !this.#leaseValid(current)) {
        this.#stopSlotObject(slot)
        return
      }
      slot.attached = true
      return
    }
    slot.attached = false
    if (state.state === 'failed' && ATTACH_AUTH_REFUSED_RE.test(state.error)) {
      this.#stopSlotObject(slot)
      if (target === 'binding') this.#haltedBinding = true
      this.#lastError = 'claim'
      this.#lastDetail = 'auth-failed'
      this.#clearLeaseTimers(target)
    }
  }
  #stopSlotObject(slot: ConnectorSlot): void {
    slot.gen += 1
    const handle = slot.handle
    slot.handle = undefined
    slot.attached = false
    slot.key = undefined
    if (handle !== undefined) {
      try { handle.stop() } catch { }
    }
  }

  #stopSlot(target: LeaseTarget): void {
    this.#stopSlotObject(this.#slotOf(target))
  }

  #clearLeaseTimers(target: LeaseTarget): void {
    const timers = this.#timersOf(target)
    timers.refresh = clearTimer(timers.refresh)
    timers.retry = clearTimer(timers.retry)
    timers.expiry = clearTimer(timers.expiry)
  }

  #armLeaseTimers(target: LeaseTarget): void {
    const lease = this.#leaseOf(target)
    const timers = this.#timersOf(target)
    timers.refresh = clearTimer(timers.refresh)
    timers.retry = clearTimer(timers.retry)
    timers.expiry = clearTimer(timers.expiry)
    if (lease === undefined || this.#disposed) return
    const remainingMs = lease.expiresAt * 1000 - this.#now()
    timers.expiry = setTimeout(() => {
      void this.#serialize(async () => {
        const current = this.#leaseOf(target)
        if (current === undefined || current.expiresAt !== lease.expiresAt) return
        if (this.#leaseValid(current)) { this.#armLeaseTimers(target); return }
        this.#stopSlot(target)
        if (this.#timersOf(target).retry === undefined) await this.#renewLease(target)
      })
    }, Math.max(1, remainingMs))
    timers.expiry.unref?.()
    if (!this.#leaseValid(lease)) return
    const refreshMs = this.#options.refreshMs ?? STANDALONE_REFRESH_MS
    const refreshDelay = Math.max(1_000, Math.min(refreshMs, Math.floor(remainingMs / 2)))
    timers.refresh = setTimeout(() => {
      void this.#serialize(async () => {
        const current = this.#leaseOf(target)
        if (current === undefined || this.#disposed || !this.#leaseValid(current)) return
        if (target === 'binding' && (this.#haltedBinding || this.#persisted.activeProvider !== STANDALONE_PROVIDER)) return
        await this.#renewLease(target)
      })
    }, refreshDelay)
    timers.refresh.unref?.()
  }

  async #renewLease(target: LeaseTarget): Promise<void> {
    const lease = this.#leaseOf(target)
    if (lease === undefined || this.#disposed) return
    if (target === 'binding' && (this.#haltedBinding || this.#persisted.activeProvider !== STANDALONE_PROVIDER)) return
    const timers = this.#timersOf(target)
    timers.retry = clearTimer(timers.retry)
    timers.refresh = clearTimer(timers.refresh)
    const response = await this.#requestJson({
      publicOrigin: lease.publicOrigin,
      path: STANDALONE_CLAIM_PATH,
      method: 'PUT',
      body: JSON.stringify({ instanceId: lease.instanceId, id: lease.id, secret: lease.secret }),
      timeoutMs: this.#options.httpTimeoutMs ?? 10_000,
      ...(lease.pin === undefined ? {} : { pin: lease.pin }),
    })
    if (this.#disposed) return
    const current = this.#leaseOf(target)
    if (current === undefined || leaseKeyOf(current) !== leaseKeyOf(lease)) return

    if (response.ok && response.status === 200) {
      const verified = verifyStandaloneClaimResponse(response.body, {
        instanceId: lease.instanceId, publicOrigin: lease.publicOrigin, id: lease.id,
        routeId: lease.routeId, nowSec: Math.floor(this.#now() / 1000),
      })
      if (!verified.ok) {
        if (target === 'binding') this.#haltedBinding = true
        this.#lastError = 'originMismatch'
        this.#lastDetail = safeDetail(verified.code)
        this.#stopSlot(target)
        this.#clearLeaseTimers(target)
        return
      }
      const updated: CompleteStoredLease = { ...lease, expiresAt: verified.claim.expiresAt, routeId: verified.claim.routeId }
      const next: StandalonePersistedState = target === 'binding'
        ? { ...this.#persisted, binding: updated }
        : { ...this.#persisted, staged: updated }
      try {
        this.#commitPersisted(next)
      } catch {
        this.#lastError = 'persist-failed'
        this.#scheduleRetryTimer(target)
        return
      }
      if (target === 'binding') this.#haltedBinding = false
      if (this.#lastError === 'attachTimeout' || this.#lastError === 'claim' || this.#lastError === 'originMismatch') {
        this.#lastError = undefined
        this.#lastDetail = undefined
      }
      this.#setRetryAttempt(target, 0)
      this.#ensureSlotConnector(target, updated)
      this.#armLeaseTimers(target)
      return
    }

    if (response.status === 403 || response.status === 400 || response.status === 404 || response.status === 409 || response.status === 421) {
      if (target === 'binding') this.#haltedBinding = true
      this.#lastError = response.status === 409 || response.status === 421 ? 'originMismatch' : 'claim'
      this.#lastDetail = safeDetail(response.ok ? 'http-' + String(response.status) : response.error)
      this.#stopSlot(target)
      this.#clearLeaseTimers(target)
      return
    }

    this.#scheduleRetryTimer(target, response.ok ? undefined : response.retryAfterMs)
  }

  #scheduleRetryTimer(target: LeaseTarget, retryAfterMs?: number): void {
    const timers = this.#timersOf(target)
    timers.retry = clearTimer(timers.retry)
    timers.refresh = clearTimer(timers.refresh)
    const attempt = Math.min(this.#retryAttemptOf(target), 6)
    const base = this.#options.baseRetryMs ?? STANDALONE_BASE_RETRY_MS
    const max = this.#options.maxRetryMs ?? STANDALONE_MAX_RETRY_MS
    const backoff = Math.min(max, base * (2 ** attempt))
    const delay = Math.min(max, Math.max(backoff, retryAfterMs ?? 0))
    this.#setRetryAttempt(target, attempt + 1)
    timers.retry = setTimeout(() => {
      void this.#serialize(async () => {
        const lease = this.#leaseOf(target)
        if (lease === undefined || this.#disposed) return
        if (target === 'binding' && (this.#haltedBinding || this.#persisted.activeProvider !== STANDALONE_PROVIDER)) return
        await this.#renewLease(target)
      })
    }, delay)
    timers.retry.unref?.()
  }

  #waitForAttach(target: LeaseTarget, lease: CompleteStoredLease): Promise<boolean> {
    const slot = this.#slotOf(target)
    if (slot.attached && slot.handle?.state.state === 'connected') return Promise.resolve(true)
    const timeoutMs = this.#options.attachTimeoutMs ?? STANDALONE_ATTACH_TIMEOUT_MS
    const gen = slot.gen
    return new Promise<boolean>(resolve => {
      let done = false
      const finish = (value: boolean): void => {
        if (done) return
        done = true
        clearInterval(poll)
        clearTimeout(deadline)
        resolve(value)
      }
      const poll = setInterval(() => {
        if (slot.gen !== gen || slot.handle === undefined) { finish(false); return }
        if (slot.attached && slot.handle.state.state === 'connected' && this.#leaseValid(lease)) finish(true)
      }, 25)
      poll.unref?.()
      const deadline = setTimeout(() => { finish(false) }, timeoutMs)
      deadline.unref?.()
    })
  }

  async #releaseRemote(lease: { readonly instanceId: string; readonly id: string; readonly secret: string; readonly publicOrigin: string; readonly pin?: string }): Promise<boolean> {
    try {
      const response = await this.#requestJson({
        publicOrigin: lease.publicOrigin,
        path: STANDALONE_RELEASE_PATH,
        method: 'POST',
        body: JSON.stringify({ instanceId: lease.instanceId, id: lease.id, secret: lease.secret }),
        timeoutMs: this.#options.releaseTimeoutMs ?? 8_000,
        ...(lease.pin === undefined ? {} : { pin: lease.pin }),
      })
      if (response.ok && response.status === 200 && isPlainObject(response.body) && response.body.ok === true) return true
      if (!response.ok && response.status === 404 && response.error === 'unknown-id') return true
      return false
    } catch {
      return false
    }
  }
}

function writeJson(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text),
    'cache-control': 'no-store',
    'referrer-policy': 'no-referrer',
    'x-content-type-options': 'nosniff',
  })
  res.end(text)
}

function readBodyObject(req: IncomingMessage, allowEmpty: boolean): Promise<{ ok: true; value: Record<string, unknown> } | { ok: false; status: number; code: string }> {
  return new Promise(resolve => {
    const contentType = req.headers['content-type']
    if (typeof contentType !== 'string' || !contentType.toLowerCase().startsWith('application/json')) {
      req.resume()
      resolve({ ok: false, status: 415, code: 'content-type-required' })
      return
    }
    const declared = req.headers['content-length']
    if (typeof declared === 'string' && /^[0-9]+$/.test(declared) && Number(declared) > STANDALONE_MAX_BODY_BYTES) {
      req.resume()
      resolve({ ok: false, status: 413, code: 'body-too-large' })
      return
    }
    const chunks: Buffer[] = []
    let bytes = 0
    let finished = false
    const finish = (value: { ok: true; value: Record<string, unknown> } | { ok: false; status: number; code: string }): void => {
      if (finished) return
      finished = true
      resolve(value)
    }
    req.on('data', (chunk: Buffer) => {
      if (finished) return
      bytes += chunk.byteLength
      if (bytes > STANDALONE_MAX_BODY_BYTES) {
        finish({ ok: false, status: 413, code: 'body-too-large' })
        req.destroy()
        return
      }
      chunks.push(Buffer.from(chunk))
    })
    req.on('error', () => { finish({ ok: false, status: 400, code: 'invalid-body' }) })
    req.on('aborted', () => { finish({ ok: false, status: 400, code: 'invalid-body' }) })
    req.on('end', () => {
      if (finished) return
      const text = Buffer.concat(chunks, bytes).toString('utf8')
      if (text.trim() === '' && allowEmpty) { finish({ ok: true, value: {} }); return }
      let parsed: unknown
      try { parsed = JSON.parse(text) } catch { finish({ ok: false, status: 400, code: 'invalid-json' }); return }
      if (!isPlainObject(parsed)) { finish({ ok: false, status: 400, code: 'invalid-json' }); return }
      finish({ ok: true, value: parsed })
    })
  })
}

function failureHttpStatus(code: string): number {
  if (code === 'invalidOrigin' || code === 'invalidInvite' || code === 'originMismatch' || code === 'pinOrigin' || code === 'invalid-params') return 400
  if (code === 'forbidden') return 403
  if (code === 'notStaged' || code === 'state-corrupt' || code === 'write-pending' || code === 'draft-conflict') return 409
  if (code === 'persist-failed' || code === 'internal') return 500
  return 502
}

export function makeStandaloneStatusRoute(manager: StandaloneRelayManager): WebRoute {
  return {
    kind: 'exact',
    path: STANDALONE_STATUS_PATH,
    auth: 'anonymous',
    handler: (req: IncomingMessage, res: ServerResponse): void => {
      if (sameOriginLoopbackDenialOf(req) !== undefined) {
        writeJson(res, 403, { ok: false, code: 'forbidden' })
        return
      }
      if ((req.method ?? 'GET') !== 'GET') {
        res.writeHead(405, { allow: 'GET', 'cache-control': 'no-store' })
        res.end()
        return
      }
      writeJson(res, 200, { ok: true, state: manager.status() })
    },
  }
}

function makeStandaloneActionRoute(
  path: string,
  run: (body: Record<string, unknown>) => Promise<StandaloneActionResult>,
  validate: (body: Record<string, unknown>) => string | undefined,
): WebRoute {
  return {
    kind: 'exact',
    path,
    auth: 'anonymous',
    handler: (req: IncomingMessage, res: ServerResponse): void => {
      void (async () => {
        if (sameOriginLoopbackDenialOf(req) !== undefined) {
          writeJson(res, 403, { ok: false, code: 'forbidden' })
          return
        }
        if ((req.method ?? 'GET') !== 'POST') {
          res.writeHead(405, { allow: 'POST', 'cache-control': 'no-store' })
          res.end()
          return
        }
        const body = await readBodyObject(req, path !== STANDALONE_STAGE_PATH)
        if (!body.ok) {
          writeJson(res, body.status, { ok: false, code: body.code })
          return
        }
        const invalid = validate(body.value)
        if (invalid !== undefined) {
          writeJson(res, 400, { ok: false, code: invalid })
          return
        }
        try {
          const result = await run(body.value)
          writeJson(res, result.ok ? 200 : failureHttpStatus(result.code ?? 'internal'), result.ok
            ? { ok: true, ...(result.released === undefined ? {} : { released: result.released }), ...(result.detail === undefined ? {} : { detail: result.detail }), state: result.status }
            : { ok: false, code: result.code ?? 'internal', ...(result.detail === undefined ? {} : { detail: result.detail }), state: result.status })
        } catch {
          writeJson(res, 500, { ok: false, code: 'internal' })
        }
      })().catch(() => {
        try { writeJson(res, 500, { ok: false, code: 'internal' }) } catch { }
      })
    },
  }
}

export function makeStandaloneManagementRoutes(manager: StandaloneRelayManager): WebRoute[] {
  return [
    makeStandaloneStatusRoute(manager),
    makeStandaloneActionRoute(STANDALONE_STAGE_PATH, async body => await manager.stage({ publicOrigin: body.publicOrigin, invite: body.invite }), body => {
      if (Object.keys(body).some(key => key !== 'publicOrigin' && key !== 'invite')) return 'invalid-params'
      if (typeof body.publicOrigin !== 'string' || body.publicOrigin.length === 0 || body.publicOrigin.length > 300) return 'invalidOrigin'
      if (typeof body.invite !== 'string' || body.invite.length === 0) return 'invalidInvite'
      return undefined
    }),
    makeStandaloneActionRoute(STANDALONE_CONFIRM_PATH, async () => await manager.confirm(), body => Object.keys(body).length === 0 ? undefined : 'invalid-params'),
    makeStandaloneActionRoute(STANDALONE_CANCEL_PATH, async () => await manager.cancel(), body => Object.keys(body).length === 0 ? undefined : 'invalid-params'),
    makeStandaloneActionRoute(STANDALONE_UNBIND_PATH, async () => await manager.unbind(), body => Object.keys(body).length === 0 ? undefined : 'invalid-params'),
  ]
}
