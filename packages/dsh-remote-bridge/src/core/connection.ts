
import { isAbsolute } from 'node:path'
import { attachmentPathsOf, oldestSeqOf, readAttachment, sessionImages, type AttachmentFacts, type SessionImageRef } from './attachment-paths.ts'
import type { ApprovalRegistry } from './approvals.ts'
import { commandItems, commandsUnavailable } from './commands.ts'
import type { DeviceRoster, PushEnvironment, PushLiveActivityToken, PushRegistration } from './devices.ts'
import { ROSTER_DELTA_MAX_ROWS, RemoteBridgeDeltas, type DeltaRow } from './delta.ts'
import { followEventSeq, isSyncFollowFrame, shouldAnnounceTurnEnd } from './reconcile.ts'
import { deltaOfFollowFrame, MessageIndex, oldestEntrySeq, pageTurns, readFollowBaseline, SpawnCallIndex, ToolCallIndex, trimUnrenderedEntries, turnsAbove, turnsOfRecords, type FollowBaseline, type SnapshotTurn } from './dsh-frames.ts'
import { FRAME_PACKET_MAX_QUEUED_CHARS, FRAME_PACKET_MAX_QUEUED_ITEMS, FramePacketAssembler, FramePacketScheduler, encodeFramePackets, isFramePacketText, isOrderedWriteMethod, responsePacketLane, type PacketLane } from './frame-packet.ts'
import { EventSequence, FRAME_TOO_LARGE, MAX_FRAME_BYTES, decodeClientFrame, encodeFrame, errorFrame, responseFrame, type ReqFrame, type ServerFrame } from './envelope.ts'
import type { RemoteBridgeMethodResult, RemoteBridgeRegistry } from './extension.ts'
import { OpsService, PROMPT_FILE_MAX_RECEIPT_CHARS, PROMPT_FILE_MAX_RECEIPTS, type OpsOptions } from './ops.ts'
import { TerminalService } from './terminal.ts'
import { errorCodeOf, failureText, withServiceUnavailableRetry } from './gateway-errors.ts'
import { scopeKey, type JobRoster, type JobsPayload } from './jobs.ts'
import type { LiveActivityNotifier } from './liveactivity.ts'
import type { ModelEffortPreferences } from './model-efforts.ts'
import type { PairingService } from './pairing.ts'
import type { PushNotifier } from './push.ts'
import { pushEventOfTurnEnd } from './push.ts'
import type { ListedQuestion, QuestionAnswerItem, QuestionClaims, QuestionListPayload } from './questions.ts'
import { resumeSessionQueue } from './queue-resume.ts'
import type { TurnEndQuietGate } from './turn-end-quiet.ts'
import { turnNumberOfEventFrame } from './session-view.ts'
import { uiEventFits, uiEventOf } from './ui.ts'
import type { ListedCard, UiCards, UiListPayload } from './ui.ts'
import {
  CAP_AGENTS,
  CAP_COMMANDS,
  CAP_DELTA,
  CAP_FRAME_DEFLATE,
  CAP_FRAME_PACKET,
  CAP_RELAY_SCHEDULE,
  CAP_JOBS,
  CAP_PUSH,
  CAP_PUSH_FCM,
  CAP_PROMPT_FILE,
  CAP_QUESTIONS,
  CAP_QUESTION_LIST,
  CAP_ROSTER_COMPACT,
  CAP_SESSION_ADMIN,
  CAP_SESSION_FORK,
  CAP_SESSION_SNAPSHOT_PAGE,
  CAP_SESSION_SNAPSHOT_SINCE,
  CAP_SESSION_SNAPSHOT_TRIM,
  CAP_SQUADS,
  CAP_SUBAGENT_THREAD,
  CAP_UI,
  CAP_UI_LIST,
  CAP_USAGE,
  CAP_USAGE_STATS,
  CAP_WORKSPACE,
  CODE_APPROVAL_UNKNOWN,
  CODE_COMMANDS_UNAVAILABLE,
  CODE_INTERNAL,
  CODE_INVALID_ARGS,
  CODE_JOBS_UNAVAILABLE,
  CODE_NONCE_INVALID,
  CODE_PROTO_UNSUPPORTED,
  CODE_QUESTION_LIST_UNAVAILABLE,
  CODE_SESSION_DELETE_UNAVAILABLE,
  CODE_SESSION_NOT_FOLLOWABLE,
  CODE_SNAPSHOT_TOO_LARGE,
  CODE_PATH_NOT_IN_SESSION,
  CODE_SNAPSHOT_UNAVAILABLE,
  CODE_SQUADS_UNAVAILABLE,
  CODE_TOKEN_INVALID,
  CODE_UI_LIST_UNAVAILABLE,
  CODE_UNKNOWN_METHOD,
  CODE_UNKNOWN_SESSION,
  CODE_UNPAIRED,
  KNOWN_METHODS,
  METHOD_CAPABILITY,
  METHOD_APPROVAL_RESOLVE,
  METHOD_HELLO,
  CAP_TRANSPORT_P2P,
  CAP_AUTO_DIRECT,
  CAP_WEBRTC,
  CAP_DIRECT_QUIC,
  METHOD_TRANSPORT_BOND,
  METHOD_TRANSPORT_WEBRTC,
  METHOD_TRANSPORT_ROUTES,
  METHOD_JOBS_LIST,
  METHOD_PAIR_BEGIN,
  METHOD_PAIR_FINISH,
  METHOD_PRESETS_LIST,
  METHOD_PUSH_REGISTER,
  METHOD_QUESTION_ANSWER,
  METHOD_QUESTION_LIST,
  METHOD_SESSION_ARCHIVE,
  METHOD_SESSION_DELETE,
  METHOD_SESSION_ATTACHMENT,
  METHOD_SESSION_ATTACHMENT_PATH,
  METHOD_SESSION_COMMAND,
  METHOD_SESSION_COMMANDS,
  METHOD_SESSION_CREATE,
  METHOD_SESSION_FORK,
  METHOD_SESSION_HISTORY,
  METHOD_SESSION_HISTORY_DEEP,
  METHOD_SESSION_INTERRUPT,
  METHOD_SESSION_LIST,
  METHOD_SESSION_MODELS,
  METHOD_SESSION_PERMISSIONS,
  METHOD_SESSION_PIN,
  METHOD_SESSION_PROMPT,
  METHOD_SESSION_RENAME,
  METHOD_SESSION_SET_EFFORT,
  METHOD_SESSION_SET_MODEL,
  METHOD_SESSION_SET_PERMISSION,
  METHOD_SESSION_SNAPSHOT,
  METHOD_SESSION_TITLES,
  METHOD_SESSION_UNARCHIVE,
  METHOD_RELAY_GRANT,
  METHOD_UI_EVENT,
  METHOD_UI_LIST,
  METHOD_SESSION_UNPIN,
  METHOD_SQUADS_LIST,
  METHOD_APPROVAL_LIST,
  METHOD_SQUADS_RUNS,
  METHOD_SQUADS_RUN_MEMBER,
  METHOD_SQUADS_RUN_SQUAD,
  METHOD_SQUADS_STATE,
  METHOD_USAGE_BALANCE,
  METHOD_USAGE_SESSION,
  METHOD_USAGE_STATS,
  METHOD_WORKSPACE_LIST,
  CAP_RELAY_TIER,
  MINOR,
  PROTO,
  SERVED_CAPABILITIES,
  SERVER_ID,
  TOPIC_JOBS_CHANGED,
  TOPIC_SESSION_DELTA,
  UNPAIRED_METHODS,
  METHOD_TERMINAL_LIST,
  METHOD_TERMINAL_SHELLS,
  METHOD_TERMINAL_CREATE,
  METHOD_TERMINAL_ATTACH,
  METHOD_TERMINAL_INPUT,
  METHOD_TERMINAL_DETACH,
  METHOD_TERMINAL_CLOSE,
  METHOD_TERMINAL_RENAME,
  METHOD_TERMINAL_HAND_BACK,
} from './protocol.ts'
import { base64UrlDecode, verifyEs256 } from './crypto.ts'
import { isSquadRefusal, parseSquadMemberRun, parseSquadRun, squadRunOf, SQUAD_METHODS, squadsStateOf, type SquadTransport, type SquadsState } from './squads.ts'
import { TITLES_MAX_IDS, type SessionMeta } from './session-meta.ts'
import type { SessionPermissions } from './session-permissions.ts'
import { USAGE_METHODS, type UsageService } from './usage.ts'
import type { BridgeGateway, GatewayPeer } from './wire.ts'
import { CODE_HOST_SESSION_NOT_FOUND, CODE_SUBAGENT_ADDRESS_REQUIRED, sessionAddress, subagentAddress, wireArgs, type SessionAddress } from './wire.ts'
import { CLOSE_LIVENESS_TIMEOUT } from './ws-frames.ts'

export const IDLE_PING_MS = 20_000
export const LIVENESS_TIMEOUT_MS = 10_000
/** Flush window between writing a requested close's answer and closing the socket. */
export const CLOSE_AFTER_RESPONSE_MS = 25
export const SNAPSHOT_OPEN_TIMEOUT_MS = 10_000
export const SNAPSHOT_MAX_MESSAGES = 200
export const HISTORY_PAGE_BYTES = 512 * 1024
export const DEEP_HISTORY_WINDOW = {
  maxMessages: 500,
  turnWindow: { minMessages: 50, minTurns: 2 },
} as const

export const ATTACHMENT_WHITELIST_SESSIONS = 4
export const PROMPT_RECEIPT_LIMIT = 512
export const PROMPT_ATTACHMENT_MAX_BYTES = 6 * 1024 * 1024
export { PROMPT_FILE_MAX_BASE64_BYTES } from './ops.ts'

export type ConnectionOpsOptions = Partial<Pick<OpsOptions, 'hostTag' | 'hasEndpoint' | 'canDeleteSessions' | 'pushMode'>>

export interface BridgeTransport {
  send(text: string): void
  close(code: number, reason: string): void
  frameDeflate?(declared: boolean): void
  readonly standalone?: boolean
  hasRegions?: boolean
  quicReady?: () => boolean
  hasAuto?: boolean
  hasWebrtc?: boolean
  exchangeDirect?: (payload: Record<string, unknown>) => Promise<Record<string, unknown>>
  exchangeWebRtc?: (payload: Record<string, unknown>) => Promise<Record<string, unknown>>
  openBond?: (standby: boolean, direct: boolean, auto: boolean, webrtc: boolean) => Record<string, unknown> | undefined
}

export interface RelayTierFace {
  origin(): string | undefined
  grantLanded(): void
}

export interface BridgeConnectionOptions {
  readonly gateway: BridgeGateway
  readonly pairing: PairingService
  readonly roster: DeviceRoster
  readonly approvals: ApprovalRegistry
  readonly questions: QuestionClaims
  readonly ui: UiCards
  readonly jobs: JobRoster
  readonly sessionMeta: SessionMeta
  readonly usage: UsageService
  readonly permissions: SessionPermissions
  readonly modelEfforts: ModelEffortPreferences
  /** Resolved at prompt time so the phone follows DSH's current busy-Enter setting. */
  readonly busyEnter?: () => 'queue' | 'steer'
  readonly ownerPeer: GatewayPeer
  readonly now: () => number
  readonly clientTimeZone: () => string | undefined
  readonly log: (message: string) => void
  readonly onDeclare?: (connection: BridgeConnection) => void
  readonly heartbeatMs?: number
  readonly extensions?: RemoteBridgeRegistry
  readonly standaloneProviderActive?: () => boolean
  readonly relayScheduleEnabled?: () => boolean
  readonly squads?: SquadTransport
  readonly push?: PushNotifier
  readonly liveActivity?: LiveActivityNotifier
  readonly turnEndQuiet?: TurnEndQuietGate
  readonly relay?: RelayTierFace
  readonly routeCatalog?: () => Record<string, unknown> | undefined
  readonly onPushRegistered?: () => void
  readonly onDeviceEnrolled?: () => void
  readonly onDeviceRevoked?: (deviceId: string) => void
  readonly ops?: ConnectionOpsOptions
  /** Host-of-truth header lineage lookup for cold/archived subagents missing from session.list. */
  readonly lineageOf?: (sessionId: string) => Promise<{ readonly parentSessionId?: string; readonly origin?: string } | undefined>
}

export interface ConnectionAuth {
  readonly deviceId: string
  readonly aeadDevice?: boolean
}

export function sameSessionAddress(left: SessionAddress, right: SessionAddress): boolean {
  if (left.kind !== right.kind) return false
  if (left.kind === 'session' && right.kind === 'session') return left.sessionId === right.sessionId
  return left.kind === 'subagent' && right.kind === 'subagent' && left.parentSessionId === right.parentSessionId && left.childSessionId === right.childSessionId
}

export function isTurnStartDelta(delta: { readonly kind: string; readonly actor?: { readonly kind?: string } }): boolean {
  switch (delta.kind) {
    case 'text':
    case 'reasoning':
    case 'tool-call':
    case 'tool-result':
      return true
    case 'user-message':
      return delta.actor?.kind === 'human'
    default:
      return false
  }
}

type Opening = { readonly ok: true; readonly baseline: FollowBaseline } | { readonly ok: false; readonly code: string; readonly msg: string }

interface Subscription {
  readonly sessionId: string
  readonly controller: AbortController
  address: SessionAddress
  opened: Promise<Opening>
  advanced: boolean
  watermark: number
  includeWork?: boolean
  images?: Map<string, SessionImageRef>
}

interface CallFailure {
  readonly ok: false
  readonly code: string
  readonly msg: string
}

type DispatchOutcome = { readonly ok: true; readonly r: unknown } | CallFailure

interface AttachmentWhitelist {
  readonly asOfSeq: number
  readonly facts: ReadonlyMap<string, AttachmentFacts>
  readonly images: ReadonlyMap<string, SessionImageRef>
}

type AttachmentLookup = { readonly ok: true; readonly index: AttachmentWhitelist } | CallFailure

type BaselineAnswer =
  | { readonly ok: true; readonly r: { readonly turns: readonly SnapshotTurn[]; readonly lastSeq: number; readonly hasMore?: boolean } }
  | CallFailure

interface SessionRow extends DeltaRow {
  readonly id: string
  readonly title: string
  readonly updatedAt: number
  readonly agentRunning: boolean
  readonly cwd?: string
  readonly parentSessionId?: string
  readonly origin?: 'subagent'
  readonly blank: boolean
  readonly archived?: boolean
}

function refusal(code: string, msg: string): CallFailure {
  return { ok: false, code, msg }
}

// Treat a missing or malformed token as no base and answer a reset.
function sinceOf(payload: Readonly<Record<string, unknown>>): string | undefined {
  const value = payload.since
  return typeof value === 'string' && value !== '' ? value : undefined
}

function isMethodResult(value: unknown): value is RemoteBridgeMethodResult {
  if (typeof value !== 'object' || value === null) return false
  const result = value as { ok?: unknown; code?: unknown; msg?: unknown }
  if (result.ok === true) return true
  if (result.ok !== false) return false
  return typeof result.code === 'string' && result.code !== '' && typeof result.msg === 'string'
}

function hasForbiddenTokenCodepoints(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code < 32 || (code >= 127 && code <= 159)) return true
  }
  return false
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function stringArg(payload: Readonly<Record<string, unknown>>, key: string): string | undefined {
  const value = payload[key]
  return typeof value === 'string' && value !== '' ? value : undefined
}

function optionalText(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined
}

function projectionValues(item: Readonly<Record<string, unknown>>): Readonly<Record<string, unknown>> | undefined {
  const projections = isRecord(item.projections) ? item.projections : undefined
  return isRecord(projections?.values) ? projections.values : undefined
}

function childLabelsOf(items: readonly unknown[]): Map<string, Map<string, string>> {
  const byParent = new Map<string, Map<string, string>>()
  for (const item of items) {
    if (!isRecord(item) || typeof item.sessionId !== 'string') continue
    const catalog = projectionValues(item)?.subagentCatalog
    if (!Array.isArray(catalog) || catalog.length === 0) continue
    const labels = new Map<string, string>()
    for (const child of catalog) {
      if (!isRecord(child) || typeof child.id !== 'string') continue
      const label = optionalText(child.label)?.trim() || optionalText(child.name)?.trim()
      if (label) labels.set(child.id, label)
    }
    byParent.set(item.sessionId, labels)
  }
  return byParent
}

function pageNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined
}

function seqNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 ? value : undefined
}

function pageBudgetOf(value: unknown, method: string): { readonly ok: true; readonly maxBytes: number } | CallFailure {
  if (value === undefined) return { ok: true, maxBytes: HISTORY_PAGE_BYTES }
  const maxBytes = pageNumber(value)
  if (maxBytes === undefined || maxBytes < 1 || maxBytes > MAX_FRAME_BYTES) {
    return refusal(CODE_INVALID_ARGS, `${method} maxBytes must be between 1 and ${MAX_FRAME_BYTES}`)
  }
  return { ok: true, maxBytes }
}


interface RosterCompact {

  readonly maxRows?: number

  readonly after?: string

  readonly cwd: boolean
}

// Refuse unusable compact parameters instead of clamping them into a different page.














function rosterCompactOf(payload: Readonly<Record<string, unknown>>): { readonly ok: true; readonly compact?: RosterCompact } | CallFailure {
  const { cwd: rawCwd, maxRows: rawRows, after: rawAfter } = payload
  if (rawCwd === undefined && rawRows === undefined && rawAfter === undefined) return { ok: true }
  if (rawCwd !== undefined && typeof rawCwd !== 'boolean') return refusal(CODE_INVALID_ARGS, 'session.list cwd must be a boolean')
  let maxRows: number | undefined
  if (rawRows !== undefined) {
    maxRows = pageNumber(rawRows)
    if (maxRows === undefined || maxRows < 1 || maxRows > ROSTER_DELTA_MAX_ROWS) {
      return refusal(CODE_INVALID_ARGS, `session.list maxRows must be between 1 and ${ROSTER_DELTA_MAX_ROWS}`)
    }
  }
  const after = rawAfter === undefined ? undefined : optionalText(rawAfter)
  if (rawAfter !== undefined && after === undefined) return refusal(CODE_INVALID_ARGS, 'session.list after must be a non-empty session id')
  return {
    ok: true,
    compact: {
      ...(maxRows === undefined ? {} : { maxRows }),
      ...(after === undefined ? {} : { after }),
      cwd: rawCwd === true,
    },
  }
}

// Treat an unreadable or unknown capability list as no declared capabilities without failing the handshake.








function capabilitiesOf(value: unknown): ReadonlySet<string> {
  if (!Array.isArray(value)) return new Set()
  return new Set(value.filter((name): name is string => typeof name === 'string' && name !== ''))
}












function answersOf(value: unknown): QuestionAnswerItem[] | undefined {
  if (!Array.isArray(value)) return undefined
  const answers: QuestionAnswerItem[] = []
  for (const entry of value) {
    if (!isRecord(entry)) return undefined
    const id = optionalText(entry.id)
    const selected = entry.selected
    if (id === undefined || !Array.isArray(selected)) return undefined
    if (!selected.every(label => typeof label === 'string' && label !== '')) return undefined
    const custom = optionalText(entry.custom)
    answers.push({ id, selected: selected as string[], ...(custom === undefined ? {} : { custom }) })
  }
  return answers
}










export type ModelSelection = {
  readonly provider: string
  readonly model: string
  readonly reasoningEffort?: string
}


export function selectionOf(value: unknown): ModelSelection | undefined {
  if (!isRecord(value)) return undefined
  const provider = optionalText(value.provider)
  const model = optionalText(value.model)
  if (provider === undefined || model === undefined) return undefined
  const reasoningEffort = optionalText(value.reasoningEffort)
  return reasoningEffort === undefined ? { provider, model } : { provider, model, reasoningEffort }
}







export function modelSelectionOf(value: unknown): { readonly next?: ModelSelection; readonly lastUsed?: ModelSelection } {
  if (!isRecord(value) || !isRecord(value.values)) return {}
  const selection = value.values.modelSelection
  if (!isRecord(selection)) return {}
  const next = selectionOf(selection.next)
  const lastUsed = selectionOf(selection.lastUsed)
  return {
    ...(next === undefined ? {} : { next }),
    ...(lastUsed === undefined ? {} : { lastUsed }),
  }
}















function effortIdsOf(groups: unknown, provider: string, model: string): readonly string[] | undefined {
  if (!Array.isArray(groups)) return undefined
  for (const group of groups) {
    if (!isRecord(group) || optionalText(group.id) !== provider || !Array.isArray(group.models)) continue
    for (const row of group.models) {
      if (!isRecord(row) || optionalText(row.id) !== model) continue
      const reasoning = row.reasoning
      if (!isRecord(reasoning) || !Array.isArray(reasoning.efforts)) return []
      return reasoning.efforts
        .map(effort => (isRecord(effort) ? optionalText(effort.id) : undefined))
        .filter((id): id is string => id !== undefined)
    }
  }
  return undefined
}

















const OFF_HIDDEN_PROVIDERS: ReadonlySet<string> = new Set(['deepseek-account', 'deepseek-official'])


function filterPickerReasoning(provider: string, row: Readonly<Record<string, unknown>>): Readonly<Record<string, unknown>> {
  if (!OFF_HIDDEN_PROVIDERS.has(provider)) return row
  const reasoning = row.reasoning
  if (!isRecord(reasoning) || !Array.isArray(reasoning.efforts)) return row
  const defaultEffort = optionalText(reasoning.defaultEffort)
  const filtered = reasoning.efforts.filter(effort => {
    const id = isRecord(effort) ? optionalText(effort.id) : undefined
    return id !== 'off' || id === defaultEffort
  })
  if (filtered.length === reasoning.efforts.length) return row
  return { ...row, reasoning: { ...reasoning, efforts: filtered } }
}

function withPreferredEfforts(groups: unknown, efforts: ModelEffortPreferences): readonly unknown[] {
  if (!Array.isArray(groups)) return []
  return groups.map(group => {
    if (!isRecord(group) || !Array.isArray(group.models)) return group
    const provider = optionalText(group.id)
    if (provider === undefined) return group
    return {
      ...group,
      models: group.models.map(row => {
        if (!isRecord(row)) return row
        const visible = filterPickerReasoning(provider, row)
        const model = optionalText(visible.id)
        const preferred = model === undefined ? undefined : efforts.effortOf(provider, model)
        return preferred === undefined ? visible : { ...visible, preferredEffort: preferred }
      }),
    }
  })
}


type PromptAttachment = Readonly<Record<string, unknown>>


type PromptAttachments = { readonly ok: true; readonly parts: readonly PromptAttachment[] } | CallFailure












type FileReceiptParse = { readonly ok: true; readonly receiptIds: string[]; readonly imageAttachments: unknown } | CallFailure

function validReceiptId(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '' && value.length <= PROMPT_FILE_MAX_RECEIPT_CHARS && !/\s/.test(value) && !hasForbiddenTokenCodepoints(value)
}

function fileReceiptsOf(filesRaw: unknown, attachmentsRaw: unknown): FileReceiptParse {
  const receiptIds: string[] = []
  if (filesRaw !== undefined) {
    if (!Array.isArray(filesRaw)) return refusal(CODE_INVALID_ARGS, 'session.prompt files must be an array of receipt ids')
    for (const entry of filesRaw) {
      const receiptId = typeof entry === 'string' ? entry : isRecord(entry) ? entry.receiptId : undefined
      if (!validReceiptId(receiptId)) return refusal(CODE_INVALID_ARGS, 'session.prompt file receipt ids must be non-empty opaque strings')
      receiptIds.push(receiptId)
    }
  }
  let imageAttachments: unknown = attachmentsRaw
  if (Array.isArray(attachmentsRaw)) {
    const kept: unknown[] = []
    for (const entry of attachmentsRaw) {
      if (isRecord(entry) && entry.type === 'file') {
        if (!validReceiptId(entry.receiptId)) return refusal(CODE_INVALID_ARGS, 'session.prompt file attachment requires a valid receiptId')
        receiptIds.push(entry.receiptId)
      } else {
        kept.push(entry)
      }
    }
    imageAttachments = kept
  }
  if (receiptIds.length > PROMPT_FILE_MAX_RECEIPTS) {
    return refusal(CODE_INVALID_ARGS, `session.prompt accepts at most ${PROMPT_FILE_MAX_RECEIPTS} file receipts`)
  }
  return { ok: true, receiptIds, imageAttachments }
}

function promptAttachmentsOf(value: unknown): PromptAttachments {
  if (value === undefined) return { ok: true, parts: [] }
  if (!Array.isArray(value)) return refusal(CODE_INVALID_ARGS, 'session.prompt attachments must be an array')
  const parts: PromptAttachment[] = []
  for (const entry of value) {
    if (!isRecord(entry)) return refusal(CODE_INVALID_ARGS, 'session.prompt attachments must be objects')
    const name = optionalText(entry.name)
    const label = name === undefined ? `attachment ${parts.length + 1}` : `attachment "${name}"`
    const mediaType = optionalText(entry.mediaType)
    const data = typeof entry.data === 'string' ? entry.data : undefined
    if (mediaType === undefined || data === undefined || data === '') {
      return refusal(CODE_INVALID_ARGS, `session.prompt ${label} requires mediaType and base64 data`)
    }
    const bytes = Buffer.byteLength(data, 'utf8')
    if (bytes > PROMPT_ATTACHMENT_MAX_BYTES) {
      return refusal(
        CODE_INVALID_ARGS,
        `session.prompt ${label} is ${bytes} base64 bytes, past the ${PROMPT_ATTACHMENT_MAX_BYTES} byte limit`,
      )
    }
    parts.push({ type: 'image', mediaType, data, ...(name === undefined ? {} : { name }) })
  }
  return { ok: true, parts }
}













let connectionSeq = 0

export class BridgeConnection {
  readonly #id = `c${connectionSeq += 1}`
  readonly #options: BridgeConnectionOptions
  readonly #transport: BridgeTransport
  readonly #aeadDevice: boolean
  readonly #sequence = new EventSequence()
  readonly #subscriptions = new Map<string, Subscription>()
  readonly #queueResumeStates = new Map<string, { epoch: number; state: 'in-flight' | 'attempted' }>()
  readonly #queueResumeEpochs = new Map<string, number>()
  readonly #queueResumeCache = { endpointAbsent: false }
  readonly #receipts = new Set<string>()
  readonly #toolCalls = new ToolCallIndex()
  readonly #messages = new MessageIndex()




















  readonly #attachmentWhitelists = new Map<string, AttachmentWhitelist>()
  readonly #attachmentLookups = new Map<string, Promise<AttachmentLookup>>()
  #capabilities: ReadonlySet<string> = new Set()
  readonly #inboundAssembler = new FramePacketAssembler()
  #framePackets = false
  #helloPacketsReady = false
  #schedulePackets = false
  readonly #packetQueue: Array<{ text: string; orderedWrite: boolean }> = []
  #packetQueueChars = 0
  #packetQueueWriteItems = 0
  #packetPumpScheduled = false
  #packetScheduler: FramePacketScheduler | undefined

  readonly #lineage = new Map<string, string>()






  readonly #authorized = new Set<string>()
  // Watch a job scope only while this connection has listed it; declaration alone grants no subscription.





  readonly #jobWatches = new Map<string, () => void>()






  readonly #rosterUpdatedAt = new Map<string, number>()

  readonly #jobSeen = new Map<string, string>()





  readonly #deltas = new RemoteBridgeDeltas()
  #lineageRead = false
  #deviceId: string | undefined
  #nonce: { readonly value: string; readonly expiresAt: number } | undefined
  #heartbeat: NodeJS.Timeout | undefined

  readonly #ops: OpsService
  readonly #terminals: TerminalService
  readonly #deltaHolds = new Map<string, { count: number; queue: Array<{ readonly eventSeq: number | undefined; readonly payload: unknown }> }>()
  readonly #connectedAt: number
  #liveness: NodeJS.Timeout | undefined
  #lastSendAt = 0
  #disposed = false
  #activeRequests = 0
  #activeWrites = 0
  #closeAfterResponse: { readonly close: { readonly code: number; readonly reason: string }; readonly onClose: (() => void) | undefined } | undefined
  #closeAfterResponseTimer: NodeJS.Timeout | undefined

  constructor(options: BridgeConnectionOptions, transport: BridgeTransport, auth?: ConnectionAuth) {
    this.#options = options
    this.#transport = transport
    this.#deviceId = auth?.deviceId
    this.#aeadDevice = auth?.aeadDevice === true
    this.#lastSendAt = options.now()
    this.#connectedAt = options.now()
    this.#ops = new OpsService({
      gateway: options.gateway,
      ownerPeer: options.ownerPeer,
      roster: options.roster,
      jobs: options.jobs,
      approvals: options.approvals,
      now: options.now,
      log: options.log,
      ...(options.push === undefined ? {} : { push: options.push }),
      ...(options.ops?.hostTag === undefined ? {} : { hostTag: options.ops.hostTag }),
      ...(options.ops?.hasEndpoint === undefined ? {} : { hasEndpoint: options.ops.hasEndpoint }),
      ...(options.ops?.canDeleteSessions === undefined ? {} : { canDeleteSessions: options.ops.canDeleteSessions }),
      ...(options.ops?.pushMode === undefined ? {} : { pushMode: options.ops.pushMode }),
      ...(options.onDeviceRevoked === undefined ? {} : { onDeviceRevoked: options.onDeviceRevoked }),
    })
    this.#terminals = new TerminalService({
      gateway: options.gateway,
      ownerPeer: options.ownerPeer,
      now: options.now,
      log: options.log,
      unfollowable: sessionId => this.#unfollowable(sessionId),
      emit: (topic, payload) => this.#emit(topic, payload),
      ...(options.ops?.hasEndpoint === undefined ? {} : { hasEndpoint: options.ops.hasEndpoint }),
    })
  }


  get paired(): boolean {
    return this.#deviceId !== undefined
  }


  get deviceId(): string | undefined {
    return this.#deviceId
  }


  get disposed(): boolean {
    return this.#disposed
  }

  get unconfirmedWrites(): number {
    return this.#activeWrites + (this.#packetScheduler?.queuedOrderedWrites ?? 0) + this.#packetQueueWriteItems
  }





  get id(): string {
    return this.#id
  }





  declares(capability: string): boolean {
    return this.#capabilities.has(capability)
  }


  startHeartbeat(): void {
    if (this.#heartbeat !== undefined) return
    const period = this.#options.heartbeatMs ?? IDLE_PING_MS
    this.#heartbeat = setInterval(() => {
      if (this.#options.now() - this.#lastSendAt < period) return
      this.#send({ t: 'ping', ts: this.#options.now() }, 'control')


      this.#armLivenessDeadline()
    }, period)
    this.#heartbeat.unref?.()
  }












  async handleText(text: string): Promise<void> {
    if (this.#disposed) return
    let inbound = text
    if (isFramePacketText(inbound)) {
      if (!this.#schedulePackets) {
        this.#options.log('dropped a packet frame before relay scheduling was negotiated')
        return
      }
      const assembled = this.#inboundAssembler.accept(inbound, { rawOnly: true })
      if (assembled.kind === 'pending') return
      if (assembled.kind === 'invalid') {
        this.#options.log('dropped an invalid packet frame (' + this.#inboundAssembler.lastError + ')')
        return
      }
      inbound = assembled.text
    }
    this.#clearLivenessDeadline()
    const outcome = decodeClientFrame(inbound)
    if (!outcome.ok) {
      this.#send(errorFrame(outcome.id, outcome.code, outcome.msg))
      return
    }
    const frame = outcome.frame
    if (frame.t === 'ping') {
      this.#send({ t: 'pong', ts: frame.ts }, 'control')
      return
    }
    if (frame.t === 'pong') return
    const replyLane = responsePacketLane(frame.m)
    const writeRequest = isOrderedWriteMethod(frame.m)
    if (writeRequest) this.#activeWrites += 1
    const holdSession = frame.m === METHOD_SESSION_SNAPSHOT && typeof frame.p.sessionId === 'string' && frame.p.sessionId !== ''
      ? frame.p.sessionId
      : undefined
    if (holdSession !== undefined) {
      const hold = this.#deltaHolds.get(holdSession) ?? { count: 0, queue: [] }
      hold.count += 1
      this.#deltaHolds.set(holdSession, hold)
    }
    let answeredLastSeq: number | undefined
    this.#activeRequests += 1
    try {
      const answer = await this.#dispatch(frame)
      if (answer.ok) {
        if (holdSession !== undefined && isRecord(answer.r) && typeof answer.r.lastSeq === 'number') answeredLastSeq = answer.r.lastSeq
        this.#send(responseFrame(frame.id, answer.r), replyLane, writeRequest)
        if (frame.m === METHOD_HELLO && answer.ok && this.#framePackets) this.#helloPacketsReady = true
      } else this.#send(errorFrame(frame.id, answer.code, answer.msg), replyLane, writeRequest)
    } catch (error) {
      this.#options.log(`${frame.m} failed unexpectedly: ${failureText(error)}`)
      this.#send(errorFrame(frame.id, CODE_INTERNAL, failureText(error)), replyLane, writeRequest)
    } finally {
      this.#activeRequests -= 1
      if (writeRequest) this.#activeWrites -= 1
      if (holdSession !== undefined) this.#releaseDeltaHold(holdSession, answeredLastSeq)
      if (this.#activeRequests === 0) this.#armCloseAfterResponse()
    }
  }


  emit(topic: string, payload: unknown): boolean {
    return this.#emit(topic, payload)
  }

  /** Drop per-session state kept for one Session across list/subscribe/delete flows. */
  forgetSession(sessionId: string): void {
    const existing = this.#subscriptions.get(sessionId)
    if (existing !== undefined) {
      this.#forget(existing)
      existing.controller.abort()
    }
    const jobKey = scopeKey(sessionId)
    const disposeWatch = this.#jobWatches.get(jobKey)
    if (disposeWatch !== undefined) {
      disposeWatch()
      this.#jobWatches.delete(jobKey)
    }
    this.#jobSeen.delete(jobKey)
    this.#authorized.delete(sessionId)
    this.#deltaHolds.delete(sessionId)
    this.#lineage.delete(sessionId)
    this.#queueResumeStates.delete(sessionId)
    this.#queueResumeEpochs.delete(sessionId)
  }










  dispose(close?: { readonly code: number; readonly reason: string }): void {
    if (this.#disposed) return
    this.#disposed = true
    this.#clearPacketQueue()
    this.#packetScheduler?.dispose()
    this.#packetScheduler = undefined
    this.#inboundAssembler.reset()
    if (this.#closeAfterResponseTimer !== undefined) {
      clearTimeout(this.#closeAfterResponseTimer)
      this.#closeAfterResponseTimer = undefined
    }
    const pendingClose = this.#closeAfterResponse
    this.#closeAfterResponse = undefined
    pendingClose?.onClose?.()
    this.#clearLivenessDeadline()
    if (this.#heartbeat !== undefined) {
      clearInterval(this.#heartbeat)
      this.#heartbeat = undefined
    }
    for (const subscription of this.#subscriptions.values()) subscription.controller.abort()
    this.#subscriptions.clear()
    this.#attachmentWhitelists.clear()
    this.#attachmentLookups.clear()
    this.#deltaHolds.clear()
    this.#queueResumeStates.clear()
    this.#queueResumeEpochs.clear()
    this.#queueResumeCache.endpointAbsent = false

    this.#terminals.dispose()
    for (const dispose of this.#jobWatches.values()) dispose()
    this.#jobWatches.clear()
    this.#jobSeen.clear()
    // Release delta bases with the connection so its tokens cannot outlive the socket.

    this.#deltas.clear()


    this.#transport.close(close?.code ?? 1001, close?.reason ?? 'the bridge is going away')
  }


  /**
   * Close this socket only after the answer of the request in flight has been written.
   * A fixed timer would race the answer and could drop it, leaving the phone with a
   * close and no reply for a write it must confirm (self-revoke).
   */
  closeAfterResponse(close: { readonly code: number; readonly reason: string }, onClose?: () => void): void {
    if (this.#disposed) {
      onClose?.()
      return
    }
    this.#closeAfterResponse = { close, onClose }
    if (this.#activeRequests === 0) this.#armCloseAfterResponse()
  }


  #armCloseAfterResponse(): void {
    if (this.#closeAfterResponse === undefined || this.#closeAfterResponseTimer !== undefined) return
    const timer = setTimeout(() => {
      this.#closeAfterResponseTimer = undefined
      const pending = this.#closeAfterResponse
      this.#closeAfterResponse = undefined
      if (pending === undefined) return
      pending.onClose?.()
      this.dispose(pending.close)
    }, CLOSE_AFTER_RESPONSE_MS)
    timer.unref?.()
    this.#closeAfterResponseTimer = timer
  }


  #armLivenessDeadline(): void {
    this.#clearLivenessDeadline()
    this.#liveness = setTimeout(() => {
      this.#options.log(`connection closed on the liveness deadline: no frame within ${LIVENESS_TIMEOUT_MS} ms of a liveness ping`)
      this.dispose({
        code: CLOSE_LIVENESS_TIMEOUT,
        reason: `no frame within ${LIVENESS_TIMEOUT_MS} ms of a liveness ping`,
      })
    }, LIVENESS_TIMEOUT_MS)
    this.#liveness.unref?.()
  }


  #clearLivenessDeadline(): void {
    if (this.#liveness === undefined) return
    clearTimeout(this.#liveness)
    this.#liveness = undefined
  }

  async #dispatch(frame: ReqFrame): Promise<DispatchOutcome> {
    const builtIn = KNOWN_METHODS.has(frame.m)


    if (!builtIn && this.#options.extensions?.has(frame.m) !== true) {
      return refusal(CODE_UNKNOWN_METHOD, `unknown method ${frame.m}`)
    }



    if (frame.m === METHOD_QUESTION_ANSWER && !this.declares(CAP_QUESTIONS)) {
      return refusal(CODE_UNKNOWN_METHOD, `unknown method ${frame.m}`)
    }
    // Refuse methods whose capability the client never declared; do not read host state on its behalf.


    if (frame.m === METHOD_QUESTION_LIST && !this.declares(CAP_QUESTION_LIST)) {
      return refusal(CODE_UNKNOWN_METHOD, `unknown method ${frame.m}`)
    }



    if (frame.m === METHOD_JOBS_LIST && !this.declares(CAP_JOBS)) {
      return refusal(CODE_UNKNOWN_METHOD, `unknown method ${frame.m}`)
    }



    if ((frame.m === METHOD_PRESETS_LIST || frame.m === METHOD_SESSION_CREATE) && !this.declares(CAP_AGENTS)) {
      return refusal(CODE_UNKNOWN_METHOD, `unknown method ${frame.m}`)
    }



    if (frame.m === METHOD_SESSION_FORK && !this.declares(CAP_SESSION_FORK)) {
      return refusal(CODE_UNKNOWN_METHOD, `unknown method ${frame.m}`)
    }




    if ((frame.m === METHOD_SESSION_COMMANDS || frame.m === METHOD_SESSION_COMMAND) && !this.declares(CAP_COMMANDS)) {
      return refusal(CODE_UNKNOWN_METHOD, `unknown method ${frame.m}`)
    }




    if (frame.m === METHOD_WORKSPACE_LIST && !this.declares(CAP_WORKSPACE)) {
      return refusal(CODE_UNKNOWN_METHOD, `unknown method ${frame.m}`)
    }



    if (!this.declares(CAP_SESSION_ADMIN)
      && (frame.m === METHOD_SESSION_RENAME
        || frame.m === METHOD_SESSION_PIN
        || frame.m === METHOD_SESSION_UNPIN
        || frame.m === METHOD_SESSION_ARCHIVE
        || frame.m === METHOD_SESSION_UNARCHIVE)) {
      return refusal(CODE_UNKNOWN_METHOD, `unknown method ${frame.m}`)
    }



    const requiredOpsCapability = METHOD_CAPABILITY.get(frame.m)
    if (requiredOpsCapability !== undefined && !this.declares(requiredOpsCapability)) {
      return refusal(CODE_UNKNOWN_METHOD, `unknown method ${frame.m}`)
    }

    if (SQUAD_METHODS.has(frame.m) && !this.declares(CAP_SQUADS)) {
      return refusal(CODE_UNKNOWN_METHOD, `unknown method ${frame.m}`)
    }




    if (frame.m === METHOD_PUSH_REGISTER && !this.declares(CAP_PUSH)) {
      return refusal(CODE_UNKNOWN_METHOD, `unknown method ${frame.m}`)
    }



    if (USAGE_METHODS.has(frame.m) && !this.declares(CAP_USAGE)) {
      return refusal(CODE_UNKNOWN_METHOD, `unknown method ${frame.m}`)
    }


    if (frame.m === METHOD_USAGE_STATS && !this.declares(CAP_USAGE_STATS)) {
      return refusal(CODE_UNKNOWN_METHOD, `unknown method ${frame.m}`)
    }


    if (frame.m === METHOD_UI_EVENT && !this.declares(CAP_UI)) {
      return refusal(CODE_UNKNOWN_METHOD, `unknown method ${frame.m}`)
    }


    if (frame.m === METHOD_UI_LIST && !this.declares(CAP_UI_LIST)) {
      return refusal(CODE_UNKNOWN_METHOD, `unknown method ${frame.m}`)
    }


    if (frame.m === METHOD_RELAY_GRANT && this.#relayFace() === undefined) {
      return refusal(CODE_UNKNOWN_METHOD, `unknown method ${frame.m}`)
    }


    if (!this.paired && !UNPAIRED_METHODS.has(frame.m)) return refusal(CODE_UNPAIRED, 'this connection is not paired')




    if (!builtIn) return await this.#extension(frame)
    switch (frame.m) {
      case METHOD_HELLO: return this.#hello(frame.p)
      case METHOD_TRANSPORT_BOND: {
        const paired = this.declares(METHOD_TRANSPORT_BOND) && this.#routes() !== undefined
        const auto = paired && this.declares(CAP_AUTO_DIRECT) && this.#transport.hasAuto === true
        if (auto && isRecord(frame.p.exchange) && this.#transport.exchangeDirect) {
          return { ok: true, r: await this.#transport.exchangeDirect(frame.p.exchange) }
        }
        const offer = paired && frame.p.exchange === undefined
          ? this.#transport.openBond?.(frame.p.standby === true, this.declares(CAP_DIRECT_QUIC) && frame.p.direct === true,
            auto && frame.p.auto === true, this.declares(CAP_WEBRTC)) : undefined
        return offer === undefined ? refusal(CODE_UNKNOWN_METHOD, `unknown method ${frame.m}`) : { ok: true, r: offer }
      }
      case METHOD_TRANSPORT_WEBRTC: {
        const exchange = this.#transport.exchangeWebRtc?.bind(this.#transport)
        const enabled = this.paired && this.declares(METHOD_TRANSPORT_WEBRTC) &&
          this.#transport.hasWebrtc === true && this.#routes() !== undefined && exchange !== undefined
        if (!enabled) return refusal(CODE_UNKNOWN_METHOD, `unknown method ${frame.m}`)
        return { ok: true, r: await exchange(frame.p) }
      }
      case METHOD_TRANSPORT_ROUTES: {
        const transport = this.#routes()
        return transport === undefined
          ? refusal(CODE_UNKNOWN_METHOD, `unknown method ${frame.m}`)
          : { ok: true, r: { transport } }
      }
      case METHOD_PAIR_BEGIN: return this.#pairBegin(frame.p)
      case METHOD_PAIR_FINISH: return await this.#pairFinish(frame.p)
      case METHOD_SESSION_LIST: return await this.#sessionList(frame.p)
      case METHOD_SESSION_TITLES: return this.#sessionTitles(frame.p)
      case METHOD_SESSION_SNAPSHOT: return await this.#sessionSnapshot(frame.p, frame.id)
      case METHOD_SESSION_HISTORY: return await this.#sessionHistory(frame.p, frame.id)
      case METHOD_SESSION_HISTORY_DEEP: return await this.#sessionHistoryDeep(frame.p, frame.id)
      case METHOD_SESSION_PROMPT: return await this.#sessionPrompt(frame.p)
      case METHOD_SESSION_INTERRUPT: return await this.#sessionInterrupt(frame.p)
      case METHOD_SESSION_ATTACHMENT: return await this.#sessionAttachment(frame.p, frame.id)
      case METHOD_SESSION_ATTACHMENT_PATH: return await this.#sessionAttachmentPath(frame.p, frame.id)
      case METHOD_SESSION_PERMISSIONS: return this.#sessionPermissions(frame.p)
      case METHOD_SESSION_SET_PERMISSION: return this.#sessionSetPermission(frame.p)
      case METHOD_SESSION_MODELS: return await this.#sessionModels(frame.p)
      case METHOD_SESSION_SET_MODEL: return await this.#sessionSetModel(frame.p)
      case METHOD_SESSION_SET_EFFORT: return await this.#sessionSetEffort(frame.p)
      case METHOD_APPROVAL_RESOLVE: return this.#approvalResolve(frame.p)
      case METHOD_QUESTION_ANSWER: return await this.#questionAnswer(frame.p)
      case METHOD_QUESTION_LIST: return this.#questionList(frame.p)
      case METHOD_UI_EVENT: return this.#uiEvent(frame.p)
      case METHOD_UI_LIST: return this.#uiList(frame.p)
      case METHOD_RELAY_GRANT: return await this.#relayGrant(frame.p)
      case METHOD_PUSH_REGISTER: return await this.#pushRegister(frame.p)
      case METHOD_USAGE_SESSION: return await this.#usageSession(frame.p)
      case METHOD_USAGE_BALANCE: return await this.#usageBalance(frame.p)
      case METHOD_USAGE_STATS: return await this.#usageStats(frame.p)
      case METHOD_JOBS_LIST: return await this.#jobsList(frame.p)
      case METHOD_PRESETS_LIST: return await this.#presetsList()
      case METHOD_SESSION_CREATE: return await this.#sessionCreate(frame.p)
      case METHOD_SESSION_FORK: return await this.#sessionFork(frame.p)
      case METHOD_SESSION_COMMANDS: return await this.#sessionCommands(frame.p)
      case METHOD_SESSION_COMMAND: return await this.#sessionCommand(frame.p)
      case METHOD_SQUADS_STATE: return await this.#squadsState()
      case METHOD_SQUADS_LIST: return await this.#squadsProjection('squads')
      case METHOD_SQUADS_RUNS: return await this.#squadsProjection('runs')
      case METHOD_SQUADS_RUN_MEMBER: return await this.#squadsRunMember(frame.p)
      case METHOD_SQUADS_RUN_SQUAD: return await this.#squadsRunSquad(frame.p)
      case METHOD_WORKSPACE_LIST: return this.#workspaceList()
      case METHOD_SESSION_RENAME: return await this.#sessionRename(frame.p)
      case METHOD_SESSION_PIN: return await this.#sessionSetWrite(METHOD_SESSION_PIN, 'pinSession', frame.p)
      case METHOD_SESSION_UNPIN: return await this.#sessionSetWrite(METHOD_SESSION_UNPIN, 'unpinSession', frame.p)
      case METHOD_SESSION_ARCHIVE: return await this.#sessionArchive(frame.p)
      case METHOD_SESSION_UNARCHIVE: return await this.#sessionSetWrite(METHOD_SESSION_UNARCHIVE, 'unarchiveSession', frame.p)
      case METHOD_SESSION_DELETE: return await this.#sessionDelete(frame.p)
      case METHOD_APPROVAL_LIST:
      case 'push.prefs':
      case 'host.readiness':
      case 'devices.list':
      case 'devices.revoke':
      case 'jobs.output':
      case 'jobs.kill':
      case 'schedule.deliveryLimits':
      case 'schedule.catalog':
      case 'schedule.create':
      case 'schedule.list':
      case 'schedule.view':
      case 'schedule.history':
      case 'schedule.run':
      case 'schedule.deleteInactive':
      case 'schedule.edit':
      case 'session.queue':
      case 'session.queue.update':
      case 'session.queue.resume':
      case 'search.global':
      case 'session.fileReferences':
      case 'session.fileStage':
      case 'files.list':
      case 'files.read':
      case 'files.stat':
      case 'files.readBytes':
      case 'files.writeBytes':
      case 'files.search':
      case 'diagnostics.link':
      case 'plugins.list':
        return await this.#ops.handle(frame.m, frame.p, {
          ...(this.#deviceId === undefined ? {} : { deviceId: this.#deviceId }),
          unfollowable: sessionId => this.#unfollowable(sessionId),
          connectedAt: this.#connectedAt,
        })
      case METHOD_TERMINAL_LIST:
      case METHOD_TERMINAL_SHELLS:
      case METHOD_TERMINAL_CREATE:
      case METHOD_TERMINAL_ATTACH:
      case METHOD_TERMINAL_INPUT:
      case METHOD_TERMINAL_DETACH:
      case METHOD_TERMINAL_CLOSE:
      case METHOD_TERMINAL_RENAME:
      case METHOD_TERMINAL_HAND_BACK:
        return await this.#terminals.handle(frame.m, frame.p)
      default: return refusal(CODE_UNKNOWN_METHOD, `unknown method ${frame.m}`)
    }
  }










  async #extension(frame: ReqFrame): Promise<DispatchOutcome> {
    const handler = this.#options.extensions?.handlerFor(frame.m, capability => this.declares(capability))


    if (handler === undefined) return refusal(CODE_UNKNOWN_METHOD, `unknown method ${frame.m}`)
    try {
      const result = await handler(frame.p, {
        connectionId: this.#id,
        declares: capability => this.declares(capability),
        deltas: this.#deltas,
      reconcile: this.#deltas.reconcile,
      })
      if (!isMethodResult(result)) return refusal(CODE_INTERNAL, `${frame.m} answered no result`)
      return result.ok ? { ok: true, r: result.r } : refusal(result.code, result.msg)
    } catch (error) {


      this.#options.log(`${frame.m} failed: ${failureText(error)}`)
      return refusal(CODE_INTERNAL, failureText(error))
    }
  }














  #routes(): Record<string, unknown> | undefined {
    if (!this.#aeadDevice || !this.paired || !this.declares(CAP_TRANSPORT_P2P) || !this.declares(METHOD_TRANSPORT_ROUTES)) return undefined
    return this.#options.routeCatalog?.()
  }

  #relayFace(): RelayTierFace | undefined {
    if (this.#transport.standalone === true || this.#options.standaloneProviderActive?.() === true) return undefined
    return this.#options.relay
  }

  #isStandaloneSession(): boolean {
    return this.#transport.standalone === true || this.#options.standaloneProviderActive?.() === true
  }

  #servedCapabilities(): string[] {
    const capabilities = [...SERVED_CAPABILITIES]



    if (this.#relayFace() !== undefined) capabilities.push(CAP_RELAY_TIER)
    for (const capability of this.#options.extensions?.capabilities() ?? []) {
      if (!capabilities.includes(capability)) capabilities.push(capability)
    }
    return capabilities
  }

  #hello(payload: Readonly<Record<string, unknown>>): DispatchOutcome {
    const proto = payload.proto
    if (proto !== PROTO) return refusal(CODE_PROTO_UNSUPPORTED, `this bridge speaks protocol ${PROTO}`)
    this.#inboundAssembler.reset()
    this.#clearPacketQueue()
    this.#packetScheduler?.reset()
    this.#capabilities = capabilitiesOf(payload.cap)
    this.#framePackets = this.#capabilities.has(CAP_FRAME_PACKET)
    this.#helloPacketsReady = false
    this.#schedulePackets = this.#framePackets && this.declares(CAP_RELAY_SCHEDULE) && this.#isStandaloneSession() && this.#options.relayScheduleEnabled?.() !== false


    this.#transport.frameDeflate?.(this.#capabilities.has(CAP_FRAME_DEFLATE))


    this.#options.onDeclare?.(this)


    const relayOrigin = this.#relayFace()?.origin()
    const transport = this.#routes()
    const capabilities = this.#servedCapabilities()
    if (this.#framePackets && !capabilities.includes(CAP_FRAME_PACKET)) capabilities.push(CAP_FRAME_PACKET)
    if (this.#schedulePackets && !capabilities.includes(CAP_RELAY_SCHEDULE)) capabilities.push(CAP_RELAY_SCHEDULE)
    if (transport !== undefined) capabilities.push(CAP_TRANSPORT_P2P, METHOD_TRANSPORT_ROUTES)
    if (transport !== undefined && this.declares(METHOD_TRANSPORT_BOND) && this.#transport.openBond) {
      const direct = this.declares(CAP_DIRECT_QUIC) && this.#transport.quicReady?.() === true
      const auto = this.declares(CAP_AUTO_DIRECT) && this.#transport.hasAuto === true
      const webrtc = this.declares(METHOD_TRANSPORT_WEBRTC) && this.#transport.hasWebrtc === true
      if (direct || this.#transport.hasRegions || auto || webrtc) capabilities.push(METHOD_TRANSPORT_BOND)
      if (auto) capabilities.push(CAP_AUTO_DIRECT)
      if (direct) capabilities.push(CAP_DIRECT_QUIC)
      if (webrtc) capabilities.push(CAP_WEBRTC)
    }
    return {
      ok: true,
      r: {
        proto: PROTO,
        minor: MINOR,
        server: SERVER_ID,
        capabilities,
        ...(transport === undefined ? {} : { transport }),
        resume: 'snapshot',
        auth: this.paired ? 'paired' : 'unpaired',
        ...(relayOrigin === undefined ? {} : { relay: { origin: relayOrigin } }),
      },
    }
  }

  #pairBegin(payload: Readonly<Record<string, unknown>>): DispatchOutcome {
    const token = stringArg(payload, 'token')
    if (token === undefined) return refusal(CODE_INVALID_ARGS, 'pair.begin requires token')
    if (!this.#options.pairing.consumeToken(token)) return refusal(CODE_TOKEN_INVALID, 'the bootstrap token is unknown, expired or already used')
    const nonce = this.#options.pairing.issueNonce()
    this.#nonce = { value: nonce.value, expiresAt: nonce.expiresAt }
    return { ok: true, r: { nonce: nonce.value, expiresAt: nonce.expiresAt } }
  }

  async #pairFinish(payload: Readonly<Record<string, unknown>>): Promise<DispatchOutcome> {
    const devicePubKey = stringArg(payload, 'devicePubKey')
    const signature = stringArg(payload, 'signature')
    if (devicePubKey === undefined || signature === undefined) {
      return refusal(CODE_INVALID_ARGS, 'pair.finish requires devicePubKey and signature')
    }
    const nonce = this.#nonce
    if (nonce === undefined) return refusal(CODE_NONCE_INVALID, 'this connection has no open pairing')


    this.#nonce = undefined
    if (!this.#options.pairing.consumeNonce(nonce.value) || nonce.expiresAt <= this.#options.now()) {
      return refusal(CODE_NONCE_INVALID, 'the pairing nonce is expired or already used')
    }
    const raw = base64UrlDecode(nonce.value)





    const signed = raw !== undefined && verifyEs256(devicePubKey, signature, raw)
      ? true
      : verifyEs256(devicePubKey, signature, Buffer.from(nonce.value, 'utf8'))
    if (!signed) return refusal('signature-invalid', 'the ES256 signature does not verify against the device public key')
    const enrollment = await this.#options.roster.enroll(devicePubKey)
    if (enrollment === undefined) return refusal(CODE_INVALID_ARGS, 'devicePubKey is not a P-256 SPKI public key')
    this.#deviceId = enrollment.deviceId
    try {
      this.#options.onDeviceEnrolled?.()
    } catch {

    }
    return { ok: true, r: { deviceToken: enrollment.deviceToken, deviceId: enrollment.deviceId } }
  }
















  async #sessionList(payload: Readonly<Record<string, unknown>>): Promise<DispatchOutcome> {
    if (this.declares(CAP_ROSTER_COMPACT)) {
      const requested = rosterCompactOf(payload)
      if (!requested.ok) return requested
      const compact = requested.compact
      if (compact !== undefined) {



        if (sinceOf(payload) !== undefined) {
          return refusal(CODE_INVALID_ARGS, 'session.list cannot combine a compact page with a since token')
        }
        const compactRoster = await this.#readRoster()
        if (!compactRoster.ok) return compactRoster
        return { ok: true, r: this.#compactRoster(compactRoster.rows, compact) }
      }
    }
    const roster = await this.#readRoster()
    if (!roster.ok) return roster
    if (!this.declares(CAP_DELTA)) {
      this.#deltas.drop('session.list')
      return { ok: true, r: { mode: 'reset', token: '', sessions: roster.rows } }
    }
    const answer = this.#deltas
      .window<SessionRow>('session.list', { maxRows: ROSTER_DELTA_MAX_ROWS })
      .answer(roster.rows, sinceOf(payload))
    return {
      ok: true,
      r: answer.mode === 'reset'
        ? { mode: 'reset', token: answer.token, sessions: answer.rows }
        : { mode: 'delta', token: answer.token, changed: answer.changed, removed: answer.removed },
    }
  }








  async #readRoster(): Promise<{ readonly ok: true; readonly rows: SessionRow[] } | CallFailure> {
    const call = await this.#unary('session', 'list')
    if (!call.ok) return call
    const items = isRecord(call.value) ? call.value.items : undefined
    if (!Array.isArray(items)) return refusal(CODE_INTERNAL, 'session/list returned no item table')





    const archived = this.#options.sessionMeta.archiveSet()
    const childLabels = childLabelsOf(items)
    const sessions: SessionRow[] = []
    for (const item of items) {
      if (!isRecord(item) || typeof item.sessionId !== 'string') continue






      if (archived?.has(item.sessionId) === true) continue
      const cwd = optionalText(item.cwd)
      const parentSessionId = optionalText(item.parentSessionId)
      const values = projectionValues(item)
      const title = optionalText(values?.title)?.trim() || this.#options.sessionMeta.cachedTitle(item.sessionId)?.trim()
      const childLabel = item.origin === 'subagent' && parentSessionId !== undefined
        ? (isRecord(values?.subagent) && optionalText(values.subagent.label)?.trim()) || childLabels.get(parentSessionId)?.get(item.sessionId)
        : undefined
      sessions.push({
        id: item.sessionId,






        title: title || childLabel || '',
        updatedAt: typeof item.updatedAt === 'number' ? item.updatedAt : 0,
        agentRunning: item.running === true,
        ...(cwd === undefined ? {} : { cwd }),
        ...(parentSessionId === undefined ? {} : { parentSessionId }),
        ...(item.origin === 'subagent' ? { origin: 'subagent' as const } : {}),
        blank: item.blank === true,
        ...(archived === undefined ? {} : { archived: archived.has(item.sessionId) }),
      })
    }



    this.#rememberRawLineage(items)
    this.#rememberLineage(sessions)




    this.#options.push?.noteSessions(sessions)



    this.#options.liveActivity?.noteRoster(sessions)
    this.#lineageRead = true
    return { ok: true, rows: sessions }
  }























  #compactRoster(rows: readonly SessionRow[], compact: RosterCompact): Record<string, unknown> {
    const ordered = [...rows].sort((left, right) => (right.updatedAt - left.updatedAt)
      || (left.id < right.id ? -1 : left.id > right.id ? 1 : 0))


    const from = compact.after === undefined ? 0 : ordered.findIndex(row => row.id === compact.after) + 1
    const end = compact.maxRows === undefined ? ordered.length : Math.min(ordered.length, from + compact.maxRows)
    const page = ordered.slice(from, end)
    const sessions = page.map(row => {
      const held = this.#rosterUpdatedAt.get(row.id) === row.updatedAt
      this.#rosterUpdatedAt.set(row.id, row.updatedAt)
      return {
        id: row.id,
        title: row.title,
        ...(held ? {} : { updatedAt: row.updatedAt }),
        agentRunning: row.agentRunning,
        ...(compact.cwd && row.cwd !== undefined ? { cwd: row.cwd } : {}),
        ...(row.parentSessionId === undefined ? {} : { parentSessionId: row.parentSessionId }),
        ...(row.origin === undefined ? {} : { origin: row.origin }),
        blank: row.blank,
        ...(row.archived === undefined ? {} : { archived: row.archived }),
      }
    })


    const current = new Set(rows.map(row => row.id))
    for (const id of this.#rosterUpdatedAt.keys()) {
      if (!current.has(id)) this.#rosterUpdatedAt.delete(id)
    }
    const last = page[page.length - 1]?.id
    return {
      mode: 'reset',
      token: '',
      compact: true,
      sessions,
      ...(last === undefined || end >= ordered.length ? {} : { nextAfter: last }),
    }
  }











  #sessionTitles(payload: Readonly<Record<string, unknown>>): DispatchOutcome {
    const ids = payload.ids
    if (!Array.isArray(ids) || ids.length === 0 || ids.length > TITLES_MAX_IDS) {
      return refusal(CODE_INVALID_ARGS, `session.titles requires 1 to ${TITLES_MAX_IDS} session ids`)
    }
    for (const id of ids) {
      if (typeof id !== 'string' || id === '') return refusal(CODE_INVALID_ARGS, 'session.titles requires non-empty string ids')
    }


    const titles = Object.create(null) as Record<string, string>
    for (const id of ids) titles[id] = this.#options.sessionMeta.title(id)
    return { ok: true, r: { titles } }
  }





































  async #sessionSnapshot(payload: Readonly<Record<string, unknown>>, id: number): Promise<DispatchOutcome> {
    const sessionId = stringArg(payload, 'sessionId')
    if (sessionId === undefined) return refusal(CODE_INVALID_ARGS, 'session.snapshot requires sessionId')
    const unfollowable = await this.#unfollowable(sessionId)
    if (unfollowable !== undefined) return refusal(CODE_SESSION_NOT_FOLLOWABLE, unfollowable)
    const opening = await this.#openingForBaseline(sessionId, payload.includeWork === true)
    if (!opening.ok) return refusal(opening.code, `session ${sessionId} produced no opening frame (${opening.msg})`)



    const window = turnsOfRecords(opening.baseline.records, payload.includeWork === true)
    const projection = this.#trimmedFor(window)
    const lastSeq = opening.baseline.cursor




    let answer: DispatchOutcome
    if (payload.sinceSeq !== undefined && this.#capabilities.has(CAP_SESSION_SNAPSHOT_SINCE)) {
      const sinceSeq = pageNumber(payload.sinceSeq)
      if (sinceSeq === undefined) return refusal(CODE_INVALID_ARGS, 'session.snapshot sinceSeq must be a non-negative integer')
      if (this.#capabilities.has(CAP_SESSION_SNAPSHOT_PAGE)) {
        const budget = pageBudgetOf(payload.maxBytes, METHOD_SESSION_SNAPSHOT)
        if (!budget.ok) return budget
      }
      const incremental = this.#sinceAnswer(projection, window, sinceSeq, lastSeq, id)
      if (incremental !== undefined) {
        answer = { ok: true, r: incremental }
      } else {
        const baseline = this.#baselineAnswer(sessionId, projection, lastSeq, payload, id)
        if (!baseline.ok) return baseline
        answer = { ok: true, r: { ...baseline.r, mode: 'full', reset: true } }
      }
    } else {
      answer = this.#baselineAnswer(sessionId, projection, lastSeq, payload, id)
    }
    if (answer.ok && this.#subscriptions.get(sessionId)?.address.kind === 'session') {
      this.#kickQueueResumeAfterSnapshot(sessionId)
    }
    return answer
  }

  /**
   * After a successful `session.snapshot` re-established follow and returned its
   * baseline, wake an idle session's already-pending inbox once per stall episode.
   * Concurrent and repeated snapshots never duplicate an in-flight or already
   * attempted wake; business refusals/failures of the wake are logged through the
   * bridge log and never change the snapshot answer. Running/drained/not-found
   * checks inside `resumeSessionQueue` do no wake RPC. An absent `session/resumeQueue`
   * endpoint is cached in `#queueResumeCache.endpointAbsent`, short-circuiting all
   * later snapshots on this connection before any RPC without prompt or log noise.
   */
  #kickQueueResumeAfterSnapshot(sessionId: string): void {
    if (this.#disposed || this.#queueResumeCache.endpointAbsent || this.#queueResumeStates.has(sessionId)) return
    const epoch = this.#queueResumeEpochs.get(sessionId) ?? 0
    const record = { epoch, state: 'in-flight' as 'in-flight' | 'attempted' }
    this.#queueResumeStates.set(sessionId, record)
    void (async () => {
      try {
        const reply = await resumeSessionQueue(
          { gateway: this.#options.gateway, peer: this.#options.ownerPeer, cache: this.#queueResumeCache },
          sessionId,
        )
        if (this.#disposed || this.#queueResumeStates.get(sessionId) !== record) return
        if (!reply.ok) {
          if (reply.stage === 'precheck' || reply.code === CODE_HOST_SESSION_NOT_FOUND) {
            this.#queueResumeStates.delete(sessionId)
            return
          }
          record.state = 'attempted'
          this.#options.log(`session ${sessionId} queue resume after snapshot refused: ${reply.code}: ${reply.msg}`)
          return
        }
        if (reply.r.resumed) record.state = 'attempted'
        else this.#queueResumeStates.delete(sessionId)
      } catch (error) {
        if (this.#disposed || this.#queueResumeStates.get(sessionId) !== record) return
        record.state = 'attempted'
        this.#options.log(`session ${sessionId} queue resume after snapshot failed: ${failureText(error)}`)
      }
    })()
  }

  #resetQueueResumeState(sessionId: string): void {
    this.#queueResumeEpochs.set(sessionId, (this.#queueResumeEpochs.get(sessionId) ?? 0) + 1)
    this.#queueResumeStates.delete(sessionId)
  }














  #baselineAnswer(
    sessionId: string,
    projection: readonly SnapshotTurn[],
    lastSeq: number,
    payload: Readonly<Record<string, unknown>>,
    id: number,
  ): BaselineAnswer {
    if (!this.#capabilities.has(CAP_SESSION_SNAPSHOT_PAGE)) {

      const fitted = this.#fitTurns(projection, lastSeq, id)
      if (fitted === undefined) return refusal(CODE_SNAPSHOT_TOO_LARGE, `session ${sessionId} does not fit one ${MAX_FRAME_BYTES} byte frame`)
      return { ok: true, r: { turns: fitted.turns, lastSeq: fitted.lastSeq } }
    }
    const budget = pageBudgetOf(payload.maxBytes, METHOD_SESSION_SNAPSHOT)
    if (!budget.ok) return budget
    const page = pageTurns(projection, undefined, budget.maxBytes, (turns, _nextBefore, hasMore) =>
      Buffer.byteLength(JSON.stringify(responseFrame(id, { turns, lastSeq, hasMore })), 'utf8'))
    return { ok: true, r: { turns: page.turns, lastSeq, hasMore: page.hasMore } }
  }























  #sinceAnswer(
    projection: readonly SnapshotTurn[],
    window: readonly SnapshotTurn[],
    sinceSeq: number,
    lastSeq: number,
    id: number,
  ): { readonly turns: readonly SnapshotTurn[]; readonly lastSeq: number; readonly mode: 'since'; readonly reset: false } | undefined {
    const oldest = oldestEntrySeq(window)
    if (oldest !== undefined && oldest > sinceSeq + 1) return undefined
    const answer = { turns: turnsAbove(projection, sinceSeq), lastSeq, mode: 'since' as const, reset: false as const }
    if (Buffer.byteLength(JSON.stringify(responseFrame(id, answer)), 'utf8') > MAX_FRAME_BYTES) return undefined
    return answer
  }












  async #sessionHistory(payload: Readonly<Record<string, unknown>>, id: number): Promise<DispatchOutcome> {
    const sessionId = stringArg(payload, 'sessionId')
    if (sessionId === undefined) return refusal(CODE_INVALID_ARGS, 'session.history requires sessionId')
    const before = payload.before === undefined ? undefined : pageNumber(payload.before)
    if (payload.before !== undefined && before === undefined) {
      return refusal(CODE_INVALID_ARGS, 'session.history before must be a non-negative integer')
    }
    const budget = pageBudgetOf(payload.maxBytes, METHOD_SESSION_HISTORY)
    if (!budget.ok) return budget
    const unfollowable = await this.#unfollowable(sessionId)
    if (unfollowable !== undefined) return refusal(CODE_SESSION_NOT_FOLLOWABLE, unfollowable)
    const opening = await this.#openingForBaseline(sessionId, payload.includeWork === true)
    if (!opening.ok) return refusal(opening.code, `session ${sessionId} produced no opening frame (${opening.msg})`)
    const page = pageTurns(this.#trimmedFor(turnsOfRecords(opening.baseline.records, payload.includeWork === true)), before, budget.maxBytes, (turns, nextBefore, hasMore) =>
      Buffer.byteLength(JSON.stringify(responseFrame(id, { turns, ...(nextBefore === undefined ? {} : { nextBefore }), hasMore })), 'utf8'))
    return {
      ok: true,
      r: {
        turns: page.turns,
        ...(page.nextBefore === undefined ? {} : { nextBefore: page.nextBefore }),
        hasMore: page.hasMore,
      },
    }
  }
















  async #sessionHistoryDeep(payload: Readonly<Record<string, unknown>>, id: number): Promise<DispatchOutcome> {
    const sessionId = stringArg(payload, 'sessionId')
    if (sessionId === undefined) return refusal(CODE_INVALID_ARGS, 'session.history.deep requires sessionId')
    const before = payload.before === undefined ? undefined : pageNumber(payload.before)
    if (payload.before !== undefined && before === undefined) {
      return refusal(CODE_INVALID_ARGS, 'session.history.deep before must be a non-negative integer')
    }
    const budget = pageBudgetOf(payload.maxBytes, METHOD_SESSION_HISTORY_DEEP)
    if (!budget.ok) return budget


    const unfollowable = await this.#unfollowable(sessionId)
    if (unfollowable !== undefined) return refusal(CODE_SESSION_NOT_FOLLOWABLE, unfollowable)
    const cut = await this.#durableCutOf(sessionId)
    if (!cut.ok) return cut
    const store = await this.#storePageOf(sessionId, cut.cut, before)
    if (!store.ok) return store
    this.#rememberImages(this.#subscriptions.get(sessionId), store.records)
    const projection = turnsOfRecords(store.records, payload.includeWork === true)
    const oldestOf = (turns: readonly SnapshotTurn[]): number | undefined => turns[0]?.entries[0]?.seq
    const page = pageTurns(projection, before, budget.maxBytes, (turns, nextBefore, hasMore) => {



      const more = hasMore || store.hasMore
      const cursor = more ? nextBefore ?? oldestOf(turns) : undefined
      return Buffer.byteLength(JSON.stringify(responseFrame(id, {
        turns,
        ...(cursor === undefined ? {} : { nextBefore: cursor }),
        hasMore: more,
      })), 'utf8')
    })
    if (page.turns.length === 0) return { ok: true, r: { turns: [], hasMore: false } }
    const hasMore = page.hasMore || store.hasMore
    const nextBefore = page.nextBefore ?? oldestOf(page.turns)
    return {
      ok: true,
      r: {
        turns: page.turns,
        ...(hasMore && nextBefore !== undefined ? { nextBefore } : {}),
        hasMore,
      },
    }
  }











  async #durableCutOf(sessionId: string): Promise<{ readonly ok: true; readonly cut: number } | CallFailure> {
    const call = await this.#unary('session', 'projections', { sessionId })
    if (!call.ok) return call
    const cut = isRecord(call.value) ? call.value.asOfSeq : undefined
    if (typeof cut !== 'number' || !Number.isSafeInteger(cut) || cut < -1) {
      return refusal(CODE_SNAPSHOT_UNAVAILABLE, `session ${sessionId} reported no durable cut to page from`)
    }
    return { ok: true, cut }
  }










  async #storePageOf(sessionId: string, cut: number, before: number | undefined): Promise<{ readonly ok: true; readonly records: readonly unknown[]; readonly hasMore: boolean } | CallFailure> {
    let call = await this.#eventsCall(this.#addressOf(sessionId), cut, before)
    if (!call.ok && call.code === CODE_SUBAGENT_ADDRESS_REQUIRED && this.#addressOf(sessionId).kind === 'session') {
      const parent = await this.#parentOf(sessionId, true)
      if (parent === undefined) return call
      this.#lineage.set(sessionId, parent)
      call = await this.#eventsCall(subagentAddress(parent, sessionId), cut, before)
    } else if (!call.ok && call.code === 'subagent/unauthorized' && this.#addressOf(sessionId).kind === 'subagent') {
      const tried = this.#addressOf(sessionId)
      const parent = await this.#parentOf(sessionId, true)
      if (parent === undefined || (tried.kind === 'subagent' && parent === tried.parentSessionId)) return call
      this.#lineage.set(sessionId, parent)
      call = await this.#eventsCall(subagentAddress(parent, sessionId), cut, before)
    }
    if (!call.ok) return call
    const value = call.value
    const records = isRecord(value) && Array.isArray(value.records) ? value.records as readonly unknown[] : undefined
    if (records === undefined) return refusal(CODE_INTERNAL, 'session/events answered no records')
    return { ok: true, records, hasMore: isRecord(value) && value.hasMore === true }
  }


  async #eventsCall(address: SessionAddress, cut: number, before: number | undefined) {
    return await this.#unary('session', 'events', {
      address,
      throughSeq: cut,
      ...(before === undefined ? {} : { beforeSeq: before }),
      ...DEEP_HISTORY_WINDOW,
    })
  }



  #trimmedFor(turns: readonly SnapshotTurn[]): readonly SnapshotTurn[] {
    return this.#capabilities.has(CAP_SESSION_SNAPSHOT_TRIM) ? trimUnrenderedEntries(turns) : turns
  }

  async #sessionPrompt(payload: Readonly<Record<string, unknown>>): Promise<DispatchOutcome> {
    const sessionId = stringArg(payload, 'sessionId')
    const requestId = stringArg(payload, 'requestId')
    const fileParts = fileReceiptsOf(payload.files, payload.attachments)
    if (!fileParts.ok) return fileParts
    if (fileParts.receiptIds.length > 0 && !this.declares(CAP_PROMPT_FILE)) {
      return refusal(CODE_INVALID_ARGS, 'session.prompt file receipts require prompt.file.v1')
    }
    const text = payload.text === undefined && fileParts.receiptIds.length > 0 ? '' : stringArg(payload, 'text')
    if (sessionId === undefined || text === undefined || requestId === undefined) {
      return refusal(CODE_INVALID_ARGS, 'session.prompt requires sessionId, text and requestId')
    }



    const attachments = promptAttachmentsOf(fileParts.imageAttachments)
    if (!attachments.ok) return attachments
    const receipt = `${sessionId}\u0000${requestId}`
    if (this.#receipts.has(receipt)) return { ok: true, r: { accepted: true } }




    this.#options.turnEndQuiet?.notePhonePrompt(sessionId)


    this.#ensureSubscription(sessionId)
    const timeZone = this.#options.clientTimeZone()
    if (this.#lineage.has(sessionId)) {
      return await this.#promptSubagent(sessionId, requestId, text, attachments.parts, timeZone, receipt, payload.text !== undefined, fileParts.receiptIds.length > 0)
    }
    // Ordinary session/prompt deduplicates requestId durably on the host (hasPromptRequest), so service-unavailable retry is idempotent.
    let call = await this.#unary('session', 'prompt', {
      requestId,
      sessionId,
      mode: this.#options.busyEnter?.() ?? 'queue',
      content: [
        ...(payload.text === undefined && fileParts.receiptIds.length > 0 ? [] : [{ type: 'text', text }]),
        ...attachments.parts,
        ...fileParts.receiptIds.map(receiptId => ({ type: 'file' as const, receiptId })),
      ],
      ...(timeZone === undefined || timeZone === '' ? {} : { clientTimeZone: timeZone }),
    })
    // Host refuses generic session/prompt for subagent-owned sessions with session/agent-busy before admission: route once to subagents/prompt.
    if (!call.ok && call.code === CODE_SUBAGENT_ADDRESS_REQUIRED) {
      const parent = await this.#parentOf(sessionId, true)
      if (parent !== undefined) {
        return await this.#promptSubagent(sessionId, requestId, text, attachments.parts, timeZone, receipt, payload.text !== undefined, fileParts.receiptIds.length > 0)
      }
    }
    if (!call.ok) return call
    this.#rememberReceipt(receipt)
    return { ok: true, r: { accepted: true } }
  }

  async #sessionInterrupt(payload: Readonly<Record<string, unknown>>): Promise<DispatchOutcome> {
    const sessionId = stringArg(payload, 'sessionId')
    if (sessionId === undefined) return refusal(CODE_INVALID_ARGS, 'session.interrupt requires sessionId')

    if (this.#lineage.has(sessionId)) return await this.#interruptSubagent(sessionId)
    const call = await this.#unary('session', 'cancel', { sessionId })
    if (!call.ok && (call.code === CODE_SUBAGENT_ADDRESS_REQUIRED || call.code === CODE_HOST_SESSION_NOT_FOUND) && await this.#parentOf(sessionId, true) !== undefined) {
      return await this.#interruptSubagent(sessionId)
    }
    if (!call.ok) return call
    return { ok: true, r: { ok: true } }
  }

  async #promptSubagent(
    sessionId: string,
    requestId: string,
    text: string,
    imageParts: readonly PromptAttachment[],
    timeZone: string | undefined,
    receipt: string,
    hasText: boolean,
    hasFiles: boolean,
  ): Promise<DispatchOutcome> {
    if (hasFiles) return refusal(CODE_INVALID_ARGS, 'subagent prompts accept text and image parts only, not file receipts')
    try {
      const value: unknown = await this.#options.gateway.invoke({
        namespace: 'subagents',
        method: 'prompt',
        args: wireArgs('subagents', 'prompt', {
          requestId,
          childSessionId: sessionId,
          delivery: this.#options.busyEnter?.() ?? 'queue',
          content: [...(hasText ? [{ type: 'text', text }] : []), ...imageParts],
          ...(timeZone === undefined || timeZone === '' ? {} : { clientTimeZone: timeZone }),
        }),
        peer: this.#options.ownerPeer,
      })
      this.#rememberReceipt(receipt)
      const messageId = isRecord(value) && typeof value.messageId === 'string' && value.messageId !== '' ? value.messageId : undefined
      return { ok: true, r: { accepted: true, ...(messageId === undefined ? {} : { messageId }) } }
    } catch (error) {
      this.#options.log(`subagents/prompt failed: ${failureText(error)}`)
      return refusal(errorCodeOf(error, CODE_INTERNAL), failureText(error))
    }
  }

  async #interruptSubagent(sessionId: string): Promise<DispatchOutcome> {
    try {
      await this.#options.gateway.invoke({
        namespace: 'subagents',
        method: 'interruptByUser',
        args: wireArgs('subagents', 'interruptByUser', { childSessionId: sessionId }),
        peer: this.#options.ownerPeer,
      })
      return { ok: true, r: { ok: true } }
    } catch (error) {
      this.#options.log(`subagents/interruptByUser failed: ${failureText(error)}`)
      return refusal(errorCodeOf(error, CODE_INTERNAL), failureText(error))
    }
  }












  async #sessionAttachment(payload: Readonly<Record<string, unknown>>, id: number): Promise<DispatchOutcome> {
    const sessionId = stringArg(payload, 'sessionId')
    const attachmentId = stringArg(payload, 'attachmentId')
    if (sessionId === undefined || attachmentId === undefined) {
      return refusal(CODE_INVALID_ARGS, 'session.attachment requires sessionId and attachmentId')
    }
    let attachment = this.#subscriptions.get(sessionId)?.images?.get(attachmentId)
    if (attachment === undefined) {
      const lookup = await this.#sessionAttachments(sessionId)
      if (!lookup.ok) return lookup
      attachment = lookup.index.images.get(attachmentId)
    }
    if (attachment === undefined) return refusal('attachment-not-referenced', 'no matching image reference in this session')
    if (4 * Math.ceil(attachment.bytes / 3) >= MAX_FRAME_BYTES) {
      return refusal(FRAME_TOO_LARGE, 'the image cannot fit one response frame')
    }
    const call = await this.#unary('session', 'attachment', { sessionId, attachment })
    if (!call.ok) return call
    if (!isRecord(call.value) || !isRecord(call.value.attachment) || call.value.attachment.attachmentId !== attachmentId) {
      return refusal(CODE_INTERNAL, 'session/attachment returned a mismatched image reference')
    }
    const bytes = Buffer.byteLength(JSON.stringify(responseFrame(id, call.value)), 'utf8')
    if (bytes > MAX_FRAME_BYTES) {
      return refusal(FRAME_TOO_LARGE, `attachment ${attachmentId} needs ${bytes} bytes, past the ${MAX_FRAME_BYTES} byte frame`)
    }
    return { ok: true, r: call.value }
  }

























  async #sessionAttachmentPath(payload: Readonly<Record<string, unknown>>, id: number): Promise<DispatchOutcome> {
    const sessionId = stringArg(payload, 'sessionId')
    const path = stringArg(payload, 'path')
    if (sessionId === undefined || path === undefined) {
      return refusal(CODE_INVALID_ARGS, 'session.attachment.path requires sessionId and path')
    }
    if (!isAbsolute(path)) {
      return refusal(CODE_INVALID_ARGS, `session.attachment.path requires an absolute path, got ${path}`)
    }
    const whitelist = await this.#sessionAttachments(sessionId)
    if (!whitelist.ok) return whitelist
    const facts = whitelist.index.facts.get(path)
    if (facts === undefined) {
      return refusal(CODE_PATH_NOT_IN_SESSION, `${path} is not an image session ${sessionId} offloaded`)
    }
    const read = await readAttachment(facts)
    if (!read.ok) return refusal(read.code, read.msg)
    const answer = { image: read.image, data: read.data }
    if (Buffer.byteLength(JSON.stringify(responseFrame(id, answer)), 'utf8') > MAX_FRAME_BYTES) {
      return refusal(FRAME_TOO_LARGE, `${path} needs more than one ${MAX_FRAME_BYTES} byte frame once encoded`)
    }
    return { ok: true, r: answer }
  }













  #rememberImages(subscription: Subscription | undefined, records: readonly unknown[]): void {
    if (subscription === undefined || subscription.controller.signal.aborted) return
    for (const image of sessionImages(records)) {
      const refs = subscription.images ??= new Map<string, SessionImageRef>()
      refs.delete(image.attachmentId)
      refs.set(image.attachmentId, image)
      if (refs.size > 512) {
        const oldest = refs.keys().next().value
        if (oldest !== undefined) refs.delete(oldest)
      }
    }
  }

  // A screenful of cold thumbnails should cost one history walk, not one per image.
  async #sessionAttachments(sessionId: string): Promise<AttachmentLookup> {
    const existing = this.#attachmentLookups.get(sessionId)
    if (existing !== undefined) return existing
    const lookup = this.#loadAttachmentIndex(sessionId)
    this.#attachmentLookups.set(sessionId, lookup)
    try {
      return await lookup
    } finally {
      this.#attachmentLookups.delete(sessionId)
    }
  }

  async #loadAttachmentIndex(sessionId: string): Promise<AttachmentLookup> {
    const unfollowable = await this.#unfollowable(sessionId)
    if (unfollowable !== undefined) return refusal(CODE_SESSION_NOT_FOLLOWABLE, unfollowable)
    const projections = await this.#unary('session', 'projections', { sessionId })
    if (!projections.ok) return projections
    const cut = isRecord(projections.value) ? projections.value.asOfSeq : undefined
    if (typeof cut !== 'number' || !Number.isSafeInteger(cut) || cut < -1) {


      return projections.value === null
        ? refusal(CODE_UNKNOWN_SESSION, `session ${sessionId} does not exist on this host`)
        : refusal(CODE_SNAPSHOT_UNAVAILABLE, `session ${sessionId} reported no durable cut to read its images from`)
    }
    const remembered = this.#attachmentWhitelists.get(sessionId)
    if (remembered !== undefined && remembered.asOfSeq === cut) {
      this.#rememberAttachmentWhitelist(sessionId, remembered)
      return { ok: true, index: remembered }
    }
    const facts = new Map<string, AttachmentFacts>()
    const images = new Map<string, SessionImageRef>()
    let before: number | undefined
    for (;;) {
      if (this.#disposed) return refusal(CODE_SNAPSHOT_UNAVAILABLE, 'connection closed')
      const store = await this.#storePageOf(sessionId, cut, before)
      if (!store.ok) {
        return store.code === CODE_HOST_SESSION_NOT_FOUND
          ? refusal(CODE_UNKNOWN_SESSION, `session ${sessionId} does not exist on this host`)
          : store
      }
      for (const [named, entry] of attachmentPathsOf(store.records)) facts.set(named, entry)
      for (const image of sessionImages(store.records)) images.set(image.attachmentId, image)
      const oldest = oldestSeqOf(store.records)


      if (!store.hasMore || oldest === undefined || (before !== undefined && oldest >= before)) break
      before = oldest
    }
    const index = { asOfSeq: cut, facts, images }
    if (!this.#disposed) this.#rememberAttachmentWhitelist(sessionId, index)
    return { ok: true, index }
  }

  #rememberAttachmentWhitelist(sessionId: string, index: AttachmentWhitelist): void {
    this.#attachmentWhitelists.delete(sessionId)
    this.#attachmentWhitelists.set(sessionId, index)
    while (this.#attachmentWhitelists.size > ATTACHMENT_WHITELIST_SESSIONS) {
      const oldest = this.#attachmentWhitelists.keys().next().value
      if (oldest === undefined) break
      this.#attachmentWhitelists.delete(oldest)
    }
  }


  #sessionPermissions(payload: Readonly<Record<string, unknown>>): DispatchOutcome {
    const sessionId = stringArg(payload, 'sessionId')
    if (sessionId === undefined) return refusal(CODE_INVALID_ARGS, 'session.permissions requires sessionId')
    const answer = this.#options.permissions.describe(sessionId)
    return 'code' in answer ? refusal(answer.code, answer.msg) : { ok: true, r: answer }
  }








  #sessionSetPermission(payload: Readonly<Record<string, unknown>>): DispatchOutcome {
    const sessionId = stringArg(payload, 'sessionId')
    const id = stringArg(payload, 'id')
    if (sessionId === undefined || id === undefined) {
      return refusal(CODE_INVALID_ARGS, 'session.setPermission requires sessionId and id')
    }
    const answer = this.#options.permissions.set(sessionId, id)
    return 'code' in answer ? refusal(answer.code, answer.msg) : { ok: true, r: { ok: true, current: answer.current } }
  }













  async #sessionModels(payload: Readonly<Record<string, unknown>>): Promise<DispatchOutcome> {
    const sessionId = stringArg(payload, 'sessionId')
    if (sessionId === undefined) return refusal(CODE_INVALID_ARGS, 'session.models requires sessionId')
    const catalog = await this.#unary('models', 'catalog')
    if (!catalog.ok) return catalog
    if (!isRecord(catalog.value)) return refusal(CODE_INTERNAL, 'models/catalog returned no catalog')
    const folded = await this.#sessionCurrent(sessionId, catalog.value)
    if (!folded.ok) return folded
    await this.#options.modelEfforts.load()
    return {
      ok: true,
      r: {
        current: folded.current,
        default: folded.fallback,
        groups: withPreferredEfforts(catalog.value.groups, this.#options.modelEfforts),
        failures: catalog.value.failures ?? [],
      },
    }
  }











  async #sessionCurrent(
    sessionId: string,
    catalog: Readonly<Record<string, unknown>>,
  ): Promise<{ readonly ok: true; readonly current: ModelSelection; readonly fallback: ModelSelection } | CallFailure> {
    const fallback = selectionOf(catalog.default)
    if (fallback === undefined) return refusal(CODE_INTERNAL, 'models/catalog returned no default model')
    const projections = await this.#unary('session', 'projections', { sessionId })
    if (!projections.ok) return projections
    const folded = modelSelectionOf(projections.value)
    return { ok: true, current: folded.next ?? folded.lastUsed ?? fallback, fallback }
  }
















  async #sessionSetModel(payload: Readonly<Record<string, unknown>>): Promise<DispatchOutcome> {
    const sessionId = stringArg(payload, 'sessionId')
    const provider = stringArg(payload, 'provider')
    const model = stringArg(payload, 'model')
    if (sessionId === undefined || provider === undefined || model === undefined) {
      return refusal(CODE_INVALID_ARGS, 'session.setModel requires sessionId, provider and model')
    }
    await this.#options.modelEfforts.load()
    const named = optionalText(payload.effort)
    const effort = named ?? await this.#rememberedEffort(provider, model)
    const subagent = await this.#parentOf(sessionId) !== undefined
    const selected = await this.#selectModelChoice(sessionId, provider, model, effort, subagent)
    if (!selected.ok) return selected
    return { ok: true, r: { ok: true, current: selected.selected } }
  }















  async #rememberedEffort(provider: string, model: string): Promise<string | undefined> {
    const remembered = this.#options.modelEfforts.effortOf(provider, model)
    if (remembered === undefined) return undefined
    const catalog = await this.#unary('models', 'catalog')


    if (!catalog.ok || !isRecord(catalog.value)) return remembered
    const offered = effortIdsOf(catalog.value.groups, provider, model)






    if (offered === undefined) return undefined
    if (offered.includes(remembered)) return remembered
    await this.#options.modelEfforts.forget(provider, model, remembered, `the catalog no longer offers it: ${offered.join(', ') || 'no levels'}`)
      .catch((error: unknown) => {
        this.#options.log(`could not drop the stale remembered effort for ${provider}/${model}: ${failureText(error)}`)
      })
    return undefined
  }













  async #sessionSetEffort(payload: Readonly<Record<string, unknown>>): Promise<DispatchOutcome> {
    const sessionId = stringArg(payload, 'sessionId')
    const provider = stringArg(payload, 'provider')
    const model = stringArg(payload, 'model')
    const effort = stringArg(payload, 'effort')
    if (sessionId === undefined || provider === undefined || model === undefined || effort === undefined) {
      return refusal(CODE_INVALID_ARGS, 'session.setEffort requires sessionId, provider, model and effort')
    }


    await this.#options.modelEfforts.load()
    const catalog = await this.#unary('models', 'catalog')
    if (!catalog.ok) return catalog
    if (!isRecord(catalog.value)) return refusal(CODE_INTERNAL, 'models/catalog returned no catalog')
    const offered = effortIdsOf(catalog.value.groups, provider, model)
    if (offered === undefined) {
      return refusal(CODE_INVALID_ARGS, `session.setEffort: this host publishes no model ${provider}/${model}`)
    }
    if (!offered.includes(effort)) {
      return refusal(CODE_INVALID_ARGS, `session.setEffort: ${effort} is not a reasoning effort of ${provider}/${model}`)
    }
    const saved = { provider, model, effort }
    if (await this.#parentOf(sessionId) !== undefined) {
      const selected = await this.#selectModelChoice(sessionId, provider, model, effort, true)
      if (!selected.ok) return selected
      await this.#options.modelEfforts.save(provider, model, effort)
      return { ok: true, r: { ok: true, saved, current: selected.selected } }
    }
    const folded = await this.#sessionCurrent(sessionId, catalog.value)
    if (!folded.ok) return folded
    if (folded.current.provider !== provider || folded.current.model !== model) {
      await this.#options.modelEfforts.save(provider, model, effort)
      return { ok: true, r: { ok: true, saved, current: folded.current } }
    }
    const selected = await this.#selectModelChoice(sessionId, provider, model, effort, false)
    if (!selected.ok) return selected
    await this.#options.modelEfforts.save(provider, model, effort)
    return { ok: true, r: { ok: true, saved, current: selected.selected } }
  }

  async #selectModelChoice(
    sessionId: string,
    provider: string,
    model: string,
    effort: string | undefined,
    subagent: boolean,
  ): Promise<{ readonly ok: true; readonly selected: ModelSelection } | CallFailure> {
    const request = {
      provider,
      model,
      ...(effort === undefined ? {} : { reasoningEffort: effort }),
    }
    let value: unknown
    if (subagent) {
      try {
        value = await this.#options.gateway.invoke({
          namespace: 'subagents',
          method: 'selectModelByUser',
          args: wireArgs('subagents', 'selectModelByUser', { childSessionId: sessionId, ...request }),
          peer: this.#options.ownerPeer,
        })
      } catch (error) {
        this.#options.log(`subagents/selectModelByUser failed: ${failureText(error)}`)
        return refusal(errorCodeOf(error, CODE_INTERNAL), failureText(error))
      }
    } else {
      const call = await this.#unary('session', 'selectModel', { sessionId, ...request })
      if (!call.ok) return call
      value = call.value
    }
    const selected = isRecord(value) ? selectionOf(value.selected) : undefined
    if (selected === undefined) return refusal(CODE_INTERNAL, `${subagent ? 'subagents/selectModelByUser' : 'session/selectModel'} returned no selected model`)
    return { ok: true, selected }
  }









  async #presetsList(): Promise<DispatchOutcome> {
    const call = await this.#unary('agentPresets', 'list')
    return call.ok ? { ok: true, r: call.value } : call
  }












  async #sessionCreate(request: Readonly<Record<string, unknown>>): Promise<DispatchOutcome> {
    const call = await this.#unary('session', 'create', request)
    return call.ok ? { ok: true, r: call.value } : call
  }















  async #sessionFork(payload: Readonly<Record<string, unknown>>): Promise<DispatchOutcome> {
    const sessionId = stringArg(payload, 'sessionId')
    if (sessionId === undefined) return refusal(CODE_INVALID_ARGS, 'session.fork requires sessionId')
    const atSeq = payload.atSeq === undefined ? undefined : seqNumber(payload.atSeq)
    if (payload.atSeq !== undefined && atSeq === undefined) {
      return refusal(CODE_INVALID_ARGS, 'session.fork atSeq must be a positive integer')
    }
    const call = await this.#unary('session', 'fork', {
      sessionId,
      ...(atSeq === undefined ? {} : { atSeq }),
    })
    return call.ok ? { ok: true, r: call.value } : call
  }













  async #squadsState(): Promise<DispatchOutcome> {
    const read = await this.#squadState()
    return read.ok ? { ok: true, r: read.state } : read
  }










  async #squadsProjection(half: 'squads' | 'runs'): Promise<DispatchOutcome> {
    const read = await this.#squadState()
    if (!read.ok) return read
    return { ok: true, r: { [half]: read.state[half] } }
  }








  async #squadState(): Promise<{ readonly ok: true; readonly state: SquadsState } | CallFailure> {
    const transport = this.#options.squads
    if (transport === undefined) {
      return refusal(CODE_SQUADS_UNAVAILABLE, 'this host serves no dsh-agents squad domain')
    }
    try {
      return { ok: true, state: squadsStateOf(await transport.state()) }
    } catch (error) {
      return this.#squadFailure(error)
    }
  }











  async #squadsRunMember(payload: Readonly<Record<string, unknown>>): Promise<DispatchOutcome> {
    const transport = this.#options.squads
    if (transport === undefined) {
      return refusal(CODE_SQUADS_UNAVAILABLE, 'this host serves no dsh-agents squad domain')
    }
    const request = parseSquadMemberRun(payload)
    if (request === undefined) return refusal(CODE_INVALID_ARGS, 'squads.runMember requires squadId and memberId')
    try {
      return { ok: true, r: { run: squadRunOf(await transport.runMember(request)) } }
    } catch (error) {
      return this.#squadFailure(error)
    }
  }









  async #squadsRunSquad(payload: Readonly<Record<string, unknown>>): Promise<DispatchOutcome> {
    const transport = this.#options.squads
    if (transport === undefined) {
      return refusal(CODE_SQUADS_UNAVAILABLE, 'this host serves no dsh-agents squad domain')
    }
    const request = parseSquadRun(payload)
    if (request === undefined) return refusal(CODE_INVALID_ARGS, 'squads.runSquad requires squadId')
    try {
      return { ok: true, r: { run: squadRunOf(await transport.runSquad(request)) } }
    } catch (error) {
      return this.#squadFailure(error)
    }
  }










  #squadFailure(error: unknown): CallFailure {
    if (isSquadRefusal(error)) return refusal(error.code, error.message)
    this.#options.log(`squad domain read failed: ${failureText(error)}`)
    return refusal(CODE_SQUADS_UNAVAILABLE, failureText(error))
  }
















  #workspaceList(): DispatchOutcome {
    const listed = this.#options.sessionMeta.workspaceList()
    if (listed === undefined) return refusal(CODE_INTERNAL, 'this host composes no workspaceRegistry service')
    return { ok: true, r: listed }
  }














  async #sessionRename(payload: Readonly<Record<string, unknown>>): Promise<DispatchOutcome> {
    const sessionId = stringArg(payload, 'sessionId')
    const title = stringArg(payload, 'title')
    if (sessionId === undefined || title === undefined) {
      return refusal(CODE_INVALID_ARGS, 'session.rename requires sessionId and title')
    }
    const call = await this.#unary('session', 'rename', { sessionId, title })
    return call.ok ? { ok: true, r: call.value } : call
  }
















  async #sessionSetWrite(method: string, endpoint: string, payload: Readonly<Record<string, unknown>>): Promise<DispatchOutcome> {
    const sessionId = stringArg(payload, 'sessionId')
    if (sessionId === undefined) return refusal(CODE_INVALID_ARGS, `${method} requires sessionId`)
    const call = await this.#unary('workspace', endpoint, { sessionId })
    return call.ok ? { ok: true, r: { ok: true } } : call
  }

  async #sessionDelete(payload: Readonly<Record<string, unknown>>): Promise<DispatchOutcome> {
    const sessionId = stringArg(payload, 'sessionId')
    if (sessionId === undefined) return refusal(CODE_INVALID_ARGS, 'session.delete requires sessionId')
    if (this.#options.ops?.hasEndpoint !== undefined && this.#options.ops.hasEndpoint('workspace/deleteSession') === false) {
      return refusal(CODE_SESSION_DELETE_UNAVAILABLE, 'this host serves no workspace/deleteSession endpoint')
    }
    try {
      const value = await this.#options.gateway.invoke({
        namespace: 'workspace',
        method: 'deleteSession',
        args: wireArgs('workspace', 'deleteSession', { sessionId }),
        peer: this.#options.ownerPeer,
      })
      const rawIds = value !== null && typeof value === 'object'
        ? (value as { deletedSessionIds?: unknown }).deletedSessionIds
        : undefined
      if (!Array.isArray(rawIds) || rawIds.some((id) => typeof id !== 'string' || id === '')) {
        return refusal(CODE_INTERNAL, 'workspace/deleteSession returned a malformed deletedSessionIds list')
      }
      const deletedSessionIds = rawIds as string[]
      for (const id of deletedSessionIds) this.forgetSession(id)
      return { ok: true, r: { deletedSessionIds } }
    } catch (error) {
      const code = errorCodeOf(error, CODE_INTERNAL)
      this.#options.log(`workspace/deleteSession failed: ${code}`)
      if (
        code === 'method-unavailable' || code === 'gateway/method-unavailable'
        || code === 'invocation-unavailable' || code === 'gateway/invocation-unavailable'
        || code === 'definition-unavailable' || code === 'gateway/definition-unavailable'
      ) {
        return refusal(CODE_SESSION_DELETE_UNAVAILABLE, 'this host serves no workspace/deleteSession endpoint')
      }
      return refusal(code, failureText(error))
    }
  }














  async #sessionArchive(payload: Readonly<Record<string, unknown>>): Promise<DispatchOutcome> {
    const sessionId = stringArg(payload, 'sessionId')
    if (sessionId === undefined) return refusal(CODE_INVALID_ARGS, 'session.archive requires sessionId')
    const stopActivity = payload.stopActivity
    if (stopActivity !== undefined && typeof stopActivity !== 'boolean') {
      return refusal(CODE_INVALID_ARGS, 'session.archive stopActivity must be a boolean when present')
    }
    const call = await this.#unary('workspace', 'archiveSession', { sessionId, ...(stopActivity === undefined ? {} : { stopActivity }) })
    return call.ok ? { ok: true, r: { ok: true } } : call
  }

















  async #sessionCommands(payload: Readonly<Record<string, unknown>>): Promise<DispatchOutcome> {
    const sessionId = stringArg(payload, 'sessionId')
    if (sessionId === undefined) return refusal(CODE_INVALID_ARGS, 'session.commands requires sessionId')
    const commands = await this.#unary('commands', 'list', { agentId: sessionId })
    if (!commands.ok) return this.#commandsFailure('commands', 'list', commands)
    if (!Array.isArray(commands.value)) return refusal(CODE_INTERNAL, 'commands/list returned no command directory')
    const skills = await this.#unary('skills', 'list', { sessionId })
    if (!skills.ok) return this.#commandsFailure('skills', 'list', skills)
    if (!isRecord(skills.value) || !Array.isArray(skills.value.skills)) {
      return refusal(CODE_INTERNAL, 'skills/list returned no skill catalog')
    }
    return { ok: true, r: { sessionId, items: commandItems(commands.value, skills.value.skills) } }
  }


















  async #sessionCommand(payload: Readonly<Record<string, unknown>>): Promise<DispatchOutcome> {
    const sessionId = stringArg(payload, 'sessionId')
    const line = stringArg(payload, 'line')
    if (sessionId === undefined || line === undefined) {
      return refusal(CODE_INVALID_ARGS, 'session.command requires sessionId and line')
    }
    const call = await this.#unary('commands', 'execute', { agentId: sessionId, line, submittedAttachments: [] })
    if (!call.ok) return this.#commandsFailure('commands', 'execute', call)
    return { ok: true, r: { matched: call.value !== undefined } }
  }












  #commandsFailure(namespace: string, method: string, failure: CallFailure): CallFailure {
    if (!commandsUnavailable(failure.code)) return failure
    return refusal(CODE_COMMANDS_UNAVAILABLE, `this host serves no ${namespace}/${method} endpoint`)
  }

  #approvalResolve(payload: Readonly<Record<string, unknown>>): DispatchOutcome {
    const id = stringArg(payload, 'id')
    const decision = payload.decision
    if (id === undefined || (decision !== 'allowed-once' && decision !== 'rejected')) {
      return refusal(CODE_INVALID_ARGS, 'approval.resolve requires id and decision of allowed-once or rejected')
    }
    if (!this.#options.approvals.resolve(id, decision)) {
      return refusal(CODE_APPROVAL_UNKNOWN, 'the question is unknown, already answered or expired')
    }
    return { ok: true, r: { ok: true } }
  }










  async #questionAnswer(payload: Readonly<Record<string, unknown>>): Promise<DispatchOutcome> {
    const sessionId = stringArg(payload, 'sessionId')
    const callId = stringArg(payload, 'callId')
    const answers = answersOf(payload.answers)
    if (sessionId === undefined || callId === undefined || answers === undefined) {
      return refusal(CODE_INVALID_ARGS, 'question.answer requires sessionId, callId and answers of {id, selected, custom?}')
    }
    const reply = await this.#options.questions.answer(sessionId, callId, { answers })
    return reply.ok ? { ok: true, r: { ok: true } } : refusal(reply.code, reply.msg)
  }
















  #questionList(payload: Readonly<Record<string, unknown>>): DispatchOutcome {
    if (Object.keys(payload).length > 0) {
      return refusal(CODE_INVALID_ARGS, 'question.list takes no arguments')
    }
    let questions: readonly ListedQuestion[]
    try {
      questions = this.#options.questions.listed()
    } catch (error) {
      this.#options.log(`question.list could not read the held questions: ${failureText(error)}`)
      return refusal(CODE_QUESTION_LIST_UNAVAILABLE, 'this bridge could not read the questions it is holding')
    }
    const answer: QuestionListPayload = { questions, complete: true }
    return { ok: true, r: answer }
  }















  #uiEvent(payload: Readonly<Record<string, unknown>>): DispatchOutcome {
    const sessionId = stringArg(payload, 'sessionId')
    const callId = stringArg(payload, 'callId')
    const event = uiEventOf(payload.event)
    if (sessionId === undefined || callId === undefined || event === undefined) {
      return refusal(CODE_INVALID_ARGS, 'ui.event requires sessionId, callId and event of {type, payload?}')
    }
    if (!uiEventFits(event)) return refusal(CODE_INVALID_ARGS, 'ui.event payload is over the 8 KiB cap')
    const reply = this.#options.ui.settle(sessionId, callId, event)
    return reply.ok ? { ok: true, r: { ok: true } } : refusal(reply.code, reply.msg)
  }















  #uiList(payload: Readonly<Record<string, unknown>>): DispatchOutcome {
    if (Object.keys(payload).length > 0) {
      return refusal(CODE_INVALID_ARGS, 'ui.list takes no arguments')
    }
    let cards: readonly ListedCard[]
    try {
      cards = this.#options.ui.listed()
    } catch (error) {
      this.#options.log(`ui.list could not read the held cards: ${failureText(error)}`)
      return refusal(CODE_UI_LIST_UNAVAILABLE, 'this bridge could not read the cards it is holding')
    }
    const answer: UiListPayload = { cards, complete: true }
    return { ok: true, r: answer }
  }
















  async #pushRegister(payload: Readonly<Record<string, unknown>>): Promise<DispatchOutcome> {
    if (payload.platform !== undefined && payload.platform !== 'ios' && payload.platform !== 'android') {
      return refusal(CODE_INVALID_ARGS, 'platform must be "android" or "ios" when present')
    }
    if (payload.platform === 'android') return await this.#pushRegisterAndroid(payload)
    const deviceToken = payload.deviceToken
    const environment = payload.environment
    const bundle = payload.bundle
    if (typeof deviceToken !== 'string' || deviceToken === '' || !/^[0-9a-fA-F]+$/.test(deviceToken)) {
      return refusal(CODE_INVALID_ARGS, 'deviceToken must be the hex string APNs handed the app')
    }
    if (environment !== 'sandbox' && environment !== 'production') {
      return refusal(CODE_INVALID_ARGS, 'environment must be "sandbox" or "production"')
    }
    if (typeof bundle !== 'string' || bundle === '') return refusal(CODE_INVALID_ARGS, 'bundle must be a non-empty string')
    const locale = optionalText(payload.locale)



    const relayToken = payload.relayToken
    if (relayToken !== undefined && (typeof relayToken !== 'string' || relayToken === '')) {
      return refusal(CODE_INVALID_ARGS, 'relayToken must be the non-empty string the account service issued')
    }
    let liveActivityTokens: readonly PushLiveActivityToken[] | undefined
    if (payload.liveActivityTokens !== undefined) {
      const raw = payload.liveActivityTokens
      if (!Array.isArray(raw)) return refusal(CODE_INVALID_ARGS, 'liveActivityTokens must be an array')
      const collected: PushLiveActivityToken[] = []
      for (const entry of raw) {
        if (!isRecord(entry)) return refusal(CODE_INVALID_ARGS, 'each liveActivityTokens entry needs an activityId and a token')
        const activityId = entry.activityId
        const token = entry.token
        if (typeof activityId !== 'string' || activityId === '' || typeof token !== 'string' || token === '') {
          return refusal(CODE_INVALID_ARGS, 'each liveActivityTokens entry needs an activityId and a token')
        }




        const sessionId = entry.sessionId
        if (sessionId !== undefined && (typeof sessionId !== 'string' || sessionId === '')) {
          return refusal(CODE_INVALID_ARGS, 'a liveActivityTokens sessionId must be a non-empty string')
        }
        collected.push({ activityId, token, ...(sessionId === undefined ? {} : { sessionId }) })
      }
      liveActivityTokens = collected
    }
    const deviceId = this.#deviceId
    if (deviceId === undefined) return refusal(CODE_UNPAIRED, 'this connection is not paired')
    const registration: PushRegistration = {
      deviceToken,
      environment: environment as PushEnvironment,
      bundle,
      ...(locale === undefined ? {} : { locale }),
      ...(liveActivityTokens === undefined ? {} : { liveActivityTokens }),
      ...(relayToken === undefined ? {} : { relayToken }),
      registeredAt: this.#options.now(),
    }
    try {
      const stored = await this.#options.roster.registerPush(deviceId, registration)
      if (!stored) return refusal(CODE_INTERNAL, 'this connection names no paired device')



      try {
        this.#options.onPushRegistered?.()
      } catch (error) {
        this.#options.log(`standing watchers could not be reconciled: ${failureText(error)}`)
      }
    } catch (error) {



      return refusal(CODE_INTERNAL, `could not write the device roster: ${failureText(error)}`)
    }
    return { ok: true, r: { ok: true } }
  }



















  async #pushRegisterAndroid(payload: Readonly<Record<string, unknown>>): Promise<DispatchOutcome> {
    if (!this.declares(CAP_PUSH_FCM)) {
      return refusal(CODE_INVALID_ARGS, 'platform=android requires the push.fcm.v1 capability')
    }
    const deviceToken = payload.deviceToken
    if (typeof deviceToken !== 'string' || deviceToken === '' || Buffer.byteLength(deviceToken, 'utf8') > 4_096 || /\s/.test(deviceToken) || hasForbiddenTokenCodepoints(deviceToken)) {
      return refusal(CODE_INVALID_ARGS, 'deviceToken must be an opaque FCM token of 1 to 4096 bytes without whitespace or control characters')
    }
    if (payload.environment !== 'production') {
      return refusal(CODE_INVALID_ARGS, 'environment must be "production" for platform android')
    }
    const bundle = payload.bundle
    if (typeof bundle !== 'string' || bundle === '') return refusal(CODE_INVALID_ARGS, 'bundle must be a non-empty string')
    if (payload.liveActivityTokens !== undefined) return refusal(CODE_INVALID_ARGS, 'liveActivityTokens must be absent for platform android')
    const locale = optionalText(payload.locale)
    const relayToken = payload.relayToken
    if (relayToken !== undefined && (typeof relayToken !== 'string' || relayToken === '')) {
      return refusal(CODE_INVALID_ARGS, 'relayToken must be the non-empty string the account service issued')
    }
    const deviceId = this.#deviceId
    if (deviceId === undefined) return refusal(CODE_UNPAIRED, 'this connection is not paired')
    const registration: PushRegistration = {
      deviceToken,
      environment: 'production',
      bundle,
      platform: 'android',
      ...(locale === undefined ? {} : { locale }),
      ...(relayToken === undefined ? {} : { relayToken }),
      registeredAt: this.#options.now(),
    }
    try {
      const stored = await this.#options.roster.registerPush(deviceId, registration)
      if (!stored) return refusal(CODE_INTERNAL, 'this connection names no paired device')
      try {
        this.#options.onPushRegistered?.()
      } catch (error) {
        this.#options.log(`standing watchers could not be reconciled: ${failureText(error)}`)
      }
    } catch {
      return refusal(CODE_INTERNAL, 'could not write the device roster')
    }
    return { ok: true, r: { ok: true } }
  }

  async #relayGrant(payload: Readonly<Record<string, unknown>>): Promise<DispatchOutcome> {
    const relay = this.#relayFace()


    if (relay === undefined) return refusal(CODE_UNKNOWN_METHOD, `unknown method ${METHOD_RELAY_GRANT}`)
    const grant = payload.grant
    if (typeof grant !== 'string' || grant === '') {
      return refusal(CODE_INVALID_ARGS, 'grant must be the string the account service issued')
    }
    const deviceId = this.#deviceId
    if (deviceId === undefined) return refusal(CODE_UNPAIRED, 'this connection is not paired')
    try {
      const stored = await this.#options.roster.setRelayGrant(deviceId, grant)
      if (!stored) return refusal(CODE_INTERNAL, 'this connection names no paired device')
      try {
        relay.grantLanded()
      } catch (error) {


        this.#options.log(`the second meeting point could not re-claim: ${failureText(error)}`)
      }
    } catch (error) {


      return refusal(CODE_INTERNAL, `could not write the device roster: ${failureText(error)}`)
    }
    return { ok: true, r: { ok: true } }
  }











  async #usageSession(payload: Readonly<Record<string, unknown>>): Promise<DispatchOutcome> {
    const sessionId = stringArg(payload, 'sessionId')
    if (sessionId === undefined) return refusal(CODE_INVALID_ARGS, 'usage.session requires sessionId')
    const answer = await this.#options.usage.session(sessionId)
    if (answer === undefined) return refusal(CODE_UNKNOWN_SESSION, `session ${sessionId} does not exist on this host`)
    return { ok: true, r: answer }
  }









  async #usageBalance(payload: Readonly<Record<string, unknown>>): Promise<DispatchOutcome> {
    const provider = stringArg(payload, 'provider')
    if (provider === undefined) return refusal(CODE_INVALID_ARGS, 'usage.balance requires provider')
    return { ok: true, r: await this.#options.usage.balance(provider) }
  }










  async #usageStats(payload: Readonly<Record<string, unknown>>): Promise<DispatchOutcome> {
    const days = payload.days
    if (days !== undefined && (typeof days !== 'number' || !Number.isFinite(days))) {
      return refusal(CODE_INVALID_ARGS, 'usage.stats requires days to be a number')
    }
    return { ok: true, r: await this.#options.usage.stats(days) }
  }















  async #jobsList(payload: Readonly<Record<string, unknown>>): Promise<DispatchOutcome> {
    const raw = payload.sessionId
    if (raw !== undefined && (typeof raw !== 'string' || raw === '')) {
      return refusal(CODE_INVALID_ARGS, 'jobs.list sessionId must be a non-empty string when present')
    }
    const sessionId = raw
    if (sessionId !== undefined) {



      const unfollowable = await this.#unfollowable(sessionId)
      if (unfollowable !== undefined) return refusal(CODE_SESSION_NOT_FOLLOWABLE, unfollowable)
    }
    const roster = this.#options.jobs.read(sessionId)
    if (roster === undefined) {
      return refusal(CODE_JOBS_UNAVAILABLE, 'this host composes no background job registry')
    }
    this.#watchJobs(sessionId, roster)
    return { ok: true, r: roster }
  }








  #watchJobs(sessionId: string | undefined, payload: JobsPayload): void {
    const key = scopeKey(sessionId)
    this.#jobSeen.set(key, JSON.stringify(payload.jobs))
    if (this.#jobWatches.has(key)) return
    const dispose = this.#options.jobs.watch(sessionId, (changed) => {
      if (!this.declares(CAP_JOBS)) return
      const encoded = JSON.stringify(changed.jobs)
      if (this.#jobSeen.get(key) === encoded) return
      this.#jobSeen.set(key, encoded)
      this.#emit(TOPIC_JOBS_CHANGED, changed)
    })
    if (dispose !== undefined) this.#jobWatches.set(key, dispose)
  }





  async #unary(namespace: string, method: string, request: Readonly<Record<string, unknown>> = {}): Promise<{ readonly ok: true; readonly value: unknown } | CallFailure> {
    try {
      const value = await withServiceUnavailableRetry(() => this.#options.gateway.invoke({
        namespace,
        method,
        args: wireArgs(namespace, method, request),
        peer: this.#options.ownerPeer,
      }))
      return { ok: true, value }
    } catch (error) {
      this.#options.log(`${namespace}/${method} failed: ${failureText(error)}`)
      return refusal(errorCodeOf(error, CODE_INTERNAL), failureText(error))
    }
  }

  #ensureSubscription(sessionId: string): Subscription {
    const desired = this.#addressOf(sessionId)
    const existing = this.#subscriptions.get(sessionId)
    if (existing !== undefined && !existing.controller.signal.aborted && sameSessionAddress(existing.address, desired)) return existing
    if (existing !== undefined) {
      this.#forget(existing)
      existing.controller.abort()
    }
    const subscription: Subscription = {
      sessionId,
      controller: new AbortController(),
      address: desired,
      advanced: false,




      opened: Promise.resolve({ ok: false, code: CODE_SNAPSHOT_UNAVAILABLE, msg: 'the stream was not opened' }),
      watermark: 0,
    }
    subscription.opened = this.#openSubscription(subscription)
    this.#subscriptions.set(sessionId, subscription)
    return subscription
  }


  #addressOf(sessionId: string): SessionAddress {
    const parent = this.#lineage.get(sessionId)
    return parent === undefined ? sessionAddress(sessionId) : subagentAddress(parent, sessionId)
  }








  #rememberLineage(rows: readonly SessionRow[]): void {
    for (const row of rows) {
      if (row.origin !== 'subagent') {
        this.#authorized.add(row.id)
        continue
      }
      if (row.parentSessionId !== undefined) this.#lineage.set(row.id, row.parentSessionId)
    }
  }









  #rememberRawLineage(items: readonly unknown[]): void {
    for (const item of items) {
      if (!isRecord(item) || typeof item.sessionId !== 'string' || item.sessionId === '') continue
      // Record subagent lineage even for archived children so later open can address them as subagents.
      if (item.origin === 'subagent' && typeof item.parentSessionId === 'string' && item.parentSessionId !== '') {
        this.#lineage.set(item.sessionId, item.parentSessionId)
      }
    }
  }

  async #hostLineageOf(sessionId: string): Promise<{ readonly parentSessionId?: string; readonly origin?: string } | undefined> {
    if (this.#options.lineageOf === undefined) return undefined
    try {
      return await this.#options.lineageOf(sessionId)
    } catch (error) {
      this.#options.log(`subagent lineage lookup for ${sessionId} failed: ${failureText(error)}`)
      return undefined
    }
  }

  async #parentOf(sessionId: string, forceRefresh = false): Promise<string | undefined> {
    if (!forceRefresh) {
      const known = this.#lineage.get(sessionId)
      if (known !== undefined) return known
    }
    // Prefer host-of-truth header lookup so cold, archived or nested subagents absent from session.list still resolve.
    const fromHost = await this.#hostLineageOf(sessionId)
    if (fromHost?.parentSessionId !== undefined && (fromHost.origin === undefined || fromHost.origin === 'subagent')) {
      this.#lineage.set(sessionId, fromHost.parentSessionId)
      return fromHost.parentSessionId
    }
    if (!forceRefresh && this.#lineageRead) return undefined
    const roster = await this.#readRoster()
    if (roster.ok) this.#lineageRead = true
    return this.#lineage.get(sessionId)
  }














  async #unfollowable(sessionId: string): Promise<string | undefined> {
    if (this.#authorized.has(sessionId)) return undefined
    // Walk ancestor chain so a nested subagent is readable once any root ancestor session is authorized.
    const seen = new Set<string>([sessionId])
    let current = sessionId
    for (let hops = 0; hops < 32; hops += 1) {
      const parent = await this.#parentOf(current)
      if (parent === undefined) {
        return seen.size === 1 ? undefined : `session ${sessionId} is a delegated child whose parent is not a session this connection may read`
      }
      if (this.#authorized.has(parent)) return undefined
      // Confirm a non-subagent root parent exists on the host (header lookup), else keep walking subagent ancestors only.
      const header = await this.#hostLineageOf(parent)
      if (header !== undefined) {
        if (header.origin !== 'subagent') return undefined
        if (seen.has(parent)) return `session ${sessionId} has cyclic subagent lineage through ${parent}`
        seen.add(parent)
        current = parent
        continue
      }
      if (!this.#lineage.has(parent)) {
        return `session ${sessionId} is a delegated child whose parent ${parent} is not a session this connection may read`
      }
      if (seen.has(parent)) return `session ${sessionId} has cyclic subagent lineage through ${parent}`
      seen.add(parent)
      current = parent
    }
    return `session ${sessionId} delegated lineage is deeper than 32 levels`
  }










  async #openSubscription(subscription: Subscription): Promise<Opening> {
    let outcome = await this.#openFollow(subscription)
    const stillCurrent = (): boolean => !subscription.controller.signal.aborted && !this.#disposed
    if (!outcome.ok && outcome.code === CODE_SUBAGENT_ADDRESS_REQUIRED && subscription.address.kind === 'session' && stillCurrent()) {
      const parent = await this.#parentOf(subscription.sessionId, true)
      if (parent !== undefined && stillCurrent()) {
        this.#lineage.set(subscription.sessionId, parent)
        subscription.address = subagentAddress(parent, subscription.sessionId)
        outcome = await this.#openFollow(subscription)
      }
    } else if (!outcome.ok && outcome.code === 'subagent/unauthorized' && subscription.address.kind === 'subagent' && stillCurrent()) {
      const triedParent = subscription.address.parentSessionId
      const parent = await this.#parentOf(subscription.sessionId, true)
      if (parent !== undefined && parent !== triedParent && stillCurrent()) {
        this.#lineage.set(subscription.sessionId, parent)
        subscription.address = subagentAddress(parent, subscription.sessionId)
        outcome = await this.#openFollow(subscription)
      }
    }
    if (!outcome.ok) {


      this.#forget(subscription)
      subscription.controller.abort()
    }
    return outcome
  }


  async #openFollow(subscription: Subscription): Promise<Opening> {
    let iterator: AsyncIterator<unknown>
    try {
      const stream = await withServiceUnavailableRetry(() => this.#options.gateway.stream({
        namespace: 'session',
        method: 'follow',
        args: wireArgs('session', 'follow', {
          address: subscription.address,


          assistantStream: true,
          maxMessages: SNAPSHOT_MAX_MESSAGES,
        }),
        peer: this.#options.ownerPeer,
        signal: subscription.controller.signal,
      }))
      iterator = stream[Symbol.asyncIterator]()
    } catch (error) {
      return { ok: false, code: errorCodeOf(error, CODE_SNAPSHOT_UNAVAILABLE), msg: failureText(error) }
    }
    try {
      const first = await iterator.next()
      const baseline = first.done === true ? undefined : readFollowBaseline(first.value)
      if (baseline === undefined) {
        await iterator.return?.()
        return { ok: false, code: CODE_SNAPSHOT_UNAVAILABLE, msg: 'session/follow returned no opening snapshot frame' }
      }


      this.#authorized.add(subscription.sessionId)
      this.#rememberImages(subscription, baseline.records)
      subscription.watermark = Math.max(subscription.watermark, baseline.cursor)
      void this.#drain(subscription, iterator)
      return { ok: true, baseline }
    } catch (error) {
      return { ok: false, code: errorCodeOf(error, CODE_SNAPSHOT_UNAVAILABLE), msg: failureText(error) }
    }
  }


  async #drain(subscription: Subscription, iterator: AsyncIterator<unknown>): Promise<void> {


    const memory = {
      get includeWork() { return subscription.includeWork === true },
      subagentThread: this.declares(CAP_SUBAGENT_THREAD),
      spawnCalls: new SpawnCallIndex(),
    }
    try {
      for (;;) {
        const next = await iterator.next()
        if (next.done === true) return
        // Never emit from a retired/aborted subscription after parent-child switch or re-baseline.
        if (subscription.controller.signal.aborted || this.#subscriptions.get(subscription.sessionId) !== subscription) return
        subscription.advanced = true
        if (isSyncFollowFrame(next.value)) continue
        const eventSeq = followEventSeq(next.value)
        const watermarkBefore = subscription.watermark
        if (eventSeq !== undefined && eventSeq <= watermarkBefore) continue
        if (eventSeq !== undefined) subscription.watermark = eventSeq
        if (isRecord(next.value) && next.value.type === 'event') this.#rememberImages(subscription, [next.value])
        const delta = deltaOfFollowFrame(next.value, this.#toolCalls, this.#messages, memory)
        if (delta === undefined) continue
        this.#emitSessionDelta(subscription.sessionId, { sessionId: subscription.sessionId, ...delta }, eventSeq)




        if (delta.kind === 'turn-end' && shouldAnnounceTurnEnd({ kind: delta.kind, isSync: false, eventSeq, watermark: watermarkBefore })) this.#announceTurnEnd(subscription.sessionId, delta.reason, { turn: turnNumberOfEventFrame(next.value), eventSeq })



        else if (isTurnStartDelta(delta)) {
          this.#resetQueueResumeState(subscription.sessionId)
          this.#options.turnEndQuiet?.noteTurnStarted(subscription.sessionId)
        }
      }
    } catch (error) {
      if (!subscription.controller.signal.aborted) {
        this.#options.log(`session ${subscription.sessionId} follow stream ended: ${failureText(error)}`)
      }
    } finally {
      if (this.#subscriptions.get(subscription.sessionId) === subscription) {
        this.#resetQueueResumeState(subscription.sessionId)
      }
      this.#forget(subscription)
    }
  }









  #emitSessionDelta(sessionId: string, payload: unknown, eventSeq: number | undefined): void {
    const hold = this.#deltaHolds.get(sessionId)
    if (hold === undefined) {
      this.#emit(TOPIC_SESSION_DELTA, payload)
      return
    }
    hold.queue.push({ eventSeq, payload })
    if (hold.queue.length >= 4_096) this.#releaseDeltaHold(sessionId, undefined, true)
  }

  #releaseDeltaHold(sessionId: string, baselineSeq: number | undefined, forceFlush = false): void {
    const hold = this.#deltaHolds.get(sessionId)
    if (hold === undefined) return
    if (!forceFlush) hold.count -= 1
    if (hold.count > 0) return
    this.#deltaHolds.delete(sessionId)
    for (const item of hold.queue) {
      // Durable deltas already covered by the snapshot baseline are not re-sent as live increments.
      if (baselineSeq !== undefined && item.eventSeq !== undefined && item.eventSeq <= baselineSeq) continue
      this.#emit(TOPIC_SESSION_DELTA, item.payload)
    }
  }

  #announceTurnEnd(sessionId: string, reason: string, meta?: { turn?: number; eventSeq?: number }): void {
    const gate = this.#options.turnEndQuiet
    if (gate !== undefined) {
      gate.noteTurnEnd(sessionId, reason, meta)
      return
    }
    this.#options.push?.notify(pushEventOfTurnEnd(reason), sessionId, undefined, meta)
    this.#options.liveActivity?.noteTurnEnd(sessionId, reason)
  }















  async #openingForBaseline(sessionId: string, includeWork: boolean): Promise<Opening> {
    let subscription = this.#ensureSubscription(sessionId)
    if (subscription.advanced) {
      this.#forget(subscription)
      subscription.controller.abort()
      subscription = this.#ensureSubscription(sessionId)
    }
    subscription.includeWork = includeWork
    return this.#awaitOpening(subscription)
  }


  async #awaitOpening(subscription: Subscription): Promise<Opening> {
    let timer: NodeJS.Timeout | undefined
    const expiry = new Promise<undefined>(resolve => {
      timer = setTimeout(() => { resolve(undefined) }, SNAPSHOT_OPEN_TIMEOUT_MS)
      timer.unref?.()
    })
    try {
      const outcome = await Promise.race([subscription.opened, expiry])
      if (outcome !== undefined) return outcome


      subscription.controller.abort()
      this.#forget(subscription)
      return { ok: false, code: CODE_SNAPSHOT_UNAVAILABLE, msg: `no opening frame within ${SNAPSHOT_OPEN_TIMEOUT_MS} ms` }
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }
  }


  #forget(subscription: Subscription): void {
    if (this.#subscriptions.get(subscription.sessionId) === subscription) this.#subscriptions.delete(subscription.sessionId)
  }





  #fitTurns(turns: readonly SnapshotTurn[], cursor: number, id: number): { readonly turns: readonly SnapshotTurn[]; readonly lastSeq: number } | undefined {
    let kept = [...turns]
    for (;;) {
      const frame = responseFrame(id, { turns: kept, lastSeq: cursor })
      if (Buffer.byteLength(JSON.stringify(frame), 'utf8') <= MAX_FRAME_BYTES) return { turns: kept, lastSeq: cursor }
      if (kept.length <= 1) return undefined
      kept = kept.slice(1)
    }
  }

  #rememberReceipt(receipt: string): void {
    this.#receipts.add(receipt)
    while (this.#receipts.size > PROMPT_RECEIPT_LIMIT) {
      const oldest = this.#receipts.values().next()
      if (oldest.done === true) break
      this.#receipts.delete(oldest.value)
    }
  }

  #emit(topic: string, payload: unknown): boolean {
    if (this.#disposed) return false
    const frame: ServerFrame = { t: 'ev', seq: this.#sequence.take(), m: topic, p: payload }
    const text = encodeFrame(frame)
    if (Buffer.byteLength(text, 'utf8') > MAX_FRAME_BYTES) {
      this.#options.log(`dropped a ${topic} event past ${MAX_FRAME_BYTES} bytes`)
      return false
    }
    return this.#write(text, 'events')
  }

  #send(frame: ServerFrame, lane: PacketLane = 'events', orderedWrite = false): void {
    if (this.#disposed) return
    this.#write(encodeFrame(frame), lane, orderedWrite)
  }











  #write(text: string, lane: PacketLane, orderedWrite = false): boolean {
    if (this.#disposed) return false
    if (this.#framePackets && this.#helloPacketsReady && this.#schedulePackets) {
      this.#packetScheduler ??= new FramePacketScheduler({
        send: part => this.#writeNow(part),
        onDrop: reason => { if (!this.#disposed) this.#options.log('packet schedule dropped a frame: ' + reason) },
      })
      return this.#packetScheduler.push(text, lane, orderedWrite)
    }
    // Without negotiated frame.packet.v1, or before hello answer, keep exact synchronous original write path.
    if (!this.#framePackets || !this.#helloPacketsReady) return this.#writeNow(text)
    let parts: string[]
    try { parts = encodeFramePackets(text) }
    catch (error) {
      this.#options.log(`could not packetize a frame: ${failureText(error)}`)
      return false
    }
    let addedChars = 0
    for (const part of parts) addedChars += part.length
    if (this.#packetQueue.length + parts.length > FRAME_PACKET_MAX_QUEUED_ITEMS
      || this.#packetQueueChars + addedChars > FRAME_PACKET_MAX_QUEUED_CHARS) {
      this.#options.log('packet frame queue budget exceeded')
      return false
    }
    if (!this.#packetPumpScheduled && this.#packetQueue.length === 0 && parts.length === 1) {
      return this.#writeNow(parts[0]!)
    }
    for (let index = 0; index < parts.length; index += 1) this.#packetQueue.push({ text: parts[index]!, orderedWrite: orderedWrite && index === parts.length - 1 })
    this.#packetQueueChars += addedChars
    if (orderedWrite) this.#packetQueueWriteItems += 1
    this.#pumpPackets()
    return true
  }

  #clearPacketQueue(): void {
    this.#packetQueue.length = 0
    this.#packetQueueChars = 0
    this.#packetQueueWriteItems = 0
  }

  #writeNow(text: string): boolean {
    try {
      this.#transport.send(text)
    } catch {
      this.#options.log('could not write a frame')
      return false
    }
    this.#lastSendAt = this.#options.now()
    return true
  }

  #pumpPackets(): void {
    if (this.#packetPumpScheduled || this.#packetQueue.length === 0) return
    this.#packetPumpScheduled = true
    setImmediate(() => {
      this.#packetPumpScheduled = false
      if (this.#disposed) { this.#clearPacketQueue(); return }
      const item = this.#packetQueue.shift()
      if (item !== undefined) {
        this.#packetQueueChars -= item.text.length
        if (item.orderedWrite) this.#packetQueueWriteItems -= 1
        this.#writeNow(item.text)
      }
      if (this.#packetQueue.length > 0) this.#pumpPackets()
    })
  }
}
