/**
 * Serves only the frozen routes behind a loopback and same-origin browser fence;
 * refusals never expose stacks or ledger content.
 */
import type { IncomingMessage, OutgoingHttpHeaders, ServerResponse } from 'node:http'
import type { WebRoute } from '@deepseek-ai/dsh-host-webserver'
import { AgentsError, isAgentsError, statusForCode } from '../core/errors.ts'
import { UnifiedAskError } from '../core/ask.ts'
import type { LeadReportMonitor } from './lead-monitor.ts'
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
  gateFormationDebriefBody,
  gateFormationReadBody,
  gateFormationStartBody,
  gateFormationStepBody,
  type AgentsErrorBody,
} from '../protocol.ts'
import type { FormationToolHost } from './formation-tools.ts'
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
  if (error instanceof UnifiedAskError) return refuse(res, error.status, error.code, error.message)
  if (isAgentsError(error)) return refuse(res, statusForCode(error.code), error.code, error.message)
  refuse(res, 500, 'internal-error', 'the dsh-agents host failed to serve this request')
}

/** Register exactly the frozen contract paths, in contract order. */
export function makeAgentsRoutes(service: AgentsHostService, isTrusted: AgentsTrust = isTrustedAgentsRequest, native?: NativeRouteFace, leadMonitor?: LeadReportMonitor, formations?: FormationToolHost): WebRoute[] {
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

  const get = (path: string, run: () => unknown): WebRoute => ({
    kind: 'exact',
    path,
    handler: async (req, res): Promise<void> => {
      if (req.method !== 'GET') return refuse(res, 405, 'method-not-allowed', 'this route serves GET only')
      if (!guard(req, res)) return
      try {
        writeJson(res, 200, await run())
      } catch (error) {
        replyFailure(res, error)
      }
    },
  })
  const routeGatePost = <T>(
    path: string,
    gate: (value: unknown) => { value: T } | { reason: string },
    run: (body: T) => unknown,
  ): WebRoute => ({
    kind: 'exact',
    path,
    handler: async (req, res): Promise<void> => {
      if (req.method !== 'POST') return refuse(res, 405, 'method-not-allowed', 'this route serves POST only')
      if (!guard(req, res)) return
      try {
        const gated = gate(await post(req, res))
        if ('reason' in gated) return refuse(res, 400, 'invalid-request', gated.reason)
        writeJson(res, 200, await run(gated.value))
      } catch (error) {
        replyFailure(res, error)
      }
    },
  })
  const requireFormations = (): FormationToolHost => {
    if (formations === undefined) throw new AgentsError('formation-unavailable', 'the formation service is not available')
    return formations
  }

  const routePost = <T>(
    path: string, parse: (value: unknown) => T | undefined, invalid: string,
    run: (body: T, native: NativeRouteFace) => unknown, needsNative = false,
  ): WebRoute => ({
    kind: 'exact',
    path,
    handler: async (req, res): Promise<void> => {
      if (req.method !== 'POST') return refuse(res, 405, 'method-not-allowed', 'this route serves POST only')
      if (!guard(req, res)) return
      try {
        const body = parse(await post(req, res))
        if (body === undefined) return refuse(res, 400, 'invalid-request', invalid)
        if (needsNative && native === undefined) {
          return refuse(res, 503, 'harness-adapter-unavailable', 'native agent sessions are unavailable on this host')
        }
        writeJson(res, 200, await run(body, native as NativeRouteFace))
      } catch (error) {
        replyFailure(res, error)
      }
    },
  })

  return ([
    get(DSH_AGENTS_API_PREFIX + '/state', () => service.stateView()),
    {
      kind: 'exact',
      path: DSH_AGENTS_API_PREFIX + '/asks',
      handler: async (req, res): Promise<void> => {
        if (req.method !== 'GET') return refuse(res, 405, 'method-not-allowed', 'this route serves GET only')
        if (!guard(req, res)) return
        if (leadMonitor === undefined) return refuse(res, 503, 'ask-unavailable', 'the Lead ask monitor is not available')
        try {
          writeJson(res, 200, { ok: true, asks: leadMonitor.listAsks() })
        } catch (error) {
          replyFailure(res, error)
        }
      },
    },
    routePost(DSH_AGENTS_API_PREFIX + '/asks/answer',
      (value): Record<string, unknown> | undefined =>
        typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined,
      'the ask answer body must be a JSON object',
      body => {
        if (leadMonitor === undefined) throw new AgentsError('ask-unavailable', 'the Lead ask monitor is not available')
        return { ok: true, ...leadMonitor.answerAsk(body) }
      }),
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
    routePost(DSH_AGENTS_API_PREFIX + '/team/delete', parseTeamDeleteRequestBody, 'the request does not name one team',
      body => {
        service.deleteTeam(body.teamId)
        return { ok: true }
      }),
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
    routePost(DSH_AGENTS_API_PREFIX + '/member/delete', parseMemberDeleteRequestBody, 'the request does not name one member of one team', body => ({ team: service.deleteMember(body.teamId, body.memberId) })),
    routePost(DSH_AGENTS_API_PREFIX + '/run', parseRunRequestBody, 'the run request does not name one member of one team',
      async body => {
        const origin = body.parentSessionId === undefined ? undefined : { parentSessionId: body.parentSessionId }
        return { run: await service.run(body, origin) }
      }),
    routePost(DSH_AGENTS_API_PREFIX + '/squad/run', parseSquadRunRequestBody, 'the squad run request does not name one team', async body => ({ run: await service.runSquad(body) })),
    routePost(DSH_AGENTS_API_PREFIX + '/squad/design', parseSquadDesignRequestBody, 'the squad design request needs a non-blank guided prompt within its length cap', body => service.openSquadDesigner(body)),
    get(DSH_AGENTS_API_PREFIX + '/squad/formations', () => ({ ok: true, presets: requireFormations().listPresets(), operations: requireFormations().listViews() })),
    routeGatePost(DSH_AGENTS_API_PREFIX + '/squad/formations/start', gateFormationStartBody,
      body => ({ ok: true, ...requireFormations().start(body, body.leadSessionId === undefined ? {} : { leadSessionId: body.leadSessionId }) })),
    routeGatePost(DSH_AGENTS_API_PREFIX + '/squad/formations/read', gateFormationReadBody,
      body => ({ ok: true, operation: requireFormations().getView(body.operationId) })),
    routeGatePost(DSH_AGENTS_API_PREFIX + '/squad/formations/step', gateFormationStepBody,
      body => ({ ok: true, ...requireFormations().step(body) })),
    routeGatePost(DSH_AGENTS_API_PREFIX + '/squad/formations/debrief', gateFormationDebriefBody,
      async body => ({ ok: true, ...await requireFormations().debrief(body) })),
    routePost(DSH_AGENTS_API_PREFIX + '/describe', parseDescribeRequestBody, 'the describe request names no squad',
      async body => {
        // Let the Host bound the model call; the browser reads the response body before waiting.
        return { description: await service.describe(body) }
      }),
    routePost(DSH_AGENTS_API_PREFIX + '/harness', parseHarnessRequestBody, 'the harness request does not carry one valid harness draft', body => ({ harness: service.saveHarness(body.harness) })),
    routePost(DSH_AGENTS_API_PREFIX + '/harness/delete', parseHarnessDeleteRequestBody, 'the request does not name one harness and confirm its deletion',
      body => {
        service.deleteHarness(body.harnessId)
        return { ok: true }
      }),
    get(DSH_AGENTS_API_PREFIX + '/harness/discover', async () => ({ candidates: await service.discoverHarnesses() })),
    routePost(DSH_AGENTS_API_PREFIX + '/harness/probe', parseHarnessProbeRequestBody, 'the probe request does not name one harness', async body => ({ version: await service.probeHarness(body.harnessId) })),
    routePost(DSH_AGENTS_API_PREFIX + '/harness/options', parseHarnessOptionsBody, 'the harness options request does not carry a valid harness configuration',
      async body => ({ options: await service.harnessOptions(body.harness, body.model, body.refresh, AbortSignal.timeout(35_000)) })),
    routePost(DSH_AGENTS_API_PREFIX + '/harness/configure', parseHarnessConfigureBody, 'the harness configure request needs one session id and a model, reasoningEffort or sessionMode',
      async body => ({ session: await service.harnessConfigure(body.id, body) })),
    routePost(DSH_AGENTS_API_PREFIX + '/harness/run', parseHarnessRunBody, 'the harness run request needs one harness id and a non-blank task within the prompt cap',
      body => service.harnessRun(body.harnessId, body.firstMessage, body.parentSessionId)),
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
    routePost(DSH_AGENTS_API_PREFIX + '/harness/message', parseHarnessMessageBody, 'the message request needs one session id and a non-blank text within the prompt cap',
      async body => ({ session: await service.harnessMessage(body.id, body.text) })),
    routePost(DSH_AGENTS_API_PREFIX + '/harness/cancel', parseHarnessSessionActionBody, 'the cancel request needs one session id', async body => ({ session: await service.harnessCancel(body.id) })),
    routePost(DSH_AGENTS_API_PREFIX + '/harness/permission', parseHarnessPermissionBody, 'the permission request needs a session id, a request id and an option id',
      async body => ({ session: await service.harnessPermission(body.id, body.requestId, body.optionId) })),
    routePost(DSH_AGENTS_API_PREFIX + '/harness/close', parseHarnessSessionActionBody, 'the close request needs one session id',
      async body => {
        await service.harnessClose(body.id)
        return { ok: true }
      }),
    routePost(DSH_AGENTS_API_PREFIX + '/native/launch', parseNativeLaunchBody, 'the native launch request needs one squad, member, or harness target', (body, native) => native.launch(body), true),
    get(DSH_AGENTS_API_PREFIX + '/native-mirror/ids', () => native === undefined ? { sessionIds: [] } : native.mirrorIds()),
    routePost(DSH_AGENTS_API_PREFIX + '/native-mirror/prompt', parseNativeMirrorPromptBody, 'the mirror prompt needs a mirror session id and non-blank text within the prompt cap', (body, native) => native.mirrorPrompt(body), true),
    routePost(DSH_AGENTS_API_PREFIX + '/native-mirror/cancel', parseNativeMirrorCancelBody, 'the mirror cancel request needs one mirror session id', (body, native) => native.mirrorCancel(body), true),
    routePost(DSH_AGENTS_API_PREFIX + '/native-mirror/permission', parseNativeMirrorPermissionBody, 'the mirror permission request needs a mirror session id, a request id and an option id',
      (body, native) => native.mirrorPermission(body), true),
    routePost(DSH_AGENTS_API_PREFIX + '/native-mirror/configure', parseNativeMirrorConfigureBody, 'the mirror configure request needs a mirror session id and a model, reasoningEffort or sessionMode',
      async (body, native) => ({ status: await native.mirrorConfigure(body) }), true),
    routePost(DSH_AGENTS_API_PREFIX + '/native-mirror/switch', parseNativeMirrorSwitchBody, 'the mirror switch request needs a mirror session id and a target', (body, native) => native.mirrorSwitch(body), true),
    routePost(DSH_AGENTS_API_PREFIX + '/native-mirror/status', parseNativeMirrorStatusBody, 'the mirror status request needs one mirror session id', (body, native) => native.mirrorStatus(body.localSessionId, body.refresh), true),
    routePost(DSH_AGENTS_API_PREFIX + '/native-mirror/close', parseNativeMirrorCloseBody, 'the mirror close request needs one mirror session id', (body, native) => native.mirrorDiscard(body), true),
  ] satisfies WebRoute[]).map((route): WebRoute => ({ ...route, auth: 'anonymous' }))
}
