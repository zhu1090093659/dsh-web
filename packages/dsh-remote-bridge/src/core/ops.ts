// Non-terminal Agent operations console methods. Every host call uses a real DSH Remote endpoint from WIRE_TABLE,
// host errors keep their own codes where meaningful, and write operations are invoked exactly once (no blind retry).

import { FRAME_TOO_LARGE, MAX_FRAME_BYTES } from './envelope.ts'
import { errorCodeOf, failureText } from './gateway-errors.ts'
import type { ApprovalRegistry } from './approvals.ts'
import type { DeviceRecord, DeviceRoster } from './devices.ts'
import { projectJob, type JobViewLike } from './jobs.ts'
import { defaultPushPreferences, hasPushPrefsKeys, parsePushPreferencesPatch, type PushPreferences } from './push-prefs.ts'
import type { PushNotifier, PushRoute } from './push.ts'
import {
  CODE_APPROVAL_LIST_UNAVAILABLE,
  CODE_FILES_UNAVAILABLE,
  CODE_FILE_REFERENCES_UNAVAILABLE,
  CODE_FILE_STAGE_UNAVAILABLE,
  CODE_HOST_OPS_UNAVAILABLE,
  CODE_INTERNAL,
  CODE_INVALID_ARGS,
  CODE_JOBS_UNAVAILABLE,
  CODE_PLUGINS_UNAVAILABLE,
  CODE_QUEUE_UNAVAILABLE,
  CODE_SCHEDULE_UNAVAILABLE,
  CODE_SEARCH_UNAVAILABLE,
  CODE_SESSION_NOT_FOLLOWABLE,
  CODE_SNAPSHOT_TOO_LARGE,
  CODE_UNPAIRED,
  MINOR,
  PROTO,
  SERVER_ID,
  METHOD_APPROVAL_LIST,
  METHOD_DEVICES_LIST,
  METHOD_DEVICES_REVOKE,
  METHOD_DIAGNOSTICS_LINK,
  METHOD_FILES_LIST,
  METHOD_FILES_READ,
  METHOD_FILES_READ_BYTES,
  METHOD_FILES_WRITE_BYTES,
  METHOD_FILES_SEARCH,
  METHOD_FILES_STAT,
  METHOD_HOST_READINESS,
  METHOD_JOBS_KILL,
  METHOD_JOBS_OUTPUT,
  METHOD_PLUGINS_LIST,
  METHOD_PUSH_PREFS,
  METHOD_SCHEDULE_CATALOG,
  METHOD_SCHEDULE_CREATE,
  METHOD_SCHEDULE_DELETE_INACTIVE,
  METHOD_SCHEDULE_DELIVERY_LIMITS,
  METHOD_SCHEDULE_EDIT,
  METHOD_SCHEDULE_HISTORY,
  METHOD_SCHEDULE_LIST,
  METHOD_SCHEDULE_RUN,
  METHOD_SCHEDULE_VIEW,
  METHOD_SEARCH_GLOBAL,
  METHOD_SESSION_FILE_REFERENCES,
  METHOD_SESSION_FILE_STAGE,
  METHOD_SESSION_QUEUE,
  METHOD_SESSION_QUEUE_RESUME,
  METHOD_SESSION_QUEUE_UPDATE,
} from './protocol.ts'
import { wireArgs, type BridgeGateway, type GatewayPeer } from './wire.ts'

export const JOBS_OUTPUT_DEFAULT_MAX_BYTES = 64 * 1024
export const JOBS_OUTPUT_MAX_BYTES = 256 * 1024
export const JOBS_OUTPUT_OPEN_TIMEOUT_MS = 5_000
export const JOBS_OUTPUT_QUIET_MS = 250
export const SEARCH_DEFAULT_LIMIT = 50
export const SEARCH_MAX_LIMIT = 200
export const SEARCH_QUERY_MAX_CHARS = 512
export const SEARCH_READ_TIMEOUT_MS = 15_000
export const SEARCH_COLLECT_CAP = 2_000
export const SEARCH_CURSOR_MAX_SEEN = 5_000
export const PROMPT_FILE_MAX_BASE64_BYTES = 6 * 1024 * 1024
export const PROMPT_FILE_MAX_RECEIPTS = 16
export const PROMPT_FILE_MAX_NAME_CHARS = 255
export const PROMPT_FILE_MAX_RECEIPT_CHARS = 512
export const FILES_READ_MAX_LINES = 20_000
export const FILES_READ_BYTES_DEFAULT = 256 * 1024
export const FILES_READ_BYTES_MAX = 1024 * 1024
export const FILES_WRITE_BYTES_MAX_BASE64 = 6 * 1024 * 1024
export const FILES_SEARCH_MAX_EXCLUSIONS = 64
export const QUEUE_MAX_ITEMS = 500
export const FILE_REFERENCE_MAX_ITEMS = 500
export const OPS_ID_MAX_CHARS = 200
export const OPS_PATH_MAX_CHARS = 4096
export const OPS_PROMPT_MAX_CHARS = 64 * 1024
export const OPS_SCHEDULE_TITLE_MAX_CHARS = 120

const FRAME_BUDGET_BYTES = MAX_FRAME_BYTES - 16 * 1024

const UNAVAILABLE_CODES: ReadonlySet<string> = new Set([
  'method-unavailable', 'gateway/method-unavailable',
  'invocation-unavailable', 'gateway/invocation-unavailable',
  'definition-unavailable', 'gateway/definition-unavailable',
])

export type OpOutcome = { readonly ok: true; readonly r: unknown } | { readonly ok: false; readonly code: string; readonly msg: string }
type Failure = { readonly ok: false; readonly code: string; readonly msg: string }
type CallResult = { readonly ok: true; readonly value: unknown } | Failure

export interface OpsOptions {
  readonly gateway: BridgeGateway
  readonly ownerPeer: GatewayPeer
  readonly roster: DeviceRoster
  readonly jobs: { readonly available: boolean; read(sessionId?: string): unknown }
  readonly approvals: ApprovalRegistry
  readonly push?: PushNotifier
  readonly now: () => number
  readonly log: (message: string) => void
  readonly hostTag?: string
  readonly pushMode?: PushRoute
  readonly hasEndpoint?: (endpoint: string) => boolean
  readonly canDeleteSessions?: () => boolean | undefined
  readonly onDeviceRevoked?: (deviceId: string) => void
  readonly pushTimeZone?: string
}

export interface OpsCallContext {
  readonly deviceId?: string
  readonly unfollowable: (sessionId: string) => Promise<string | undefined>
  readonly connectedAt?: number
}

function refusal(code: string, msg: string): Failure {
  return { ok: false, code, msg }
}

function hasControlCharacters(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code < 32 || code === 127) return true
  }
  return false
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function nonEmptyString(value: unknown, maxChars = OPS_ID_MAX_CHARS): string | undefined {
  return typeof value === 'string' && value.trim() !== '' && value.length <= maxChars ? value : undefined
}

function intIn(value: unknown, min: number, max: number): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max ? value : undefined
}

function isEndpointUnavailableCode(code: string): boolean {
  return UNAVAILABLE_CODES.has(code)
}

function fitsFrame(value: unknown): boolean {
  try {
    return Buffer.byteLength(JSON.stringify(value), 'utf8') <= FRAME_BUDGET_BYTES
  } catch {
    return false
  }
}

function textBlocksFromContent(content: unknown): { type: 'text'; text: string }[] | undefined {
  if (!Array.isArray(content)) return undefined
  const blocks: { type: 'text'; text: string }[] = []
  for (const block of content) {
    if (!isRecord(block) || block.type !== 'text' || typeof block.text !== 'string') return undefined
    blocks.push({ type: 'text', text: block.text })
  }
  return blocks
}

export function deviceSummary(record: DeviceRecord, currentDeviceId: string | undefined): Record<string, unknown> {
  const push = record.push
  return {
    deviceId: record.deviceId,
    fingerprint: record.fingerprint,
    createdAt: record.createdAt,
    lastSeenAt: record.lastSeenAt,
    ...(currentDeviceId !== undefined && record.deviceId === currentDeviceId ? { current: true } : {}),
    ...(push === undefined ? {} : {
      push: {
        platform: push.platform === 'android' ? 'android' : 'ios',
        environment: push.environment,
        bundle: push.bundle,
        registeredAt: push.registeredAt,
        liveActivityCount: push.liveActivityTokens?.length ?? 0,
        hasRelayToken: push.relayToken !== undefined && push.relayToken !== '',
      },
    }),
    ...(record.relay === undefined ? {} : { relay: { receivedAt: record.relay.receivedAt } }),
  }
}

export function encodeSearchCursor(seen: readonly string[]): string {
  return Buffer.from(JSON.stringify({ v: 1, seen }), 'utf8').toString('base64url')
}

export function decodeSearchCursor(raw: unknown): string[] | undefined {
  if (typeof raw !== 'string' || raw === '' || raw.length > 2_000_000) return undefined
  try {
    const parsed: unknown = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'))
    if (!isRecord(parsed) || parsed.v !== 1 || !Array.isArray(parsed.seen) || parsed.seen.length > SEARCH_CURSOR_MAX_SEEN) return undefined
    const seen: string[] = []
    for (const id of parsed.seen) {
      const valid = nonEmptyString(id, OPS_ID_MAX_CHARS)
      if (valid === undefined) return undefined
      seen.push(valid)
    }
    return seen
  } catch {
    return undefined
  }
}

async function nextWithTimeout(iterator: AsyncIterator<unknown>, ms: number): Promise<{ readonly timedOut: true } | { readonly timedOut: false; readonly result: IteratorResult<unknown> }> {
  let timer: NodeJS.Timeout | undefined
  const pending = iterator.next()
  try {
    const expiry = new Promise<{ readonly timedOut: true }>(resolve => {
      timer = setTimeout(() => resolve({ timedOut: true }), ms)
      timer.unref?.()
    })
    const outcome = await Promise.race([pending.then(result => ({ timedOut: false as const, result })), expiry])
    if (outcome.timedOut) pending.catch(() => undefined)
    return outcome
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

export class OpsService {
  readonly #o: OpsOptions

  constructor(options: OpsOptions) {
    this.#o = options
  }

  async handle(method: string, payload: Readonly<Record<string, unknown>>, ctx: OpsCallContext): Promise<OpOutcome> {
    switch (method) {
      case METHOD_APPROVAL_LIST: return this.#approvalList(payload)
      case METHOD_PUSH_PREFS: return await this.#pushPrefs(payload, ctx)
      case METHOD_HOST_READINESS: return this.#hostReadiness(payload)
      case METHOD_DEVICES_LIST: return this.#devicesList(payload, ctx)
      case METHOD_DEVICES_REVOKE: return await this.#devicesRevoke(payload)
      case METHOD_JOBS_OUTPUT: return await this.#jobsOutput(payload, ctx)
      case METHOD_JOBS_KILL: return await this.#jobsKill(payload, ctx)
      case METHOD_SCHEDULE_DELIVERY_LIMITS:
      case METHOD_SCHEDULE_CATALOG:
      case METHOD_SCHEDULE_CREATE:
      case METHOD_SCHEDULE_LIST:
      case METHOD_SCHEDULE_VIEW:
      case METHOD_SCHEDULE_HISTORY:
      case METHOD_SCHEDULE_RUN:
      case METHOD_SCHEDULE_DELETE_INACTIVE:
      case METHOD_SCHEDULE_EDIT:
        return await this.#schedule(method, payload)
      case METHOD_SESSION_QUEUE: return await this.#sessionQueue(payload, ctx)
      case METHOD_SESSION_QUEUE_UPDATE: return await this.#sessionQueueUpdate(payload, ctx)
      case METHOD_SESSION_QUEUE_RESUME: return await this.#sessionQueueResume(payload, ctx)
      case METHOD_SEARCH_GLOBAL: return await this.#searchGlobal(payload)
      case METHOD_SESSION_FILE_REFERENCES: return await this.#fileReferences(payload, ctx)
      case METHOD_SESSION_FILE_STAGE: return await this.fileStage(payload, ctx)
      case METHOD_FILES_LIST:
      case METHOD_FILES_READ:
      case METHOD_FILES_STAT:
      case METHOD_FILES_READ_BYTES:
      case METHOD_FILES_WRITE_BYTES:
      case METHOD_FILES_SEARCH:
        return await this.#files(method, payload, ctx)
      case METHOD_DIAGNOSTICS_LINK: return await this.#diagnosticsLink(ctx)
      case METHOD_PLUGINS_LIST: return await this.#pluginsList(payload)
      default: return refusal(CODE_INTERNAL, `unsupported ops method ${method}`)
    }
  }

  #mounted(endpoint: string): boolean {
    if (this.#o.hasEndpoint === undefined) return true
    try {
      return this.#o.hasEndpoint(endpoint) !== false
    } catch {
      return true
    }
  }

  async #invokeOnce(namespace: string, method: string, request: Readonly<Record<string, unknown>>): Promise<CallResult> {
    try {
      const value = await this.#o.gateway.invoke({
        namespace,
        method,
        args: wireArgs(namespace, method, request),
        peer: this.#o.ownerPeer,
      })
      return { ok: true, value }
    } catch (error) {
      const code = errorCodeOf(error, CODE_INTERNAL)
      this.#o.log(`${namespace}/${method} failed: ${code}`)
      return refusal(code, failureText(error))
    }
  }

  #unavailable(call: Failure, code: string, msg: string): Failure {
    return isEndpointUnavailableCode(call.code) ? refusal(code, msg) : call
  }

  #noArgs(payload: Readonly<Record<string, unknown>>, method: string): Failure | undefined {
    return Object.keys(payload).length > 0 ? refusal(CODE_INVALID_ARGS, `${method} takes no arguments`) : undefined
  }

  async #sessionScope(sessionId: string, ctx: OpsCallContext): Promise<Failure | undefined> {
    const reason = await ctx.unfollowable(sessionId)
    return reason === undefined ? undefined : refusal(CODE_SESSION_NOT_FOLLOWABLE, reason)
  }

  #approvalList(payload: Readonly<Record<string, unknown>>): OpOutcome {
    const bad = this.#noArgs(payload, 'approval.list')
    if (bad !== undefined) return bad
    try {
      return { ok: true, r: { approvals: this.#o.approvals.openPrompts(), complete: true } }
    } catch (error) {
      this.#o.log(`approval.list failed: ${failureText(error)}`)
      return refusal(CODE_APPROVAL_LIST_UNAVAILABLE, 'this bridge could not read the approvals it is holding')
    }
  }

  async #pushPrefs(payload: Readonly<Record<string, unknown>>, ctx: OpsCallContext): Promise<OpOutcome> {
    const deviceId = ctx.deviceId
    if (deviceId === undefined) return refusal(CODE_UNPAIRED, 'this connection is not paired')
    const current: PushPreferences = this.#o.roster.pushPrefsOf(deviceId) ?? defaultPushPreferences()
    const source = isRecord(payload.prefs) ? payload.prefs : payload
    if (!hasPushPrefsKeys(source)) {
      return { ok: true, r: { preferences: current } }
    }
    const parsed = parsePushPreferencesPatch(source, current)
    if (!parsed.ok) return refusal(CODE_INVALID_ARGS, parsed.msg)
    try {
      const stored = await this.#o.roster.setPushPrefs(deviceId, parsed.preferences)
      if (!stored) return refusal(CODE_UNPAIRED, 'this connection names no paired device')
    } catch (error) {
      this.#o.log(`push.prefs could not persist device preferences: ${failureText(error)}`)
      return refusal(CODE_INTERNAL, 'could not write the device roster')
    }
    return { ok: true, r: { preferences: parsed.preferences } }
  }

  #hostReadiness(payload: Readonly<Record<string, unknown>>): OpOutcome {
    const bad = this.#noArgs(payload, 'host.readiness')
    if (bad !== undefined) return bad
    const pushEnabled = this.#o.push?.enabled ?? false
    const domains = {
      session: { available: this.#mounted('session/list'), delete: this.#mounted('workspace/deleteSession') && this.#o.canDeleteSessions?.() !== false },
      jobs: { available: this.#o.jobs.available || this.#mounted('job/list'), output: this.#mounted('job/follow'), kill: this.#mounted('job/kill') },
      schedule: { available: this.#mounted('schedule/catalog') },
      queue: { available: this.#mounted('session/state'), edit: this.#mounted('session/updateQueue') },
      search: { available: this.#mounted('session/searchStream') },
      files: { available: this.#mounted('workspaceFiles/list'), write: this.#mounted('workspaceFiles/writeBytes') },
      fileReferences: { available: this.#mounted('fileReferences/list') },
      fileUpload: { available: this.#mounted('fileUploads/upload') },
      plugins: { available: this.#mounted('pluginInventory/list') },
      push: { available: pushEnabled, enabled: pushEnabled, mode: this.#o.push?.mode ?? this.#o.pushMode ?? 'off' },
    }
    return {
      ok: true,
      r: {
        ready: domains.session.available,
        proto: PROTO,
        minor: MINOR,
        ...(this.#o.hostTag === undefined ? {} : { hostTag: this.#o.hostTag }),
        domains,
      },
    }
  }

  #devicesList(payload: Readonly<Record<string, unknown>>, ctx: OpsCallContext): OpOutcome {
    const bad = this.#noArgs(payload, 'devices.list')
    if (bad !== undefined) return bad
    try {
      const rows = this.#o.roster.devices().map(row => deviceSummary(row, ctx.deviceId))
      return { ok: true, r: { devices: rows } }
    } catch (error) {
      this.#o.log(`devices.list failed: ${failureText(error)}`)
      return refusal(CODE_HOST_OPS_UNAVAILABLE, 'this bridge could not read the device roster')
    }
  }

  async #devicesRevoke(payload: Readonly<Record<string, unknown>>): Promise<OpOutcome> {
    const deviceId = nonEmptyString(payload.deviceId)
    if (deviceId === undefined) return refusal(CODE_INVALID_ARGS, 'devices.revoke requires deviceId')
    let removed = false
    try {
      removed = await this.#o.roster.revoke(deviceId)
    } catch (error) {
      this.#o.log(`devices.revoke could not update the device roster: ${failureText(error)}`)
      return refusal(CODE_INTERNAL, 'could not write the device roster')
    }
    if (removed && this.#o.onDeviceRevoked !== undefined) {
      try {
        this.#o.onDeviceRevoked(deviceId)
      } catch (error) {
        this.#o.log(`devices.revoke could not close revoked sockets: ${failureText(error)}`)
      }
    }
    return { ok: true, r: { ok: true, revoked: removed } }
  }

  async #jobsOutput(payload: Readonly<Record<string, unknown>>, ctx: OpsCallContext): Promise<OpOutcome> {
    const jobId = nonEmptyString(payload.jobId)
    if (jobId === undefined) return refusal(CODE_INVALID_ARGS, 'jobs.output requires jobId')
    let sessionId: string | undefined
    if (payload.sessionId !== undefined) {
      const valid = nonEmptyString(payload.sessionId)
      if (valid === undefined) return refusal(CODE_INVALID_ARGS, 'jobs.output sessionId must be a non-empty string when present')
      sessionId = valid
      const scopeFailure = await this.#sessionScope(sessionId, ctx)
      if (scopeFailure !== undefined) return scopeFailure
    }
    let from: number | undefined
    if (payload.from !== undefined) {
      const valid = intIn(payload.from, 0, Number.MAX_SAFE_INTEGER)
      if (valid === undefined) return refusal(CODE_INVALID_ARGS, 'jobs.output from must be a non-negative safe integer')
      from = valid
    }
    let budget = JOBS_OUTPUT_DEFAULT_MAX_BYTES
    if (payload.maxBytes !== undefined) {
      const valid = intIn(payload.maxBytes, 1, JOBS_OUTPUT_MAX_BYTES)
      if (valid === undefined) return refusal(CODE_INVALID_ARGS, `jobs.output maxBytes must be between 1 and ${JOBS_OUTPUT_MAX_BYTES}`)
      budget = valid
    }
    if (!this.#mounted('job/follow')) return refusal(CODE_JOBS_UNAVAILABLE, 'this host serves no job/follow endpoint')
    const controller = new AbortController()
    let iterator: AsyncIterator<unknown> | undefined
    const chunks: Record<string, unknown>[] = []
    const textParts: string[] = []
    let bytes = 0
    let cursor = from ?? 0
    let startOffset = from ?? 0
    let anchored = false
    let lossy = false
    let eof = false
    let job: unknown
    try {
      const stream = await this.#o.gateway.stream({
        namespace: 'job',
        method: 'follow',
        args: wireArgs('job', 'follow', { jobId, ...(sessionId === undefined ? {} : { sessionId }), ...(from === undefined ? {} : { from }) }),
        peer: this.#o.ownerPeer,
        signal: controller.signal,
      })
      iterator = stream[Symbol.asyncIterator]()
      for (;;) {
        const step = await nextWithTimeout(iterator, chunks.length === 0 && !anchored ? JOBS_OUTPUT_OPEN_TIMEOUT_MS : JOBS_OUTPUT_QUIET_MS)
        if (step.timedOut) break
        if (step.result.done === true) {
          eof = true
          break
        }
        const frame = step.result.value
        if (!isRecord(frame)) continue
        if (frame.type === 'opened') {
          anchored = true
          if (isRecord(frame.job)) job = projectJob(frame.job as unknown as JobViewLike)
          if (from === undefined && intIn(frame.from, 0, Number.MAX_SAFE_INTEGER) !== undefined) {
            cursor = frame.from as number
            startOffset = cursor
          }
          continue
        }
        if (frame.type === 'output') {
          anchored = true
          if (frame.lossy === true) lossy = true
          let completeFrame = true
          let lastEnd: number | undefined
          if (Array.isArray(frame.chunks)) {
            const list = frame.chunks
            for (let index = 0; index < list.length; index += 1) {
              const raw: unknown = list[index]
              if (!isRecord(raw) || typeof raw.text !== 'string' || typeof raw.at !== 'number' || !Number.isFinite(raw.at)) continue
              const chunkBytes = Buffer.byteLength(raw.text, 'utf8')
              if (bytes >= budget || (bytes > 0 && bytes + chunkBytes > budget)) {
                completeFrame = false
                break
              }
              chunks.push({
                at: raw.at,
                text: raw.text,
                ...(typeof raw.channel === 'string' ? { channel: raw.channel } : {}),
                ...(raw.gapBefore === true ? { gapBefore: true } : {}),
              })
              textParts.push(raw.text)
              bytes += chunkBytes
              lastEnd = raw.at + chunkBytes
              if (lastEnd > cursor) cursor = lastEnd
              if (bytes >= budget) break
            }
          }
          if (completeFrame && typeof frame.next === 'number' && Number.isFinite(frame.next) && frame.next > cursor) cursor = frame.next
          else if (lastEnd !== undefined && lastEnd > cursor) cursor = lastEnd
          if (bytes >= budget || !completeFrame) break
          continue
        }
        if (frame.type === 'status') {
          if (isRecord(frame.job)) job = projectJob(frame.job as unknown as JobViewLike)
          eof = true
          break
        }
      }
    } catch (error) {
      if (!controller.signal.aborted) {
        const code = errorCodeOf(error, CODE_JOBS_UNAVAILABLE)
        return isEndpointUnavailableCode(code) ? refusal(CODE_JOBS_UNAVAILABLE, 'this host serves no job/follow endpoint') : refusal(code, failureText(error))
      }
    } finally {
      controller.abort()
      if (iterator?.return !== undefined) {
        try {
          void Promise.resolve(iterator.return()).catch(() => undefined)
        } catch {
          // Stream teardown is best-effort after abort.
        }
      }
    }
    return {
      ok: true,
      r: {
        jobId,
        from: startOffset,
        next: cursor,
        chunks,
        text: textParts.join(''),
        bytes,
        eof,
        ...(lossy ? { lossy: true } : {}),
        ...(job === undefined ? {} : { job }),
      },
    }
  }

  async #jobsKill(payload: Readonly<Record<string, unknown>>, ctx: OpsCallContext): Promise<OpOutcome> {
    const jobId = nonEmptyString(payload.jobId)
    const sessionId = nonEmptyString(payload.sessionId)
    if (jobId === undefined || sessionId === undefined) return refusal(CODE_INVALID_ARGS, 'jobs.kill requires jobId and sessionId')
    const scopeFailure = await this.#sessionScope(sessionId, ctx)
    if (scopeFailure !== undefined) return scopeFailure
    if (!this.#mounted('job/kill')) return refusal(CODE_JOBS_UNAVAILABLE, 'this host serves no job/kill endpoint')
    const call = await this.#invokeOnce('job', 'kill', { sessionId, jobId })
    if (!call.ok) return this.#unavailable(call, CODE_JOBS_UNAVAILABLE, 'this host serves no job/kill endpoint')
    return { ok: true, r: call.value }
  }

  async #schedule(method: string, payload: Readonly<Record<string, unknown>>): Promise<OpOutcome> {
    let hostMethod = ''
    let request: Record<string, unknown> = {}
    switch (method) {
      case METHOD_SCHEDULE_DELIVERY_LIMITS:
        hostMethod = 'deliveryLimits'
        break
      case METHOD_SCHEDULE_CATALOG:
        hostMethod = 'catalog'
        break
      case METHOD_SCHEDULE_DELETE_INACTIVE:
        hostMethod = 'deleteInactive'
        break
      case METHOD_SCHEDULE_LIST: {
        hostMethod = 'list'
        if (payload.active !== undefined && typeof payload.active !== 'boolean') return refusal(CODE_INVALID_ARGS, 'schedule.list active must be a boolean')
        if (payload.limit !== undefined && intIn(payload.limit, 1, 100_000) === undefined) return refusal(CODE_INVALID_ARGS, 'schedule.list limit must be a positive integer')
        if (payload.offset !== undefined && intIn(payload.offset, 0, Number.MAX_SAFE_INTEGER) === undefined) return refusal(CODE_INVALID_ARGS, 'schedule.list offset must be a non-negative integer')
        request = {
          ...(payload.active === undefined ? {} : { active: payload.active }),
          ...(payload.limit === undefined ? {} : { limit: payload.limit }),
          ...(payload.offset === undefined ? {} : { offset: payload.offset }),
        }
        break
      }
      case METHOD_SCHEDULE_VIEW:
      case METHOD_SCHEDULE_RUN: {
        hostMethod = method === METHOD_SCHEDULE_VIEW ? 'view' : 'run'
        const id = nonEmptyString(payload.id)
        if (id === undefined) return refusal(CODE_INVALID_ARGS, `${method} requires id`)
        request = { id }
        break
      }
      case METHOD_SCHEDULE_HISTORY: {
        hostMethod = 'history'
        const id = nonEmptyString(payload.id)
        if (id === undefined) return refusal(CODE_INVALID_ARGS, 'schedule.history requires id')
        if (payload.limit !== undefined && intIn(payload.limit, 1, 100) === undefined) return refusal(CODE_INVALID_ARGS, 'schedule.history limit must be an integer from 1 to 100')
        if (payload.before !== undefined && nonEmptyString(payload.before) === undefined) return refusal(CODE_INVALID_ARGS, 'schedule.history before must be a non-empty string')
        request = { id, limit: payload.limit === undefined ? 50 : payload.limit, ...(payload.before === undefined ? {} : { before: payload.before }) }
        break
      }
      case METHOD_SCHEDULE_CREATE: {
        hostMethod = 'create'
        if (typeof payload.title !== 'string' || payload.title.trim() === '' || payload.title.length > OPS_SCHEDULE_TITLE_MAX_CHARS) {
          return refusal(CODE_INVALID_ARGS, `schedule.create title must be non-blank and at most ${OPS_SCHEDULE_TITLE_MAX_CHARS} characters`)
        }
        if (typeof payload.prompt !== 'string' || payload.prompt.trim() === '' || payload.prompt.length > OPS_PROMPT_MAX_CHARS) {
          return refusal(CODE_INVALID_ARGS, 'schedule.create prompt must be non-blank and bounded')
        }
        if (!isRecord(payload.timing) || typeof payload.timing.kind !== 'string') {
          return refusal(CODE_INVALID_ARGS, 'schedule.create requires timing with a kind')
        }
        if (payload.target !== undefined && !isRecord(payload.target)) return refusal(CODE_INVALID_ARGS, 'schedule.create target must be an object')
        request = { title: payload.title, prompt: payload.prompt, timing: payload.timing, ...(payload.target === undefined ? {} : { target: payload.target }) }
        break
      }
      case METHOD_SCHEDULE_EDIT: {
        hostMethod = 'edit'
        const id = nonEmptyString(payload.id)
        const action = payload.action
        if (id === undefined || (action !== 'update' && action !== 'delete')) {
          return refusal(CODE_INVALID_ARGS, 'schedule.edit requires id and action of update or delete')
        }
        if (action === 'update' && !isRecord(payload.patch)) return refusal(CODE_INVALID_ARGS, 'schedule.edit update requires a patch object')
        if (action === 'update' && payload.patch !== undefined && !isRecord(payload.patch)) return refusal(CODE_INVALID_ARGS, 'schedule.edit patch must be an object')
        if (payload.expectedUpdatedAt !== undefined && payload.expectedUpdatedAt !== null && typeof payload.expectedUpdatedAt !== 'string') {
          return refusal(CODE_INVALID_ARGS, 'schedule.edit expectedUpdatedAt must be a string or null')
        }
        request = {
          id,
          action,
          ...(payload.patch === undefined ? {} : { patch: payload.patch }),
          ...(payload.expectedUpdatedAt === undefined ? {} : { expectedUpdatedAt: payload.expectedUpdatedAt }),
        }
        break
      }
      default: return refusal(CODE_INTERNAL, 'unknown schedule method')
    }
    if ((hostMethod === 'deliveryLimits' || hostMethod === 'catalog' || hostMethod === 'deleteInactive') && Object.keys(payload).length > 0) {
      return refusal(CODE_INVALID_ARGS, `${method} takes no arguments`)
    }
    if (!this.#mounted(`schedule/${hostMethod}`)) return refusal(CODE_SCHEDULE_UNAVAILABLE, `this host serves no schedule/${hostMethod} endpoint`)
    // Single attempt for every schedule method: create/run/edit/deleteInactive must never blind-retry a write.
    const call = await this.#invokeOnce('schedule', hostMethod, request)
    if (!call.ok) return this.#unavailable(call, CODE_SCHEDULE_UNAVAILABLE, `this host serves no schedule/${hostMethod} endpoint`)
    if (!fitsFrame(call.value)) return refusal(FRAME_TOO_LARGE, `${method} result exceeds one frame budget`)
    return { ok: true, r: call.value }
  }

  async #sessionQueue(payload: Readonly<Record<string, unknown>>, ctx: OpsCallContext): Promise<OpOutcome> {
    const sessionId = nonEmptyString(payload.sessionId)
    if (sessionId === undefined) return refusal(CODE_INVALID_ARGS, 'session.queue requires sessionId')
    const scopeFailure = await this.#sessionScope(sessionId, ctx)
    if (scopeFailure !== undefined) return scopeFailure
    if (!this.#mounted('session/state')) return refusal(CODE_QUEUE_UNAVAILABLE, 'this host serves no session/state endpoint')
    const call = await this.#invokeOnce('session', 'state', { sessionId })
    if (!call.ok) return this.#unavailable(call, CODE_QUEUE_UNAVAILABLE, 'this host serves no session/state endpoint')
    if (!isRecord(call.value)) return refusal(CODE_QUEUE_UNAVAILABLE, 'session/state returned no session state')
    const rawItems = Array.isArray(call.value.queue) ? call.value.queue : []
    const items: Record<string, unknown>[] = []
    for (const raw of rawItems) {
      if (items.length >= QUEUE_MAX_ITEMS) break
      if (!isRecord(raw)) continue
      const itemId = nonEmptyString(raw.id, OPS_ID_MAX_CHARS)
      if (itemId === undefined) continue
      const blocks = textBlocksFromContent(raw.content)
      if (blocks === undefined) continue
      const rpcId = nonEmptyString(raw.rpcId, OPS_ID_MAX_CHARS)
      items.push({
        itemId,
        ...(rpcId === undefined ? {} : { rpcId }),
        placement: typeof raw.placement === 'string' ? raw.placement : 'queued',
        text: blocks.map(block => block.text).join('\n'),
        content: blocks,
      })
    }
    return {
      ok: true,
      r: {
        sessionId,
        running: call.value.running === true,
        cursor: typeof call.value.cursor === 'number' && Number.isFinite(call.value.cursor) ? call.value.cursor : 0,
        items,
      },
    }
  }

  async #sessionQueueUpdate(payload: Readonly<Record<string, unknown>>, ctx: OpsCallContext): Promise<OpOutcome> {
    const sessionId = nonEmptyString(payload.sessionId)
    const itemId = nonEmptyString(payload.itemId) ?? nonEmptyString(payload.id)
    if (sessionId === undefined || itemId === undefined) return refusal(CODE_INVALID_ARGS, 'session.queue.update requires sessionId and itemId')
    let kind: string | undefined
    let textBlocks: { type: 'text'; text: string }[] | undefined
    if (typeof payload.action === 'string') {
      kind = payload.action
    } else if (isRecord(payload.action)) {
      kind = typeof payload.action.kind === 'string' ? payload.action.kind : undefined
      if (payload.action.content !== undefined) textBlocks = textBlocksFromContent(payload.action.content)
    }
    if (kind !== 'edit' && kind !== 'remove' && kind !== 'steer') {
      return refusal(CODE_INVALID_ARGS, 'session.queue.update action must be edit, remove or steer')
    }
    let action: Record<string, unknown>
    if (kind === 'edit') {
      if (textBlocks === undefined) {
        if (typeof payload.text === 'string') textBlocks = [{ type: 'text', text: payload.text }]
        else if (payload.action !== undefined && typeof (payload.action as { text?: unknown }).text === 'string') textBlocks = [{ type: 'text', text: (payload.action as { text: string }).text }]
      }
      if (textBlocks === undefined || textBlocks.length === 0) return refusal(CODE_INVALID_ARGS, 'session.queue.update edit requires non-empty text content')
      const text = textBlocks.map(block => block.text).join('\n')
      if (text.trim() === '' || Buffer.byteLength(text, 'utf8') > OPS_PROMPT_MAX_CHARS) {
        return refusal(CODE_INVALID_ARGS, 'session.queue.update edit requires non-whitespace text within the size limit')
      }
      action = { kind: 'edit', content: textBlocks.map(block => ({ type: 'text', text: block.text })) }
    } else {
      action = { kind }
    }
    const scopeFailure = await this.#sessionScope(sessionId, ctx)
    if (scopeFailure !== undefined) return scopeFailure
    if (!this.#mounted('session/updateQueue')) return refusal(CODE_QUEUE_UNAVAILABLE, 'this host serves no session/updateQueue endpoint')
    const call = await this.#invokeOnce('session', 'updateQueue', { sessionId, itemId, action })
    if (!call.ok) return this.#unavailable(call, CODE_QUEUE_UNAVAILABLE, 'this host serves no session/updateQueue endpoint')
    return { ok: true, r: call.value }
  }

  async #sessionQueueResume(payload: Readonly<Record<string, unknown>>, ctx: OpsCallContext): Promise<OpOutcome> {
    const sessionId = nonEmptyString(payload.sessionId)
    if (sessionId === undefined) return refusal(CODE_INVALID_ARGS, 'session.queue.resume requires sessionId')
    const scopeFailure = await this.#sessionScope(sessionId, ctx)
    if (scopeFailure !== undefined) return scopeFailure
    if (!this.#mounted('session/resumeQueue')) return refusal(CODE_QUEUE_UNAVAILABLE, 'this host serves no session/resumeQueue endpoint')
    const call = await this.#invokeOnce('session', 'resumeQueue', { sessionId })
    if (!call.ok) return this.#unavailable(call, CODE_QUEUE_UNAVAILABLE, 'this host serves no session/resumeQueue endpoint')
    return { ok: true, r: call.value }
  }

  async #searchGlobal(payload: Readonly<Record<string, unknown>>): Promise<OpOutcome> {
    const query = nonEmptyString(payload.query, SEARCH_QUERY_MAX_CHARS)
    if (query === undefined || query.trim() === '') return refusal(CODE_INVALID_ARGS, `search.global requires a non-blank query of at most ${SEARCH_QUERY_MAX_CHARS} characters`)
    let archived: 'exclude' | 'include' | 'only' | undefined
    if (payload.archived !== undefined) {
      if (payload.archived !== 'exclude' && payload.archived !== 'include' && payload.archived !== 'only') {
        return refusal(CODE_INVALID_ARGS, 'search.global archived must be exclude, include or only')
      }
      archived = payload.archived
    }
    if (payload.expanded !== undefined && typeof payload.expanded !== 'boolean') return refusal(CODE_INVALID_ARGS, 'search.global expanded must be a boolean')
    let limit = SEARCH_DEFAULT_LIMIT
    if (payload.limit !== undefined) {
      const valid = intIn(payload.limit, 1, SEARCH_MAX_LIMIT)
      if (valid === undefined) return refusal(CODE_INVALID_ARGS, `search.global limit must be between 1 and ${SEARCH_MAX_LIMIT}`)
      limit = valid
    }
    let priorSeen: string[] = []
    if (payload.cursor !== undefined) {
      const decoded = decodeSearchCursor(payload.cursor)
      if (decoded === undefined) return refusal(CODE_INVALID_ARGS, 'search.global cursor is invalid')
      priorSeen = decoded
    }
    if (!this.#mounted('session/searchStream')) return refusal(CODE_SEARCH_UNAVAILABLE, 'this host serves no session/searchStream endpoint')
    const controller = new AbortController()
    let iterator: AsyncIterator<unknown> | undefined
    const collected: Record<string, unknown>[] = []
    let hasMoreFromHost = false
    let available = false
    let complete = false
    let sawDone = false
    let timedOut = false
    try {
      const stream = await this.#o.gateway.stream({
        namespace: 'session',
        method: 'searchStream',
        args: wireArgs('session', 'searchStream', {
          query: query.trim(),
          ...(archived === undefined ? {} : { archived }),
          ...(payload.expanded === undefined ? {} : { expanded: payload.expanded }),
          ...(priorSeen.length === 0 ? {} : { seen: priorSeen }),
        }),
        peer: this.#o.ownerPeer,
        signal: controller.signal,
      })
      iterator = stream[Symbol.asyncIterator]()
      for (;;) {
        const step = await nextWithTimeout(iterator, SEARCH_READ_TIMEOUT_MS)
        if (step.timedOut) {
          timedOut = true
          break
        }
        if (step.result.done === true) break
        const frame = step.result.value
        if (!isRecord(frame)) continue
        if (frame.type === 'matches' && Array.isArray(frame.items)) {
          for (const raw of frame.items) {
            if (collected.length >= SEARCH_COLLECT_CAP) break
            if (!isRecord(raw)) continue
            const sessionId = nonEmptyString(raw.sessionId, OPS_ID_MAX_CHARS)
            if (sessionId === undefined) continue
            const highlights: { start: number; end: number }[] = []
            if (Array.isArray(raw.highlights)) {
              for (const span of raw.highlights) {
                if (!isRecord(span)) continue
                const start = intIn(span.start, 0, Number.MAX_SAFE_INTEGER)
                const end = intIn(span.end, 0, Number.MAX_SAFE_INTEGER)
                if (start !== undefined && end !== undefined && end >= start) highlights.push({ start, end })
              }
            }
            collected.push({
              sessionId,
              ...(typeof raw.title === 'string' && raw.title !== '' ? { title: raw.title } : {}),
              field: typeof raw.field === 'string' && raw.field !== '' ? raw.field : 'title',
              snippet: typeof raw.snippet === 'string' ? raw.snippet : '',
              highlights,
            })
          }
          continue
        }
        if (frame.type === 'done') {
          sawDone = true
          hasMoreFromHost = frame.hasMore === true
          available = frame.available === true
          complete = frame.complete === true
          break
        }
      }
    } catch (error) {
      if (!controller.signal.aborted) {
        const code = errorCodeOf(error, CODE_SEARCH_UNAVAILABLE)
        return isEndpointUnavailableCode(code) ? refusal(CODE_SEARCH_UNAVAILABLE, 'this host serves no session/searchStream endpoint') : refusal(code, failureText(error))
      }
    } finally {
      controller.abort()
      if (iterator?.return !== undefined) {
        try {
          void Promise.resolve(iterator.return()).catch(() => undefined)
        } catch {
          // Best-effort stream close.
        }
      }
    }
    const items = collected.slice(0, limit)
    const hasMore = !timedOut && (hasMoreFromHost || collected.length > limit)
    let nextCursor: string | undefined
    if (hasMore && items.length > 0) {
      const seen = [...new Set([...priorSeen, ...items.map(item => String(item.sessionId))])]
      if (seen.length <= SEARCH_CURSOR_MAX_SEEN) nextCursor = encodeSearchCursor(seen)
    }
    return {
      ok: true,
      r: {
        items,
        hasMore: nextCursor === undefined ? false : hasMore,
        available: sawDone ? available : false,
        complete: timedOut || !sawDone ? false : complete,
        ...(nextCursor === undefined ? {} : { nextCursor }),
      },
    }
  }

  async #fileReferences(payload: Readonly<Record<string, unknown>>, ctx: OpsCallContext): Promise<OpOutcome> {
    const agentId = nonEmptyString(payload.agentId)
    if (agentId === undefined || typeof payload.query !== 'string' || payload.query.length > SEARCH_QUERY_MAX_CHARS) {
      return refusal(CODE_INVALID_ARGS, `session.fileReferences requires agentId and a query string of at most ${SEARCH_QUERY_MAX_CHARS} characters`)
    }
    const scopeFailure = await this.#sessionScope(agentId, ctx)
    if (scopeFailure !== undefined) return scopeFailure
    if (!this.#mounted('fileReferences/list')) return refusal(CODE_FILE_REFERENCES_UNAVAILABLE, 'this host serves no fileReferences/list endpoint')
    const call = await this.#invokeOnce('fileReferences', 'list', { agentId, query: payload.query })
    if (!call.ok) return this.#unavailable(call, CODE_FILE_REFERENCES_UNAVAILABLE, 'this host serves no fileReferences/list endpoint')
    if (!Array.isArray(call.value)) return refusal(CODE_INTERNAL, 'fileReferences/list returned no candidate array')
    const items: { path: string; kind: 'file' | 'directory' }[] = []
    for (const entry of call.value) {
      if (items.length >= FILE_REFERENCE_MAX_ITEMS) break
      if (!isRecord(entry) || typeof entry.path !== 'string' || entry.path === '') continue
      items.push({ path: entry.path, kind: entry.kind === 'directory' ? 'directory' : 'file' })
    }
    return { ok: true, r: { agentId, items } }
  }

  /** Also called by BridgeConnection when session.prompt carries file receipts validation only reuses constants. */
  async fileStage(payload: Readonly<Record<string, unknown>>, ctx: OpsCallContext): Promise<OpOutcome> {
    const sessionId = nonEmptyString(payload.sessionId) ?? nonEmptyString(payload.agentId)
    if (sessionId === undefined) return refusal(CODE_INVALID_ARGS, 'session.fileStage requires sessionId')
    const data = payload.data
    if (typeof data !== 'string' || data === '' || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) {
      return refusal(CODE_INVALID_ARGS, 'session.fileStage requires data as canonical base64')
    }
    if (Buffer.byteLength(data, 'utf8') > PROMPT_FILE_MAX_BASE64_BYTES) {
      return refusal(CODE_INVALID_ARGS, `session.fileStage data exceeds the ${PROMPT_FILE_MAX_BASE64_BYTES} byte base64 limit`)
    }
    if (Buffer.from(data, 'base64').byteLength === 0) return refusal(CODE_INVALID_ARGS, 'session.fileStage data decodes to no bytes')
    let name: string | undefined
    if (payload.name !== undefined) {
      if (typeof payload.name !== 'string' || payload.name.trim() === '' || payload.name.length > PROMPT_FILE_MAX_NAME_CHARS || hasControlCharacters(payload.name)) {
        return refusal(CODE_INVALID_ARGS, 'session.fileStage name must be a non-empty display name without control characters')
      }
      name = payload.name
    }
    const scopeFailure = await this.#sessionScope(sessionId, ctx)
    if (scopeFailure !== undefined) return scopeFailure
    if (!this.#mounted('fileUploads/upload')) return refusal(CODE_FILE_STAGE_UNAVAILABLE, 'this host serves no fileUploads/upload endpoint')
    const call = await this.#invokeOnce('fileUploads', 'upload', { agentId: sessionId, request: { data, ...(name === undefined ? {} : { name }) } })
    if (!call.ok) return this.#unavailable(call, CODE_FILE_STAGE_UNAVAILABLE, 'this host serves no fileUploads/upload endpoint')
    if (!isRecord(call.value) || typeof call.value.receiptId !== 'string' || call.value.receiptId === '') {
      return refusal(CODE_INTERNAL, 'fileUploads/upload returned no receiptId')
    }
    const file = isRecord(call.value.file)
      ? {
        ...(typeof call.value.file.attachmentId === 'string' ? { attachmentId: call.value.file.attachmentId } : {}),
        ...(typeof call.value.file.name === 'string' ? { name: call.value.file.name } : {}),
        ...(typeof call.value.file.bytes === 'number' && Number.isFinite(call.value.file.bytes) ? { bytes: call.value.file.bytes } : {}),
      }
      : undefined
    return { ok: true, r: { receiptId: call.value.receiptId, ...(file === undefined ? {} : { file }) } }
  }

  async #files(method: string, payload: Readonly<Record<string, unknown>>, ctx: OpsCallContext): Promise<OpOutcome> {
    const label = method
    const scope = nonEmptyString(payload.workspaceFileScopeId)
    if (scope === undefined) return refusal(CODE_INVALID_ARGS, `${label} requires workspaceFileScopeId`)
    const path = nonEmptyString(payload.path, OPS_PATH_MAX_CHARS)
    if (path === undefined || path.includes('\0')) return refusal(CODE_INVALID_ARGS, `${label} requires a non-empty path`)
    if (payload.hostId !== undefined && nonEmptyString(payload.hostId, OPS_ID_MAX_CHARS) === undefined) {
      return refusal(CODE_INVALID_ARGS, `${label} hostId must be a non-empty string when present`)
    }
    const location = { path, ...(payload.hostId === undefined ? {} : { hostId: payload.hostId }) }
    const scopeFailure = await this.#sessionScope(scope, ctx)
    if (scopeFailure !== undefined) return scopeFailure

    let endpoint = ''
    let request: Record<string, unknown>
    if (method === METHOD_FILES_LIST || method === METHOD_FILES_STAT) {
      endpoint = method === METHOD_FILES_LIST ? 'list' : 'stat'
      request = { workspaceFileScopeId: scope, location }
    } else if (method === METHOD_FILES_READ) {
      endpoint = 'read'
      if (payload.offset !== undefined && intIn(payload.offset, 0, Number.MAX_SAFE_INTEGER) === undefined) return refusal(CODE_INVALID_ARGS, 'files.read offset must be a non-negative integer')
      if (payload.limit !== undefined && intIn(payload.limit, 1, FILES_READ_MAX_LINES) === undefined) return refusal(CODE_INVALID_ARGS, `files.read limit must be between 1 and ${FILES_READ_MAX_LINES}`)
      request = {
        workspaceFileScopeId: scope,
        location,
        range: {
          ...(payload.offset === undefined ? {} : { offset: payload.offset }),
          ...(payload.limit === undefined ? {} : { limit: payload.limit }),
        },
      }
    } else if (method === METHOD_FILES_READ_BYTES) {
      endpoint = 'readBytes'
      if (payload.offset !== undefined && intIn(payload.offset, 0, Number.MAX_SAFE_INTEGER) === undefined) return refusal(CODE_INVALID_ARGS, 'files.readBytes offset must be a non-negative integer')
      if (payload.length !== undefined && intIn(payload.length, 1, FILES_READ_BYTES_MAX) === undefined) return refusal(CODE_INVALID_ARGS, `files.readBytes length must be between 1 and ${FILES_READ_BYTES_MAX}`)
      if (payload.baseFile !== undefined && nonEmptyString(payload.baseFile, OPS_PATH_MAX_CHARS) === undefined) return refusal(CODE_INVALID_ARGS, 'files.readBytes baseFile must be a non-empty string')
      const offset = payload.offset === undefined ? 0 : payload.offset as number
      const length = payload.length === undefined ? FILES_READ_BYTES_DEFAULT : payload.length as number
      request = {
        workspaceFileScopeId: scope,
        location,
        options: {
          range: { offset, length },
          ...(payload.baseFile === undefined ? {} : { baseFile: payload.baseFile }),
        },
      }
    } else if (method === METHOD_FILES_WRITE_BYTES) {
      endpoint = 'writeBytes'
      if (typeof payload.data !== 'string') return refusal(CODE_INVALID_ARGS, 'files.writeBytes data must be a base64 string')
      if (Buffer.byteLength(payload.data, 'utf8') > FILES_WRITE_BYTES_MAX_BASE64) {
        return refusal(CODE_INVALID_ARGS, `files.writeBytes data exceeds ${FILES_WRITE_BYTES_MAX_BASE64} base64 bytes`)
      }
      if (payload.data !== '' && Buffer.from(payload.data, 'base64').toString('base64') !== payload.data) {
        return refusal(CODE_INVALID_ARGS, 'files.writeBytes data must be canonical base64')
      }
      if (!isRecord(payload.options)) return refusal(CODE_INVALID_ARGS, 'files.writeBytes requires options')
      const optKeys = Object.keys(payload.options)
      const kind = payload.options.kind
      let writeOptions: { readonly kind: 'create' } | { readonly kind: 'replace'; readonly baseVersion: string }
      if (kind === 'create') {
        if (optKeys.length !== 1) return refusal(CODE_INVALID_ARGS, 'files.writeBytes create options take no extra fields')
        writeOptions = { kind: 'create' }
      } else if (kind === 'replace') {
        const baseVersion = nonEmptyString(payload.options.baseVersion, OPS_ID_MAX_CHARS)
        if (baseVersion === undefined || optKeys.some(key => key !== 'kind' && key !== 'baseVersion')) {
          return refusal(CODE_INVALID_ARGS, 'files.writeBytes replace options require only a non-empty baseVersion')
        }
        writeOptions = { kind: 'replace', baseVersion }
      } else {
        return refusal(CODE_INVALID_ARGS, 'files.writeBytes options.kind must be create or replace')
      }
      request = { workspaceFileScopeId: scope, location, data: payload.data, options: writeOptions }
    } else {
      endpoint = 'search'
      const query = nonEmptyString(payload.query, SEARCH_QUERY_MAX_CHARS)
      if (query === undefined || query.trim() === '') return refusal(CODE_INVALID_ARGS, 'files.search requires a non-blank query')
      let excludedPaths: string[] = []
      if (payload.excludedPaths !== undefined) {
        if (!Array.isArray(payload.excludedPaths) || payload.excludedPaths.length > FILES_SEARCH_MAX_EXCLUSIONS || payload.excludedPaths.some(entry => nonEmptyString(entry, OPS_PATH_MAX_CHARS) === undefined)) {
          return refusal(CODE_INVALID_ARGS, `files.search excludedPaths must be at most ${FILES_SEARCH_MAX_EXCLUSIONS} non-empty strings`)
        }
        excludedPaths = payload.excludedPaths as string[]
      }
      if (payload.includeHidden !== undefined && typeof payload.includeHidden !== 'boolean') return refusal(CODE_INVALID_ARGS, 'files.search includeHidden must be a boolean')
      if (payload.respectGitignore !== undefined && typeof payload.respectGitignore !== 'boolean') return refusal(CODE_INVALID_ARGS, 'files.search respectGitignore must be a boolean')
      request = {
        workspaceFileScopeId: scope,
        location,
        request: {
          query: query.trim(),
          excludedPaths,
          includeHidden: payload.includeHidden === true,
          respectGitignore: payload.respectGitignore !== false,
        },
      }
    }

    if (!this.#mounted(`workspaceFiles/${endpoint}`)) return refusal(CODE_FILES_UNAVAILABLE, `this host serves no workspaceFiles/${endpoint} endpoint`)
    const call = await this.#invokeOnce('workspaceFiles', endpoint, request)
    if (!call.ok) return this.#unavailable(call, CODE_FILES_UNAVAILABLE, `this host serves no workspaceFiles/${endpoint} endpoint`)
    let result: unknown = call.value
    if (endpoint === 'readBytes') {
      if (!isRecord(call.value)) return refusal(CODE_INTERNAL, 'workspaceFiles/readBytes returned no result')
      const rawData = call.value.data
      let base64: string | undefined
      let byteCount = 0
      if (rawData instanceof Uint8Array) {
        const buf = Buffer.from(rawData)
        base64 = buf.toString('base64')
        byteCount = buf.byteLength
      } else if (typeof rawData === 'string') {
        base64 = rawData
        byteCount = Buffer.from(rawData, 'base64').byteLength
      }
      if (base64 === undefined) return refusal(CODE_INTERNAL, 'workspaceFiles/readBytes returned no byte data')
      result = {
        ...(typeof call.value.absolutePath === 'string' ? { absolutePath: call.value.absolutePath } : {}),
        ...(typeof call.value.version === 'string' ? { version: call.value.version } : {}),
        offset: typeof call.value.offset === 'number' && Number.isFinite(call.value.offset) ? call.value.offset : (request.options as { range: { offset: number } }).range.offset,
        eof: call.value.eof === true,
        bytes: byteCount,
        data: base64,
      }
    } else if (endpoint === 'writeBytes') {
      if (!isRecord(call.value) || typeof call.value.absolutePath !== 'string' || typeof call.value.version !== 'string') {
        return refusal(CODE_INTERNAL, 'workspaceFiles/writeBytes returned an invalid stat')
      }
      result = {
        absolutePath: call.value.absolutePath,
        version: call.value.version,
        ...(typeof call.value.bytes === 'number' && Number.isFinite(call.value.bytes) ? { bytes: call.value.bytes } : {}),
      }
    }
    if (!fitsFrame(result)) return refusal(FRAME_TOO_LARGE, `${label} result exceeds one frame budget`)
    return { ok: true, r: result }
  }

  async #diagnosticsLink(ctx: OpsCallContext): Promise<OpOutcome> {
    const startedAt = this.#o.now()
    let gatewayOk = false
    let gatewayErrorCode: string | undefined
    try {
      await this.#o.gateway.invoke({ namespace: 'session', method: 'list', args: wireArgs('session', 'list', {}), peer: this.#o.ownerPeer })
      gatewayOk = true
    } catch (error) {
      gatewayErrorCode = errorCodeOf(error, CODE_INTERNAL)
    }
    const latencyMs = Math.max(0, this.#o.now() - startedAt)
    return {
      ok: true,
      r: {
        server: SERVER_ID,
        proto: PROTO,
        minor: MINOR,
        ...(this.#o.hostTag === undefined ? {} : { hostTag: this.#o.hostTag }),
        paired: ctx.deviceId !== undefined,
        ...(ctx.deviceId === undefined ? {} : { deviceId: ctx.deviceId }),
        ...(ctx.connectedAt === undefined ? {} : { connectedAt: ctx.connectedAt, uptimeMs: Math.max(0, this.#o.now() - ctx.connectedAt) }),
        push: { enabled: this.#o.push?.enabled ?? false, mode: this.#o.push?.mode ?? this.#o.pushMode ?? 'off' },
        gateway: { ok: gatewayOk, latencyMs, ...(gatewayErrorCode === undefined ? {} : { errorCode: gatewayErrorCode }) },
        endpoints: {
          sessionList: this.#mounted('session/list'),
          sessionDelete: this.#mounted('workspace/deleteSession'),
          jobsFollow: this.#mounted('job/follow'),
          jobsKill: this.#mounted('job/kill'),
          schedule: this.#mounted('schedule/catalog'),
          search: this.#mounted('session/searchStream'),
          files: this.#mounted('workspaceFiles/list'),
          filesWrite: this.#mounted('workspaceFiles/writeBytes'),
          fileReferences: this.#mounted('fileReferences/list'),
          fileUploads: this.#mounted('fileUploads/upload'),
          plugins: this.#mounted('pluginInventory/list'),
        },
      },
    }
  }

  async #pluginsList(payload: Readonly<Record<string, unknown>>): Promise<OpOutcome> {
    const bad = this.#noArgs(payload, 'plugins.list')
    if (bad !== undefined) return bad
    if (!this.#mounted('pluginInventory/list')) return refusal(CODE_PLUGINS_UNAVAILABLE, 'this host serves no pluginInventory/list endpoint')
    const call = await this.#invokeOnce('pluginInventory', 'list', {})
    if (!call.ok) return this.#unavailable(call, CODE_PLUGINS_UNAVAILABLE, 'this host serves no pluginInventory/list endpoint')
    if (!fitsFrame(call.value)) return refusal(CODE_SNAPSHOT_TOO_LARGE, 'plugins.list result exceeds one frame budget')
    return { ok: true, r: call.value }
  }
}