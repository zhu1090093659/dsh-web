import { EventEmitter } from 'node:events'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import type { WebRoute } from '@deepseek-ai/dsh-host-webserver'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  PREDICTION_BODY_LIMIT_BYTES,
  PREDICTION_CONTEXT_MAX_MESSAGES,
  PREDICTION_MAX_OUTPUT_TOKENS,
  PREDICTION_TIMEOUT_MS,
  PREDICTION_MODEL_CATALOG_MAX_MODELS,
  PREDICTION_MODEL_ROUTE_PATH,
  PREDICTION_ROUTE_PATH,
  type PredictionConfig,
} from '../src/core/prediction.ts'
import { Config, DEFAULT_CONFIG, resolveConfig } from '../src/index.ts'
import { EnhancementHostController } from '../src/host/enhancement.ts'
import { LiangShenSettingsCardController, type LiangShenSettings } from '../src/client/LiangShenSettingsCard.tsx'
import { PredictionModelCatalogStore } from '../src/client/prediction.ts'
import {
  PredictionHostController,
  createPredictionModelCatalogRoute,
  createPredictionRoute,
  installPredictionHost,
  type PredictionHostOptions,
  type PredictionLlmLike,
  type PredictionSessionLike,
  type PredictionSessionQueryHitLike,
  type PredictionSessionQueryLike,
  type PredictionSessionSearchLike,
} from '../src/host/prediction.ts'

class FakeSession implements PredictionSessionLike {
  readonly id: string
  seq = 0
  readonly events: { seq: number; type: string; data?: unknown }[] = []
  messages: unknown[] = [
    { role: 'user', content: [{ type: 'text', text: '帮我实现一个本地缓存模块' }] },
    { role: 'assistant', content: [{ type: 'text', text: '缓存模块已实现，下一步可以补单元测试。' }] },
  ]
  routeConfig: { provider?: string; model?: string } | undefined = { provider: 'deepseek', model: 'deepseek-chat' }
  header: { agentPreset?: string; cwd?: string } = { agentPreset: 'liangshen', cwd: '/ws/a' }
  projectionValues: { modelSelection?: unknown } | undefined

  constructor(id: string, closedTurn = true) {
    this.id = id
    this.pushEvent('turn/start', { turn: 1 })
    if (closedTurn) this.pushTurnEnd('completed')
  }

  pushEvent(type: string, data?: unknown): void {
    const event: { seq: number; type: string; data?: unknown } = data === undefined
      ? { seq: this.seq, type }
      : { seq: this.seq, type, data }
    this.events.push(event)
    this.seq += 1
  }

  pushTurnEnd(reasonKind: string): void {
    this.pushEvent('turn/end', { turn: 1, reason: { kind: reasonKind } })
  }

  async readEvents(from = 0, to = this.seq): Promise<readonly { type: string }[]> {
    return this.events.filter(event => event.seq >= from && event.seq < to)
  }

  deriveMessages(): readonly unknown[] {
    return this.messages
  }

  requestHeader(): { config?: { provider?: string; model?: string } } | undefined {
    return this.routeConfig === undefined ? undefined : { config: this.routeConfig }
  }
}

function textStream(parts: readonly string[], finishKind: 'stop' | 'error' | 'aborted' | 'max-tokens' = 'stop'): AsyncIterable<StreamChunk> {
  return {
    async *[Symbol.asyncIterator]() {
      for (const part of parts) {
        yield { type: 'text-delta', index: 0, text: part } as StreamChunk
      }
      yield { type: 'finish', reason: { kind: finishKind } } as unknown as StreamChunk
    },
  }
}

function hangingStream(onStarted?: () => void): AsyncIterable<StreamChunk> {
  return {
    [Symbol.asyncIterator]() {
      onStarted?.()
      return {
        next: () => new Promise<IteratorResult<StreamChunk>>(() => {}),
      }
    },
  }
}

class FakeLlm implements PredictionLlmLike {
  readonly prepareCalls: { provider: string; model: string; maxTokens?: number; signal?: AbortSignal }[] = []
  readonly streamOptions: GenerateOptions[] = []
  prepareError: unknown
  providersValue: unknown = []
  providersError: unknown
  modelsValue: Record<string, unknown> = {}
  modelsErrorFor: ReadonlySet<string> = new Set()
  modelsHangFor: ReadonlySet<string> = new Set()
  listProviders(): unknown {
    if (this.providersError !== undefined) throw this.providersError
    return this.providersValue
  }
  async listModels(provider: string): Promise<unknown> {
    if (this.modelsErrorFor.has(provider)) throw new Error('listModels failed sk-catalog-secret')
    if (this.modelsHangFor.has(provider)) return new Promise<unknown>(() => {})
    return this.modelsValue[provider] ?? []
  }
  streamFactory: (options: GenerateOptions, index: number) => AsyncIterable<StreamChunk> =
    () => textStream([JSON.stringify({ candidates: ['补充单元测试', '运行测试验证缓存', '检查边界条件'] })])

  async prepareCall(config: { provider: string; model: string; maxTokens?: number }, signal?: AbortSignal) {
    this.prepareCalls.push({ ...config, ...(signal === undefined ? {} : { signal }) })
    if (this.prepareError !== undefined) throw this.prepareError
    const index = this.streamOptions.length
    return {
      config: { provider: config.provider, model: config.model, maxTokens: config.maxTokens ?? PREDICTION_MAX_OUTPUT_TOKENS },
      stream: (options: GenerateOptions): AsyncIterable<StreamChunk> => {
        this.streamOptions.push(options)
        return this.streamFactory(options, index)
      },
    }
  }
}

class FakeRequest extends EventEmitter {
  method = 'POST'
  headers: Record<string, string | undefined> = { 'content-type': 'application/json' }
  private readonly chunks: readonly Buffer[]

  constructor(chunks: readonly Buffer[]) {
    super()
    this.chunks = chunks
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<Buffer> {
    for (const chunk of this.chunks) yield chunk
  }
}

class FakeResponse extends EventEmitter {
  writableEnded = false
  statusCode = 0
  headers: Record<string, unknown> = {}
  bodyText = ''
  readonly endedBodies: string[] = []

  writeHead(status: number, headers: Record<string, unknown>): this {
    this.statusCode = status
    this.headers = headers
    return this
  }

  end(body?: string): this {
    this.bodyText = body ?? ''
    this.endedBodies.push(this.bodyText)
    this.writableEnded = true
    this.emit('finish')
    return this
  }

  json(): unknown {
    return this.bodyText === '' ? undefined : JSON.parse(this.bodyText)
  }
}

function makeController(
  sessions: readonly FakeSession[],
  llm: FakeLlm | undefined,
  config: Partial<PredictionConfig> = {},
  timeoutMs?: number,
  catalogTimeoutMs?: number,
  extras: Partial<Pick<PredictionHostOptions, 'getSessionQuery' | 'getSessionSearch' | 'historyTimeoutMs'>> = {},
) {
  const resolved: PredictionConfig = {
    promptPrediction: config.promptPrediction ?? true,
    predictionCandidates: config.predictionCandidates ?? 3,
    predictionModel: config.predictionModel ?? '',
    predictionHistoryReference: config.predictionHistoryReference ?? false,
  }
  return new PredictionHostController(() => resolved, {
    getSession: id => sessions.find(session => session.id === id),
    getLlm: () => llm,
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
    ...(catalogTimeoutMs === undefined ? {} : { catalogTimeoutMs }),
    ...extras,
  })
}

function fakeReqRes(body: unknown, init: { method?: string; contentType?: string; rawText?: string; contentLength?: string } = {}) {
  const text = init.rawText ?? JSON.stringify(body)
  const req = new FakeRequest([Buffer.from(text, 'utf8')])
  if (init.method !== undefined) req.method = init.method
  if (init.contentType === undefined) {
    req.headers['content-type'] = 'application/json'
  } else {
    req.headers['content-type'] = init.contentType
  }
  if (init.contentLength !== undefined) req.headers['content-length'] = init.contentLength
  const res = new FakeResponse()
  return { req, res, reqRaw: req as unknown as IncomingMessage, resRaw: res as unknown as ServerResponse }
}

afterEach(() => {
  vi.useRealTimers()
})

describe('liangshen host prediction module', () => {
  it('user registers an authenticated exact POST route and returns capped candidates from the current main model', async () => {
    // Given: an installed host module on an authenticated web server and a session on deepseek-chat
    const session = new FakeSession('s1')
    const llm = new FakeLlm()
    const routes: WebRoute[] = []
    const ctx = {
      get(name: string) {
        if (name === 'webServer') return { register(route: WebRoute) { routes.push(route); return () => {} } }
        if (name === 'llm') return llm
        if (name === 'sessions') return { get(id: string) { return id === 's1' ? session : undefined } }
        return undefined
      },
      on() { return () => true },
      effect(fn: () => () => void) { fn(); return () => {} },
      logger: { warn() {} },
    } as unknown as Context
    installPredictionHost(ctx, () => ({ promptPrediction: true, predictionCandidates: 2 }))
    const route = routes[0]
    const pair = fakeReqRes({ sessionId: 's1', draftRev: 4 })
    // When: a valid prediction POST arrives
    await route?.handler(pair.reqRaw, pair.resRaw)
    // Then: auth is required, candidates respect config cap, and only provider/model (never credentials) go to llm
    expect(routes).toHaveLength(2)
    expect(route?.path).toBe(PREDICTION_ROUTE_PATH)
    expect(routes[1]?.path).toBe(PREDICTION_MODEL_ROUTE_PATH)
    expect(routes[1]?.auth).toBe('required')
    expect(route?.auth).toBe('required')
    expect(pair.res.statusCode).toBe(200)
    expect(pair.res.headers['cache-control']).toBe('no-store')
    expect(pair.res.json()).toEqual({ ok: true, candidates: ['补充单元测试', '运行测试验证缓存'] })
    expect(llm.prepareCalls).toHaveLength(1)
    expect(llm.prepareCalls[0]?.provider).toBe('deepseek')
    expect(llm.prepareCalls[0]?.model).toBe('deepseek-chat')
    expect(llm.prepareCalls[0]?.maxTokens).toBe(PREDICTION_MAX_OUTPUT_TOKENS)
    expect(llm.prepareCalls[0]?.maxTokens).toBe(4_096)
    expect(pair.res.listenerCount('close')).toBe(0)
    expect(pair.req.listenerCount('aborted')).toBe(0)
  })

  it('admin route refuses wrong method, non-JSON content type, oversized body and malformed JSON with controlled errors', async () => {
    // Given: a controller and five invalid HTTP requests
    const session = new FakeSession('s1')
    const llm = new FakeLlm()
    const controller = makeController([session], llm)
    const route = createPredictionRoute(controller)
    const wrongMethod = fakeReqRes({}, { method: 'GET' })
    const wrongType = fakeReqRes({}, { contentType: 'text/plain' })
    const bigHeader = fakeReqRes({}, { contentLength: String(PREDICTION_BODY_LIMIT_BYTES + 1) })
    const bigChunk = fakeReqRes({}, { rawText: 'x'.repeat(PREDICTION_BODY_LIMIT_BYTES + 10) })
    const badJson = fakeReqRes({}, { rawText: '{not-json' })
    const badSchema = fakeReqRes({ sessionId: '', draftRev: -1 })
    const oversizedStream = fakeReqRes({}, { rawText: '{"pad":"' + 'a'.repeat(PREDICTION_BODY_LIMIT_BYTES) + '"}' })
    // When: each request is dispatched to the route handler
    for (const pair of [wrongMethod, wrongType, bigHeader, bigChunk, badJson, badSchema, oversizedStream]) {
      await route.handler(pair.reqRaw, pair.resRaw)
    }
    // Then: statuses and controlled error codes are exact and llm is never invoked
    expect(wrongMethod.res.statusCode).toBe(405)
    expect(wrongMethod.res.json()).toEqual({ ok: false, error: 'method_not_allowed' })
    expect(wrongType.res.statusCode).toBe(415)
    expect(wrongType.res.json()).toEqual({ ok: false, error: 'unsupported_media_type' })
    expect(bigHeader.res.statusCode).toBe(413)
    expect(bigChunk.res.statusCode).toBe(413)
    expect(oversizedStream.res.statusCode).toBe(413)
    expect(bigChunk.res.json()).toEqual({ ok: false, error: 'body_too_large' })
    expect(badJson.res.statusCode).toBe(400)
    expect(badJson.res.json()).toEqual({ ok: false, error: 'invalid_request' })
    expect(badSchema.res.statusCode).toBe(400)
    expect(badSchema.res.json()).toEqual({ ok: false, error: 'invalid_request' })
    expect(llm.prepareCalls).toHaveLength(0)
  })

  it('operator refuses to predict when disabled, session missing, turn open, sequence stale or model route missing', async () => {
    // Given: sessions in non-predictable host states and an enabled llm
    const openTurnSession = new FakeSession('open-turn', false)
    const closedSession = new FakeSession('closed')
    const noRouteSession = new FakeSession('no-route')
    noRouteSession.routeConfig = undefined
    const otherPresetSession = new FakeSession('other-preset')
    otherPresetSession.header.agentPreset = 'standard'
    const longOpenTurn = new FakeSession('long-open-turn', false)
    for (let index = 0; index < 501; index += 1) longOpenTurn.pushEvent('assistant/attempt')
    const llm = new FakeLlm()
    const disabled = makeController([closedSession], llm, { promptPrediction: false })
    const enabled = makeController([openTurnSession, closedSession, noRouteSession, otherPresetSession, longOpenTurn], llm, { promptPrediction: true })
    // When: predictions are attempted for each ineligible case
    const results = await Promise.all([
      disabled.predict({ sessionId: 'closed', draftRev: 0 }),
      enabled.predict({ sessionId: 'missing', draftRev: 0 }),
      enabled.predict({ sessionId: 'open-turn', draftRev: 0 }),
      enabled.predict({ sessionId: 'closed', draftRev: 0, expectedSeq: closedSession.seq + 5 }),
      enabled.predict({ sessionId: 'no-route', draftRev: 0 }),
      enabled.predict({ sessionId: 'other-preset', draftRev: 0 }),
      enabled.predict({ sessionId: 'long-open-turn', draftRev: 0 }),
    ])
    // Then: all return empty lists and no model call is dispatched
    expect(results).toEqual([[], [], [], [], [], [], []])
    expect(llm.prepareCalls).toHaveLength(0)
    expect(llm.streamOptions).toHaveLength(0)
  })

  it('user silently degrades route failure, missing llm, empty output, non-stop finish and mid-stream errors without leaking causes', async () => {
    // Given: an llm failing with a credential-bearing message and variants returning empty or non-stop output
    const session = new FakeSession('s1')
    const secretError = new Error('401 Unauthorized: bad api key sk-live-secret-999')
    const failingLlm = new FakeLlm()
    failingLlm.prepareError = secretError
    const failingPair = fakeReqRes({ sessionId: 's1', draftRev: 1 })
    const failingController = makeController([session], failingLlm)
    const failingRoute = createPredictionRoute(failingController)

    const emptyTextLlm = new FakeLlm()
    emptyTextLlm.streamFactory = () => textStream([])
    const nonStopLlm = new FakeLlm()
    nonStopLlm.streamFactory = () => textStream([JSON.stringify({ candidates: ['半截指令'] })], 'max-tokens')
    const throwStreamLlm = new FakeLlm()
    throwStreamLlm.streamFactory = () => ({
      async *[Symbol.asyncIterator]() {
        yield { type: 'text-delta', index: 0, text: '{"candidates":["半截' } as StreamChunk
        throw new Error('provider socket exploded with token sk-token-777')
      },
    })
    // When: predictions run through each failure mode
    await failingRoute.handler(failingPair.reqRaw, failingPair.resRaw)
    const noLlmResult = await makeController([session], undefined).predict({ sessionId: 's1', draftRev: 1 })
    const emptyText = await makeController([session], emptyTextLlm).predict({ sessionId: 's1', draftRev: 1 })
    const nonStop = await makeController([session], nonStopLlm).predict({ sessionId: 's1', draftRev: 1 })
    const thrown = await makeController([session], throwStreamLlm).predict({ sessionId: 's1', draftRev: 1 })
    // Then: every failure silently degrades to empty candidates and never exposes provider messages or keys
    expect(failingPair.res.statusCode).toBe(200)
    expect(failingPair.res.json()).toEqual({ ok: true, candidates: [] })
    expect(failingPair.res.bodyText).not.toContain('sk-live-secret')
    expect(failingPair.res.bodyText).not.toContain('Unauthorized')
    expect(noLlmResult).toEqual([])
    expect(emptyText).toEqual([])
    expect(nonStop).toEqual([])
    expect(thrown).toEqual([])
  })

  it('operator keeps recent context bounded and reads the current main model route', async () => {
    // Given: a session with 40 messages and a switched main model route
    const session = new FakeSession('s1')
    session.routeConfig = { provider: 'anthropic-main', model: 'claude-sonnet-current' }
    const messages: unknown[] = []
    for (let i = 0; i < 40; i += 1) {
      messages.push({ role: i % 2 === 0 ? 'user' : 'assistant', content: [{ type: 'text', text: 'x'.repeat(5000) + '-entry-' + String(i) }] })
    }
    session.messages = messages
    const llm = new FakeLlm()
    const controller = makeController([session], llm)
    // When: a prediction runs
    const candidates = await controller.predict({ sessionId: 's1', draftRev: 0 })
    // Then: llm receives the current route and bounded recent user/assistant text only
    expect(candidates).toHaveLength(3)
    const call = llm.streamOptions[0]
    expect(call?.provider).toBe('anthropic-main')
    expect(call?.model).toBe('claude-sonnet-current')
    expect(call?.maxTokens).toBe(PREDICTION_MAX_OUTPUT_TOKENS)
    expect(call?.maxTokens).toBe(4_096)
    expect(call?.signal).toBeInstanceOf(AbortSignal)
    const userMessage = call?.messages[0]
    const userText = Array.isArray(userMessage?.content)
      ? userMessage.content.map(block => ('text' in block && typeof block.text === 'string' ? block.text : '')).join('')
      : ''
    expect(userText.length).toBeLessThan(14_000)
    const tags = userText.match(/\[\d+ (?:USER|ASSISTANT)\]/g) ?? []
    expect(tags).toHaveLength(PREDICTION_CONTEXT_MAX_MESSAGES)
    expect(userText).not.toContain('-entry-31')
    expect(userText).toContain('-entry-32')
    expect(userText).toContain('-entry-39')
  })

  it('user aborts the previous in-flight request when a second prediction starts for the same session only', async () => {
    // Given: a first hanging prediction on session A and an independent prediction on session B
    const sessionA = new FakeSession('A')
    const sessionB = new FakeSession('B')
    const llm = new FakeLlm()
    let firstSignal: AbortSignal | undefined
    let secondSignal: AbortSignal | undefined
    let bSignal: AbortSignal | undefined
    const firstStarted = Promise.withResolvers<void>()
    llm.streamFactory = (options, index) => {
      if (index === 0) {
        firstSignal = options.signal
        return hangingStream(() => { firstStarted.resolve() })
      }
      if (index === 1) {
        bSignal = options.signal
        return textStream([JSON.stringify({ candidates: ['B 的下一步'] })])
      }
      secondSignal = options.signal
      return textStream([JSON.stringify({ candidates: ['A 的新预测'] })])
    }
    const controller = makeController([sessionA, sessionB], llm)
    // When: request 1 hangs, request B runs independently, then request 2 replaces request 1 on A
    const firstPromise = controller.predict({ sessionId: 'A', draftRev: 0 })
    await firstStarted.promise
    const bResult = await controller.predict({ sessionId: 'B', draftRev: 0 })
    const secondPromise = controller.predict({ sessionId: 'A', draftRev: 0 })
    const firstResult = await firstPromise
    const secondResult = await secondPromise
    // Then: A's first stream was aborted and discarded while B completed normally
    expect(bResult).toEqual(['B 的下一步'])
    expect(bSignal?.aborted).toBe(false)
    expect(firstSignal?.aborted).toBe(true)
    expect(firstResult).toEqual([])
    expect(secondSignal?.aborted).toBe(false)
    expect(secondResult).toEqual(['A 的新预测'])
  })

  it('user cancels in-flight prediction when session events arrive or the client disconnects', async () => {
    // Given: an installed host controller with a session-event listener and a hanging stream
    const session = new FakeSession('s1')
    const llm = new FakeLlm()
    let streamSignal: AbortSignal | undefined
    const started = Promise.withResolvers<void>()
    llm.streamFactory = options => {
      streamSignal = options.signal
      return hangingStream(() => { started.resolve() })
    }
    let sessionListener: ((session: { id: string }) => void) | undefined
    const effects: (() => void)[] = []
    const routes: WebRoute[] = []
    const ctx = {
      get(name: string) {
        if (name === 'webServer') return { register(route: WebRoute) { routes.push(route); return () => {} } }
        if (name === 'llm') return llm
        if (name === 'sessions') return { get: (id: string) => (id === 's1' ? session : undefined) }
        return undefined
      },
      on(event: string, listener: (payload: { id: string }) => void) {
        if (event === 'session/event') sessionListener = listener
        return () => true
      },
      effect(fn: () => () => void) { effects.push(fn()); return () => {} },
      logger: { warn() {} },
    } as unknown as Context
    const hostController = installPredictionHost(ctx, () => ({ promptPrediction: true, predictionCandidates: 3 }))
    const predictPromise = hostController.predict({ sessionId: 's1', draftRev: 0 })
    await started.promise

    const disconnectLlm = new FakeLlm()
    const disconnectStarted = Promise.withResolvers<void>()
    let disconnectSignal: AbortSignal | undefined
    disconnectLlm.streamFactory = options => {
      disconnectSignal = options.signal
      return hangingStream(() => { disconnectStarted.resolve() })
    }
    const routeController = makeController([session], disconnectLlm)
    const route = createPredictionRoute(routeController)
    const pair = fakeReqRes({ sessionId: 's1', draftRev: 0 })
    const httpPromise = route.handler(pair.reqRaw, pair.resRaw)
    await disconnectStarted.promise
    // When: a session event fires and the HTTP response socket closes before finishing
    sessionListener?.({ id: 's1' })
    pair.res.emit('close')
    const predictResult = await predictPromise
    await httpPromise
    // Then: both llm signals abort and the disconnected response is never written
    expect(streamSignal?.aborted).toBe(true)
    expect(predictResult).toEqual([])
    expect(disconnectSignal?.aborted).toBe(true)
    expect(pair.res.endedBodies).toEqual([])
    for (const teardown of effects) teardown()
  })

  it('operator discards results when session log advances mid-stream even without event listener cancellation', async () => {
    // Given: a stream that appends a new turn event to the session while streaming valid JSON
    const session = new FakeSession('s1')
    const llm = new FakeLlm()
    llm.streamFactory = () => ({
      async *[Symbol.asyncIterator]() {
        yield { type: 'text-delta', index: 0, text: '{"candidates":["不应出现的旧建议"]}' } as StreamChunk
        session.pushEvent('turn/start')
        yield { type: 'finish', reason: { kind: 'stop' } } as unknown as StreamChunk
      },
    })
    const controller = makeController([session], llm)
    // When: prediction completes after the session log changed
    const result = await controller.predict({ sessionId: 's1', draftRev: 0, expectedSeq: 2 })
    // Then: the stale candidates are discarded
    expect(result).toEqual([])
  })

  it('user times out a model stream that ignores abort signals and recovers for the next request', async () => {
    // Given: fake timers and a model stream whose next() promise never settles
    vi.useFakeTimers()
    try {
      const session = new FakeSession('s1')
      const llm = new FakeLlm()
      llm.streamFactory = () => hangingStream()
      const controller = makeController([session], llm, { promptPrediction: true }, 1_000)
      // When: prediction is started and the clock advances past its deadline
      const hanging = controller.predict({ sessionId: 's1', draftRev: 0 })
      await vi.advanceTimersByTimeAsync(1_000)
      const timedOut = await hanging
      llm.streamFactory = () => textStream([JSON.stringify({ candidates: ['超时后恢复的建议'] })])
      const recovered = await controller.predict({ sessionId: 's1', draftRev: 0 })
      // Then: the timed-out call degrades to empty and a later call succeeds normally
      expect(timedOut).toEqual([])
      expect(recovered).toEqual(['超时后恢复的建议'])
    } finally {
      vi.useRealTimers()
    }
  })
  it('operator resolves predictionModel schema default, live volatile refs, and string type guard', () => {
    // Given: default schema output, live volatile string refs, and invalid non-string overrides
    const parsedDefault = Config({})
    let current = ' openrouter/org/model-v1 '
    const config = { predictionModel: { get: () => current } }
    // When: defaults and live refs resolve
    const initialDefault = resolveConfig(parsedDefault)
    const first = resolveConfig(config).predictionModel
    current = ''
    const cleared = resolveConfig(config).predictionModel
    const nonString = resolveConfig({ predictionModel: 42 as never }).predictionModel
    let schemaRejected = false
    try { Config({ predictionModel: 42 as never }) } catch { schemaRejected = true }
    // Then: default is empty follow-session, live refs track commits, non-strings degrade to empty, schema rejects numbers
    expect(initialDefault).toEqual(DEFAULT_CONFIG)
    expect(initialDefault.predictionModel).toBe('')
    expect(typeof (parsedDefault.predictionModel as { get?: unknown })?.get).toBe('function')
    expect(first).toBe('openrouter/org/model-v1')
    expect(cleared).toBe('')
    expect(nonString).toBe('')
    expect(schemaRejected).toBe(true)
  })

  it('user prediction override routes prediction to the selected provider model and tracks volatile changes live', async () => {
    // Given: a LiangShen session on deepseek and a mutable predictionModel setting
    const session = new FakeSession('s1')
    const llm = new FakeLlm()
    let modelSetting = ''
    const controller = new PredictionHostController(() => ({
      promptPrediction: true,
      predictionCandidates: 3,
      predictionModel: modelSetting,
    }), { getSession: () => session, getLlm: () => llm })
    // When: predictions run before override, after override with and without session route, and after clearing override
    const first = await controller.predict({ sessionId: 's1', draftRev: 0 })
    modelSetting = 'openrouter/anthropic/claude-3.5'
    const second = await controller.predict({ sessionId: 's1', draftRev: 0 })
    session.routeConfig = undefined
    const third = await controller.predict({ sessionId: 's1', draftRev: 0 })
    modelSetting = '   '
    session.routeConfig = { provider: 'kimi', model: 'k3' }
    const fourth = await controller.predict({ sessionId: 's1', draftRev: 0 })
    // Then: empty override follows requestHeader, non-empty override routes prediction to explicit provider/model, clear restores session route
    expect([first.length, second.length, third.length, fourth.length]).toEqual([3, 3, 3, 3])
    expect(llm.prepareCalls.map(call => call.provider + '/' + call.model)).toEqual([
      'deepseek/deepseek-chat',
      'openrouter/anthropic/claude-3.5',
      'openrouter/anthropic/claude-3.5',
      'kimi/k3',
    ])
    expect(llm.streamOptions.map(call => call.provider + '/' + call.model)).toEqual([
      'deepseek/deepseek-chat',
      'openrouter/anthropic/claude-3.5',
      'openrouter/anthropic/claude-3.5',
      'kimi/k3',
    ])
  })

  it('user malformed or unavailable predictionModel override never reroutes to session model or mutates stored setting', async () => {
    // Given: a stored malformed override and then an unavailable override whose provider rejects
    const session = new FakeSession('s1')
    const llm = new FakeLlm()
    let stored = 'missing-slash'
    const controller = new PredictionHostController(() => ({
      promptPrediction: true,
      predictionCandidates: 3,
      predictionModel: stored,
    }), { getSession: () => session, getLlm: () => llm })
    // When: prediction runs with malformed value, then with an unresolvable provider route
    const malformedResult = await controller.predict({ sessionId: 's1', draftRev: 0 })
    const callsAfterMalformed = llm.prepareCalls.length
    stored = 'gone-provider/gone/model'
    llm.prepareError = new Error('401 bad key sk-override-secret')
    const unavailableResult = await controller.predict({ sessionId: 's1', draftRev: 0 })
    // Then: both fail closed without touching deepseek session route, and stored text stays untouched
    expect(malformedResult).toEqual([])
    expect(callsAfterMalformed).toBe(0)
    expect(unavailableResult).toEqual([])
    expect(llm.prepareCalls.map(call => call.provider + '/' + call.model)).toEqual(['gone-provider/gone/model'])
    expect(llm.streamOptions).toHaveLength(0)
    expect(stored).toBe('gone-provider/gone/model')
  })

  it('admin model catalog route requires GET and returns bounded deduplicated credential-free models', async () => {
    // Given: llm providers and models with duplicates, invalid ids, extra credential fields, and over-cap model counts
    const manyModels = Array.from({ length: PREDICTION_MODEL_CATALOG_MAX_MODELS + 40 }, (_, index) => ({
      id: 'model-' + String(index),
      name: 'Model ' + String(index),
      baseURL: 'https://internal-endpoint.local',
      apiKey: 'sk-catalog-secret',
    }))
    const llm = new FakeLlm()
    llm.providersValue = [{ id: 'deepseek' }, { id: 'deepseek' }, { id: 'bad/provider' }, { id: 'openrouter' }, { id: '' }]
    llm.modelsValue = {
      deepseek: [
        { provider: 'deepseek', id: 'deepseek-chat', name: 'DeepSeek Chat', baseURL: 'https://internal-endpoint.local', apiKey: 'sk-catalog-secret' },
        { provider: 'deepseek', id: 'deepseek-chat', name: 'Duplicate name' },
        { provider: 'deepseek', id: 'deepseek-reasoner', name: '' },
      ],
      openrouter: [
        { provider: 'openrouter', id: 'anthropic/claude-3.5', name: 'Claude 3.5' },
        ...manyModels,
      ],
    }
    const controller = makeController([new FakeSession('s1')], llm)
    const route = createPredictionModelCatalogRoute(controller)
    const postPair = fakeReqRes({}, { method: 'POST' })
    // When: POST and GET hit the catalog route
    await route.handler(postPair.reqRaw, postPair.resRaw)
    const getPair = fakeReqRes({}, { method: 'GET' })
    await route.handler(getPair.reqRaw, getPair.resRaw)
    const body = getPair.res.json() as { ok: boolean; models: Array<Record<string, unknown>>; partial?: boolean }
    // Then: auth is required, POST is refused, GET is bounded, deduped, safe-shaped, and never leaks credentials
    expect(route.auth).toBe('required')
    expect(route.path).toBe(PREDICTION_MODEL_ROUTE_PATH)
    expect(postPair.res.statusCode).toBe(405)
    expect(postPair.res.json()).toEqual({ ok: false, error: 'method_not_allowed' })
    expect(getPair.res.statusCode).toBe(200)
    expect(getPair.res.headers['cache-control']).toBe('no-store')
    expect(body.ok).toBe(true)
    expect(body.partial ?? false).toBe(false)
    expect(body.models.length).toBeLessThanOrEqual(PREDICTION_MODEL_CATALOG_MAX_MODELS)
    expect(body.models.filter(item => item.provider === 'deepseek' && item.model === 'deepseek-chat')).toHaveLength(1)
    expect(body.models.some(item => item.provider === 'openrouter' && item.model === 'anthropic/claude-3.5' && item.label === 'Claude 3.5')).toBe(true)
    expect(body.models.some(item => item.provider === 'bad/provider')).toBe(false)
    expect(body.models.every(item => Object.keys(item).sort().join(',') === 'label,model,provider')).toBe(true)
    expect(getPair.res.bodyText.includes('sk-catalog-secret')).toBe(false)
    expect(getPair.res.bodyText.includes('internal-endpoint')).toBe(false)
  })

  it('admin model catalog route handles partial failures, empty catalogs, total failures, and missing llm cleanly', async () => {
    // Given: partial-failure, empty, all-failing, listProviders-failing, and absent llm setups
    const partialLlm = new FakeLlm()
    partialLlm.providersValue = [{ id: 'p1' }, { id: 'p2' }]
    partialLlm.modelsValue = { p1: [{ provider: 'p1', id: 'm1', name: 'M1' }], p2: [{ provider: 'p2', id: 'm2', name: 'M2' }] }
    partialLlm.modelsErrorFor = new Set(['p2'])
    const emptyProvidersLlm = new FakeLlm()
    const emptyModelsLlm = new FakeLlm()
    emptyModelsLlm.providersValue = [{ id: 'p1' }, { id: 'p2' }]
    emptyModelsLlm.modelsValue = { p1: [], p2: [] }
    const allFailLlm = new FakeLlm()
    allFailLlm.providersValue = [{ id: 'p1' }, { id: 'p2' }]
    allFailLlm.modelsErrorFor = new Set(['p1', 'p2'])
    const providerFailLlm = new FakeLlm()
    providerFailLlm.providersError = new Error('boom sk-catalog-secret')
    const runRoute = async (llm: FakeLlm | undefined) => {
      const route = createPredictionModelCatalogRoute(makeController([new FakeSession('s1')], llm))
      const pair = fakeReqRes({}, { method: 'GET' })
      await route.handler(pair.reqRaw, pair.resRaw)
      return pair.res
    }
    // When: each scenario is queried through GET
    const partialRes = await runRoute(partialLlm)
    const emptyProvidersRes = await runRoute(emptyProvidersLlm)
    const emptyModelsRes = await runRoute(emptyModelsLlm)
    const allFailRes = await runRoute(allFailLlm)
    const providerFailRes = await runRoute(providerFailLlm)
    const missingLlmRes = await runRoute(undefined)
    // Then: partial keeps surviving models with partial flag, empty is ready with empty models, failures are controlled 500s without secrets
    expect(partialRes.statusCode).toBe(200)
    expect(partialRes.json()).toEqual({ ok: true, partial: true, models: [{ provider: 'p1', model: 'm1', label: 'M1' }] })
    expect(emptyProvidersRes.statusCode).toBe(200)
    expect(emptyProvidersRes.json()).toEqual({ ok: true, models: [] })
    expect(emptyModelsRes.statusCode).toBe(200)
    expect(emptyModelsRes.json()).toEqual({ ok: true, models: [] })
    for (const failed of [allFailRes, providerFailRes, missingLlmRes]) {
      expect(failed.statusCode).toBe(500)
      expect(failed.json()).toEqual({ ok: false, error: 'internal_error' })
      expect(failed.bodyText.includes('sk-catalog-secret')).toBe(false)
    }
  })

  it('operator keeps prompt enhancement on the session model route even when predictionModel override is set', async () => {
    // Given: an enhancement config object that also carries a predictionModel override and a session on deepseek
    const cfg = { promptEnhancement: true, predictionModel: 'openrouter/anthropic/claude-3.5' }
    const session = new FakeSession('s1')
    session.routeConfig = { provider: 'deepseek', model: 'deepseek-chat' }
    const llm = new FakeLlm()
    llm.streamFactory = () => textStream(['改写后的完整提示词'])
    const controller = new EnhancementHostController(() => cfg, {
      getSession: () => session,
      getLlm: () => llm,
    })
    // When: enhancement runs for the session draft
    const enhanced = await controller.enhance({ sessionId: 's1', draft: '优化缓存', draftRev: 1 })
    // Then: enhancement uses the session route and never the prediction-only override
    expect(enhanced).toBe('改写后的完整提示词')
    expect(llm.prepareCalls.map(call => call.provider + '/' + call.model)).toEqual(['deepseek/deepseek-chat'])
    expect(llm.streamOptions.map(call => call.provider + '/' + call.model)).toEqual(['deepseek/deepseek-chat'])
  })

  it('operator saving predictionModel in settings card immediately changes subsequent host prediction routes without remount', async () => {
    // Given: a writable config form feeding resolveConfig into a live PredictionHostController and a settings card controller
    const session = new FakeSession('s1')
    session.routeConfig = { provider: 'deepseek', model: 'deepseek-chat' }
    const llm = new FakeLlm()
    const base: LiangShenSettings = { promptPrediction: true, predictionCandidates: 3, predictionModel: '' }
    let value: LiangShenSettings = { ...base }
    let user: LiangShenSettings = {}
    const listeners = new Set<() => void>()
    const scope = {
      getSnapshot: () => ({ status: 'ready', value, base, user, revision: 1, writable: true }),
      subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } },
      mutate: async (ops: Array<{ op: 'set' | 'unset', path: string[], value?: unknown }>) => {
        const nextValue: Record<string, unknown> = { ...value }
        const nextUser: Record<string, unknown> = { ...user }
        for (const op of ops) {
          const key = op.path[0] as keyof LiangShenSettings
          if (op.op === 'set') { nextValue[key] = op.value; nextUser[key] = op.value }
          else { nextValue[key] = base[key]; delete nextUser[key] }
        }
        value = nextValue as LiangShenSettings
        user = nextUser as LiangShenSettings
        for (const listener of listeners) listener()
        return true
      },
    }
    const catalog = new PredictionModelCatalogStore({ fetchImpl: (() => Promise.reject(new Error('not used'))) as unknown as typeof fetch })
    const card = new LiangShenSettingsCardController(scope as never, catalog)
    const host = new PredictionHostController(() => resolveConfig(value), {
      getSession: () => session,
      getLlm: () => llm,
    })
    const flushForm = async (): Promise<void> => {
      for (let i = 0; i < 40; i += 1) await Promise.resolve()
    }
    try {
      const face = card.inject()
      // When: operator picks a catalog route, predicts, then resets back to follow-session and predicts again
      face.edit('predictionModel', 'openrouter/anthropic/claude-3.5')
      await flushForm()
      const overriddenResult = await host.predict({ sessionId: 's1', draftRev: 0 })
      face.edit('predictionModel', '')
      await flushForm()
      const followResult = await host.predict({ sessionId: 's1', draftRev: 0 })
      // Then: same host instance routed override immediately after pick and returned to session model after clearing
      expect(overriddenResult.length).toBe(3)
      expect(followResult.length).toBe(3)
      expect(llm.prepareCalls.map(call => call.provider + '/' + call.model)).toEqual([
        'openrouter/anthropic/claude-3.5',
        'deepseek/deepseek-chat',
      ])
      expect(Object.hasOwn(user, 'predictionModel')).toBe(false)
    } finally {
      host.dispose()
      card.dispose()
    }
  })

  it('operator follows live model current then modelSelection next then requestHeader in follow-session mode', async () => {
    // Given: a session with stale requestHeader deepseek/deepseek-chat, a modelSelection next route, and a live Agent route
    const session = new FakeSession('s1')
    session.routeConfig = { provider: 'deepseek', model: 'stale-header-model' }
    session.projectionValues = { modelSelection: { lastUsed: { provider: 'p', model: 'last' }, next: { provider: 'next-p', model: 'next-m' } } }
    const llm = new FakeLlm()
    let liveCurrent: { provider: string; model: string } | undefined = { provider: 'live-p', model: 'live-m' }
    // When: controller uses getRoute (live model.current) and then loses it to fall back through projection and requestHeader
    const withLive = new PredictionHostController(() => ({ promptPrediction: true, predictionCandidates: 2, predictionModel: '' }), {
      getSession: () => session,
      getLlm: () => llm,
      getRoute: () => liveCurrent,
    })
    const first = await withLive.predict({ sessionId: 's1', draftRev: 0 })
    liveCurrent = undefined
    const second = await withLive.predict({ sessionId: 's1', draftRev: 0 })
    session.projectionValues = { modelSelection: { lastUsed: { provider: 'last-p', model: 'last-m' }, next: null } }
    const third = await withLive.predict({ sessionId: 's1', draftRev: 0 })
    session.projectionValues = undefined
    const fourth = await withLive.predict({ sessionId: 's1', draftRev: 0 })
    withLive.dispose()
    // Then: priority is live current, projection next, projection lastUsed, requestHeader fallback
    expect([first.length, second.length, third.length, fourth.length]).toEqual([2, 2, 2, 2])
    expect(llm.prepareCalls.map(call => call.provider + '/' + call.model)).toEqual([
      'live-p/live-m',
      'next-p/next-m',
      'last-p/last-m',
      'deepseek/stale-header-model',
    ])
  })

  it('operator installPredictionHost default route reads live agents model.current and tracks model switch without requestHeader', async () => {
    // Given: an installed host module whose agents service exposes live model.current and session has an older requestHeader
    const session = new FakeSession('s1')
    session.routeConfig = { provider: 'deepseek', model: 'old-header' }
    let currentRoute = { provider: 'kimi', model: 'k2' }
    const llm = new FakeLlm()
    const routes: WebRoute[] = []
    const effects: (() => void)[] = []
    const ctx = {
      get(name: string) {
        if (name === 'webServer') return { register(route: WebRoute) { routes.push(route); return () => {} } }
        if (name === 'llm') return llm
        if (name === 'agents') return { get: (id: string) => (id === 's1' ? { model: { current: () => currentRoute } } : undefined) }
        if (name === 'sessions') return { get: (id: string) => (id === 's1' ? session : undefined) }
        return undefined
      },
      on() { return () => true },
      effect(fn: () => () => void) { effects.push(fn()); return () => {} },
      logger: { warn() {} },
    } as unknown as Context
    const host = installPredictionHost(ctx, () => ({ promptPrediction: true, predictionCandidates: 2 }))
    try {
      // When: predictions run before and after live Agent model changes from kimi/k2 to openai/gpt
      const a = await host.predict({ sessionId: 's1', draftRev: 0 })
      currentRoute = { provider: 'openai', model: 'gpt-next' }
      const b = await host.predict({ sessionId: 's1', draftRev: 0 })
      // Then: both predictions used live current route rather than stale requestHeader
      expect(a).toHaveLength(2)
      expect(b).toHaveLength(2)
      expect(llm.prepareCalls.map(call => call.provider + '/' + call.model)).toEqual(['kimi/k2', 'openai/gpt-next'])
      expect(routes).toHaveLength(2)
    } finally {
      for (const dispose of effects) dispose()
      host.dispose()
    }
  })

  it('operator host refuses every non-completed turn end reason and completed turns without assistant reply text', async () => {
    // Given: sessions ending in aborted, error, blocked, interrupted, max-tokens or completed without assistant text
    const reasons = ['aborted', 'error', 'blocked', 'interrupted', 'max-tokens']
    const badSessions = reasons.map((reason, index) => {
      const s = new FakeSession('bad-' + String(index))
      s.pushEvent('turn/start', { turn: 2 })
      s.pushEvent('turn/end', { turn: 2, reason: reason === 'error' ? { kind: 'error', error: { message: 'x' } } : reason === 'aborted' ? { kind: 'aborted', reason: 'user' } : { kind: reason } })
      return s
    })
    const noTextSession = new FakeSession('no-text')
    noTextSession.messages = [{ role: 'user', content: [{ type: 'text', text: '只有用户消息' }] }]
    const beforeUserOnlyAssistant = new FakeSession('old-assistant')
    beforeUserOnlyAssistant.messages = [
      { role: 'user', content: [{ type: 'text', text: '第一问' }] },
      { role: 'assistant', content: [{ type: 'text', text: '第一答' }] },
      { role: 'user', content: [{ type: 'text', text: '第二问没有助手正文' }] },
    ]
    const llm = new FakeLlm()
    const sessions = [...badSessions, noTextSession, beforeUserOnlyAssistant]
    const controller = makeController(sessions, llm)
    // When: predictions are attempted for every such session
    const results: string[][] = []
    for (const s of sessions) results.push(await controller.predict({ sessionId: s.id, draftRev: 0 }))
    // Then: all refuse with empty candidates and never call prepareCall
    expect(results).toEqual(sessions.map(() => []))
    expect(llm.prepareCalls).toHaveLength(0)
    expect(llm.streamOptions).toHaveLength(0)
  })

  it('operator full chain saves 321-character route in card and uses it on next host prediction unchanged', async () => {
    // Given: a settings card controller over a fake host form and a PredictionHostController reading resolveConfig
    const p120 = 'p'.repeat(120)
    const m200 = 'm'.repeat(200)
    const route321 = p120 + '/' + m200
    const session = new FakeSession('s1')
    const llm = new FakeLlm()
    const base: LiangShenSettings = { promptPrediction: true, predictionCandidates: 3, predictionModel: '' }
    let value: LiangShenSettings = { ...base }
    let user: LiangShenSettings = {}
    const listeners = new Set<() => void>()
    const scope = {
      getSnapshot: () => ({ status: 'ready', value, base, user, revision: 1, writable: true }),
      subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } },
      mutate: async (ops: Array<{ op: 'set' | 'unset', path: string[], value?: unknown }>) => {
        const nextValue: Record<string, unknown> = { ...value }
        const nextUser: Record<string, unknown> = { ...user }
        for (const op of ops) {
          const key = op.path[0] as keyof LiangShenSettings
          if (op.op === 'set') { nextValue[key] = op.value; nextUser[key] = op.value }
          else { nextValue[key] = base[key]; delete nextUser[key] }
        }
        value = nextValue as LiangShenSettings
        user = nextUser as LiangShenSettings
        for (const listener of listeners) listener()
        return true
      },
    }
    const catalog = new PredictionModelCatalogStore({ fetchImpl: (() => Promise.reject(new Error('unused'))) as unknown as typeof fetch })
    const card = new LiangShenSettingsCardController(scope as never, catalog)
    const host = new PredictionHostController(() => resolveConfig(value), { getSession: () => session, getLlm: () => llm })
    try {
      // When: 321-character route is committed from card and prediction runs, then component overflow 322 is edited
      card.inject().edit('predictionModel', route321)
      for (let i = 0; i < 40; i += 1) await Promise.resolve()
      const candidates = await host.predict({ sessionId: 's1', draftRev: 0 })
      card.inject().edit('predictionModel', p120 + '/' + m200 + 'x')
      for (let i = 0; i < 40; i += 1) await Promise.resolve()
      const invalidSnapshot = card.inject().hooks.liangShenSettingsCard.getSnapshot().predictionModel
      const afterInvalid = await host.predict({ sessionId: 's1', draftRev: 0 })
      // Then: 321 route committed and reached prepareCall verbatim; 322 draft stayed invalid unwritten and Host still used stored 321 route
      expect(candidates).toHaveLength(3)
      expect(llm.prepareCalls[0]?.provider).toBe(p120)
      expect(llm.prepareCalls[0]?.model).toBe(m200)
      expect(llm.prepareCalls[0]?.provider.length + 1 + llm.prepareCalls[0]!.model.length).toBe(321)
      expect(invalidSnapshot.invalid).toBe(true)
      expect(value.predictionModel).toBe(route321)
      expect(afterInvalid).toHaveLength(3)
    } finally {
      host.dispose()
      card.dispose()
    }
  })

  it('admin model catalog bounds hanging provider listModels with partial timeout and full timeout clearing timers', async () => {
    // Given: fake timers and one hanging provider plus one healthy provider
    vi.useFakeTimers()
    try {
      const llm = new FakeLlm()
      llm.providersValue = [{ id: 'fast' }, { id: 'slow' }]
      llm.modelsValue = { fast: [{ id: 'm1', name: 'M1' }], slow: [{ id: 'm2', name: 'M2' }] }
      llm.modelsHangFor = new Set(['slow'])
      const partialController = makeController([new FakeSession('s1')], llm, {}, undefined, 1_000)
      const partialPromise = partialController.modelCatalog()
      // When: the catalog timeout elapses for the hanging provider
      await vi.advanceTimersByTimeAsync(1_000)
      const partial = await partialPromise
      // Then: healthy provider models survive with partial flag and no timer remains
      expect(partial).toEqual({ models: [{ provider: 'fast', model: 'm1', label: 'M1' }], partial: true })
      expect(vi.getTimerCount()).toBe(0)

      // Given: both providers hang forever
      const allHangLlm = new FakeLlm()
      allHangLlm.providersValue = [{ id: 'h1' }, { id: 'h2' }]
      allHangLlm.modelsHangFor = new Set(['h1', 'h2'])
      const allHangController = makeController([new FakeSession('s1')], allHangLlm, {}, undefined, 500)
      const route = createPredictionModelCatalogRoute(allHangController)
      const pair = fakeReqRes({}, { method: 'GET' })
      // When: route GET exceeds the per-provider timeout for all providers
      const httpWork = route.handler(pair.reqRaw, pair.resRaw)
      await vi.advanceTimersByTimeAsync(500)
      await httpWork
      // Then: route answers controlled 500 internal_error without details or leaked timers
      expect(pair.res.statusCode).toBe(500)
      expect(pair.res.json()).toEqual({ ok: false, error: 'internal_error' })
      expect(vi.getTimerCount()).toBe(0)
      partialController.dispose()
      allHangController.dispose()
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('admin model catalog abort and controller dispose and client close cancel hanging reads without leaks', async () => {
    // Given: fake timers and controllers with hanging provider reads
    vi.useFakeTimers()
    try {
      const llm = new FakeLlm()
      llm.providersValue = [{ id: 'hang' }]
      llm.modelsHangFor = new Set(['hang'])
      const abortController = makeController([new FakeSession('s1')], llm, {}, undefined, 10_000)
      const signalAbort = new AbortController()
      const callerWork = abortController.modelCatalog(signalAbort.signal).then(
        () => 'resolved',
        () => 'rejected',
      )
      // When: caller abort, controller dispose, and socket close each fire while reads hang
      signalAbort.abort()
      const callerOutcome = await callerWork
      expect(vi.getTimerCount()).toBe(0)

      const disposeHost = makeController([new FakeSession('s1')], llm, {}, undefined, 10_000)
      const disposedWork = disposeHost.modelCatalog().then(() => 'resolved', () => 'rejected')
      disposeHost.dispose()
      const disposeOutcome = await disposedWork

      const closeHost = makeController([new FakeSession('s1')], llm, {}, undefined, 10_000)
      const route = createPredictionModelCatalogRoute(closeHost)
      const pair = fakeReqRes({}, { method: 'GET' })
      const routeWork = route.handler(pair.reqRaw, pair.resRaw)
      pair.res.emit('close')
      await routeWork
      // Then: caller abort, dispose, and socket close all stop work immediately with zero timers and no response body
      expect(callerOutcome).toBe('rejected')
      expect(disposeOutcome).toBe('rejected')
      expect(pair.res.endedBodies).toEqual([])
      expect(vi.getTimerCount()).toBe(0)
      closeHost.dispose()
      abortController.dispose()
    } finally {
      vi.useRealTimers()
    }
  })

  it('operator default budget passes 4096 tokens and 60s timeout aborts once without auto-retry or reasoningEffort override', async () => {
    // Given: fake timers and default timeoutMs (not overridden) on a hanging first stream and immediate second stream
    vi.useFakeTimers()
    try {
      const session = new FakeSession('s1')
      const llm = new FakeLlm()
      llm.streamFactory = () => hangingStream()
      const controller = makeController([session], llm)
      // When: prediction runs up to 59s and then crosses the 60s Host deadline, followed by one explicit next call
      const firstPromise = controller.predict({ sessionId: 's1', draftRev: 0 })
      await vi.advanceTimersByTimeAsync(59_000)
      const aliveAt59s = llm.streamOptions[0]?.signal?.aborted === false
      await vi.advanceTimersByTimeAsync(1_000)
      const timedOutResult = await firstPromise
      const abortedAt60s = llm.streamOptions[0]?.signal?.aborted === true
      const callsAfterTimeout = llm.prepareCalls.length
      llm.streamFactory = () => textStream([JSON.stringify({ candidates: ['立即返回的建议'] })])
      const fastResult = await controller.predict({ sessionId: 's1', draftRev: 0 })
      // Then: constants are pinned at 60s and 4096, stream aborts only at 60s with zero auto-retry and no reasoningEffort override
      expect(PREDICTION_TIMEOUT_MS).toBe(60_000)
      expect(PREDICTION_MAX_OUTPUT_TOKENS).toBe(4_096)
      expect(aliveAt59s).toBe(true)
      expect(timedOutResult).toEqual([])
      expect(abortedAt60s).toBe(true)
      expect(callsAfterTimeout).toBe(1)
      expect(llm.streamOptions).toHaveLength(2)
      expect(llm.prepareCalls[0]?.maxTokens).toBe(4_096)
      expect('reasoningEffort' in (llm.prepareCalls[0] ?? {})).toBe(false)
      expect(llm.streamOptions[0]?.reasoningEffort).toBeUndefined()
      expect(fastResult).toEqual(['立即返回的建议'])
      expect(llm.prepareCalls[1]?.maxTokens).toBe(4_096)
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })
})

class FakeSessionQuery implements PredictionSessionQueryLike {
  readonly calls: Array<{ request: Parameters<PredictionSessionQueryLike["searchSessions"]>[0]; signal?: AbortSignal }> = []
  hits: PredictionSessionQueryHitLike[] = []
  error: unknown
  hang = false
  async searchSessions(
    request: Parameters<PredictionSessionQueryLike["searchSessions"]>[0],
    exec?: Parameters<PredictionSessionQueryLike["searchSessions"]>[1],
  ): Promise<{ items: readonly PredictionSessionQueryHitLike[] }> {
    this.calls.push({ request, ...(exec?.signal === undefined ? {} : { signal: exec.signal }) })
    if (this.hang) return new Promise<never>(() => {})
    if (this.error !== undefined) throw this.error
    return { items: this.hits }
  }
}

function lastPromptUserText(llm: FakeLlm): string {
  const last = llm.streamOptions[llm.streamOptions.length - 1]
  const msg = last?.messages[0]
  if (msg === undefined || !Array.isArray(msg.content)) return ''
  return (msg.content as Array<{ type?: string; text?: string }>).filter(b => b.type === 'text' && typeof b.text === 'string').map(b => b.text).join('\n')
}

describe('prediction history reference host contract', () => {
  it('user history reference defaults false and performs zero sessionQuery access or search when off or prediction disabled', async () => {
    // Given: config defaults omitting history reference, an enabled history flag with promptPrediction off, and a counting service getter
    expect(DEFAULT_CONFIG.predictionHistoryReference).toBe(false)
    expect(resolveConfig(Config({})).predictionHistoryReference).toBe(false)
    const session = new FakeSession('s1')
    session.header = { agentPreset: 'liangshen', cwd: '/ws/a' }
    const sq = new FakeSessionQuery()
    let getSessionQueryCalls = 0
    const getSessionQuery = (): PredictionSessionQueryLike => { getSessionQueryCalls += 1; return sq }
    const llmOff = new FakeLlm()
    const offController = makeController([session], llmOff, { promptPrediction: true }, undefined, undefined, { getSessionQuery })
    const llmDisabled = new FakeLlm()
    const disabledController = new PredictionHostController(() => ({ promptPrediction: false, predictionCandidates: 3, predictionModel: '', predictionHistoryReference: true }), {
      getSession: () => session,
      getLlm: () => llmDisabled,
      getSessionQuery,
    })
    // When: predicting with history off by default, and with history on but master promptPrediction off
    const offResult = await offController.predict({ sessionId: 's1', draftRev: 0 })
    const disabledResult = await disabledController.predict({ sessionId: 's1', draftRev: 0 })
    // Then: normal candidates still predict from current session with zero sessionQuery acquisition/search, and master-off sends nothing
    expect(offResult).toHaveLength(3)
    expect(getSessionQueryCalls).toBe(0)
    expect(sq.calls).toHaveLength(0)
    expect(lastPromptUserText(llmOff)).not.toContain('[HISTORY ')
    expect(disabledResult).toEqual([])
    expect(llmDisabled.prepareCalls).toHaveLength(0)
    offController.dispose()
    disabledController.dispose()
  })

  it('user history search applies cwd filter and defense-in-depth exclusions within 3x400/1200/600/3s budgets', async () => {
    // Given: a current session in /ws/a and a corpus of foreign, current, subagent/side/rewind, tool, reminder, secret, and valid hits
    const session = new FakeSession('s1')
    session.header = { agentPreset: 'liangshen', cwd: '/ws/a' }
    session.messages = [
      { role: 'user', source: { kind: 'system-prompt' }, content: [{ type: 'text', text: 'HIDDEN_SYSTEM_QUERY_MARK' }] },
      { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '当前订单需求 ' + '改'.repeat(700) }] },
      { role: 'assistant', content: [{ type: 'text', text: '已修改部分逻辑' }] },
    ]
    const hit = (id: string, extra: Record<string, unknown>, type: string, snippet: string): PredictionSessionQueryHitLike => ({
      header: { id, cwd: '/ws/a', ...extra },
      bestMatch: { type, snippet },
    })
    const sq = new FakeSessionQuery()
    sq.hits = [
      hit('s1', {}, 'user/message', 'CUR_SESSION_MARK'),
      { header: { id: 'foreign-cwd', cwd: '/ws/other' }, bestMatch: { type: 'user/message', snippet: 'FOREIGN_CWD_MARK' } },
      hit('sub', { origin: 'subagent' }, 'user/message', 'SUBAGENT_MARK'),
      hit('side', { origin: 'side' }, 'user/message', 'SIDE_MARK'),
      hit('rew', { origin: 'rewind' }, 'user/message', 'REWIND_MARK'),
      hit('deep', { delegationDepth: 2 }, 'user/message', 'DEPTH_MARK'),
      hit('tool-ev', {}, 'tool/result', 'TOOL_RESULT_MARK'),
      { header: { id: 'shadowed-ev', cwd: '/ws/a' }, bestMatch: { type: 'user/message', surface: 'shadowed', snippet: 'SHADOWED_MARK' } },
      hit('rem', {}, 'user/message', '<system-reminder>REMINDER_MARK</system-reminder>'),
      hit('tc', {}, 'user/message', '<tool-catalog>TOOLCAT_MARK</tool-catalog>'),
      hit('sec1', {}, 'user/message', 'api_key=sk-live1234567890abcdef SECRET_KEY_MARK'),
      hit('sec2', {}, 'assistant/message', 'Authorization Bearer abcdefghijklmnop1234 BEARER_SECRET_MARK'),
      hit('sec3', {}, 'user/message', 'password: supersecretpass99 PASSWORD_MARK'),
      hit('empty', {}, 'user/message', '   '),
      hit('valid-1', {}, 'user/message', 'HIST_VALID_ONE ' + '偏'.repeat(500)),
      hit('valid-2', {}, 'assistant/message', 'HIST_VALID_TWO ' + '好'.repeat(500)),
      hit('valid-3', {}, 'user/message', 'HIST_VALID_THREE ' + '稳'.repeat(500)),
      hit('valid-4', {}, 'user/message', 'HIST_VALID_FOUR'),
    ]
    const llm = new FakeLlm()
    const controller = makeController([session], llm, { promptPrediction: true, predictionHistoryReference: true }, undefined, undefined, { getSessionQuery: () => sq })
    // When: predict runs with history reference enabled
    const result = await controller.predict({ sessionId: 's1', draftRev: 0 })
    // Then: candidates return, search uses bounded cwd/type/limit/query<=600, and only 3 bounded clean same-workspace snippets enter prompt
    expect(result).toHaveLength(3)
    expect(sq.calls).toHaveLength(1)
    const req = sq.calls[0]?.request
    expect(req?.sessionFilters).toEqual([{ kind: 'cwd', values: ['/ws/a'] }])
    expect(req?.eventFilters).toEqual([{ kind: 'type', values: ['user/message', 'assistant/message'] }])
    expect(req?.limit).toBeLessThanOrEqual(10)
    expect(req?.query.length).toBeLessThanOrEqual(600)
    expect(req?.query).not.toContain('HIDDEN_SYSTEM_QUERY_MARK')
    expect(sq.calls[0]?.signal?.aborted).toBe(false)
    const promptText = lastPromptUserText(llm)
    expect(promptText).toContain('HIST_VALID_ONE')
    expect(promptText).toContain('HIST_VALID_TWO')
    expect(promptText).toContain('HIST_VALID_THREE')
    expect(promptText).not.toContain('HIST_VALID_FOUR')
    for (const forbidden of ['CUR_SESSION_MARK', 'FOREIGN_CWD_MARK', 'SUBAGENT_MARK', 'SIDE_MARK', 'REWIND_MARK', 'DEPTH_MARK', 'TOOL_RESULT_MARK', 'SHADOWED_MARK', 'REMINDER_MARK', 'TOOLCAT_MARK', 'SECRET_KEY_MARK', 'BEARER_SECRET_MARK', 'PASSWORD_MARK']) {
      expect(promptText).not.toContain(forbidden)
    }
    const historyLines = promptText.split('\n').filter(line => line.startsWith('[HISTORY '))
    expect(historyLines).toHaveLength(3)
    for (const line of historyLines) expect(line.replace(/^\[HISTORY \d+\] /, '').length).toBeLessThanOrEqual(400)
    expect(historyLines.reduce((sum, line) => sum + line.replace(/^\[HISTORY \d+\] /, '').length, 0)).toBeLessThanOrEqual(1_200)
    controller.dispose()
  })

  it('user history fails closed without cwd or service and falls back on error, timeout, and empty results', async () => {
    // Given: missing cwd, missing service, throwing search, hanging search, and empty hits
    const noCwd = new FakeSession('s1')
    noCwd.header = { agentPreset: 'liangshen' }
    const sqNoCwd = new FakeSessionQuery()
    let noCwdGetterCalls = 0
    const cNoCwd = makeController([noCwd], new FakeLlm(), { predictionHistoryReference: true }, undefined, undefined, {
      getSessionQuery: () => { noCwdGetterCalls += 1; return sqNoCwd },
    })
    const normalSession = new FakeSession('s1')
    normalSession.header = { agentPreset: 'liangshen', cwd: '/ws/a' }
    const cNoService = makeController([normalSession], new FakeLlm(), { predictionHistoryReference: true }, undefined, undefined, { getSessionQuery: () => undefined })
    const sqErr = new FakeSessionQuery()
    sqErr.error = new Error('index unavailable')
    sqErr.hits = []
    const llmErr = new FakeLlm()
    const cErr = makeController([normalSession], llmErr, { predictionHistoryReference: true }, undefined, undefined, { getSessionQuery: () => sqErr })
    const sqEmpty = new FakeSessionQuery()
    const llmEmpty = new FakeLlm()
    const cEmpty = makeController([normalSession], llmEmpty, { predictionHistoryReference: true }, undefined, undefined, { getSessionQuery: () => sqEmpty })
    // When: predicting across all failure/fallback shapes
    const rNoCwd = await cNoCwd.predict({ sessionId: 's1', draftRev: 0 })
    const rNoService = await cNoService.predict({ sessionId: 's1', draftRev: 0 })
    const rErr = await cErr.predict({ sessionId: 's1', draftRev: 0 })
    const rEmpty = await cEmpty.predict({ sessionId: 's1', draftRev: 0 })
    // Then: all return current-session candidates with no history prompt section and missing cwd never touches sessionQuery
    expect([rNoCwd, rNoService, rErr, rEmpty].map(items => items.length)).toEqual([3, 3, 3, 3])
    expect(noCwdGetterCalls).toBe(0)
    expect(sqNoCwd.calls).toHaveLength(0)
    for (const l of [llmErr, llmEmpty]) expect(lastPromptUserText(l)).not.toContain('[HISTORY ')
    cNoCwd.dispose(); cNoService.dispose(); cErr.dispose(); cEmpty.dispose()
  })

  it('user history search obeys at most 3s budget under fake timers and prediction abort signal', async () => {
    // Given: fake timers, a hanging searchSessions that never resolves on its own, and an oversized requested history timeout
    vi.useFakeTimers()
    try {
      const session = new FakeSession('s1')
      session.header = { agentPreset: 'liangshen', cwd: '/ws/a' }
      const sq = new FakeSessionQuery()
      sq.hang = true
      sq.hits = []
      const llm = new FakeLlm()
      const controller = makeController([session], llm, { predictionHistoryReference: true }, undefined, undefined, { getSessionQuery: () => sq, historyTimeoutMs: 60_000 })
      // When: advancing time past 3 seconds while the provider ignores abort
      const pending = controller.predict({ sessionId: 's1', draftRev: 0 })
      await vi.advanceTimersByTimeAsync(3_005)
      const result = await pending
      // Then: history timed out at the 3s ceiling and prediction still returned current-session candidates
      expect(result).toHaveLength(3)
      expect(llm.prepareCalls).toHaveLength(1)
      expect(lastPromptUserText(llm)).not.toContain('[HISTORY ')
      expect(sq.calls).toHaveLength(1)
      controller.dispose()

      const abortSession = new FakeSession('s-abort')
      abortSession.header = { agentPreset: 'liangshen', cwd: '/ws/a' }
      const sqAbort = new FakeSessionQuery()
      sqAbort.hang = true
      const llmAbort = new FakeLlm()
      const cAbort = makeController([abortSession], llmAbort, { predictionHistoryReference: true }, undefined, undefined, { getSessionQuery: () => sqAbort })
      const abortPending = cAbort.predict({ sessionId: 's-abort', draftRev: 0 })
      await vi.advanceTimersByTimeAsync(0)
      expect(sqAbort.calls).toHaveLength(1)
      cAbort.cancelSession('s-abort')
      await vi.advanceTimersByTimeAsync(0)
      const abortResult = await abortPending
      expect(abortResult).toEqual([])
      expect(llmAbort.prepareCalls).toHaveLength(0)
      expect(sqAbort.calls[0]?.signal?.aborted).toBe(true)
      cAbort.dispose()
    } finally {
      vi.useRealTimers()
    }
  })

  it('user HTTP route keeps history snippets and feedback out of browser payloads and rejects malformed feedback with 400', async () => {
    // Given: a host controller with history on, sensitive history snippets, and local feedback sent in POST
    const session = new FakeSession('s1')
    session.header = { agentPreset: 'liangshen', cwd: '/ws/a' }
    const sq = new FakeSessionQuery()
    sq.hits = [{ header: { id: 'h1', cwd: '/ws/a' }, bestMatch: { type: 'user/message', snippet: 'HISTORY_SECRET_SNIPPET_QQQ' } }]
    const llm = new FakeLlm()
    const controller = makeController([session], llm, { predictionHistoryReference: true }, undefined, undefined, { getSessionQuery: () => sq })
    const route = createPredictionRoute(controller)
    const pair = fakeReqRes({
      sessionId: 's1',
      draftRev: 4,
      feedback: { adopted: ['ADOPTED_FEEDBACK_MARK_XYZ'], dismissed: ['DISMISSED_FEEDBACK_MARK_XYZ'] },
    })
    const badPair = fakeReqRes({ sessionId: 's1', draftRev: 4, feedback: { adopted: ['1', '2', '3', '4', '5'], dismissed: [] } })
    // When: sending valid and invalid feedback over the authenticated route
    await route.handler?.(pair.reqRaw, pair.resRaw)
    await route.handler?.(badPair.reqRaw, badPair.resRaw)
    // Then: browser payload carries candidates only while Host prompt sees feedback and history; invalid feedback gets 400 without LLM call
    expect(pair.res.statusCode).toBe(200)
    expect(pair.res.json()).toEqual({ ok: true, candidates: ['补充单元测试', '运行测试验证缓存', '检查边界条件'] })
    expect(pair.res.bodyText).not.toContain('HISTORY_SECRET_SNIPPET_QQQ')
    expect(pair.res.bodyText).not.toContain('ADOPTED_FEEDBACK_MARK_XYZ')
    expect(pair.res.bodyText).not.toContain('DISMISSED_FEEDBACK_MARK_XYZ')
    expect(badPair.res.statusCode).toBe(400)
    expect(badPair.res.json()).toEqual({ ok: false, error: 'invalid_request' })
    expect(llm.prepareCalls).toHaveLength(1)
    const promptText = lastPromptUserText(llm)
    expect(promptText).toContain('HISTORY_SECRET_SNIPPET_QQQ')
    expect(promptText).toContain('ADOPTED_FEEDBACK_MARK_XYZ')
    expect(promptText).toContain('DISMISSED_FEEDBACK_MARK_XYZ')
    controller.dispose()
  })
})

describe('prediction native sessionSearch history reference', () => {
  it('user prediction prefers sessionSearch over sessionQuery and filters non-root and foreign snippets', async () => {
    // Given a native sessionSearch returning mixed hits and a legacy sessionQuery that must stay untouched
    const session = new FakeSession('s1')
    session.header = { agentPreset: 'liangshen', cwd: '/ws/a' }
    session.messages = [
      { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '修复登录校验' }] },
      { role: 'assistant', content: [{ type: 'text', text: '已补上测试' }] },
    ]
    const searchCalls: Array<{ query: string; scope?: unknown; excludeSessionIds?: unknown; fields?: unknown }> = []
    const nativeSearch: PredictionSessionSearchLike = {
      async search(request) {
        searchCalls.push({ query: request.query, scope: request.scope, excludeSessionIds: request.excludeSessionIds, fields: request.fields })
        return {
          items: [
            { sessionId: 's1', cwd: '/ws/a', match: { field: 'prompt', snippet: 'SELF_SHOULD_SKIP' } },
            { sessionId: 's-other', cwd: '/ws/b', match: { field: 'prompt', snippet: 'OTHER_CWD_SKIP' } },
            { sessionId: 's-sub', cwd: '/ws/a', parentSession: 's-parent', match: { field: 'prompt', snippet: 'SUB_PARENT_SKIP' } },
            { sessionId: 's-tool', cwd: '/ws/a', match: { field: 'tool-result', snippet: 'TOOL_FIELD_SKIP' } },
            { sessionId: 's-sec', cwd: '/ws/a', match: { field: 'prompt', snippet: 'password: hunter2secret99 SECRET_WORD' } },
            { sessionId: 's-valid', cwd: '/ws/a', match: { field: 'prompt', snippet: 'NATIVE_HISTORY_VALID 修复登录态过期' } },
          ],
        }
      },
    }
    const legacySq = new FakeSessionQuery()
    const llm = new FakeLlm()
    const controller = makeController([session], llm, { promptPrediction: true, predictionHistoryReference: true }, undefined, undefined, {
      getSessionSearch: () => nativeSearch,
      getSessionQuery: () => legacySq,
    })

    // When prediction runs with history reference enabled
    const result = await controller.predict({ sessionId: 's1', draftRev: 0 })

    // Then sessionSearch serves clean root same-cwd snippets and legacy sessionQuery is never queried
    expect(result.length).toBeGreaterThan(0)
    expect(legacySq.calls).toEqual([])
    expect(searchCalls).toHaveLength(1)
    expect(searchCalls[0]?.scope).toEqual({ kind: 'workspace', paths: ['/ws/a'] })
    expect(searchCalls[0]?.excludeSessionIds).toEqual(['s1'])
    expect(searchCalls[0]?.fields).toEqual(['prompt', 'response'])
    const promptText = lastPromptUserText(llm)
    expect(promptText).toContain('NATIVE_HISTORY_VALID')
    for (const forbidden of ['SELF_SHOULD_SKIP', 'OTHER_CWD_SKIP', 'SUB_PARENT_SKIP', 'TOOL_FIELD_SKIP', 'SECRET_WORD']) {
      expect(promptText).not.toContain(forbidden)
    }
    controller.dispose()
  })
})
