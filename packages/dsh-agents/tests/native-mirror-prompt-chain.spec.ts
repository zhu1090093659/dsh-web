import { describe, expect, it, vi } from 'vitest'
import type { NativeLaunchTarget } from '../src/protocol.ts'
import { createAgentTargetStore, createMirrorBridge, installNativeMirrorPromptBridge } from '../src/client/native-mirror.ts'
import { installMethodInterceptors, registerMethodInterceptor } from '../src/client/method-interceptors.ts'
import { fakeTransport } from './agents-fixtures.ts'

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
})
