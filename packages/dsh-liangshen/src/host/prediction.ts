import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-host-webserver'
import type { WebRoute } from '@deepseek-ai/dsh-host-webserver'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import type { Session, SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-session'
import { LIANGSHEN_PRESET_ID } from '../core/lever.ts'
import {
  PREDICTION_MODEL_CATALOG_MAX_MODELS,
  PREDICTION_MODEL_CATALOG_MAX_PROVIDERS,
  PREDICTION_MODEL_CATALOG_TIMEOUT_MS,
  PREDICTION_MODEL_ROUTE_PATH,
  PREDICTION_BODY_LIMIT_BYTES,
  PREDICTION_HISTORY_MAX_SNIPPETS,
  PREDICTION_HISTORY_QUERY_MAX_CHARS,
  PREDICTION_HISTORY_SEARCH_LIMIT,
  PREDICTION_HISTORY_SNIPPET_MAX_CHARS,
  PREDICTION_HISTORY_TIMEOUT_MS,
  PREDICTION_HISTORY_TOTAL_MAX_CHARS,
  PREDICTION_MAX_OUTPUT_TOKENS,
  PREDICTION_MAX_RESPONSE_CHARS,
  PREDICTION_ROUTE_PATH,
  PREDICTION_TIMEOUT_MS,
  buildPredictionContext,
  buildPredictionPrompt,
  buildPredictionQuery,
  clampCandidateCount,
  hasAssistantReplyText,
  isCompletedTurnEndReason,
  isNonHumanPredictionText,
  isValidPredictionProviderId,
  readTurnEndReason,
  normalizePredictionConfig,
  normalizePredictionModelOptions,
  parsePredictionRequestBody,
  parsePredictionModelRoute,
  parsePredictionResponse,
  type PredictionConfigReader,
  type PredictionErrorCode,
  type PredictionModelCatalogBody,
  type PredictionModelOption,
  type PredictionRequestBody,
  type PredictionResponseBody,
} from '../core/prediction.ts'

export interface PredictionSessionLike {
  readonly id: string
  readonly seq: number
  readonly header?: { readonly agentPreset?: string; readonly cwd?: string }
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
  listProviders?(): unknown
  listModels?(provider: string): Promise<unknown>
}

export interface PredictionWebServerLike {
  register(route: WebRoute): () => void
}

export interface PredictionSessionQueryHitLike {
  readonly header?: {
    readonly id?: string
    readonly cwd?: string
    readonly origin?: string
    readonly delegationDepth?: number
  }
  readonly bestMatch?: {
    readonly sessionId?: string
    readonly type?: string
    readonly surface?: string
    readonly snippet?: string
  }
}

export interface PredictionSessionQueryLike {
  searchSessions(
    request: {
      readonly query: string
      readonly sessionFilters?: readonly { readonly kind: 'cwd'; readonly values: readonly (string | null)[] }[]
      readonly eventFilters?: readonly { readonly kind: 'type'; readonly values: readonly string[] }[]
      readonly limit?: number
    },
    exec?: { readonly signal?: AbortSignal },
  ): Promise<{ readonly items?: readonly PredictionSessionQueryHitLike[] }>
}

const HISTORY_SECRET_RE = /(?:\bBearer\s+[A-Za-z0-9._~+/=-]{8,}|\bsk-(?:ant-)?[A-Za-z0-9_-]{12,}|\bgh[pousr]_[A-Za-z0-9]{20,}|\bgithub_pat_[A-Za-z0-9_]{20,}|\bxox[baprs]-[A-Za-z0-9-]{10,}|\bAKIA[0-9A-Z]{16}|\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}|-----BEGIN [A-Z ]*PRIVATE KEY-----|(?:api[_-]?key|apikey|secret|password|passwd|access[_-]?token|auth[_-]?token|token|private[_-]?key)\s*[:=]\s*["'`]?[A-Za-z0-9._~+/=-]{8,})/i

export function isSensitiveHistoryText(text: string): boolean {
  return HISTORY_SECRET_RE.test(text)
}

export interface PredictionSessionSearchLike {
  search(
    request: {
      readonly query: string
      readonly scope?: { readonly kind: 'workspace'; readonly paths: readonly string[] }
      readonly fields?: readonly string[]
      readonly origins?: readonly (string | null)[]
      readonly parentSessions?: readonly (string | null)[]
      readonly excludeSessionIds?: readonly string[]
      readonly limit?: number
    },
    options?: { readonly signal?: AbortSignal },
  ): Promise<{
    readonly items?: readonly {
      readonly sessionId?: string
      readonly cwd?: string
      readonly parentSession?: string
      readonly match?: { readonly field?: string; readonly snippet?: string }
    }[]
  }>
}

export interface PredictionHostOptions {
  readonly getSession?: (sessionId: string) => PredictionSessionLike | undefined
  readonly getSessionQuery?: () => PredictionSessionQueryLike | undefined
  readonly getSessionSearch?: () => PredictionSessionSearchLike | undefined
  readonly getRoute?: (sessionId: string) => { provider?: string; model?: string } | undefined
  readonly getLlm?: () => PredictionLlmLike | undefined
  readonly getWebServer?: () => PredictionWebServerLike | undefined
  readonly subscribeSessionEvent?: (listener: (sessionId: string) => void) => () => void
  readonly timeoutMs?: number
  readonly catalogTimeoutMs?: number
  readonly historyTimeoutMs?: number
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
  return lastEnd >= 0 && lastEnd > lastStart && isCompletedTurnEndReason(readTurnEndReason(events[lastEnd]))
}

function modelSelectionRoute(session: PredictionSessionLike): { provider: string; model: string } | undefined {
  try {
    const values = (session as unknown as { projectionValues?: { modelSelection?: unknown } }).projectionValues
    const proj = values?.modelSelection
    if (proj === null || typeof proj !== 'object') return undefined
    const record = proj as { next?: unknown; lastUsed?: unknown }
    for (const candidate of [record.next, record.lastUsed]) {
      if (candidate === null || typeof candidate !== 'object') continue
      const pair = candidate as { provider?: unknown; model?: unknown }
      if (typeof pair.provider === 'string' && pair.provider !== '' && typeof pair.model === 'string' && pair.model !== '') {
        return { provider: pair.provider, model: pair.model }
      }
    }
  } catch {
  }
  return undefined
}

/** Bounds a promise by deadline and abort signal even when the underlying provider ignores cancellation. */
export function withDeadline<T>(work: Promise<T>, timeoutMs: number, signal?: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false
    const cleanup = (): void => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
    }
    const finishReject = (error: Error): void => {
      if (settled) return
      settled = true
      cleanup()
      reject(error)
    }
    const timer = setTimeout(() => { finishReject(new Error('deadline exceeded')) }, timeoutMs)
    const onAbort = (): void => { finishReject(abortError()) }
    if (signal !== undefined) {
      if (signal.aborted) {
        finishReject(abortError())
        return
      }
      signal.addEventListener('abort', onAbort, { once: true })
    }
    work.then(
      (value) => {
        if (settled) return
        settled = true
        cleanup()
        resolve(value)
      },
      () => { finishReject(new Error('work failed')) },
    )
  })
}

export class PredictionHostController {
  private readonly inflight = new Map<string, InflightEntry>()
  private readonly catalogInflight = new Set<AbortController>()
  private requestSeq = 0
  private closed = false
  private readonly timeoutMs: number
  private readonly catalogTimeoutMs: number
  private readonly historyTimeoutMs: number

  constructor(
    private readonly readConfig: PredictionConfigReader,
    private readonly deps: Required<Pick<PredictionHostOptions, 'getSession' | 'getLlm'>> & Pick<PredictionHostOptions, 'getRoute' | 'getSessionQuery' | 'getSessionSearch' | 'catalogTimeoutMs' | 'timeoutMs' | 'historyTimeoutMs' | 'warn'>,
  ) {
    this.timeoutMs = deps.timeoutMs !== undefined && deps.timeoutMs > 0 ? deps.timeoutMs : PREDICTION_TIMEOUT_MS
    this.historyTimeoutMs = deps.historyTimeoutMs !== undefined && deps.historyTimeoutMs > 0
      ? Math.min(PREDICTION_HISTORY_TIMEOUT_MS, deps.historyTimeoutMs)
      : PREDICTION_HISTORY_TIMEOUT_MS
    this.catalogTimeoutMs = deps.catalogTimeoutMs !== undefined && deps.catalogTimeoutMs > 0
      ? deps.catalogTimeoutMs
      : PREDICTION_MODEL_CATALOG_TIMEOUT_MS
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
    for (const controller of this.catalogInflight) controller.abort()
    this.catalogInflight.clear()
  }

  private config() {
    try {
      return normalizePredictionConfig(this.readConfig())
    } catch {
      return normalizePredictionConfig(undefined)
    }
  }

  /** Reads configured provider models live with a per-provider deadline; partial failures keep surviving models. */
  async modelCatalog(callerSignal?: AbortSignal): Promise<{ models: PredictionModelOption[]; partial: boolean }> {
    const llm = this.deps.getLlm()
    if (this.closed || callerSignal?.aborted === true || llm === undefined || typeof llm.listProviders !== 'function' || typeof llm.listModels !== 'function') {
      throw new Error('prediction model catalog unavailable')
    }
    const local = new AbortController()
    const onCallerAbort = (): void => { local.abort() }
    callerSignal?.addEventListener('abort', onCallerAbort, { once: true })
    this.catalogInflight.add(local)
    try {
      const rawProviders: unknown = llm.listProviders()
      if (!Array.isArray(rawProviders)) throw new Error('prediction provider list unavailable')
      const providers: string[] = []
      const seenProviders = new Set<string>()
      for (const entry of rawProviders) {
        const id = entry !== null && typeof entry === 'object' ? (entry as { id?: unknown }).id : undefined
        if (!isValidPredictionProviderId(id) || seenProviders.has(id)) continue
        seenProviders.add(id)
        providers.push(id)
        if (providers.length >= PREDICTION_MODEL_CATALOG_MAX_PROVIDERS) break
      }
      if (providers.length === 0) return { models: [], partial: false }

      const settled = await Promise.all(providers.map(async (provider) => {
        try {
          const rawModels = await withDeadline(Promise.resolve().then(() => llm.listModels?.(provider)), this.catalogTimeoutMs, local.signal)
          return { ok: true as const, provider, models: Array.isArray(rawModels) ? rawModels : [] }
        } catch {
          return { ok: false as const, provider }
        }
      }))
      if (local.signal.aborted || this.closed) throw new Error('prediction model catalog aborted')

      const failedCount = settled.filter(item => !item.ok).length
      if (failedCount === providers.length) throw new Error('prediction model catalog read failed')

      const collected: unknown[] = []
      for (const item of settled) {
        if (!item.ok) continue
        for (const modelEntry of item.models.slice(0, PREDICTION_MODEL_CATALOG_MAX_MODELS)) {
          if (modelEntry === null || typeof modelEntry !== 'object') continue
          const record = modelEntry as { id?: unknown; name?: unknown }
          const label = typeof record.name === 'string' && record.name.trim() !== '' ? record.name : ''
          collected.push({ provider: item.provider, model: record.id, label })
        }
      }
      return { models: normalizePredictionModelOptions(collected), partial: failedCount > 0 }
    } finally {
      this.catalogInflight.delete(local)
      callerSignal?.removeEventListener('abort', onCallerAbort)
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
      if (items.length === 0 || !hasAssistantReplyText(items)) return []
      let provider: string
      let model: string
      if (initialConfig.predictionModel !== '') {
        const override = parsePredictionModelRoute(initialConfig.predictionModel)
        if (override === undefined) return []
        provider = override.provider
        model = override.model
      } else {
        const route = this.deps.getRoute?.(session.id) ?? modelSelectionRoute(session) ?? session.requestHeader?.()?.config
        const sessionProvider = route?.provider
        const sessionModel = route?.model
        if (typeof sessionProvider !== 'string' || sessionProvider === '' || typeof sessionModel !== 'string' || sessionModel === '') return []
        provider = sessionProvider
        model = sessionModel
      }
      const llm = this.deps.getLlm()
      if (llm === undefined || typeof llm.prepareCall !== 'function') return []

      const limit = clampCandidateCount(Math.min(initialConfig.predictionCandidates, body.limit ?? initialConfig.predictionCandidates))
      const historySnippets = initialConfig.predictionHistoryReference
        ? await this.collectHistorySnippets(session, items, signal)
        : []
      if (signal.aborted) return []
      const prompt = buildPredictionPrompt(items, limit, {
        ...(historySnippets.length === 0 ? {} : { historySnippets }),
        ...(body.feedback === undefined ? {} : { feedback: body.feedback }),
      })
      signal.throwIfAborted()

      const prepared = await withAbort(
        llm.prepareCall({ provider, model, maxTokens: PREDICTION_MAX_OUTPUT_TOKENS }, signal),
        signal,
      )
      signal.throwIfAborted()

      const options: GenerateOptions = {
        ...prepared.config,
        provider,
        model,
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

  private async collectHistorySnippets(
    session: PredictionSessionLike,
    items: readonly { readonly role: 'user' | 'assistant'; readonly text: string }[],
    signal: AbortSignal,
  ): Promise<string[]> {
    const currentCwd = session.header?.cwd
    if (typeof currentCwd !== 'string' || currentCwd.trim() === '') return []
    const query = buildPredictionQuery(items).slice(0, PREDICTION_HISTORY_QUERY_MAX_CHARS)
    if (query === '') return []
    try {
      const snippets: string[] = []
      const seen = new Set<string>()
      let totalChars = 0
      const append = (raw: unknown): void => {
        if (snippets.length >= PREDICTION_HISTORY_MAX_SNIPPETS || totalChars >= PREDICTION_HISTORY_TOTAL_MAX_CHARS) return
        if (typeof raw !== 'string') return
        const clean = raw.replace(/\s+/g, ' ').trim()
        if (clean === '' || seen.has(clean) || isNonHumanPredictionText(clean) || isSensitiveHistoryText(clean)) return
        const bounded = clean.slice(0, PREDICTION_HISTORY_SNIPPET_MAX_CHARS)
        if (totalChars + bounded.length > PREDICTION_HISTORY_TOTAL_MAX_CHARS) return
        seen.add(clean)
        snippets.push(bounded)
        totalChars += bounded.length
      }
      const sessionSearch = this.deps.getSessionSearch?.()
      if (sessionSearch !== undefined && typeof sessionSearch.search === 'function') {
        const result = await withDeadline(
          Promise.resolve().then(() => sessionSearch.search({
            query,
            scope: { kind: 'workspace', paths: [currentCwd] },
            fields: ['prompt', 'response'],
            origins: [null],
            parentSessions: [null],
            excludeSessionIds: [session.id],
            limit: PREDICTION_HISTORY_SEARCH_LIMIT,
          }, { signal })),
          this.historyTimeoutMs,
          signal,
        )
        signal.throwIfAborted()
        if (result === null || typeof result !== 'object' || !Array.isArray(result.items)) return []
        for (const hit of result.items) {
          if (snippets.length >= PREDICTION_HISTORY_MAX_SNIPPETS || totalChars >= PREDICTION_HISTORY_TOTAL_MAX_CHARS) break
          if (hit === undefined || hit === null || typeof hit.sessionId !== 'string' || hit.sessionId === '' || hit.sessionId === session.id) continue
          if (hit.cwd !== currentCwd) continue
          if (typeof hit.parentSession === 'string' && hit.parentSession !== '') continue
          const match = hit.match
          if (match === undefined || match === null || (match.field !== 'prompt' && match.field !== 'response')) continue
          append(match.snippet)
        }
        return snippets
      }
      const sessionQuery = this.deps.getSessionQuery?.()
      if (sessionQuery === undefined || typeof sessionQuery.searchSessions !== 'function') return []
      const page = await withDeadline(
        Promise.resolve().then(() => sessionQuery.searchSessions({
          query,
          sessionFilters: [{ kind: 'cwd', values: [currentCwd] }],
          eventFilters: [{ kind: 'type', values: ['user/message', 'assistant/message'] }],
          limit: PREDICTION_HISTORY_SEARCH_LIMIT,
        }, { signal })),
        this.historyTimeoutMs,
        signal,
      )
      signal.throwIfAborted()
      if (page === null || typeof page !== 'object' || !Array.isArray(page.items)) return []
      for (const hit of page.items) {
        if (snippets.length >= PREDICTION_HISTORY_MAX_SNIPPETS || totalChars >= PREDICTION_HISTORY_TOTAL_MAX_CHARS) break
        const header = hit?.header
        if (header === undefined || header === null) continue
        if (typeof header.id !== 'string' || header.id === '' || header.id === session.id) continue
        if (header.cwd !== currentCwd) continue
        if (typeof header.origin === 'string' && header.origin !== '') continue
        if (typeof header.delegationDepth === 'number' && header.delegationDepth > 0) continue
        const best = hit.bestMatch
        if (best === undefined || best === null) continue
        if (best.sessionId !== undefined && best.sessionId !== header.id) continue
        if (best.type !== 'user/message' && best.type !== 'assistant/message') continue
        if (best.surface !== undefined && best.surface !== 'current') continue
        append(best.snippet)
      }
      return snippets
    } catch {
      if (signal.aborted) signal.throwIfAborted()
      return []
    }
  }
}

function writeJson(res: ServerResponse, status: number, body: PredictionResponseBody | PredictionModelCatalogBody): void {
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

export function createPredictionModelCatalogRoute(controller: PredictionHostController): WebRoute {
  return {
    kind: 'exact',
    path: PREDICTION_MODEL_ROUTE_PATH,
    auth: 'required',
    handler: async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
      if (req.method !== 'GET') {
        refuse(res, 405, 'method_not_allowed')
        return
      }
      const clientAbort = new AbortController()
      const onClose = (): void => { if (!res.writableEnded) clientAbort.abort() }
      const onAborted = (): void => { clientAbort.abort() }
      res.on('close', onClose)
      req.on('aborted', onAborted)
      try {
        const catalog = await controller.modelCatalog(clientAbort.signal)
        if (clientAbort.signal.aborted || res.writableEnded) return
        writeJson(res, 200, {
          ok: true,
          models: catalog.models,
          ...(catalog.partial ? { partial: true as const } : {}),
        })
      } catch {
        if (clientAbort.signal.aborted || res.writableEnded) return
        refuse(res, 500, 'internal_error')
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
  const getRoute = options.getRoute ?? ((sessionId: string): { provider?: string; model?: string } | undefined => {
    try {
      const agents = safeGet<{
        get(id: SessionId): { model?: { current?(): { provider?: string; model?: string } | undefined } } | undefined
      }>(ctx, 'agents')
      const current = agents?.get(sessionId as SessionId)?.model?.current?.()
      if (typeof current?.provider === 'string' && current.provider !== '' && typeof current.model === 'string' && current.model !== '') {
        return { provider: current.provider, model: current.model }
      }
    } catch {
    }
    return undefined
  })
  const getSessionQuery = options.getSessionQuery ?? (() => safeGet<PredictionSessionQueryLike>(ctx, 'sessionQuery'))
  const getSessionSearch = options.getSessionSearch ?? (() => safeGet<PredictionSessionSearchLike>(ctx, 'sessionSearch'))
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
    getRoute,
    getSessionQuery,
    getSessionSearch,
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    ...(options.historyTimeoutMs === undefined ? {} : { historyTimeoutMs: options.historyTimeoutMs }),
    ...(options.catalogTimeoutMs === undefined ? {} : { catalogTimeoutMs: options.catalogTimeoutMs }),
    warn,
  })

  let routeDisposers: Array<() => void> = []
  let routeRegistered = false
  const tryRegisterRoute = (server: PredictionWebServerLike | undefined): void => {
    if (routeRegistered || server === undefined) return
    const registered: Array<() => void> = []
    try {
      registered.push(server.register(createPredictionRoute(controller)))
      registered.push(server.register(createPredictionModelCatalogRoute(controller)))
      routeDisposers = registered
      routeRegistered = true
    } catch {
      for (const dispose of registered.reverse()) {
        try { dispose() } catch {}
      }
      routeDisposers = []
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
    for (const dispose of routeDisposers) {
      try { dispose() } catch {}
    }
    routeDisposers = []
    controller.dispose()
  }

  try {
    ctx.effect(() => teardown, 'liangshen: prompt prediction host')
  } catch {
    return controller
  }
  return controller
}
