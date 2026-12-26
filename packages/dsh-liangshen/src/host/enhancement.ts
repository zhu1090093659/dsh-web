import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-host-webserver'
import type { WebRoute } from '@deepseek-ai/dsh-host-webserver'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import type { Session, SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-session'
import { LIANGSHEN_PRESET_ID } from '../core/lever.ts'
import { parsePredictionModelRoute } from '../core/prediction.ts'
import {
  ENHANCEMENT_BODY_LIMIT_BYTES,
  ENHANCEMENT_MAX_DRAFT_CHARS,
  ENHANCEMENT_MAX_OUTPUT_TOKENS,
  ENHANCEMENT_MAX_RESPONSE_CHARS,
  ENHANCEMENT_ROUTE_PATH,
  ENHANCEMENT_TIMEOUT_MS,
  buildEnhancementPrompt,
  cleanEnhancedOutput,
  normalizeEnhancementConfig,
  parseEnhancementRequestBody,
  type EnhancementConfigReader,
  type EnhancementErrorCode,
  type EnhancementRequestBody,
  type EnhancementResponseBody,
} from '../core/enhancement.ts'

export interface EnhancementSessionLike {
  readonly id: string
  readonly header?: { readonly agentPreset?: string | undefined } | undefined
  requestHeader?(): { config?: { provider?: string; model?: string } } | undefined
}

export interface PreparedEnhancementCall {
  readonly config: Partial<Omit<GenerateOptions, 'messages'>> & { provider: string; model: string }
  stream(options: GenerateOptions): AsyncIterable<StreamChunk>
}

export interface EnhancementLlmLike {
  prepareCall(
    config: { provider: string; model: string; maxTokens?: number },
    signal?: AbortSignal,
  ): Promise<PreparedEnhancementCall>
}

export interface EnhancementWebServerLike {
  register(route: WebRoute): () => void
}

export interface EnhancementHostOptions {
  readonly getSession?: (sessionId: string) => EnhancementSessionLike | undefined
  readonly getRoute?: (sessionId: string) => { provider?: string; model?: string } | undefined
  readonly getLlm?: () => EnhancementLlmLike | undefined
  readonly getWebServer?: () => EnhancementWebServerLike | undefined
  readonly timeoutMs?: number
  readonly maxDraftChars?: number
  readonly warn?: (message: string) => void
}

interface InflightEntry {
  readonly id: number
  readonly controller: AbortController
}

const JSON_HEADERS = {
  'content-type': 'application/json; charset=utf-8',
  'cache-control': 'no-store',
  'referrer-policy': 'no-referrer',
} as const

function abortError(): Error {
  return new Error('enhancement aborted')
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
        reject(error instanceof Error ? error : abortError())
      },
    )
  })
}

export class EnhancementHostController {
  private readonly inflight = new Map<string, InflightEntry>()
  private requestSeq = 0
  private closed = false
  private readonly timeoutMs: number
  readonly maxDraftChars: number

  constructor(
    private readonly readConfig: EnhancementConfigReader,
    private readonly deps: Required<Pick<EnhancementHostOptions, 'getSession' | 'getLlm'>> & Pick<EnhancementHostOptions, 'getRoute' | 'timeoutMs' | 'maxDraftChars' | 'warn'>,
  ) {
    this.timeoutMs = deps.timeoutMs !== undefined && deps.timeoutMs > 0 ? deps.timeoutMs : ENHANCEMENT_TIMEOUT_MS
    this.maxDraftChars = deps.maxDraftChars !== undefined && deps.maxDraftChars > 0
      ? Math.min(deps.maxDraftChars, ENHANCEMENT_MAX_DRAFT_CHARS)
      : ENHANCEMENT_MAX_DRAFT_CHARS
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
      return normalizeEnhancementConfig(this.readConfig())
    } catch {
      return normalizeEnhancementConfig(undefined)
    }
  }

  async enhance(body: EnhancementRequestBody, callerSignal?: AbortSignal): Promise<string> {
    if (this.closed) return ''
    const config = this.config()
    if (!config.promptEnhancement) return ''
    const parsed = parseEnhancementRequestBody(body, this.maxDraftChars)
    if (parsed === undefined) return ''
    const session = this.deps.getSession(parsed.sessionId)
    if (session === undefined) return ''
    if (session.header?.agentPreset !== LIANGSHEN_PRESET_ID) return ''

    this.cancelSession(parsed.sessionId)
    const local = new AbortController()
    const timeout = new AbortController()
    const timer = setTimeout(() => { timeout.abort() }, this.timeoutMs)
    const signal = AbortSignal.any([local.signal, timeout.signal, ...(callerSignal === undefined ? [] : [callerSignal])])
    const entry: InflightEntry = { id: ++this.requestSeq, controller: local }
    this.inflight.set(parsed.sessionId, entry)

    try {
      signal.throwIfAborted()
      const configuredRoute = config.enhancementModel === '' ? undefined : parsePredictionModelRoute(config.enhancementModel)
      const route = config.enhancementModel !== ''
        ? configuredRoute
        : this.deps.getRoute?.(parsed.sessionId) ?? session.requestHeader?.()?.config
      const provider = route?.provider
      const model = route?.model
      if (typeof provider !== 'string' || provider === '' || typeof model !== 'string' || model === '') return ''
      const llm = this.deps.getLlm()
      if (llm === undefined || typeof llm.prepareCall !== 'function') return ''

      const prompt = buildEnhancementPrompt(parsed.draft)
      signal.throwIfAborted()
      const prepared = await withAbort(
        llm.prepareCall({ provider, model, maxTokens: ENHANCEMENT_MAX_OUTPUT_TOKENS }, signal),
        signal,
      )
      signal.throwIfAborted()

      const options: GenerateOptions = {
        ...prepared.config,
        provider,
        model,
        maxTokens: ENHANCEMENT_MAX_OUTPUT_TOKENS,
        tools: [],
        system: prompt.system,
        messages: [{ role: 'user', content: [{ type: 'text', text: prompt.userText }] }],
        signal,
      }

      let text = ''
      let finishKind: string | undefined
      let streamFailed = false
      const consume = async (): Promise<void> => {
        for await (const chunk of prepared.stream(options)) {
          signal.throwIfAborted()
          if (chunk.type === 'text-delta') {
            text += chunk.text
            if (text.length > ENHANCEMENT_MAX_RESPONSE_CHARS) {
              local.abort()
              throw abortError()
            }
          } else if (chunk.type === 'finish') {
            finishKind = chunk.reason?.kind
          }
        }
      }
      try {
        const work = consume()
        void work.catch(() => {})
        await withAbort(work, signal)
      } catch {
        streamFailed = true
      }
      if (streamFailed || signal.aborted) return ''
      if (finishKind !== 'stop') return ''
      if (this.inflight.get(parsed.sessionId) !== entry) return ''
      const currentConfig = this.config()
      if (!currentConfig.promptEnhancement || currentConfig.enhancementModel !== config.enhancementModel) return ''
      if (session.header?.agentPreset !== LIANGSHEN_PRESET_ID) return ''
      return cleanEnhancedOutput(text, ENHANCEMENT_MAX_RESPONSE_CHARS)
    } catch {
      return ''
    } finally {
      clearTimeout(timer)
      if (this.inflight.get(parsed.sessionId) === entry) this.inflight.delete(parsed.sessionId)
    }
  }
}

function writeJson(res: ServerResponse, status: number, body: EnhancementResponseBody): void {
  if (res.writableEnded) return
  res.writeHead(status, JSON_HEADERS)
  res.end(JSON.stringify(body))
}

function refuse(res: ServerResponse, status: number, error: EnhancementErrorCode): void {
  writeJson(res, status, { ok: false, error })
}

async function readBody(req: IncomingMessage, signal: AbortSignal): Promise<unknown> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const raw of req) {
    signal.throwIfAborted()
    const buffer = Buffer.isBuffer(raw) ? raw : Buffer.from(String(raw))
    size += buffer.length
    if (size > ENHANCEMENT_BODY_LIMIT_BYTES) {
      const error = new Error('body_too_large') as Error & { code: string }
      error.code = 'body_too_large'
      throw error
    }
    chunks.push(buffer)
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown
}

export function createEnhancementRoute(controller: EnhancementHostController): WebRoute {
  return {
    kind: 'exact',
    path: ENHANCEMENT_ROUTE_PATH,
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
      if (Number.isFinite(declaredLength) && declaredLength > ENHANCEMENT_BODY_LIMIT_BYTES) {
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
        const parsed = parseEnhancementRequestBody(raw, controller.maxDraftChars)
        if (parsed === undefined) {
          refuse(res, 400, 'invalid_request')
          return
        }
        const enhanced = await controller.enhance(parsed, clientAbort.signal)
        if (clientAbort.signal.aborted || res.writableEnded) return
        writeJson(res, 200, { ok: true, enhanced })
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

export function installEnhancementHost(
  ctx: Context,
  readConfig: EnhancementConfigReader,
  options: EnhancementHostOptions = {},
): EnhancementHostController {
  const getSession = options.getSession ?? ((sessionId: string): EnhancementSessionLike | undefined => {
    try {
      const sessionsStore = safeGet<{ get(id: SessionId): Session | undefined }>(ctx, 'sessions')
      return sessionsStore?.get(sessionId as SessionId) as unknown as EnhancementSessionLike | undefined
    } catch {
      return undefined
    }
  })
  const getLlm = options.getLlm ?? (() => {
    const llm = safeGet<EnhancementLlmLike>(ctx, 'llm')
    return llm !== undefined && typeof llm.prepareCall === 'function' ? llm : undefined
  })
  const getRoute = options.getRoute ?? ((sessionId: string): { provider?: string; model?: string } | undefined => {
    try {
      const agents = safeGet<{
        get(id: SessionId): { model?: { current?(): { provider?: string; model?: string } | undefined } } | undefined
      }>(ctx, 'agents')
      return agents?.get(sessionId as SessionId)?.model?.current?.()
    } catch {
      return undefined
    }
  })
  const getWebServer = options.getWebServer ?? (() => {
    const server = safeGet<EnhancementWebServerLike>(ctx, 'webServer')
    return server !== undefined && typeof server.register === 'function' ? server : undefined
  })

  const warn = options.warn ?? ((message: string): void => {
    try {
      ctx.logger?.warn?.(message)
    } catch {
    }
  })

  const controller = new EnhancementHostController(readConfig, {
    getSession,
    getLlm,
    getRoute,
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    ...(options.maxDraftChars === undefined ? {} : { maxDraftChars: options.maxDraftChars }),
    warn,
  })

  let routeDisposer: (() => void) | undefined
  let routeRegistered = false
  const tryRegisterRoute = (server: EnhancementWebServerLike | undefined): void => {
    if (routeRegistered || server === undefined) return
    try {
      routeDisposer = server.register(createEnhancementRoute(controller))
      routeRegistered = true
    } catch {
      routeDisposer = undefined
      warn('dsh-liangshen: enhancement HTTP route could not be registered')
    }
  }

  tryRegisterRoute(getWebServer())
  if (!routeRegistered && options.getWebServer === undefined) {
    try {
      ctx.inject(['webServer'], (scope: Context) => {
        tryRegisterRoute(safeGet<EnhancementWebServerLike>(scope, 'webServer'))
        return () => {}
      })
    } catch {
    }
  }

  const teardown = (): void => {
    try {
      routeDisposer?.()
    } catch {
    }
    routeDisposer = undefined
    controller.dispose()
  }

  try {
    ctx.effect(() => teardown, 'liangshen: prompt enhancement host')
  } catch {
    return controller
  }
  return controller
}
