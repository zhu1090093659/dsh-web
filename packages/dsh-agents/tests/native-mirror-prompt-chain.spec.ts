import { describe, expect, it, vi } from 'vitest'
import type { NativeLaunchTarget } from '../src/protocol.ts'
import { createAgentTargetStore, createMirrorBridge, installNativeMirrorPromptBridge } from '../src/client/native-mirror.ts'
import { installMethodInterceptors, registerMethodInterceptor } from '../src/client/method-interceptors.ts'
import { fakeTransport } from './agents-fixtures.ts'
import { createPrng } from '../../../shared/testing/pbt.ts'

function flushMicrotasks(times: number): Promise<void> {
  let p = Promise.resolve()
  for (let i = 0; i < times; i++) p = p.then(() => undefined)
  return p
}

/** Mimics DSH RemoteNamespaceService getter-only prompt and Cordis getTraceable proxies. */
function makeGatewayService(nativeCalls: string[]) {
  const raw = {} as Record<string, unknown>
  Object.defineProperty(raw, 'prompt', {
    configurable: true,
    enumerable: true,
    get() {
      const callerCtx = raw
      return (request: { sessionId: string }) => {
        nativeCalls.push(request.sessionId + ':' + String((callerCtx as { tag?: string }).tag ?? 'raw'))
        return Promise.resolve({ ok: true, value: { via: 'native', sessionId: request.sessionId } })
      }
    },
  })
  const wrap = (): Record<string, unknown> => new Proxy(raw, {
    get(target, prop, receiver) {
      if (prop === Symbol.for('cordis.original')) return target
      if (typeof prop === 'symbol') return Reflect.get(target, prop, receiver)
      const desc = Object.getOwnPropertyDescriptor(target, prop)
      const value = desc && 'value' in desc ? desc.value : Reflect.get(target, prop, receiver)
      if (typeof value === 'function') return new Proxy(value, { apply: (fn, thisArg, args) => Reflect.apply(fn, thisArg, args) })
      return value
    },
  })
  return { raw, wrap }
}

describe('shared method interceptor chain under multi-plugin and HMR lifecycles', () => {
  it('user keeps a newer plugin interceptor alive when an older module instance disposes late', async () => {
    // Given two separately loaded copies of method-interceptors and a getter-only service
    vi.resetModules()
    const modV1 = await import('../src/client/method-interceptors.ts')
    vi.resetModules()
    const modV2 = await import('../src/client/method-interceptors.ts')
    expect(modV1.installMethodInterceptors === modV2.installMethodInterceptors).toBe(false)
    const nativeCalls: string[] = []
    const { raw } = makeGatewayService(nativeCalls)
    const ctxA = { get: (name: string) => name === 'remote.session' ? raw : undefined }
    const disposeOld = modV1.installMethodInterceptors(ctxA, 'remote.session', {
      prompt: (args) => (args[0] as { sessionId: string }).sessionId === 'old-harness' ? Promise.resolve({ via: 'v1' }) : undefined,
    })
    const ctxB = { get: (name: string) => name === 'remote.session' ? raw : undefined }
    const disposeNew = modV2.installMethodInterceptors(ctxB, 'remote.session', {
      prompt: (args) => (args[0] as { sessionId: string }).sessionId === 'new-harness' ? Promise.resolve({ via: 'v2' }) : undefined,
    })

    // When the old instance disposes after the new one is already mounted
    disposeOld()
    const newResult = await (raw.prompt as (req: unknown) => Promise<unknown>)({ sessionId: 'new-harness' })
    const oldResult = await (raw.prompt as (req: unknown) => Promise<unknown>)({ sessionId: 'old-harness' })

    // Then the new interceptor still claims its session while old sessions reach native
    expect(newResult).toEqual({ via: 'v2' })
    expect(oldResult).toEqual({ ok: true, value: { via: 'native', sessionId: 'old-harness' } })
    expect(nativeCalls).toEqual(['old-harness:raw'])
    disposeNew()
  })

  it('user routes through the shared chain on raw service even when callers read two different proxies', async () => {
    // Given getter-only raw service and two traceable-like proxies plus an SSH-style wrapper
    const nativeCalls: string[] = []
    const { raw, wrap } = makeGatewayService(nativeCalls)
    const proxyFromAgents = wrap()
    const proxyFromSsh = wrap()
    const sshCtx = {
      get: (name: string) => name === 'remote.session' ? proxyFromSsh : undefined,
      inject: (_deps: readonly string[], cb: (inner: unknown) => unknown) => {
        const cleanup = cb({ get: (name: string) => name === 'remote.session' ? proxyFromSsh : undefined })
        return { dispose: () => { if (typeof cleanup === 'function') cleanup() } }
      },
    }
    const disposeSsh = installMethodInterceptors(sshCtx, 'remote.session', {
      prompt: (args) => (args[0] as { sessionId: string }).sessionId === 'ssh-1' ? Promise.resolve({ via: 'ssh' }) : undefined,
    })
    const disposeAgent = registerMethodInterceptor(proxyFromAgents, 'prompt', (args) =>
      (args[0] as { sessionId: string }).sessionId === 'agent-1' ? Promise.resolve({ via: 'agent' }) : undefined)

    // When prompts are sent via a third proxy reference
    const proxyThird = wrap()
    const sshResult = await (proxyThird.prompt as (req: unknown) => Promise<unknown>)({ sessionId: 'ssh-1' })
    const agentResult = await (proxyThird.prompt as (req: unknown) => Promise<unknown>)({ sessionId: 'agent-1' })
    disposeSsh()
    const agentStillAfterSshDispose = await (proxyFromAgents.prompt as (req: unknown) => Promise<unknown>)({ sessionId: 'agent-1' })

    // Then both proxies reach the same chain and removing one leaves the other intact
    expect(sshResult).toEqual({ via: 'ssh' })
    expect(agentResult).toEqual({ via: 'agent' })
    expect(agentStillAfterSshDispose).toEqual({ via: 'agent' })
    expect(nativeCalls).toEqual([])
    disposeAgent()
    expect(typeof Object.getOwnPropertyDescriptor(raw, 'prompt')?.get).toBe('function')
  })

  it('operator disposes Cordis-style async inject fibers without stale handlers firing in the dispose tick', async () => {
    // Given an async inject host mirroring Cordis Fiber deferred reload/unload
    const nativeCalls: string[] = []
    const { raw } = makeGatewayService(nativeCalls)
    const makeAsyncCtx = () => ({
      get: (name: string) => name === 'remote.session' ? raw : undefined,
      inject: (_deps: readonly string[], cb: (inner: unknown) => unknown) => {
        let cleanup: unknown
        const ready = (async () => {
          await Promise.resolve()
          cleanup = cb({ get: (name: string) => name === 'remote.session' ? raw : undefined })
        })()
        return {
          ready,
          dispose: () => (async () => {
            await ready
            await flushMicrotasks(2)
            if (typeof cleanup === 'function') cleanup()
          })(),
        }
      },
    })
    const disposeV1 = installMethodInterceptors(makeAsyncCtx(), 'remote.session', {
      prompt: (args) => Promise.resolve({ via: 'v1', id: (args[0] as { sessionId: string }).sessionId }),
    })
    await flushMicrotasks(3)
    const disposeV2 = installMethodInterceptors(makeAsyncCtx(), 'remote.session', {
      prompt: (args) => {
        const id = (args[0] as { sessionId: string }).sessionId
        return id.startsWith('harness') ? Promise.resolve({ via: 'v2', id }) : undefined
      },
    })
    await flushMicrotasks(3)

    // When v1 outer disposer runs and a prompt is sent in the very same synchronous tick
    disposeV1()
    const immediate = await (raw.prompt as (req: unknown) => Promise<unknown>)({ sessionId: 'harness-1' })
    await flushMicrotasks(8)
    const afterAsyncFlush = await (raw.prompt as (req: unknown) => Promise<unknown>)({ sessionId: 'harness-2' })

    // Then v1 never intercepts either call and v2 remains mounted through late async disposals
    expect(immediate).toEqual({ via: 'v2', id: 'harness-1' })
    expect(afterAsyncFlush).toEqual({ via: 'v2', id: 'harness-2' })
    expect(nativeCalls).toEqual([])
    disposeV2()
  })

  it('operator restores the original method only after every interceptor on that service has disposed', async () => {
    // Given two interceptors sharing a plain service
    const originalPrompt = async () => ({ via: 'original' })
    const remoteSession = { prompt: originalPrompt }
    const removeA = registerMethodInterceptor(remoteSession, 'prompt', () => undefined)
    const removeB = registerMethodInterceptor(remoteSession, 'prompt', () => undefined)

    // When disposing in non-LIFO order
    removeA()
    removeA()
    const afterA = remoteSession.prompt
    removeB()
    const afterB = remoteSession.prompt

    // Then intermediate state stays on dispatcher and final state restores exact original reference
    expect(afterA === originalPrompt).toBe(false)
    expect(afterB).toBe(originalPrompt)
  })
})

describe('harness prompt routing never falls back to the local model loop silently', () => {
  const makePromptCtx = (remoteSession: Record<string, unknown>) => ({
    inject: (_deps: readonly string[], cb: (inner: unknown) => unknown) => {
      const cleanup = cb({ get: (name: string) => name === 'remote.session' ? remoteSession : undefined })
      return { dispose: () => { if (typeof cleanup === 'function') cleanup() } }
    },
  })

  it('user receives an explicit failure and keeps the pending target when harness launch returns non-mirror', async () => {
    // Given a session bound to an external harness target
    const bridge = createMirrorBridge([])
    const targets = createAgentTargetStore()
    const target: NativeLaunchTarget = { kind: 'harness', harnessId: 'kimi-code' }
    targets.set('s-harness', { target, label: 'Kimi Code' })
    const transport = fakeTransport({ nativeLaunch: async () => ({ sessionId: 's-harness', mirror: false }) })
    const originalCalls: string[] = []
    const remoteSession = {
      async prompt(request: { sessionId: string }) {
        originalCalls.push(request.sessionId)
        return { ok: true, value: { via: 'native-model' } }
      },
      async cancel() { return { ok: true, value: {} } },
    }
    const dispose = installNativeMirrorPromptBridge(makePromptCtx(remoteSession) as never, bridge, transport, undefined, targets)

    // When sending the prompt through remote.session.prompt
    const result = await (remoteSession.prompt as (req: unknown) => Promise<{ ok: boolean; error?: { message: string } }>)({
      sessionId: 's-harness',
      content: [{ type: 'text', text: 'comment out banner' }],
    })

    // Then native model prompt never ran, an explicit error returned, and binding kept for retry
    expect(result.ok).toBe(false)
    expect(typeof result.error?.message).toBe('string')
    expect(originalCalls).toEqual([])
    expect(targets.get('s-harness')?.target).toEqual(target)
    dispose()
  })

  it('user receives an explicit failure when harness launch rejects or throws synchronously', async () => {
    // Given a pending harness target whose nativeLaunch throws synchronously
    const bridge = createMirrorBridge([])
    const targets = createAgentTargetStore()
    targets.set('s-throw', { target: { kind: 'harness', harnessId: 'kimi-code' }, label: 'Kimi Code' })
    const transport = fakeTransport({
      nativeLaunch: () => { throw new Error('kimi acp failed to start') },
    })
    const originalCalls: string[] = []
    const remoteSession = {
      async prompt(request: { sessionId: string }) {
        originalCalls.push(request.sessionId)
        return { ok: true, value: {} }
      },
    }
    const dispose = installNativeMirrorPromptBridge(makePromptCtx(remoteSession) as never, bridge, transport, undefined, targets)

    // When prompting through remote.session.prompt
    const result = await (remoteSession.prompt as (req: unknown) => Promise<{ ok: boolean; error?: { message: string } }>)({
      sessionId: 's-throw',
      content: [{ type: 'text', text: 'hello harness' }],
    })

    // Then error message surfaces and native loop is untouched
    expect(result.ok).toBe(false)
    expect(result.error?.message).toContain('kimi acp failed to start')
    expect(originalCalls).toEqual([])
    expect(targets.get('s-throw')?.label).toBe('Kimi Code')
    dispose()
  })

  it('operator still hands a non-harness DSH target prompt to native remote.session.prompt after prepare', async () => {
    // Given a pending DSH member target on an existing session
    const bridge = createMirrorBridge([])
    const targets = createAgentTargetStore()
    targets.set('s-dsh-member', { target: { kind: 'member', teamId: 't1', memberId: 'm1' }, label: 'DSH member' })
    const transport = fakeTransport({ nativeLaunch: async () => ({ sessionId: 's-dsh-member', mirror: false }) })
    const originalCalls: string[] = []
    const remoteSession = {
      async prompt(request: { sessionId: string }) {
        originalCalls.push(request.sessionId)
        return { ok: true, value: { via: 'native-model' } }
      },
    }
    const dispose = installNativeMirrorPromptBridge(makePromptCtx(remoteSession) as never, bridge, transport, undefined, targets)

    // When sending prompt
    const result = await (remoteSession.prompt as (req: unknown) => Promise<{ ok: boolean; value?: { via?: string } }>)({
      sessionId: 's-dsh-member',
      content: [{ type: 'text', text: 'run natively' }],
    })

    // Then original native prompt executes exactly once with the original session id
    expect(result).toEqual({ ok: true, value: { via: 'native-model' } })
    expect(originalCalls).toEqual(['s-dsh-member'])
    dispose()
  })

  it('user forwards non-empty first prompts verbatim via remote.session.prompt and omits empty or malformed firstMessage without native model loop', async () => {
    // Given a fixed-seed PRNG, finite content pools and an independent firstMessage reference oracle
    interface FirstMessageOutcome {
      readonly present: boolean
      readonly value: string | undefined
    }
    const oracleMatches = (got: FirstMessageOutcome, expected: FirstMessageOutcome): boolean =>
      got.present === expected.present && got.value === expected.value
    const projectText = (text: string | undefined): FirstMessageOutcome =>
      text === undefined ? { present: false, value: undefined } : { present: true, value: text }
    const isTextBlock = (part: unknown): part is { type: 'text'; text: string } => {
      if (typeof part !== 'object' || part === null || Array.isArray(part)) return false
      const record = part as Record<string, unknown>
      return record.type === 'text' && typeof record.text === 'string'
    }
    const oracleFirstMessage = (content: unknown): string | undefined => {
      if (typeof content === 'string') return content.trim() === '' ? undefined : content
      if (!Array.isArray(content)) return undefined
      const texts: string[] = []
      for (const part of content) {
        if (!isTextBlock(part)) return undefined
        texts.push(part.text)
      }
      const joined = texts.join('\n')
      return joined.trim() === '' ? undefined : joined
    }
    const oracleOutcome = (content: unknown): FirstMessageOutcome => projectText(oracleFirstMessage(content))
    const SEED = 0x91d2002
    const RUNS = 240
    const rng = createPrng(SEED)
    const NONEMPTY_STRINGS = ['hello harness', '  keep surrounding spaces  ', '\tlead tab and newline\n', '第一行\n第二行', 'prefix · suffix', 'single word'] as const
    const BLOCK_TEXTS = ['alpha', 'beta', ' gamma ', '', '  ', '修复样式', '\nline\n'] as const
    const BLANK_CONTENTS: readonly unknown[] = ['', '   ', '\n\t  \n', [], [{ type: 'text', text: '' }], [{ type: 'text', text: ' ' }, { type: 'text', text: '\n\t' }]]
    const MALFORMED_CONTENTS: readonly unknown[] = [
      undefined,
      null,
      42,
      true,
      { type: 'text', text: 'bare object not wrapped in array' },
      ['raw string in array'],
      [null],
      [{ type: 'text', text: 123 }],
      [{ type: 'text' }],
      [{ type: 'TEXT', text: 'upper type' }],
      [{ type: 'text', text: 'valid first' }, { type: 'image', url: 'file:///tmp/a.png' }],
      [{ type: 'text', text: 'valid' }, 'trailing raw string'],
      [{ type: 'text', text: '   ' }, { type: 'image' }],
    ]
    const witnessTrim = '  padded first message  '
    const witnessBlocks = [{ type: 'text', text: 'first block' }, { type: 'text', text: 'second block' }]
    const witnessMixed = [{ type: 'text', text: 'keep intro' }, { type: 'image', url: 'file:///tmp/b.png' }]
    const witnessBlank = '   '

    // When prompts run through the public remote.session.prompt chain across the fixed-seed loop
    let forwardedStrings = 0
    let forwardedBlockArrays = 0
    let omittedBlankOrEmpty = 0
    let omittedMalformed = 0
    let mirrorTrueLaunches = 0
    let mirrorFalseLaunches = 0
    for (let i = 0; i < RUNS; i += 1) {
      const kind = i % 4
      let content: unknown
      if (kind === 0) content = rng.pick(NONEMPTY_STRINGS)
      else if (kind === 1) {
        const blocks: Array<Record<string, unknown>> = []
        const count = rng.int(1, 5)
        for (let b = 0; b < count; b += 1) {
          const block: Record<string, unknown> = { type: 'text', text: rng.pick(BLOCK_TEXTS) }
          if (rng.bool(0.2)) block.extra = b
          blocks.push(block)
        }
        content = blocks
      } else if (kind === 2) content = rng.pick(BLANK_CONTENTS)
      else content = rng.pick(MALFORMED_CONTENTS)

      const sessionId = `s-d91-2-${i}`
      const target: NativeLaunchTarget = { kind: 'harness', harnessId: 'kimi-code' }
      const targets = createAgentTargetStore()
      targets.set(sessionId, { target, label: 'Kimi Code' })
      const bridge = createMirrorBridge([])
      const mirrorOutcome = rng.bool(0.5)
      const nativeLoopSessions: string[] = []
      const remoteSession = {
        async prompt(request: { sessionId: string }) {
          nativeLoopSessions.push(request.sessionId)
          return { ok: true, value: { via: 'native-model-loop' } }
        },
        async cancel() { return { ok: true, value: {} } },
      }
      const transport = fakeTransport({
        nativeLaunch: async () => ({ sessionId, mirror: mirrorOutcome }),
      })
      const dispose = installNativeMirrorPromptBridge(makePromptCtx(remoteSession) as never, bridge, transport, undefined, targets)
      try {
        const result = await (remoteSession.prompt as (req: unknown) => Promise<{ ok: boolean; value?: { accepted?: boolean }; error?: { message: string } }>)({
          sessionId,
          content,
        })

        const expected = oracleOutcome(content)
        expect(transport.nativeLaunches).toHaveLength(1)
        const launch = transport.nativeLaunches[0]!
        const got: FirstMessageOutcome = {
          present: Object.prototype.hasOwnProperty.call(launch, 'firstMessage'),
          value: launch.firstMessage,
        }
        expect(oracleMatches(got, expected)).toBe(true)
        expect(got.present).toBe(expected.present)
        expect(got.value).toBe(expected.value)
        expect(launch.target).toEqual(target)
        expect(launch.sessionId).toBe(sessionId)
        expect(nativeLoopSessions).toEqual([])
        expect(transport.nativeMirrorPrompts).toEqual([])

        if (mirrorOutcome) {
          mirrorTrueLaunches += 1
          expect(result).toEqual({ ok: true, value: { accepted: true } })
          expect(bridge.isMirrorSessionId(sessionId)).toBe(true)
          expect(targets.get(sessionId)).toBeUndefined()
        } else {
          mirrorFalseLaunches += 1
          expect(result.ok).toBe(false)
          expect(typeof result.error?.message === 'string' && result.error.message !== '').toBe(true)
          expect(bridge.isMirrorSessionId(sessionId)).toBe(false)
          expect(targets.get(sessionId)).toEqual({ target, label: 'Kimi Code' })
        }

        if (expected.present) {
          if (Array.isArray(content)) forwardedBlockArrays += 1
          else forwardedStrings += 1
        } else if (kind === 3) {
          omittedMalformed += 1
          expect(expected.value).toBeUndefined()
        } else {
          omittedBlankOrEmpty += 1
          expect(kind === 2 || Array.isArray(content)).toBe(true)
        }
      } finally {
        dispose()
      }
    }

    // Then every firstMessage rule held, native model loop never ran, and wrong firstMessage mutants fail the oracle
    expect(forwardedStrings).toBeGreaterThan(0)
    expect(forwardedBlockArrays).toBeGreaterThan(0)
    expect(omittedBlankOrEmpty).toBeGreaterThan(0)
    expect(omittedMalformed).toBeGreaterThan(0)
    expect(mirrorTrueLaunches).toBeGreaterThan(0)
    expect(mirrorFalseLaunches).toBeGreaterThan(0)
    expect(oracleFirstMessage(witnessTrim)).toBe('  padded first message  ')
    expect(oracleFirstMessage(witnessBlocks)).toBe('first block\nsecond block')
    expect(oracleFirstMessage(witnessMixed)).toBeUndefined()
    expect(oracleFirstMessage(witnessBlank)).toBeUndefined()

    const mutantTrimFirstMessage = (content: unknown): FirstMessageOutcome => {
      const text = oracleFirstMessage(content)
      return projectText(text === undefined ? undefined : text.trim())
    }
    const mutantFirstBlockOnly = (content: unknown): FirstMessageOutcome => {
      if (Array.isArray(content) && content.length > 0 && isTextBlock(content[0])) return projectText(content[0].text)
      return oracleOutcome(content)
    }
    const mutantSkipMalformedParts = (content: unknown): FirstMessageOutcome => {
      if (!Array.isArray(content)) return oracleOutcome(content)
      const texts: string[] = []
      for (const part of content) if (isTextBlock(part)) texts.push(part.text)
      const joined = texts.join('\n')
      return projectText(joined.trim() === '' ? undefined : joined)
    }
    const mutantBlankAsPresent = (content: unknown): FirstMessageOutcome => {
      if (typeof content === 'string') return { present: true, value: content }
      return oracleOutcome(content)
    }

    expect(mutantTrimFirstMessage(witnessTrim)).toEqual({ present: true, value: 'padded first message' })
    expect(oracleMatches(mutantTrimFirstMessage(witnessTrim), oracleOutcome(witnessTrim))).toBe(false)
    expect(mutantFirstBlockOnly(witnessBlocks)).toEqual({ present: true, value: 'first block' })
    expect(oracleMatches(mutantFirstBlockOnly(witnessBlocks), oracleOutcome(witnessBlocks))).toBe(false)
    expect(mutantSkipMalformedParts(witnessMixed)).toEqual({ present: true, value: 'keep intro' })
    expect(oracleMatches(mutantSkipMalformedParts(witnessMixed), oracleOutcome(witnessMixed))).toBe(false)
    expect(mutantBlankAsPresent(witnessBlank)).toEqual({ present: true, value: '   ' })
    expect(oracleMatches(mutantBlankAsPresent(witnessBlank), oracleOutcome(witnessBlank))).toBe(false)
  })
})
