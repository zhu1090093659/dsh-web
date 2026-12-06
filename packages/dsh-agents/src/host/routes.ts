/**
 * Serves only the frozen routes behind a loopback and same-origin browser fence;
 * refusals never expose stacks or ledger content.
 */
import type { IncomingMessage, OutgoingHttpHeaders, ServerResponse } from 'node:http'
import type { WebRoute } from '@deepseek-ai/dsh-host-webserver'
import { AgentsError, isAgentsError, statusForCode } from '../core/errors.ts'
import { connectionAdmits, type HostConnectionReader } from './connection-trust.ts'
import {
  DSH_AGENTS_API_PREFIX,
  gateMemberRequestBody,
  gateTeamRequestBody,
  parseDescribeRequestBody,
  parseMemberDeleteRequestBody,
  parseRunRequestBody,
  parseSquadRunRequestBody,
  parseTeamDeleteRequestBody,
  type AgentsErrorBody,
} from '../protocol.ts'
import type { AgentsHostService } from './service.ts'

export const AGENTS_BODY_LIMIT = 64 * 1024

const JSON_HEADERS: OutgoingHttpHeaders = {
  'content-type': 'application/json; charset=utf-8',
  'referrer-policy': 'no-referrer',
  'cache-control': 'no-store',
}

/** Signed browser-auth cookie prefix; only a local application can hold it. */
const BROWSER_AUTH_COOKIE_PREFIX = 'dsh-auth-'

function writeJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, JSON_HEADERS)
  res.end(JSON.stringify(body))
}

function refuse(res: ServerResponse, status: number, code: AgentsErrorBody['code'], message: string): void {
  writeJson(res, status, { ok: false, code, error: message } satisfies AgentsErrorBody)
}

export function isLoopbackAddress(address: string | undefined): boolean {
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1'
}

function carriesBrowserAuthCookie(header: string | undefined): boolean {
  if (header === undefined) return false
  return header.split(';').some(segment => segment.trim().startsWith(BROWSER_AUTH_COOKIE_PREFIX))
}

/** The browser signal is a tripwire; the loopback socket check is authoritative. */
export function hasBrowserSameOriginMarker(req: IncomingMessage): boolean {
  if (req.headers['sec-fetch-site'] === 'same-origin') return true
  const origin = req.headers.origin
  const host = req.headers.host
  if (typeof origin === 'string' && typeof host === 'string') {
    try {
      return new URL(origin).host === host
    } catch {
      return false
    }
  }
  return carriesBrowserAuthCookie(req.headers.cookie)
}

export function isTrustedAgentsRequest(req: IncomingMessage): boolean {
  if (req.headers['sec-fetch-site'] === 'cross-site') return false
  if (!hasBrowserSameOriginMarker(req)) return false
  return isLoopbackAddress(req.socket.remoteAddress)
}

export type AgentsTrust = (req: IncomingMessage) => boolean

export function createAgentsTrust(connection: HostConnectionReader): AgentsTrust {
  return req => isTrustedAgentsRequest(req) || connectionAdmits(connection(), req)
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    const buffer = chunk as Buffer
    size += buffer.length
    if (size > AGENTS_BODY_LIMIT) throw new AgentsError('body-too-large', 'the request body exceeds ' + AGENTS_BODY_LIMIT + ' bytes')
    chunks.push(buffer)
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw new AgentsError('invalid-request', 'the request body is not valid JSON')
  }
}

export function replyFailure(res: ServerResponse, error: unknown): void {
  if (isAgentsError(error)) return refuse(res, statusForCode(error.code), error.code, error.message)
  refuse(res, 500, 'internal-error', 'the dsh-agents host failed to serve this request')
}

/** Register exactly the frozen contract paths, in contract order. */
export function makeAgentsRoutes(service: AgentsHostService, isTrusted: AgentsTrust = isTrustedAgentsRequest): WebRoute[] {
  const guard = (req: IncomingMessage, res: ServerResponse): boolean => {
    if (req.headers['sec-fetch-site'] !== 'cross-site' && isTrusted(req)) return true
    refuse(res, 403, 'forbidden', 'this route is served to this machine\'s own browser only')
    return false
  }
  const post = async (req: IncomingMessage, res: ServerResponse): Promise<unknown> => {
    if (!(req.headers['content-type'] ?? '').toLowerCase().startsWith('application/json')) {
      refuse(res, 415, 'json-required', 'this route accepts application/json only')
      return undefined
    }
    return await readJson(req)
  }

  return ([
    {
      kind: 'exact',
      path: DSH_AGENTS_API_PREFIX + '/state',
      handler: async (req, res): Promise<void> => {
        if (req.method !== 'GET') return refuse(res, 405, 'method-not-allowed', 'this route serves GET only')
        if (!guard(req, res)) return
        try {
          writeJson(res, 200, await service.stateView())
        } catch (error) {
          replyFailure(res, error)
        }
      },
    },
    {
      kind: 'exact',
      path: DSH_AGENTS_API_PREFIX + '/team',
      handler: async (req, res): Promise<void> => {
        if (req.method !== 'POST') return refuse(res, 405, 'method-not-allowed', 'this route serves POST only')
        if (!guard(req, res)) return
        try {
          const gated = gateTeamRequestBody(await post(req, res))
          if ('reason' in gated) return refuse(res, 400, 'invalid-request', gated.reason)
          writeJson(res, 200, { team: service.saveTeam(gated.value.team) })
        } catch (error) {
          replyFailure(res, error)
        }
      },
    },
    {
      kind: 'exact',
      path: DSH_AGENTS_API_PREFIX + '/team/delete',
      handler: async (req, res): Promise<void> => {
        if (req.method !== 'POST') return refuse(res, 405, 'method-not-allowed', 'this route serves POST only')
        if (!guard(req, res)) return
        try {
          const body = parseTeamDeleteRequestBody(await post(req, res))
          if (body === undefined) return refuse(res, 400, 'invalid-request', 'the request does not name one team')
          service.deleteTeam(body.teamId)
          writeJson(res, 200, { ok: true })
        } catch (error) {
          replyFailure(res, error)
        }
      },
    },
    {
      kind: 'exact',
      path: DSH_AGENTS_API_PREFIX + '/member',
      handler: async (req, res): Promise<void> => {
        if (req.method !== 'POST') return refuse(res, 405, 'method-not-allowed', 'this route serves POST only')
        if (!guard(req, res)) return
        try {
          const gated = gateMemberRequestBody(await post(req, res))
          if ('reason' in gated) return refuse(res, 400, 'invalid-request', gated.reason)
          writeJson(res, 200, { team: service.saveMember(gated.value.teamId, gated.value.member) })
        } catch (error) {
          replyFailure(res, error)
        }
      },
    },
    {
      kind: 'exact',
      path: DSH_AGENTS_API_PREFIX + '/member/delete',
      handler: async (req, res): Promise<void> => {
        if (req.method !== 'POST') return refuse(res, 405, 'method-not-allowed', 'this route serves POST only')
        if (!guard(req, res)) return
        try {
          const body = parseMemberDeleteRequestBody(await post(req, res))
          if (body === undefined) return refuse(res, 400, 'invalid-request', 'the request does not name one member of one team')
          writeJson(res, 200, { team: service.deleteMember(body.teamId, body.memberId) })
        } catch (error) {
          replyFailure(res, error)
        }
      },
    },
    {
      kind: 'exact',
      path: DSH_AGENTS_API_PREFIX + '/run',
      handler: async (req, res): Promise<void> => {
        if (req.method !== 'POST') return refuse(res, 405, 'method-not-allowed', 'this route serves POST only')
        if (!guard(req, res)) return
        try {
          const body = parseRunRequestBody(await post(req, res))
          if (body === undefined) return refuse(res, 400, 'invalid-request', 'the run request does not name one member of one team')
          writeJson(res, 200, { run: await service.run(body) })
        } catch (error) {
          replyFailure(res, error)
        }
      },
    },
    {
      kind: 'exact',
      path: DSH_AGENTS_API_PREFIX + '/squad/run',
      handler: async (req, res): Promise<void> => {
        if (req.method !== 'POST') return refuse(res, 405, 'method-not-allowed', 'this route serves POST only')
        if (!guard(req, res)) return
        try {
          const body = parseSquadRunRequestBody(await post(req, res))
          if (body === undefined) return refuse(res, 400, 'invalid-request', 'the squad run request does not name one team')
          writeJson(res, 200, { run: await service.runSquad(body) })
        } catch (error) {
          replyFailure(res, error)
        }
      },
    },
    {
      kind: 'exact',
      path: DSH_AGENTS_API_PREFIX + '/describe',
      handler: async (req, res): Promise<void> => {
        if (req.method !== 'POST') return refuse(res, 405, 'method-not-allowed', 'this route serves POST only')
        if (!guard(req, res)) return
        try {
          const body = parseDescribeRequestBody(await post(req, res))
          if (body === undefined) return refuse(res, 400, 'invalid-request', 'the describe request names no squad')
          // Let the Host bound the model call; the browser reads the response body before waiting.
          writeJson(res, 200, { description: await service.describe(body) })
        } catch (error) {
          replyFailure(res, error)
        }
      },
    },
  ] satisfies WebRoute[]).map((route): WebRoute => ({ ...route, auth: 'anonymous' }))
}
