import { t } from './locales.ts'
import type { AgentsKey } from './locales.ts'
import { DSH_AGENTS_API_PREFIX } from '../protocol.ts'
import type {
  AgentsErrorCode,
  AgentsStateView,
  DescribeRequestBody,
  DescribeResponseBody,
  HarnessProfile,
  HarnessProfileDraft,
  HarnessProbeResponseBody,
  MemberDraft,
  RunRecord,
  SquadRunRequestBody,
  TeamDefinition,
  TeamDraft,
} from '../protocol.ts'

/** Routes are document-relative because the page is served with <base href="./">. */
const CLIENT_API_PREFIX = DSH_AGENTS_API_PREFIX.slice(1)

const REQUEST_TIMEOUT_MS = 15_000
/** Stay above the Host model timeout so the Host reports its own failure. */
const DESCRIBE_TIMEOUT_MS = 95_000
/** A probe starts a CLI process, which can be slower than a plain read. */
const PROBE_TIMEOUT_MS = 30_000

const JSON_HEADERS = { accept: 'application/json' } as const

export type AgentsFailure =
  | 'not-mounted'
  | 'unauthorized'
  | 'forbidden'
  | 'rejected'
  | 'unknown-preset'
  | 'no-workspace'
  | 'describe-unavailable'
  | 'describe-failed'
  | 'squad-missing'
  | 'lead-create-failed'
  | 'lead-prepare-failed'
  | 'ledger-unavailable'
  | 'timeout'
  | 'unreachable'
  | 'unexpected'

export class AgentsApiError extends Error {
  constructor(readonly failure: AgentsFailure, message: string, readonly status?: number) {
    super(message)
    this.name = 'AgentsApiError'
  }
}

const FAILURE_KEYS: Record<AgentsFailure, AgentsKey> = {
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
}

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

export interface AgentsTransport {
  state(signal?: AbortSignal): Promise<AgentsStateView>
  createTeam(team: TeamDraft): Promise<TeamDefinition>
  deleteTeam(teamId: string): Promise<void>
  saveMember(teamId: string, member: MemberDraft): Promise<TeamDefinition>
  deleteMember(teamId: string, memberId: string): Promise<TeamDefinition>
  run(teamId: string, memberId: string, firstMessage?: string): Promise<RunRecord>
  runSquad(request: SquadRunRequestBody): Promise<RunRecord>
  describe(request: DescribeRequestBody, signal?: AbortSignal): Promise<string>
  saveHarness(harness: HarnessProfileDraft): Promise<HarnessProfile>
  deleteHarness(harnessId: string): Promise<void>
  probeHarness(harnessId: string): Promise<string>
}

export function createAgentsTransport(fetchImpl: typeof fetch = fetch): AgentsTransport {
  const send = (path: string, init: RequestInit, signal?: AbortSignal, timeoutMs?: number): Promise<Response> => sendWithTimeout(fetchImpl, path, init, signal, timeoutMs)
  return {
    async state(signal?: AbortSignal): Promise<AgentsStateView> {
      return readJson<AgentsStateView>(await send('state', { method: 'GET', headers: JSON_HEADERS }, signal))
    },
    async createTeam(team: TeamDraft): Promise<TeamDefinition> {
      const body = await readJson<{ team: TeamDefinition }>(await send('team', postInit({ team })))
      return body.team
    },
    async deleteTeam(teamId: string): Promise<void> {
      await readJson<{ ok: true }>(await send('team/delete', postInit({ teamId })))
    },
    async saveMember(teamId: string, member: MemberDraft): Promise<TeamDefinition> {
      const body = await readJson<{ team: TeamDefinition }>(await send('member', postInit({ teamId, member })))
      return body.team
    },
    async deleteMember(teamId: string, memberId: string): Promise<TeamDefinition> {
      const body = await readJson<{ team: TeamDefinition }>(await send('member/delete', postInit({ teamId, memberId })))
      return body.team
    },
    async run(teamId: string, memberId: string, firstMessage?: string): Promise<RunRecord> {
      const body = await readJson<{ run: RunRecord }>(await send('run', postInit(firstMessage === undefined ? { teamId, memberId } : { teamId, memberId, firstMessage })))
      return body.run
    },
    async runSquad(request: SquadRunRequestBody): Promise<RunRecord> {
      const body = await readJson<{ run: RunRecord }>(await send('squad/run', postInit(request)))
      return body.run
    },
    async describe(request: DescribeRequestBody, signal?: AbortSignal): Promise<string> {
      const body = await readJson<DescribeResponseBody>(await send('describe', postInit(request), signal, DESCRIBE_TIMEOUT_MS))
      return body.description
    },
    async saveHarness(harness: HarnessProfileDraft): Promise<HarnessProfile> {
      const body = await readJson<{ harness: HarnessProfile }>(await send('harness', postInit({ harness })))
      return body.harness
    },
    async deleteHarness(harnessId: string): Promise<void> {
      await readJson<{ ok: true }>(await send('harness/delete', postInit({ harnessId, confirm: true })))
    },
    async probeHarness(harnessId: string): Promise<string> {
      const body = await readJson<HarnessProbeResponseBody>(await send('harness/probe', postInit({ harnessId }), undefined, PROBE_TIMEOUT_MS))
      return body.version
    },
  }
}

/** Unknown thrown values are client defects and must not leak raw text. */
export function failureOf(error: unknown): { failure: AgentsFailure; message: string } {
  if (error instanceof AgentsApiError) return { failure: error.failure, message: error.message }
  return { failure: 'unexpected', message: t('error.unknown') }
}
