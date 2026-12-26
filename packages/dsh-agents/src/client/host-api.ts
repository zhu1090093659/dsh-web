import { t } from './locales.ts'
import type { AgentsKey } from './locales.ts'
import { DSH_AGENTS_API_PREFIX } from '../protocol.ts'
import type { UnifiedAsk } from '../core/ask.ts'
import type {
  AgentsErrorCode,
  AgentsStateView,
  DescribeRequestBody,
  HarnessDiscoverResponseBody,
  HarnessDiscoveryResult,
  DescribeResponseBody,
  HarnessProfile,
  HarnessProfileDraft,
  HarnessProbeResponseBody,
  HarnessLiveQuery,
  HarnessLiveSessionView,
  HarnessOptionSet,
  HarnessRunResponseBody,
  NativeLaunchRequestBody,
  NativeLaunchTarget,
  NativeLaunchResponseBody,
  NativeMirrorStatusView,
  MemberDraft,
  RunRecord,
  SquadDesignRequestBody,
  SquadDesignResponseBody,
  SquadRunRequestBody,
  TeamDefinition,
  TeamDraft,
} from '../protocol.ts'

/** Routes are document-relative because the page is served with <base href="./">. */
const CLIENT_API_PREFIX = DSH_AGENTS_API_PREFIX.slice(1)

const REQUEST_TIMEOUT_MS = 15_000
/** The first state read may build the Host model catalog before its snapshot is warm. */
const STATE_TIMEOUT_MS = 30_000
/** Stay above the Host model timeout so the Host reports its own failure. */
const DESCRIBE_TIMEOUT_MS = 95_000
/** A probe starts a CLI process, which can be slower than a plain read. */
const PROBE_TIMEOUT_MS = 30_000
const HARNESS_SESSION_TIMEOUT_MS = 45_000

const JSON_HEADERS = { accept: 'application/json' } as const

const LIVE_QUERY_FIELDS = ['id', 'callId', 'parentSessionId', 'runId', 'profileId'] as const

/** Encode only the fields the caller named; the Host refuses unknown parameters. */
function liveQueryPath(query: HarnessLiveQuery): string {
  const params = new URLSearchParams()
  for (const field of LIVE_QUERY_FIELDS) {
    const value = query[field]
    if (value !== undefined) params.set(field, value)
  }
  const search = params.toString()
  return search === '' ? 'harness/live' : 'harness/live?' + search
}

export class AgentsApiError extends Error {
  constructor(readonly failure: AgentsFailure, message: string, readonly status?: number) {
    super(message)
    this.name = 'AgentsApiError'
  }
}

const FAILURE_KEYS = {
  'not-mounted': 'error.notMounted',
  'unauthorized': 'error.unauthorized',
  'forbidden': 'error.forbidden',
  'rejected': 'error.rejected',
  'unknown-preset': 'error.unknownPreset',
  'no-workspace': 'error.noWorkspace',
  'describe-unavailable': 'error.describeUnavailable',
  'describe-failed': 'error.describeFailed',
  'squad-missing': 'error.squadMissing',
  'lead-create-failed': 'error.leadCreateFailed',
  'lead-prepare-failed': 'error.leadPrepareFailed',
  'ledger-unavailable': 'error.ledgerUnavailable',
  'timeout': 'error.timeout',
  'unreachable': 'error.unreachable',
  'unexpected': 'error.unexpected',
} satisfies Record<string, AgentsKey>
export type AgentsFailure = keyof typeof FAILURE_KEYS

function failureMessage(failure: AgentsFailure, params: Record<string, string> = {}): string {
  return t(FAILURE_KEYS[failure], params)
}

const HOST_FAILURE_CODES: Partial<Record<AgentsErrorCode, AgentsFailure>> = {
  'preset-registry-unavailable': 'unknown-preset',
  'preset-unknown': 'unknown-preset',
  'preset-unavailable': 'unknown-preset',
  'workspace-unknown': 'no-workspace',
  'workspace-unavailable': 'no-workspace',
  'describe-unavailable': 'describe-unavailable',
  'describe-failed': 'describe-failed',
  'forbidden': 'forbidden',
  'team-not-found': 'squad-missing',
  'session-create-failed': 'lead-create-failed',
  'session-rename-failed': 'lead-prepare-failed',
  'session-prompt-failed': 'lead-prepare-failed',
  'ledger-corrupt': 'ledger-unavailable',
  'ledger-owned': 'ledger-unavailable',
  'ledger-write-failed': 'ledger-unavailable',
}

function hostErrorCode(body: unknown): string | undefined {
  if (typeof body !== 'object' || body === null) return undefined
  const code = (body as { code?: unknown }).code
  return typeof code === 'string' && code !== '' ? code : undefined
}

function hostErrorText(body: unknown): string | undefined {
  if (typeof body !== 'object' || body === null) return undefined
  const text = (body as { error?: unknown }).error
  return typeof text === 'string' && text !== '' ? text : undefined
}

/** Never parse a non-JSON body; an unmounted route answers plain text. */
async function readJson<T>(response: Response): Promise<T> {
  const text = await response.text()
  let parsed: unknown
  let readable = false
  if (text.trim() !== '') {
    try {
      parsed = JSON.parse(text)
      readable = true
    } catch {
      readable = false
    }
  }
  const code = readable ? hostErrorCode(parsed) : undefined
  const detail = readable ? hostErrorText(parsed) ?? code : undefined
  if (response.ok) {
    if (!readable) throw new AgentsApiError('unexpected', failureMessage('unexpected', { status: String(response.status) }), response.status)
    if (code !== undefined) throw new AgentsApiError('rejected', failureMessage('rejected', { detail: detail ?? code }), response.status)
    return parsed as T
  }
  if (code !== undefined) {
    const known = (HOST_FAILURE_CODES as Record<string, AgentsFailure | undefined>)[code]
    if (known !== undefined) throw new AgentsApiError(known, failureMessage(known), response.status)
    throw new AgentsApiError('rejected', failureMessage('rejected', { detail: detail ?? code }), response.status)
  }
  // Only a bare 404 means the plugin routes are absent; 401/403 belong to the shell fence.
  if (response.status === 404) throw new AgentsApiError('not-mounted', failureMessage('not-mounted'), 404)
  if (response.status === 401) throw new AgentsApiError('unauthorized', failureMessage('unauthorized'), 401)
  if (response.status === 403) throw new AgentsApiError('forbidden', failureMessage('forbidden'), 403)
  throw new AgentsApiError('unexpected', failureMessage('unexpected', { status: String(response.status) }), response.status)
}

function postInit(body: unknown): RequestInit {
  return {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify(body),
  }
}

async function sendWithTimeout(fetchImpl: typeof fetch, path: string, init: RequestInit, signal?: AbortSignal, timeoutMs: number = REQUEST_TIMEOUT_MS): Promise<Response> {
  const controller = new AbortController()
  const timer = globalThis.setTimeout(() => { controller.abort() }, timeoutMs)
  const forward = (): void => { controller.abort() }
  if (signal !== undefined) {
    if (signal.aborted) controller.abort()
    else signal.addEventListener('abort', forward)
  }
  try {
    return await fetchImpl(CLIENT_API_PREFIX + '/' + path, {
      ...init,
      signal: controller.signal,
      cache: 'no-store',
      credentials: 'same-origin',
    })
  } catch (error) {
    // A caller abort is not a Host failure.
    if (signal !== undefined && signal.aborted) throw error
    if (controller.signal.aborted) throw new AgentsApiError('timeout', failureMessage('timeout', { seconds: String(Math.round(timeoutMs / 1_000)) }))
    throw new AgentsApiError('unreachable', failureMessage('unreachable'))
  } finally {
    globalThis.clearTimeout(timer)
    if (signal !== undefined) signal.removeEventListener('abort', forward)
  }
}

export interface AgentsAskAnswerPayload {
  readonly askId: string
  readonly version: number
  readonly answers: readonly { readonly id?: string; readonly selected?: readonly string[]; readonly custom?: string }[]
}

export interface AgentsTransport {
  state(signal?: AbortSignal): Promise<AgentsStateView>
  listAsks(signal?: AbortSignal): Promise<readonly UnifiedAsk[]>
  answerAsk(request: AgentsAskAnswerPayload): Promise<{ readonly askId: string; readonly version: number }>
  createTeam(team: TeamDraft): Promise<TeamDefinition>
  deleteTeam(teamId: string): Promise<void>
  saveMember(teamId: string, member: MemberDraft): Promise<TeamDefinition>
  deleteMember(teamId: string, memberId: string): Promise<TeamDefinition>
  run(teamId: string, memberId: string, firstMessage?: string, parentSessionId?: string): Promise<RunRecord>
  runSquad(request: SquadRunRequestBody): Promise<RunRecord>
  openSquadDesigner(request: SquadDesignRequestBody): Promise<SquadDesignResponseBody>
  describe(request: DescribeRequestBody, signal?: AbortSignal): Promise<string>
  saveHarness(harness: HarnessProfileDraft): Promise<HarnessProfile>
  deleteHarness(harnessId: string): Promise<void>
  discoverHarnesses(signal?: AbortSignal): Promise<HarnessDiscoveryResult[]>
  probeHarness(harnessId: string): Promise<string>
  harnessRun(harnessId: string, firstMessage: string, parentSessionId?: string): Promise<HarnessRunResponseBody>
  harnessLive(query: HarnessLiveQuery, signal?: AbortSignal): Promise<{ sessions: HarnessLiveSessionView[] }>
  harnessMessage(id: string, text: string): Promise<{ session: HarnessLiveSessionView }>
  harnessCancel(id: string): Promise<{ session: HarnessLiveSessionView }>
  harnessPermission(id: string, requestId: string, optionId: string): Promise<{ session: HarnessLiveSessionView }>
  harnessClose(id: string): Promise<{ ok: true }>
  nativeLaunch(request: NativeLaunchRequestBody): Promise<NativeLaunchResponseBody>
  nativeMirrorIds(signal?: AbortSignal): Promise<{ sessionIds: string[] }>
  nativeMirrorPrompt(request: { localSessionId: string; text: string; requestId?: string; mode?: 'queue' | 'steer' }): Promise<{ accepted: true }>
  nativeMirrorCancel(request: { localSessionId: string }): Promise<{ accepted: true; droppedRequestIds?: string[] }>
  nativeMirrorPermission(request: { localSessionId: string; requestId: string; optionId: string }): Promise<{ ok: true }>
  nativeMirrorStatus(request: { localSessionId: string; refresh?: boolean }): Promise<NativeMirrorStatusView>
  nativeMirrorConfigure(request: { localSessionId: string; model?: string; reasoningEffort?: string; sessionMode?: string }): Promise<{ status: NativeMirrorStatusView }>
  nativeMirrorSwitch(request: { localSessionId: string; target: NativeLaunchTarget; model?: string; reasoningEffort?: string }): Promise<NativeLaunchResponseBody>
  harnessOptions(request: { harness: HarnessProfileDraft; model?: string; refresh?: boolean }, signal?: AbortSignal): Promise<HarnessOptionSet>
  harnessConfigure(request: { id: string; model?: string; reasoningEffort?: string; sessionMode?: string }): Promise<{ session: HarnessLiveSessionView }>
}

export function createAgentsTransport(fetchImpl: typeof fetch = fetch): AgentsTransport {
  const send = (path: string, init: RequestInit, signal?: AbortSignal, timeoutMs?: number): Promise<Response> => sendWithTimeout(fetchImpl, path, init, signal, timeoutMs)
  const getJson = async <T>(path: string, signal?: AbortSignal, timeoutMs?: number): Promise<T> =>
    readJson<T>(await send(path, { method: 'GET', headers: JSON_HEADERS }, signal, timeoutMs))
  const postJson = async <T>(path: string, body: unknown, signal?: AbortSignal, timeoutMs?: number): Promise<T> =>
    readJson<T>(await send(path, postInit(body), signal, timeoutMs))
  return {
    state: (signal) => getJson('state', signal, STATE_TIMEOUT_MS),
    listAsks: (signal) => getJson<{ ok: true; asks?: readonly UnifiedAsk[] }>('asks', signal).then(body => body.asks ?? []),
    answerAsk: (request) => postJson<{ ok: true; askId: string; version: number }>('asks/answer', request).then(body => ({ askId: body.askId, version: body.version })),
    createTeam: (team) => postJson<{ team: TeamDefinition }>('team', { team }).then(body => body.team),
    deleteTeam: (teamId) => postJson('team/delete', { teamId }).then(() => undefined),
    saveMember: (teamId, member) => postJson<{ team: TeamDefinition }>('member', { teamId, member }).then(body => body.team),
    deleteMember: (teamId, memberId) => postJson<{ team: TeamDefinition }>('member/delete', { teamId, memberId }).then(body => body.team),
    async run(teamId: string, memberId: string, firstMessage?: string, parentSessionId?: string): Promise<RunRecord> {
      const payload = {
        teamId,
        memberId,
        ...(firstMessage === undefined ? {} : { firstMessage }),
        ...(parentSessionId === undefined ? {} : { parentSessionId }),
      }
      return (await postJson<{ run: RunRecord }>('run', payload, undefined, HARNESS_SESSION_TIMEOUT_MS)).run
    },
    runSquad: (request) => postJson<{ run: RunRecord }>('squad/run', request, undefined, HARNESS_SESSION_TIMEOUT_MS).then(body => body.run),
    openSquadDesigner: (request) => postJson('squad/design', request),
    describe: (request, signal) => postJson<DescribeResponseBody>('describe', request, signal, DESCRIBE_TIMEOUT_MS).then(body => body.description),
    saveHarness: (harness) => postJson<{ harness: HarnessProfile }>('harness', { harness }).then(body => body.harness),
    deleteHarness: (harnessId) => postJson('harness/delete', { harnessId, confirm: true }).then(() => undefined),
    discoverHarnesses: (signal) => getJson<HarnessDiscoverResponseBody>('harness/discover', signal, PROBE_TIMEOUT_MS).then(body => body.candidates),
    probeHarness: (harnessId) => postJson<HarnessProbeResponseBody>('harness/probe', { harnessId }, undefined, PROBE_TIMEOUT_MS).then(body => body.version),
    harnessRun: (harnessId, firstMessage, parentSessionId) =>
      postJson('harness/run', { harnessId, firstMessage, ...(parentSessionId === undefined ? {} : { parentSessionId }) }, undefined, HARNESS_SESSION_TIMEOUT_MS),
    harnessLive: async (query, signal) => getJson(liveQueryPath(query), signal),
    harnessMessage: (id, text) => postJson('harness/message', { id, text }),
    harnessCancel: (id) => postJson('harness/cancel', { id }),
    harnessPermission: (id, requestId, optionId) => postJson('harness/permission', { id, requestId, optionId }),
    harnessClose: (id) => postJson('harness/close', { id }, undefined, HARNESS_SESSION_TIMEOUT_MS),
    nativeLaunch: (request) => postJson('native/launch', request, undefined, HARNESS_SESSION_TIMEOUT_MS),
    nativeMirrorIds: (signal) => getJson('native-mirror/ids', signal),
    nativeMirrorPrompt: (request) => postJson('native-mirror/prompt', request, undefined, HARNESS_SESSION_TIMEOUT_MS),
    nativeMirrorCancel: (request) => postJson('native-mirror/cancel', request),
    nativeMirrorPermission: (request) => postJson('native-mirror/permission', request),
    nativeMirrorConfigure: (request) => postJson('native-mirror/configure', request, undefined, HARNESS_SESSION_TIMEOUT_MS),
    nativeMirrorSwitch: (request) => postJson('native-mirror/switch', request, undefined, HARNESS_SESSION_TIMEOUT_MS),
    harnessOptions: (request, signal) =>
      postJson<{ options: HarnessOptionSet }>('harness/options', request, signal, HARNESS_SESSION_TIMEOUT_MS).then(body => body.options),
    harnessConfigure: (request) => postJson('harness/configure', request, undefined, HARNESS_SESSION_TIMEOUT_MS),
    nativeMirrorStatus: (request) => postJson('native-mirror/status', request, undefined, HARNESS_SESSION_TIMEOUT_MS),
  }
}

/** Unknown thrown values are client defects and must not leak raw text. */
export function failureOf(error: unknown): { failure: AgentsFailure; message: string } {
  if (error instanceof AgentsApiError) return { failure: error.failure, message: error.message }
  return { failure: 'unexpected', message: t('error.unknown') }
}
