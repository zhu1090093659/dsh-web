import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-host-webserver'
import type { WebRoute } from '@deepseek-ai/dsh-host-webserver'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import type { Session, SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-session'
import { LIANGSHEN_PRESET_ID } from '../core/lever.ts'
import {
  PREDICTION_BODY_LIMIT_BYTES,
  PREDICTION_MAX_OUTPUT_TOKENS,
  PREDICTION_MAX_RESPONSE_CHARS,
  PREDICTION_ROUTE_PATH,
  PREDICTION_TIMEOUT_MS,
  buildPredictionContext,
  buildPredictionPrompt,
  clampCandidateCount,
  normalizePredictionConfig,
  parsePredictionRequestBody,
  parsePredictionResponse,
  type PredictionConfigReader,
  type PredictionErrorCode,
  type PredictionRequestBody,
  type PredictionResponseBody,
} from '../core/prediction.ts'

export interface PredictionSessionLike {
  readonly id: string
  readonly seq: number
  readonly header?: { readonly agentPreset?: string }
  deriveMessages(): readonly unknown[]
  requestHeader?(): { config?: { provider?: string; model?: string } } | undefined
  readEvents?(fromSeq?: number, toSeqExclusive?: number): Promise<readonly { type: string }[]>
}

export interface PreparedPredictionCall {
  readonly config: Partial<Omit<GenerateOptions, 'messages'>> & { provider: string; model: string }
  stream(options: GenerateOptions): AsyncIterable<StreamChunk>
}

export interface PredictionLlmLike {
  prepareCall(
    config: { provider: string; model: string; maxTokens?: number },
    signal?: AbortSignal,
  ): Promise<PreparedPredictionCall>
}

export interface PredictionWebServerLike {
  register(route: WebRoute): () => void
}

export interface PredictionHostOptions {
  readonly getSession?: (sessionId: string) => PredictionSessionLike | undefined
  readonly getLlm?: () => PredictionLlmLike | undefined
  readonly getWebServer?: () => PredictionWebServerLike | undefined
  readonly subscribeSessionEvent?: (listener: (sessionId: string) => void) => () => void
  readonly timeoutMs?: number
  readonly warn?: (message: string) => void
}

interface InflightEntry {
  readonly id: number
  readonly controller: AbortController
  readonly startedSeq: number
}

const JSON_HEADERS = {
  'content-type': 'application/json; charset=utf-8',
  'cache-control': 'no-store',
  'referrer-policy': 'no-referrer',
} as const

function abortError(): Error {
  return new Error('prediction aborted')
}

function withAbort<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(abortError())
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => { reject(abortError()) }
    signal.addEventListener('abort', onAbort, { once: true })
    work.then(
      value => {
        signal.removeEventListener('abort', onAbort)
        if (signal.aborted) reject(abortError())
        else resolve(value)
      },
      error => {
        signal.removeEventListener('abort', onAbort)
        reject(error instanceof Error ? error : new Error('prediction failed'))
      },
    )
  })
}

function hasSettledTurn(events: readonly { type: string }[]): boolean {
  let lastStart = -1
  let lastEnd = -1
  for (let i = 0; i < events.length; i += 1) {
    const type = events[i]?.type
    if (type === 'turn/start') lastStart = i
    else if (type === 'turn/end') lastEnd = i
  }
  return lastEnd >= 0 && lastEnd > lastStart
}

export class PredictionHostController {
  private readonly inflight = new Map<string, InflightEntry>()
  private requestSeq = 0
  private closed = false
  private readonly timeoutMs: number

  constructor(
    private readonly readConfig: PredictionConfigReader,
    private readonly deps: Required<Pick<PredictionHostOptions, 'getSession' | 'getLlm'>> & Pick<PredictionHostOptions, 'timeoutMs' | 'warn'>,
  ) {
    this.timeoutMs = deps.timeoutMs !== undefined && deps.timeoutMs > 0 ? deps.timeoutMs : PREDICTION_TIMEOUT_MS
  }

  cancelSession(sessionId: string): void {
    const entry = this.inflight.get(sessionId)
    if (entry === undefined) return
    this.inflight.delete(sessionId)
    entry.controller.abort()
  }

  dispose(): void {
    if (this.closed) return
    this.closed = true
    for (const sessionId of [...this.inflight.keys()]) this.cancelSession(sessionId)
  }

  private config() {
    try {
      return normalizePredictionConfig(this.readConfig())
    } catch {
      return normalizePredictionConfig(undefined)
    }
  }

  async predict(body: PredictionRequestBody, callerSignal?: AbortSignal): Promise<string[]> {
    if (this.closed) return []
    const initialConfig = this.config()
    if (!initialConfig.promptPrediction) return []
    const session = this.deps.getSession(body.sessionId)
    if (session === undefined) return []
    if (session.header?.agentPreset !== LIANGSHEN_PRESET_ID) return []

    this.cancelSession(body.sessionId)
    const local = new AbortController()
    const timeout = new AbortController()
    const timer = setTimeout(() => { timeout.abort() }, this.timeoutMs)
    const signal = AbortSignal.any([local.signal, timeout.signal, ...(callerSignal === undefined ? [] : [callerSignal])])
    const startedSeq = session.seq
    const entry: InflightEntry = { id: ++this.requestSeq, controller: local, startedSeq }
    this.inflight.set(body.sessionId, entry)

    try {
      signal.throwIfAborted()
      if (body.expectedSeq !== undefined && body.expectedSeq !== startedSeq) return []

      const seqAtStart = session.seq
      if (session.readEvents !== undefined) {
        const from = Math.max(0, seqAtStart - 500)
        const events = await withAbort(session.readEvents(from, seqAtStart), signal)
        if (signal.aborted || session.seq !== seqAtStart) return []
        if (!hasSettledTurn(events)) return []
      }

      const items = buildPredictionContext(session.deriveMessages())
      if (items.length === 0) return []
      const route = session.requestHeader?.()?.config
      const provider = route?.provider
      const model = route?.model
      if (typeof provider !== 'string' || provider === '' || typeof model !== 'string' || model === '') return []
      const llm = this.deps.getLlm()
      if (llm === undefined || typeof llm.prepareCall !== 'function') return []

      const limit = clampCandidateCount(Math.min(initialConfig.predictionCandidates, body.limit ?? initialConfig.predictionCandidates))
      const prompt = buildPredictionPrompt(items, limit)
      signal.throwIfAborted()

      const prepared = await withAbort(
        llm.prepareCall({ provider, model, maxTokens: PREDICTION_MAX_OUTPUT_TOKENS }, signal),
        signal,
      )
      signal.throwIfAborted()

      const options: GenerateOptions = {
        ...prepared.config,
        system: prompt.system,
        messages: [{ role: 'user', content: [{ type: 'text', text: prompt.userText }] }],
        signal,
      }

      let text = ''
      let finishKind: string | undefined
      const consume = async (): Promise<void> => {
        for await (const chunk of prepared.stream(options)) {
          signal.throwIfAborted()
          if (chunk.type === 'text-delta') {
            text += chunk.text
            if (text.length > PREDICTION_MAX_RESPONSE_CHARS) throw abortError()
          } else if (chunk.type === 'finish') {
            finishKind = chunk.reason?.kind
          }
        }
      }
      const work = consume()
      void work.catch(() => {})
      await withAbort(work, signal).catch(() => undefined)
      if (signal.aborted) return []
      if (finishKind !== 'stop') return []
      if (session.seq !== seqAtStart) return []
      const current = this.inflight.get(body.sessionId)
      if (current !== entry) return []
      if (!this.config().promptPrediction) return []
      return parsePredictionResponse(text, limit)
    } catch {
      return []
    } finally {
      clearTimeout(timer)
      if (this.inflight.get(body.sessionId) === entry) this.inflight.delete(body.sessionId)
    }
  }
}

function writeJson(res: ServerResponse, status: number, body: PredictionResponseBody): void {
  if (res.writableEnded) return
  res.writeHead(status, JSON_HEADERS)
  res.end(JSON.stringify(body))
}

function refuse(res: ServerResponse, status: number, error: PredictionErrorCode): void {
  writeJson(res, status, { ok: false, error })
}

async function readBody(req: IncomingMessage, signal: AbortSignal): Promise<unknown> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const raw of req) {
    signal.throwIfAborted()
    const buffer = Buffer.isBuffer(raw) ? raw : Buffer.from(String(raw))
    size += buffer.length
    if (size > PREDICTION_BODY_LIMIT_BYTES) {
      const error = new Error('body_too_large') as Error & { code: string }
      error.code = 'body_too_large'
      throw error
    }
    chunks.push(buffer)
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown
}

export function createPredictionRoute(controller: PredictionHostController): WebRoute {
  return {
    kind: 'exact',
    path: PREDICTION_ROUTE_PATH,
    auth: 'required',
    handler: async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
      if (req.method !== 'POST') {
        refuse(res, 405, 'method_not_allowed')
        return
      }
      const contentType = (req.headers['content-type'] ?? '').split(';')[0]?.trim().toLowerCase()
      if (contentType !== 'application/json') {
        refuse(res, 415, 'unsupported_media_type')
        return
      }
      const declaredLength = Number(req.headers['content-length'] ?? 0)
      if (Number.isFinite(declaredLength) && declaredLength > PREDICTION_BODY_LIMIT_BYTES) {
        refuse(res, 413, 'body_too_large')
        return
      }

      const clientAbort = new AbortController()
      const onClose = (): void => {
        if (!res.writableEnded) clientAbort.abort()
      }
      const onAborted = (): void => { clientAbort.abort() }
      res.on('close', onClose)
      req.on('aborted', onAborted)
      try {
        const raw = await readBody(req, clientAbort.signal)
        const parsed = parsePredictionRequestBody(raw)
        if (parsed === undefined) {
          refuse(res, 400, 'invalid_request')
          return
        }
        const candidates = await controller.predict(parsed, clientAbort.signal)
        if (clientAbort.signal.aborted || res.writableEnded) return
        writeJson(res, 200, { ok: true, candidates })
      } catch (error) {
        if (clientAbort.signal.aborted || res.writableEnded) return
        if (error instanceof SyntaxError) refuse(res, 400, 'invalid_request')
        else if ((error as { code?: unknown })?.code === 'body_too_large') refuse(res, 413, 'body_too_large')
        else writeJson(res, 500, { ok: false, error: 'internal_error' })
      } finally {
        res.off('close', onClose)
        req.off('aborted', onAborted)
      }
    },
  }
}

function safeGet<T>(ctx: Context, name: string): T | undefined {
  try {
    return ctx.get(name) as T | undefined
  } catch {
    return undefined
  }
}

export function installPredictionHost(
  ctx: Context,
  readConfig: PredictionConfigReader,
  options: PredictionHostOptions = {},
): PredictionHostController {
  const getSession = options.getSession ?? ((sessionId: string): PredictionSessionLike | undefined => {
    try {
      const sessionsStore = safeGet<{ get(id: SessionId): Session | undefined }>(ctx, 'sessions')
      return sessionsStore?.get(sessionId as SessionId) as PredictionSessionLike | undefined
    } catch {
      return undefined
    }
  })
  const getLlm = options.getLlm ?? (() => {
    const llm = safeGet<PredictionLlmLike>(ctx, 'llm')
    return llm !== undefined && typeof llm.prepareCall === 'function' ? llm : undefined
  })
  const getWebServer = options.getWebServer ?? (() => {
    const server = safeGet<PredictionWebServerLike>(ctx, 'webServer')
    return server !== undefined && typeof server.register === 'function' ? server : undefined
  })
  const subscribeSessionEvent = options.subscribeSessionEvent ?? ((listener: (sessionId: string) => void): (() => void) => {
    try {
      const off = ctx.on('session/event', (session: Session) => {
        if (session !== undefined && typeof session.id === 'string') listener(session.id)
      })
      return () => { off() }
    } catch {
      return () => {}
    }
  })

  const warn = options.warn ?? ((message: string): void => {
    try {
      ctx.logger?.warn?.(message)
    } catch {
    }
  })

  const controller = new PredictionHostController(readConfig, {
    getSession,
    getLlm,
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    warn,
  })

  let routeDisposer: (() => void) | undefined
  let routeRegistered = false
  const tryRegisterRoute = (server: PredictionWebServerLike | undefined): void => {
    if (routeRegistered || server === undefined) return
    try {
      routeDisposer = server.register(createPredictionRoute(controller))
      routeRegistered = true
    } catch {
      routeDisposer = undefined
      warn('dsh-liangshen: prediction HTTP route could not be registered')
    }
  }

  let eventDisposer: (() => void) | undefined
  try {
    eventDisposer = subscribeSessionEvent(sessionId => { controller.cancelSession(sessionId) })
  } catch {
    eventDisposer = undefined
  }
  tryRegisterRoute(getWebServer())
  if (!routeRegistered && options.getWebServer === undefined) {
    try {
      ctx.inject(['webServer'], (scope: Context) => {
        tryRegisterRoute(safeGet<PredictionWebServerLike>(scope, 'webServer'))
        return () => {}
      })
    } catch {
    }
  }

  const teardown = (): void => {
    eventDisposer?.()
    eventDisposer = undefined
    try {
      routeDisposer?.()
    } catch {
    }
    routeDisposer = undefined
    controller.dispose()
  }

  try {
    ctx.effect(() => teardown, 'liangshen: prompt prediction host')
  } catch {
    return controller
  }
  return controller
}
