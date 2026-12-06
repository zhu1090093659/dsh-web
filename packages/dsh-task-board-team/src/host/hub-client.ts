/** Resolve hub settings and credentials per call so edits and token rotation apply without remounting. */
import {
  HUB_API_PREFIX,
  HUB_PROTOCOL_HEADER,
  HUB_PROTOCOL_VERSION,
  type HubActivity,
  type HubAgentDefinition,
  type HubAgentRecord,
  type HubClaim,
  type HubComment,
  type HubIssue,
  type HubQuestion,
} from '../core/hub-protocol.ts'
import type { QuestionReportBody } from '../core/question-report.ts'
import type { SettleRequestBody } from '../core/settlement.ts'

export interface HubResponse {
  ok: boolean
  status: number
  text(): Promise<string>
}

export type HubFetch = (
  url: string,
  init: { method: string; headers: Record<string, string>; body?: string },
) => Promise<HubResponse>

export class HubError extends Error {
  readonly code: string
  readonly status: number

  constructor(code: string, message: string, status: number) {
    super(message)
    this.name = 'HubError'
    this.code = code
    this.status = status
  }
}

function readErrorCode(body: unknown, status: number): { code: string; message: string } {
  if (typeof body === 'object' && body !== null) {
    const error = (body as { error?: unknown }).error
    if (typeof error === 'object' && error !== null) {
      const envelope = error as { code?: unknown; message?: unknown }
      return {
        code: typeof envelope.code === 'string' ? envelope.code : 'HTTP_' + String(status),
        message: typeof envelope.message === 'string' ? envelope.message : 'the hub refused the request',
      }
    }
  }
  return { code: 'HTTP_' + String(status), message: 'the hub refused the request' }
}

export interface HubClientOptions {
  hubUrl: () => string
  teamId: () => string
  token: () => Promise<string | undefined>
  fetch?: HubFetch
}

export class HubClient {
  readonly #options: HubClientOptions

  constructor(options: HubClientOptions) {
    this.#options = options
  }

  async configured(): Promise<boolean> {
    return this.#base().ok
  }

  /** Registration bodies are snake_case; camelCase members are invisible to the hub. */
  async register(body: {
    hostname: string
    client_version: string
    agents: readonly HubAgentDefinition[]
  }): Promise<{ host_id: string; status: string; agents?: readonly HubAgentRecord[] }> {
    return await this.#call('POST', '/hosts/register', body) as {
      host_id: string
      status: string
      agents?: readonly HubAgentRecord[]
    }
  }

  async heartbeat(hostId: string): Promise<{ server_time?: number }> {
    return await this.#call('POST', `/hosts/${encodeURIComponent(hostId)}/heartbeat`) as { server_time?: number }
  }

  async listClaimableIssues(hostId: string): Promise<readonly HubIssue[]> {
    const query = '?assignee_host_id=' + encodeURIComponent(hostId) + '&status=' + encodeURIComponent('assigned,waiting_host')
    const body = await this.#call('GET', '/issues' + query) as { issues?: unknown }
    return Array.isArray(body.issues) ? body.issues as HubIssue[] : []
  }

  async claim(issueId: string, credentials: { execution_attempt_id?: string; lease_token?: string } = {}): Promise<HubClaim> {
    return await this.#call('POST', `/issues/${encodeURIComponent(issueId)}/claim`, credentials) as unknown as HubClaim
  }

  async renewLease(issueId: string, leaseToken: string): Promise<{ lease_expires_at: number }> {
    return await this.#call('POST', `/issues/${encodeURIComponent(issueId)}/renew-lease`, { lease_token: leaseToken }) as { lease_expires_at: number }
  }

  async settle(issueId: string, body: SettleRequestBody): Promise<{ ok: boolean; status: string }> {
    return await this.#call('POST', `/issues/${encodeURIComponent(issueId)}/settle`, body) as { ok: boolean; status: string }
  }

  async createQuestion(issueId: string, body: QuestionReportBody): Promise<HubQuestion> {
    const response = await this.#call('POST', `/issues/${encodeURIComponent(issueId)}/questions`, body) as { question?: HubQuestion }
    if (response.question === undefined) throw new HubError('INVALID_RESPONSE', 'the hub returned no question', 200)
    return response.question
  }

  async withdrawQuestion(questionId: string): Promise<void> {
    await this.#call('POST', '/questions/' + encodeURIComponent(questionId) + '/withdraw')
  }

  async createComment(issueId: string, body: { content: string; author_type: 'agent'; author_agent_id: string }): Promise<HubComment> {
    const response = await this.#call('POST', `/issues/${encodeURIComponent(issueId)}/comments`, body) as { comment?: HubComment }
    if (response.comment === undefined) throw new HubError('INVALID_RESPONSE', 'the hub returned no comment', 200)
    return response.comment
  }

  async comments(issueId: string): Promise<readonly HubComment[]> {
    const body = await this.#call('GET', `/issues/${encodeURIComponent(issueId)}/comments`) as { comments?: unknown }
    return Array.isArray(body.comments) ? body.comments as HubComment[] : []
  }

  #base(): { ok: true; url: string } | { ok: false } {
    const raw = this.#options.hubUrl().trim()
    const team = this.#options.teamId().trim()
    if (raw === '' || team === '') return { ok: false }
    return { ok: true, url: raw.replace(/\/+$/, '') + HUB_API_PREFIX + '/teams/' + encodeURIComponent(team) }
  }

  async #call(method: string, path: string, body?: unknown): Promise<Record<string, unknown>> {
    const base = this.#base()
    if (!base.ok) throw new HubError('NOT_CONFIGURED', 'the team hub URL and team id are not configured', 0)
    const token = await this.#options.token()
    if (token === undefined || token === '') throw new HubError('UNAUTHORIZED', 'no Host Token is configured', 401)
    const headers: Record<string, string> = {
      authorization: 'Bearer ' + token,
      [HUB_PROTOCOL_HEADER]: HUB_PROTOCOL_VERSION,
      accept: 'application/json',
      // Every Host call sends JSON, including bodyless requests, as the frozen samples require.
      'content-type': 'application/json',
    }
    const response = await this.#fetch()(
      base.url + path,
      { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) },
    )
    const text = await response.text()
    let parsed: unknown
    try {
      parsed = text === '' ? {} : JSON.parse(text)
    } catch {
      parsed = undefined
    }
    if (!response.ok) {
      const { code, message } = readErrorCode(parsed, response.status)
      throw new HubError(code, message, response.status)
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw new HubError('INVALID_RESPONSE', 'the hub returned a body this client cannot read', response.status)
    }
    return parsed as Record<string, unknown>
  }

  #fetch(): HubFetch {
    const injected = this.#options.fetch
    if (injected !== undefined) return injected
    return async (url, init) => {
      const response = await fetch(url, init)
      return {
        ok: response.ok,
        status: response.status,
        text: async () => await response.text(),
      }
    }
  }
}

export interface ActivityEntry {
  id: string
  type: string
  text: string
  createdAt: number
}

/** Render the parsed activity payload; payload_json exists only in D1 storage. */
export function projectActivity(activity: HubActivity): ActivityEntry {
  return {
    id: activity.id,
    type: activity.activity_type,
    text: Object.keys(activity.payload).length === 0 ? activity.activity_type : JSON.stringify(activity.payload),
    createdAt: activity.created_at,
  }
}