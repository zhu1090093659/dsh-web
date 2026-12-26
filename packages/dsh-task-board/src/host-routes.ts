import { timingSafeEqual } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { WebRoute } from '@deepseek-ai/dsh-host-webserver'
import type { TaskBoardHostService } from './host-service.ts'
import { writeJson } from './http.ts'
import { isForwardedLoopbackRequest, isLoopbackAddress, isLoopbackRequest } from './loopback.ts'
import { TaskParseError, TASK_PARSE_MAX_INPUT } from './host-ai.ts'
import {
  parseActionEnvelope,
  parseTaskParseRequest,
  TASK_BOARD_API_PREFIX,
  type TaskBoardParseDraft,
  type TaskBoardParseRequest,
} from './protocol.ts'
import {
  attachmentErrorStatus,
  effectiveImageByteLimit,
  imageRefOf,
  readRequestBytes,
  requestChunks,
  sanitizeAttachmentName,
  storeFile,
  storeImage,
  TaskBoardAttachmentError,
  type TaskBoardAttachmentStore,
} from './host/attachments.ts'

const ACTION_LIMIT = 64 * 1024
const IMPORT_LIMIT = 2 * 1024 * 1024
export const HEARTBEAT_MS = 15_000

export const TASK_BOARD_PROXY_TOKEN_HEADER = 'x-dsh-task-board-proxy-token'

export interface TaskBoardConnectionTrust {
  admit?(request: { readonly headers: IncomingMessage['headers'] }): {
    readonly peer?: unknown
    readonly rejection?: 401 | 403
  }
}

export interface TaskBoardRouteAccess {
  trustedProxyHosts?: readonly string[]
  proxyToken?: string
  /** Reads the forwarded-proxy switch per request; absent keeps the direct fence. */
  trustForwardedProxy?: () => boolean
  /** Resolves connection lazily so late mounts gain the bridge and absent mounts keep the fence. */
  connection?: () => TaskBoardConnectionTrust | undefined
}

export interface TaskBoardRouteOptions {
  parseTask?: (request: TaskBoardParseRequest, signal: AbortSignal) => Promise<TaskBoardParseDraft>
  /** Reads attachment storage per request so a late mount gains the surface. */
  attachments?: () => TaskBoardAttachmentStore | undefined
}

interface ResolvedRouteAccess {
  trustedProxyHosts: ReadonlySet<string>
  proxyToken?: string
  trustForwardedProxy: () => boolean
  connection?: () => TaskBoardConnectionTrust | undefined
}

function parseAuthority(authority: string): { canonical: string; url: URL } | undefined {
  if (authority.trim() !== authority) return undefined
  const match = authority.startsWith('[')
    ? /^\[[^\]]+\](?::([0-9]+))?$/.exec(authority)
    : /^[^:@/?#\s]+(?::([0-9]+))?$/.exec(authority)
  if (match === null) return undefined
  try {
    const url = new URL(`http://${authority}`)
    if (url.username !== '' || url.password !== '' || url.pathname !== '/' || url.search !== '' || url.hash !== '') return undefined
    const rawPort = match[1]
    if (rawPort !== undefined && (String(Number(rawPort)) !== rawPort || Number(rawPort) > 65_535)) return undefined
    return { canonical: url.hostname.toLowerCase() + (rawPort === undefined ? '' : `:${rawPort}`), url }
  } catch {
    return undefined
  }
}

function resolveAccess(access: TaskBoardRouteAccess): ResolvedRouteAccess {
  const trustedProxyHosts = new Set<string>()
  for (const authority of access.trustedProxyHosts ?? []) {
    const parsed = parseAuthority(authority)
    if (parsed === undefined || parsed.canonical !== authority.toLowerCase()) {
      throw new Error(`task-board: trustedProxyHosts entry ${JSON.stringify(authority)} is not a canonical host[:port] authority`)
    }
    trustedProxyHosts.add(parsed.canonical)
  }
  if (trustedProxyHosts.size > 0 && (access.proxyToken === undefined || access.proxyToken === '')) {
    throw new Error('task-board: authenticated proxy hosts require a non-empty proxy token')
  }
  return {
    trustedProxyHosts,
    trustForwardedProxy: access.trustForwardedProxy ?? ((): boolean => false),
    ...(access.proxyToken === undefined ? {} : { proxyToken: access.proxyToken }),
    ...(access.connection === undefined ? {} : { connection: access.connection }),
  }
}

const BROWSER_AUTH_COOKIE_PREFIX = 'dsh-auth-'

function carriesBrowserAuthCookie(header: string | undefined): boolean {
  if (header === undefined) return false
  return header.split(';').some(segment => segment.trim().startsWith(BROWSER_AUTH_COOKIE_PREFIX))
}

function browserSameOriginMarker(req: IncomingMessage): boolean {
  const site = req.headers['sec-fetch-site']
  if (site === 'same-origin') return true
  if (typeof req.headers.origin === 'string') return true
  return carriesBrowserAuthCookie(req.headers.cookie)
}

function sameAuthority(req: IncomingMessage, host: URL): boolean {
  if (req.headers['sec-fetch-site'] === 'cross-site') return false
  const origin = req.headers.origin
  if (origin === undefined) return req.headers['sec-fetch-site'] === 'same-origin'
  try {
    return new URL(origin).host === host.host
  } catch {
    return false
  }
}

function matchesToken(candidate: string | string[] | undefined, expected: string | undefined): boolean {
  if (typeof candidate !== 'string' || expected === undefined || candidate === '' || expected === '') return false
  const actual = Buffer.from(candidate)
  const wanted = Buffer.from(expected)
  return actual.length === wanted.length && timingSafeEqual(actual, wanted)
}

export function isTrustedTaskBoardRequest(req: IncomingMessage, access: ResolvedRouteAccess): boolean {
  const connection = access.connection?.()
  if (connection !== undefined && typeof connection.admit === 'function') {
    // `admit` reaches into `connection.authentication`, which throws when
    // the calling fiber does not inject it. A bridge that cannot answer is not
    // an admission decision: it must keep the fence below instead of escaping
    // as a handler error (the Host answers a throwing handler with a bare 400,
    // which the panel can only render as an unreadable response).
    try {
      const admission = connection.admit(req)
      if (admission.rejection === undefined && 'peer' in admission && admission.peer !== undefined) return true
    } catch {
      // Fall through to the pre-existing loopback / proxy fence.
    }
  }
  if (!browserSameOriginMarker(req)) return false
  if (isLoopbackRequest(req)) return true
  // The tunnel makes the socket and the Host describe the proxy, so the
  // origin-equality check of the direct fence has nothing to compare on this
  // path; the explicit cross-site marker is then the one signal that separates
  // the operator's own page from a third-party page posting through the tunnel,
  // and it is refused instead of being read as a mere tripwire.
  if (access.trustForwardedProxy()
    && req.headers['sec-fetch-site'] !== 'cross-site'
    && isForwardedLoopbackRequest(req)) return true
  if (!isLoopbackAddress(req.socket.remoteAddress)) return false
  const host = req.headers.host
  if (typeof host !== 'string') return false
  const parsed = parseAuthority(host)
  if (parsed === undefined || parsed.canonical !== host.toLowerCase()) return false
  if (!access.trustedProxyHosts.has(parsed.canonical) || !sameAuthority(req, parsed.url)) return false
  return matchesToken(req.headers[TASK_BOARD_PROXY_TOKEN_HEADER], access.proxyToken)
}

async function readBody(req: IncomingMessage): Promise<{ raw: string; value: unknown }> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    const buffer = chunk as Buffer
    size += buffer.length
    if (size > IMPORT_LIMIT) throw new Error('body-too-large')
    chunks.push(buffer)
  }
  const raw = Buffer.concat(chunks).toString('utf8')
  return { raw, value: JSON.parse(raw) }
}

function requestQuery(req: IncomingMessage): URLSearchParams {
  try {
    return new URL(req.url ?? '/', 'http://localhost').searchParams
  } catch {
    return new URLSearchParams()
  }
}

export function makeTaskBoardRoutes(
  service: TaskBoardHostService,
  access: TaskBoardRouteAccess = {},
  options: TaskBoardRouteOptions = {},
): WebRoute[] {
  const resolvedAccess = resolveAccess(access)
  const guard = (req: IncomingMessage, res: ServerResponse): boolean => {
    if (isTrustedTaskBoardRequest(req, resolvedAccess)) return true
    writeJson(res, 403, { ok: false, error: 'forbidden' }, { 'cache-control': 'no-store' })
    return false
  }
  const state: WebRoute = {
    kind: 'exact',
    path: `${TASK_BOARD_API_PREFIX}/state`,
    handler: (req, res): void => {
      if (req.method !== 'GET') return writeJson(res, 405, { ok: false, error: 'method-not-allowed' }, { 'cache-control': 'no-store' })
      if (!guard(req, res)) return
      writeJson(res, 200, service.snapshot(), { 'cache-control': 'no-store' })
    },
  }
  const action: WebRoute = {
    kind: 'exact',
    path: `${TASK_BOARD_API_PREFIX}/action`,
    handler: async (req, res): Promise<void> => {
      if (req.method !== 'POST') return writeJson(res, 405, { ok: false, error: 'method-not-allowed' }, { 'cache-control': 'no-store' })
      if (!guard(req, res)) return
      if (!(req.headers['content-type'] ?? '').toLowerCase().startsWith('application/json')) {
        return writeJson(res, 415, { ok: false, error: 'json-required' }, { 'cache-control': 'no-store' })
      }
      try {
        const body = await readBody(req)
        const parsed = parseActionEnvelope(body.value)
        if (parsed === undefined) return writeJson(res, 400, { ok: false, error: 'invalid-action' }, { 'cache-control': 'no-store' })
        if (parsed.action.kind !== 'import' && Buffer.byteLength(body.raw) > ACTION_LIMIT) {
          return writeJson(res, 413, { ok: false, error: 'body-too-large' }, { 'cache-control': 'no-store' })
        }
        // The verified path: an action that carries attachments is proven
        // against the official storage BEFORE the ledger commits it, so a
        // spoofed claim can never become a stored fact.
        writeJson(res, 200, await service.applyVerified(parsed.requestId, parsed.action, parsed.initiator), { 'cache-control': 'no-store' })
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        if (error instanceof TaskBoardAttachmentError) {
          writeJson(res, attachmentErrorStatus(error.code), { ok: false, code: error.code, error: message }, { 'cache-control': 'no-store' })
          return
        }
        writeJson(res, message === 'body-too-large' ? 413 : 400, { ok: false, error: message }, { 'cache-control': 'no-store' })
      }
    },
  }
  const events: WebRoute = {
    kind: 'exact',
    path: `${TASK_BOARD_API_PREFIX}/events`,
    handler: (req, res): void => {
      if (req.method !== 'GET') {
        res.writeHead(405)
        res.end()
        return
      }
      if (!guard(req, res)) return
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
      })
      // The stream is the board's only live signal, so it also has to be able to
      // STOP being one. A connection can stop accepting bytes while neither end
      // has closed it (a half-open socket, an intermediary that stopped
      // reading); from then on every frame is written into nothing, the browser's
      // EventSource sees an open stream that never speaks, and the panel keeps
      // the snapshot it last applied with no error to react to. A failed write is
      // the one report of that state, so it ends the connection here: the browser
      // then reports the closed stream, and a closed stream makes the panel read
      // the state again.
      let heartbeat: ReturnType<typeof setInterval> | undefined
      let release: (() => void) | undefined
      const stop = (): void => {
        if (heartbeat !== undefined) {
          clearInterval(heartbeat)
          heartbeat = undefined
        }
        const unsubscribe = release
        release = undefined
        unsubscribe?.()
      }
      const drop = (): void => {
        if (release === undefined) return
        stop()
        res.destroy()
      }
      const write = (chunk: string): void => {
        if (release === undefined || res.writableEnded || res.destroyed) return
        res.write(chunk, (error) => { if (error !== null && error !== undefined) drop() })
      }
      const push = (): void => {
        write(`data: ${JSON.stringify(service.eventPayload())}\n\n`)
      }
      release = service.subscribe(push)
      heartbeat = setInterval(() => { write(': ping\n\n') }, HEARTBEAT_MS)
      req.once('close', stop)
      res.once('close', stop)
      res.on('error', () => { drop() })
      push()
    },
  }
  const parse: WebRoute = {
    kind: 'exact',
    path: `${TASK_BOARD_API_PREFIX}/parse`,
    handler: async (req, res): Promise<void> => {
      if (req.method !== 'POST') return writeJson(res, 405, { ok: false, error: 'method-not-allowed' }, { 'cache-control': 'no-store' })
      if (!guard(req, res)) return
      if (!(req.headers['content-type'] ?? '').toLowerCase().startsWith('application/json')) {
        return writeJson(res, 415, { ok: false, error: 'json-required' }, { 'cache-control': 'no-store' })
      }
      let body: { raw: string; value: unknown }
      try {
        body = await readBody(req)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        return writeJson(res, message === 'body-too-large' ? 413 : 400, { ok: false, error: message }, { 'cache-control': 'no-store' })
      }
      const request = parseTaskParseRequest(body.value)
      if (request === undefined) return writeJson(res, 400, { ok: false, error: 'invalid-parse-request' }, { 'cache-control': 'no-store' })
      if (Buffer.byteLength(request.text, 'utf8') > TASK_PARSE_MAX_INPUT) {
        return writeJson(res, 413, { ok: false, error: 'text-too-large' }, { 'cache-control': 'no-store' })
      }
      const parseTask = options.parseTask
      if (parseTask === undefined) {
        return writeJson(res, 503, { ok: false, code: 'no-model', error: 'task-board parsing is unavailable' }, { 'cache-control': 'no-store' })
      }
      // The model call outlives a closed tab: stop it when the response goes
      // away instead of holding the provider request open for the full timeout.
      const controller = new AbortController()
      const onClose = (): void => { controller.abort() }
      res.once('close', onClose)
      try {
        const draft = await parseTask(request, controller.signal)
        writeJson(res, 200, { ok: true, draft }, { 'cache-control': 'no-store' })
      } catch (error) {
        const failure = error instanceof TaskParseError
          ? error
          : new TaskParseError('model-error', error instanceof Error ? error.message : String(error))
        const status = failure.code === 'no-model' ? 503 : failure.code === 'timeout' ? 504 : 502
        writeJson(res, status, { ok: false, code: failure.code, error: failure.message }, { 'cache-control': 'no-store' })
      } finally {
        res.off('close', onClose)
      }
    },
  }
  const modelCatalog: WebRoute = {
    kind: 'exact',
    path: `${TASK_BOARD_API_PREFIX}/model-catalog`,
    handler: async (req, res): Promise<void> => {
      if (req.method !== 'GET') return writeJson(res, 405, { ok: false, error: 'method-not-allowed' }, { 'cache-control': 'no-store' })
      if (!guard(req, res)) return
      try {
        writeJson(res, 200, await service.modelCatalogOptions(), { 'cache-control': 'no-store' })
      } catch (error) {
        writeJson(res, 500, { ok: false, error: error instanceof Error ? error.message : String(error) }, { 'cache-control': 'no-store' })
      }
    },
  }
  const attachmentUpload: WebRoute = {
    kind: 'exact',
    path: `${TASK_BOARD_API_PREFIX}/attachments/upload`,
    handler: async (req, res): Promise<void> => {
      if (req.method !== 'POST') return writeJson(res, 405, { ok: false, error: 'method-not-allowed' }, { 'cache-control': 'no-store' })
      if (!guard(req, res)) return
      const store = options.attachments?.()
      if (store === undefined) {
        return writeJson(res, 503, { ok: false, code: 'storage-unavailable', error: 'this deployment serves no attachment storage' }, { 'cache-control': 'no-store' })
      }
      const query = requestQuery(req)
      const kind = query.get('kind')
      if (kind !== 'image' && kind !== 'file') {
        return writeJson(res, 400, { ok: false, code: 'invalid-request', error: 'the attachment kind must be image or file' }, { 'cache-control': 'no-store' })
      }
      const name = sanitizeAttachmentName(query.get('name'))
      const mediaType = query.get('mediaType') ?? ''
      try {
        if (kind === 'image') {
          if (mediaType === '') {
            return writeJson(res, 400, { ok: false, code: 'invalid-request', error: 'an image upload must declare its media type' }, { 'cache-control': 'no-store' })
          }
          const limit = effectiveImageByteLimit(store)
          const bytes = await readRequestBytes(req, limit)
          const attachment = await storeImage(store, bytes, name, mediaType)
          const staged = service.stageAttachment?.(attachment)
          writeJson(res, 200, { ok: true, ...(staged === undefined ? {} : { stagedId: staged.stagedId }), attachment }, { 'cache-control': 'no-store' })
          return
        }
        const stored = await storeFile(store, requestChunks(req), name, mediaType)
        const staged = service.stageAttachment?.(stored.attachment)
        writeJson(res, 200, { ok: true, ...(staged === undefined ? {} : { stagedId: staged.stagedId }), attachment: stored.attachment }, { 'cache-control': 'no-store' })
      } catch (error) {
        req.resume()
        const failure = error instanceof TaskBoardAttachmentError
          ? error
          : new TaskBoardAttachmentError('storage-unavailable', 'the attachment storage is unavailable', { cause: error })
        writeJson(res, attachmentErrorStatus(failure.code), { ok: false, code: failure.code, error: failure.message }, { 'cache-control': 'no-store' })
      }
    },
  }
  const attachmentImage: WebRoute = {
    kind: 'exact',
    path: `${TASK_BOARD_API_PREFIX}/attachments/image`,
    handler: async (req, res): Promise<void> => {
      if (req.method !== 'GET') return writeJson(res, 405, { ok: false, error: 'method-not-allowed' }, { 'cache-control': 'no-store' })
      if (!guard(req, res)) return
      const store = options.attachments?.()
      if (store === undefined) {
        return writeJson(res, 503, { ok: false, code: 'storage-unavailable', error: 'this deployment serves no attachment storage' }, { 'cache-control': 'no-store' })
      }
      const id = requestQuery(req).get('id') ?? ''
      const referenced = service.ledger.allTasks().flatMap(task => task.attachments ?? [])
        .find(attachment => attachment.kind === 'image' && attachment.attachmentId === id)
      if (referenced === undefined) {
        return writeJson(res, 404, { ok: false, code: 'not-found', error: 'no card references this attachment' }, { 'cache-control': 'no-store' })
      }
      try {
        const stored = await store.readImage(imageRefOf(referenced))
        res.writeHead(200, {
          'content-type': stored.ref.mediaType,
          'content-length': String(stored.data.byteLength),
          'cache-control': 'no-store',
        })
        res.end(Buffer.from(stored.data))
      } catch (error) {
        const failure = error instanceof TaskBoardAttachmentError
          ? error
          : new TaskBoardAttachmentError('unreadable', 'the stored attachment could not be read back', { cause: error })
        writeJson(res, attachmentErrorStatus(failure.code), { ok: false, code: failure.code, error: failure.message }, { 'cache-control': 'no-store' })
      }
    },
  }
  // Task board routes enforce their own Host/Origin, DSH connection, and
  // paired-device trust fence and must stay reachable when webServer defaults routes to auth: 'required'.
  const gather: WebRoute = {
    kind: 'exact',
    path: `${TASK_BOARD_API_PREFIX}/gather`,
    handler: async (req, res): Promise<void> => {
      if (req.method !== 'POST') return writeJson(res, 405, { ok: false, error: 'method-not-allowed' }, { 'cache-control': 'no-store' })
      if (!guard(req, res)) return
      try {
        const result = await service.gatherSessions()
        writeJson(res, 200, { ok: true, ...result }, { 'cache-control': 'no-store' })
      } catch (error) {
        writeJson(res, 503, { ok: false, error: error instanceof Error ? error.message : String(error) }, { 'cache-control': 'no-store' })
      }
    },
  }
  return [state, action, events, parse, modelCatalog, attachmentUpload, attachmentImage, gather].map(
    (route): WebRoute => ({ ...route, auth: 'anonymous' }),
  )
}
