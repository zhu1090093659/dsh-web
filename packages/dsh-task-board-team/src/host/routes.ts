import type { IncomingMessage, ServerResponse } from 'node:http'
import { UnifiedAskError } from '../core/ask.ts'
import type { QuestionRouter } from './questions.ts'

export const TEAM_ASKS_API_PREFIX = '/api/task-board-team'
const BODY_LIMIT_BYTES = 64 * 1024

export interface TeamHttpRoute {
  kind: 'exact'
  path: string
  auth?: 'anonymous'
  handler: (req: IncomingMessage, res: ServerResponse) => Promise<void>
}

export interface TeamWebServerFace {
  register(route: TeamHttpRoute): () => void
}

function isIPv4Loopback(v4: string): boolean {
  const parts = v4.split('.')
  return parts.length === 4 && parts[0] === '127' && parts.every(part => /^\d{1,3}$/.test(part) && Number(part) <= 255)
}

function isLoopbackAddress(address: string | undefined): boolean {
  if (address === undefined) return false
  const normalized = address.toLowerCase()
  if (normalized === '::1') return true
  if (normalized.startsWith('::ffff:')) return isIPv4Loopback(normalized.slice('::ffff:'.length))
  return isIPv4Loopback(normalized)
}

export function isTeamLoopbackRequest(request: IncomingMessage): boolean {
  if (!isLoopbackAddress(request.socket.remoteAddress)) return false
  if (request.headers['cf-connecting-ip'] !== undefined || request.headers['x-forwarded-for'] !== undefined
    || request.headers['forwarded'] !== undefined || request.headers['x-real-ip'] !== undefined) return false
  const host = request.headers.host
  if (typeof host !== 'string' || host === '' || /[\s@/\\?#]/.test(host)) return false
  let hostUrl: URL
  try {
    hostUrl = new URL('http://' + host)
  } catch {
    return false
  }
  const hostname = hostUrl.hostname.toLowerCase()
  if (hostname !== 'localhost' && hostname !== '[::1]' && !isIPv4Loopback(hostname)) return false
  if (request.headers['sec-fetch-site'] === 'cross-site') return false
  const origin = request.headers.origin
  if (origin === undefined) return true
  try {
    return new URL(origin).host === hostUrl.host
  } catch {
    return false
  }
}

function writeJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  })
  res.end(JSON.stringify(body))
}

async function readBody(req: IncomingMessage): Promise<Record<string, unknown> | undefined> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    size += buf.byteLength
    if (size > BODY_LIMIT_BYTES) return undefined
    chunks.push(buf)
  }
  try {
    const raw: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    return typeof raw === 'object' && raw !== null && !Array.isArray(raw) ? raw as Record<string, unknown> : undefined
  } catch {
    return undefined
  }
}

async function run(req: IncomingMessage, res: ServerResponse, fn: () => Promise<void>): Promise<void> {
  if (!isTeamLoopbackRequest(req)) {
    writeJson(res, 403, { ok: false, code: 'forbidden', error: 'loopback only' })
    return
  }
  try {
    await fn()
  } catch (error) {
    if (error instanceof UnifiedAskError) {
      writeJson(res, error.status, { ok: false, code: error.code, error: error.message })
      return
    }
    writeJson(res, 500, { ok: false, code: 'internal-error', error: error instanceof Error ? error.message : String(error) })
  }
}

export function makeTeamQuestionRoutes(getRouter: () => QuestionRouter | undefined): TeamHttpRoute[] {
  return [
    {
      kind: 'exact',
      path: `${TEAM_ASKS_API_PREFIX}/asks`,
      auth: 'anonymous',
      handler: (req, res) => run(req, res, async () => {
        if (req.method !== 'GET') {
          writeJson(res, 405, { ok: false, code: 'method-not-allowed', error: 'GET required' })
          return
        }
        const router = getRouter()
        writeJson(res, 200, { ok: true, asks: router === undefined ? [] : [...router.pending()] })
      }),
    },
    {
      kind: 'exact',
      path: `${TEAM_ASKS_API_PREFIX}/asks/answer`,
      auth: 'anonymous',
      handler: (req, res) => run(req, res, async () => {
        if (req.method !== 'POST') {
          writeJson(res, 405, { ok: false, code: 'method-not-allowed', error: 'POST required' })
          return
        }
        const router = getRouter()
        if (router === undefined) {
          writeJson(res, 503, { ok: false, code: 'team-unavailable', error: 'the team provider is not running' })
          return
        }
        const body = await readBody(req)
        if (body === undefined) {
          writeJson(res, 400, { ok: false, code: 'ask-invalid-answer', error: 'body must be a JSON object' })
          return
        }
        const result = await router.answer(body)
        writeJson(res, 200, { ok: true, ...result })
      }),
    },
  ]
}
