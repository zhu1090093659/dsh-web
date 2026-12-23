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
  parseHarnessConfigureBody,
  parseHarnessDeleteRequestBody,
  parseHarnessLiveQuery,
  parseHarnessMessageBody,
  parseHarnessOptionsBody,
  parseHarnessPermissionBody,
  parseHarnessProbeRequestBody,
  parseHarnessRequestBody,
  parseHarnessRunBody,
  parseHarnessSessionActionBody,
  parseMemberDeleteRequestBody,
  parseNativeLaunchBody,
  parseNativeMirrorCancelBody,
  parseNativeMirrorCloseBody,
  parseNativeMirrorConfigureBody,
  parseNativeMirrorPermissionBody,
  parseNativeMirrorPromptBody,
  parseNativeMirrorStatusBody,
  parseNativeMirrorSwitchBody,
  parseRunRequestBody,
  parseSquadDesignRequestBody,
  parseSquadRunRequestBody,
  parseTeamDeleteRequestBody,
  type AgentsErrorBody,
} from '../protocol.ts'
import type { AgentsHostService } from './service.ts'
import type { NativeRouteFace } from './native-launch.ts'

export const AGENTS_BODY_LIMIT = 64 * 1024

const JSON_HEADERS: OutgoingHttpHeaders = {
  'content-type': 'application/json; charset=utf-8',
  'referrer-policy': 'no-referrer',
  'cache-control': 'no-store',
}

function writeJson(res: ServerResponse, status: number, body: unknown): void {
  writeSerializedJson(res, status, JSON.stringify(body))
}

function writeSerializedJson(res: ServerResponse, status: number, body: string): void {
  res.writeHead(status, JSON_HEADERS)
  res.end(body)
}

function refuse(res: ServerResponse, status: number, code: AgentsErrorBody['code'], message: string): void {
  writeJson(res, status, { ok: false, code, error: message } satisfies AgentsErrorBody)
}

const PROXY_HEADERS = ['x-forwarded-for', 'forwarded', 'cf-connecting-ip', 'x-real-ip', 'true-client-ip'] as const

function isProxiedRequest(req: IncomingMessage): boolean {
  return PROXY_HEADERS.some(name => req.headers[name] !== undefined)
}

function isLoopbackHostHeader(host: string | undefined): string | undefined {
  if (typeof host !== 'string' || host === '') return undefined
  if (/[\s/@?#\\]/.test(host)) return undefined
  let parsed: URL
  try {
    parsed = new URL(`http://${host}`)
  } catch {
    return undefined
  }
  if (parsed.username !== '' || parsed.password !== '' || parsed.pathname !== '/' || parsed.search !== '' || parsed.hash !== '') {
    return undefined
  }
  const h = parsed.hostname
  const loopback = h === 'localhost' || h === '::1' || h === '[::1]'
    || (/^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.test(h) && h.split('.').every(part => Number(part) <= 255))
  return loopback ? parsed.host : undefined
}

export function isLoopbackAddress(address: string | undefined): boolean {
  if (typeof address !== 'string') return false
  const lower = address.toLowerCase()
  if (lower === '::1' || lower === '::ffff:127.0.0.1') return true
  const ipv4 = lower.startsWith('::ffff:') ? lower.slice(7) : lower
  return /^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.test(ipv4) && ipv4.split('.').every(part => Number(part) <= 255)
}

/** The browser signal is a tripwire; the unproxied loopback socket and host checks are authoritative. */
export function hasBrowserSameOriginMarker(req: IncomingMessage): boolean {
  const canonicalHost = isLoopbackHostHeader(req.headers.host)
  const origin = req.headers.origin
  if (typeof origin === 'string') {
    if (canonicalHost === undefined) return false
    try {
      return new URL(origin).host === canonicalHost
    } catch {
      return false
    }
  }
  return req.headers['sec-fetch-site'] === 'same-origin'
}

export function isTrustedAgentsRequest(req: IncomingMessage): boolean {
  if (req.headers['sec-fetch-site'] === 'cross-site') return false
  if (isProxiedRequest(req)) return false
  if (isLoopbackHostHeader(req.headers.host) === undefined) return false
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

class AlreadyRespondedError extends Error {}

export function replyFailure(res: ServerResponse, error: unknown): void {
  if (error instanceof AlreadyRespondedError || res.writableEnded || res.headersSent) return
  if (isAgentsError(error)) return refuse(res, statusForCode(error.code), error.code, error.message)
  refuse(res, 500, 'internal-error', 'the dsh-agents host failed to serve this request')
}

/** Register exactly the frozen contract paths, in contract order. */
export function makeAgentsRoutes(service: AgentsHostService, isTrusted: AgentsTrust = isTrustedAgentsRequest, native?: NativeRouteFace): WebRoute[] {
  const guard = (req: IncomingMessage, res: ServerResponse): boolean => {
    if (req.headers['sec-fetch-site'] !== 'cross-site' && isTrusted(req)) return true
    refuse(res, 403, 'forbidden', 'this route is served to this machine\'s own browser only')
    return false
  }
  const post = async (req: IncomingMessage, res: ServerResponse): Promise<unknown> => {
    if (!(req.headers['content-type'] ?? '').toLowerCase().startsWith('application/json')) {
      refuse(res, 415, 'json-required', 'this route accepts application/json only')
      throw new AlreadyRespondedError()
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
          const origin = body.parentSessionId === undefined ? undefined : { parentSessionId: body.parentSessionId }
          writeJson(res, 200, { run: await service.run(body, origin) })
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
      path: DSH_AGENTS_API_PREFIX + '/squad/design',
      handler: async (req, res): Promise<void> => {
        if (req.method !== 'POST') return refuse(res, 405, 'method-not-allowed', 'this route serves POST only')
        if (!guard(req, res)) return
        try {
          const body = parseSquadDesignRequestBody(await post(req, res))
          if (body === undefined) return refuse(res, 400, 'invalid-request', 'the squad design request needs a non-blank guided prompt within its length cap')
          writeJson(res, 200, await service.openSquadDesigner(body))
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
    {
      kind: 'exact',
      path: DSH_AGENTS_API_PREFIX + '/harness',
      handler: async (req, res): Promise<void> => {
        if (req.method !== 'POST') return refuse(res, 405, 'method-not-allowed', 'this route serves POST only')
        if (!guard(req, res)) return
        try {
          const body = parseHarnessRequestBody(await post(req, res))
          if (body === undefined) return refuse(res, 400, 'invalid-request', 'the harness request does not carry one valid harness draft')
          writeJson(res, 200, { harness: service.saveHarness(body.harness) })
        } catch (error) {
          replyFailure(res, error)
        }
      },
    },
    {
      kind: 'exact',
      path: DSH_AGENTS_API_PREFIX + '/harness/delete',
      handler: async (req, res): Promise<void> => {
        if (req.method !== 'POST') return refuse(res, 405, 'method-not-allowed', 'this route serves POST only')
        if (!guard(req, res)) return
        try {
          const body = parseHarnessDeleteRequestBody(await post(req, res))
          if (body === undefined) return refuse(res, 400, 'invalid-request', 'the request does not name one harness and confirm its deletion')
          service.deleteHarness(body.harnessId)
          writeJson(res, 200, { ok: true })
        } catch (error) {
          replyFailure(res, error)
        }
      },
    },
    {
      kind: 'exact',
      path: DSH_AGENTS_API_PREFIX + '/harness/discover',
      handler: async (req, res): Promise<void> => {
        if (req.method !== 'GET') return refuse(res, 405, 'method-not-allowed', 'this route serves GET only')
        if (!guard(req, res)) return
        try {
          writeJson(res, 200, { candidates: await service.discoverHarnesses() })
        } catch (error) {
          replyFailure(res, error)
        }
      },
    },
    {
      kind: 'exact',
      path: DSH_AGENTS_API_PREFIX + '/harness/probe',
      handler: async (req, res): Promise<void> => {
        if (req.method !== 'POST') return refuse(res, 405, 'method-not-allowed', 'this route serves POST only')
        if (!guard(req, res)) return
        try {
          const body = parseHarnessProbeRequestBody(await post(req, res))
          if (body === undefined) return refuse(res, 400, 'invalid-request', 'the probe request does not name one harness')
          writeJson(res, 200, { version: await service.probeHarness(body.harnessId) })
        } catch (error) {
          replyFailure(res, error)
        }
      },
    },
    {
      kind: 'exact',
      path: DSH_AGENTS_API_PREFIX + '/harness/options',
      handler: async (req, res): Promise<void> => {
        if (req.method !== 'POST') return refuse(res, 405, 'method-not-allowed', 'this route serves POST only')
        if (!guard(req, res)) return
        try {
          const body = parseHarnessOptionsBody(await post(req, res))
          if (body === undefined) return refuse(res, 400, 'invalid-request', 'the harness options request does not carry a valid harness configuration')
          writeJson(res, 200, { options: await service.harnessOptions(body.harness, body.model, body.refresh, AbortSignal.timeout(35_000)) })
        } catch (error) {
          replyFailure(res, error)
        }
      },
    },
    {
      kind: 'exact',
      path: DSH_AGENTS_API_PREFIX + '/harness/configure',
      handler: async (req, res): Promise<void> => {
        if (req.method !== 'POST') return refuse(res, 405, 'method-not-allowed', 'this route serves POST only')
        if (!guard(req, res)) return
        try {
          const body = parseHarnessConfigureBody(await post(req, res))
          if (body === undefined) return refuse(res, 400, 'invalid-request', 'the harness configure request needs one session id and a model, reasoningEffort or sessionMode')
          writeJson(res, 200, { session: await service.harnessConfigure(body.id, body) })
        } catch (error) {
          replyFailure(res, error)
        }
      },
    },
    {
      kind: 'exact',
      path: DSH_AGENTS_API_PREFIX + '/harness/run',
      handler: async (req, res): Promise<void> => {
        if (req.method !== 'POST') return refuse(res, 405, 'method-not-allowed', 'this route serves POST only')
        if (!guard(req, res)) return
        try {
          const body = parseHarnessRunBody(await post(req, res))
          if (body === undefined) return refuse(res, 400, 'invalid-request', 'the harness run request needs one harness id and a non-blank task within the prompt cap')
          writeJson(res, 200, await service.harnessRun(body.harnessId, body.firstMessage, body.parentSessionId))
        } catch (error) {
          replyFailure(res, error)
        }
      },
    },
    {
      kind: 'exact',
      path: DSH_AGENTS_API_PREFIX + '/harness/live',
      handler: async (req, res): Promise<void> => {
        if (req.method !== 'GET') return refuse(res, 405, 'method-not-allowed', 'this route serves GET only')
        if (!guard(req, res)) return
        try {
          const raw = req.url ?? ''
          const index = raw.indexOf('?')
          const query = parseHarnessLiveQuery(index < 0 ? '' : raw.slice(index))
          if (query === undefined) return refuse(res, 400, 'invalid-request', 'the live query must name one of id, callId, parentSessionId, runId or profileId')
          writeSerializedJson(res, 200, service.harnessLiveJson(query))
        } catch (error) {
          replyFailure(res, error)
        }
      },
    },
    {
      kind: 'exact',
      path: DSH_AGENTS_API_PREFIX + '/harness/message',
      handler: async (req, res): Promise<void> => {
        if (req.method !== 'POST') return refuse(res, 405, 'method-not-allowed', 'this route serves POST only')
        if (!guard(req, res)) return
        try {
          const body = parseHarnessMessageBody(await post(req, res))
          if (body === undefined) return refuse(res, 400, 'invalid-request', 'the message request needs one session id and a non-blank text within the prompt cap')
          writeJson(res, 200, { session: await service.harnessMessage(body.id, body.text) })
        } catch (error) {
          replyFailure(res, error)
        }
      },
    },
    {
      kind: 'exact',
      path: DSH_AGENTS_API_PREFIX + '/harness/cancel',
      handler: async (req, res): Promise<void> => {
        if (req.method !== 'POST') return refuse(res, 405, 'method-not-allowed', 'this route serves POST only')
        if (!guard(req, res)) return
        try {
          const body = parseHarnessSessionActionBody(await post(req, res))
          if (body === undefined) return refuse(res, 400, 'invalid-request', 'the cancel request needs one session id')
          writeJson(res, 200, { session: await service.harnessCancel(body.id) })
        } catch (error) {
          replyFailure(res, error)
        }
      },
    },
    {
      kind: 'exact',
      path: DSH_AGENTS_API_PREFIX + '/harness/permission',
      handler: async (req, res): Promise<void> => {
        if (req.method !== 'POST') return refuse(res, 405, 'method-not-allowed', 'this route serves POST only')
        if (!guard(req, res)) return
        try {
          const body = parseHarnessPermissionBody(await post(req, res))
          if (body === undefined) return refuse(res, 400, 'invalid-request', 'the permission request needs a session id, a request id and an option id')
          writeJson(res, 200, { session: await service.harnessPermission(body.id, body.requestId, body.optionId) })
        } catch (error) {
          replyFailure(res, error)
        }
      },
    },
    {
      kind: 'exact',
      path: DSH_AGENTS_API_PREFIX + '/harness/close',
      handler: async (req, res): Promise<void> => {
        if (req.method !== 'POST') return refuse(res, 405, 'method-not-allowed', 'this route serves POST only')
        if (!guard(req, res)) return
        try {
          const body = parseHarnessSessionActionBody(await post(req, res))
          if (body === undefined) return refuse(res, 400, 'invalid-request', 'the close request needs one session id')
          await service.harnessClose(body.id)
          writeJson(res, 200, { ok: true })
        } catch (error) {
          replyFailure(res, error)
        }
      },
    },
    {
      kind: 'exact',
      path: DSH_AGENTS_API_PREFIX + '/native/launch',
      handler: async (req, res): Promise<void> => {
        if (req.method !== 'POST') return refuse(res, 405, 'method-not-allowed', 'this route serves POST only')
        if (!guard(req, res)) return
        try {
          const body = parseNativeLaunchBody(await post(req, res))
          if (body === undefined) return refuse(res, 400, 'invalid-request', 'the native launch request needs one squad, member, or harness target')
          if (native === undefined) return refuse(res, 503, 'harness-adapter-unavailable', 'native agent sessions are unavailable on this host')
          writeJson(res, 200, await native.launch(body))
        } catch (error) {
          replyFailure(res, error)
        }
      },
    },
    {
      kind: 'exact',
      path: DSH_AGENTS_API_PREFIX + '/native-mirror/ids',
      handler: async (req, res): Promise<void> => {
        if (req.method !== 'GET') return refuse(res, 405, 'method-not-allowed', 'this route serves GET only')
        if (!guard(req, res)) return
        try {
          writeJson(res, 200, native === undefined ? { sessionIds: [] } : native.mirrorIds())
        } catch (error) {
          replyFailure(res, error)
        }
      },
    },
    {
      kind: 'exact',
      path: DSH_AGENTS_API_PREFIX + '/native-mirror/prompt',
      handler: async (req, res): Promise<void> => {
        if (req.method !== 'POST') return refuse(res, 405, 'method-not-allowed', 'this route serves POST only')
        if (!guard(req, res)) return
        try {
          const body = parseNativeMirrorPromptBody(await post(req, res))
          if (body === undefined) return refuse(res, 400, 'invalid-request', 'the mirror prompt needs a mirror session id and non-blank text within the prompt cap')
          if (native === undefined) return refuse(res, 503, 'harness-adapter-unavailable', 'native agent sessions are unavailable on this host')
          writeJson(res, 200, await native.mirrorPrompt(body))
        } catch (error) {
          replyFailure(res, error)
        }
      },
    },
    {
      kind: 'exact',
      path: DSH_AGENTS_API_PREFIX + '/native-mirror/cancel',
      handler: async (req, res): Promise<void> => {
        if (req.method !== 'POST') return refuse(res, 405, 'method-not-allowed', 'this route serves POST only')
        if (!guard(req, res)) return
        try {
          const body = parseNativeMirrorCancelBody(await post(req, res))
          if (body === undefined) return refuse(res, 400, 'invalid-request', 'the mirror cancel request needs one mirror session id')
          if (native === undefined) return refuse(res, 503, 'harness-adapter-unavailable', 'native agent sessions are unavailable on this host')
          writeJson(res, 200, await native.mirrorCancel(body))
        } catch (error) {
          replyFailure(res, error)
        }
      },
    },
    {
      kind: 'exact',
      path: DSH_AGENTS_API_PREFIX + '/native-mirror/permission',
      handler: async (req, res): Promise<void> => {
        if (req.method !== 'POST') return refuse(res, 405, 'method-not-allowed', 'this route serves POST only')
        if (!guard(req, res)) return
        try {
          const body = parseNativeMirrorPermissionBody(await post(req, res))
          if (body === undefined) return refuse(res, 400, 'invalid-request', 'the mirror permission request needs a mirror session id, a request id and an option id')
          if (native === undefined) return refuse(res, 503, 'harness-adapter-unavailable', 'native agent sessions are unavailable on this host')
          writeJson(res, 200, await native.mirrorPermission(body))
        } catch (error) {
          replyFailure(res, error)
        }
      },
    },
    {
      kind: 'exact',
      path: DSH_AGENTS_API_PREFIX + '/native-mirror/configure',
      handler: async (req, res): Promise<void> => {
        if (req.method !== 'POST') return refuse(res, 405, 'method-not-allowed', 'this route serves POST only')
        if (!guard(req, res)) return
        try {
          const body = parseNativeMirrorConfigureBody(await post(req, res))
          if (body === undefined) return refuse(res, 400, 'invalid-request', 'the mirror configure request needs a mirror session id and a model, reasoningEffort or sessionMode')
          if (native === undefined) return refuse(res, 503, 'harness-adapter-unavailable', 'native agent sessions are unavailable on this host')
          writeJson(res, 200, { status: await native.mirrorConfigure(body) })
        } catch (error) {
          replyFailure(res, error)
        }
      },
    },
    {
      kind: 'exact',
      path: DSH_AGENTS_API_PREFIX + '/native-mirror/switch',
      handler: async (req, res): Promise<void> => {
        if (req.method !== 'POST') return refuse(res, 405, 'method-not-allowed', 'this route serves POST only')
        if (!guard(req, res)) return
        try {
          const body = parseNativeMirrorSwitchBody(await post(req, res))
          if (body === undefined) return refuse(res, 400, 'invalid-request', 'the mirror switch request needs a mirror session id and a target')
          if (native === undefined) return refuse(res, 503, 'harness-adapter-unavailable', 'native agent sessions are unavailable on this host')
          writeJson(res, 200, await native.mirrorSwitch(body))
        } catch (error) {
          replyFailure(res, error)
        }
      },
    },
    {
      kind: 'exact',
      path: DSH_AGENTS_API_PREFIX + '/native-mirror/status',
      handler: async (req, res): Promise<void> => {
        if (req.method !== 'POST') return refuse(res, 405, 'method-not-allowed', 'this route serves POST only')
        if (!guard(req, res)) return
        try {
          const body = parseNativeMirrorStatusBody(await post(req, res))
          if (body === undefined) return refuse(res, 400, 'invalid-request', 'the mirror status request needs one mirror session id')
          if (native === undefined) return refuse(res, 503, 'harness-adapter-unavailable', 'native agent sessions are unavailable on this host')
          writeJson(res, 200, await native.mirrorStatus(body.localSessionId, body.refresh))
        } catch (error) {
          replyFailure(res, error)
        }
      },
    },
    {
      kind: 'exact',
      path: DSH_AGENTS_API_PREFIX + '/native-mirror/close',
      handler: async (req, res): Promise<void> => {
        if (req.method !== 'POST') return refuse(res, 405, 'method-not-allowed', 'this route serves POST only')
        if (!guard(req, res)) return
        try {
          const body = parseNativeMirrorCloseBody(await post(req, res))
          if (body === undefined) return refuse(res, 400, 'invalid-request', 'the mirror close request needs one mirror session id')
          if (native === undefined) return refuse(res, 503, 'harness-adapter-unavailable', 'native agent sessions are unavailable on this host')
          writeJson(res, 200, await native.mirrorDiscard(body))
        } catch (error) {
          replyFailure(res, error)
        }
      },
    },
  ] satisfies WebRoute[]).map((route): WebRoute => ({ ...route, auth: 'anonymous' }))
}
