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
  PREDICTION_ROUTE_PATH,
  type PredictionConfig,
} from '../src/core/prediction.ts'
import {
  PredictionHostController,
  createPredictionRoute,
  installPredictionHost,
  type PredictionLlmLike,
  type PredictionSessionLike,
} from '../src/host/prediction.ts'

class FakeSession implements PredictionSessionLike {
  readonly id: string
  seq = 0
  readonly events: { seq: number; type: string }[] = []
  messages: unknown[] = [
    { role: 'user', content: [{ type: 'text', text: '帮我实现一个本地缓存模块' }] },
    { role: 'assistant', content: [{ type: 'text', text: '缓存模块已实现，下一步可以补单元测试。' }] },
  ]
  routeConfig: { provider?: string; model?: string } | undefined = { provider: 'deepseek', model: 'deepseek-chat' }
  header: { agentPreset?: string } = { agentPreset: 'liangshen' }

  constructor(id: string, closedTurn = true) {
    this.id = id
    this.pushEvent('turn/start')
    if (closedTurn) this.pushEvent('turn/end')
  }

  pushEvent(type: string): void {
    this.events.push({ seq: this.seq, type })
    this.seq += 1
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

function makeController(sessions: readonly FakeSession[], llm: FakeLlm | undefined, config: Partial<PredictionConfig> = {}, timeoutMs?: number) {
  const resolved: PredictionConfig = {
    promptPrediction: config.promptPrediction ?? true,
    predictionCandidates: config.predictionCandidates ?? 3,
  }
  return new PredictionHostController(() => resolved, {
    getSession: id => sessions.find(session => session.id === id),
    getLlm: () => llm,
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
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
    expect(routes).toHaveLength(1)
    expect(route?.path).toBe(PREDICTION_ROUTE_PATH)
    expect(route?.auth).toBe('required')
    expect(pair.res.statusCode).toBe(200)
    expect(pair.res.headers['cache-control']).toBe('no-store')
    expect(pair.res.json()).toEqual({ ok: true, candidates: ['补充单元测试', '运行测试验证缓存'] })
    expect(llm.prepareCalls).toHaveLength(1)
    expect(llm.prepareCalls[0]?.provider).toBe('deepseek')
    expect(llm.prepareCalls[0]?.model).toBe('deepseek-chat')
    expect(llm.prepareCalls[0]?.maxTokens).toBe(PREDICTION_MAX_OUTPUT_TOKENS)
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
})
