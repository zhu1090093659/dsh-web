import { describe, expect, it } from 'vitest'
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import { installMirrorPromptInterception } from '../src/client/remote-projects/mirror-prompt.ts'
import { installMirrorRoutingInterception, type MirrorRoutingBridge } from '../src/client/remote-projects/mirror-routing.ts'
import type { RemoteProjectsApi } from '../src/client/remote-projects/controller.ts'

function makeCtx(services: Record<string, Record<string, unknown>>): { ctx: ClientContext } {
  const inner = { get: (name: string): unknown => services[name] } as unknown as ClientContext
  const ctx = {
    inject: (_deps: readonly string[], callback: (inner: ClientContext) => (() => void) | void) => {
      const dispose = callback(inner)
      return { dispose: () => { dispose?.() } }
    },
  } as unknown as ClientContext
  return { ctx }
}

const mirrorBridge: MirrorRoutingBridge & { isMirrorSessionId(id: string): boolean; hasMirrorSessions(): boolean } = {
  isMirrorSessionId: (id: string) => id === 'child-local' || id === 'root-local',
  hasMirrorSessions: () => true,
  mirrorParentLocalId: (id: string) => (id === 'child-local' ? 'root-local' : undefined),
  remoteTargetForLocal: (id: string) => {
    if (id === 'child-local') return { alias: 'mac', remoteId: 'child-remote' }
    if (id === 'root-local') return { alias: 'mac', remoteId: 'root-remote' }
    return undefined
  },
}

describe('mirror model selection interception on client', () => {
  it('operator selecting a model on mirror sessions routes through mirror model API while local sessions keep original remote', async () => {
    // Given intercepted session and subagent model selection methods
    const localSelectCalls: Array<Record<string, unknown>> = []
    const localSubSelectCalls: Array<Record<string, unknown>> = []
    const originalSelect = async (request: Record<string, unknown>): Promise<unknown> => { localSelectCalls.push(request); return { ok: true, value: { origin: 'local' } } }
    const originalSubSelect = async (request: Record<string, unknown>): Promise<unknown> => { localSubSelectCalls.push(request); return { ok: true, value: { origin: 'local-sub' } } }
    const sessionService: Record<string, unknown> = { selectModel: originalSelect }
    const subagentsService: Record<string, unknown> = { selectModelByUser: originalSubSelect }
    const { ctx } = makeCtx({ 'remote.session': sessionService, 'remote.subagents': subagentsService })
    const modelCalls: Array<Record<string, unknown>> = []
    const api = {
      selectMirrorModel: async (params: Record<string, unknown>) => {
        modelCalls.push(params)
        if (params.localSessionId === 'plain-child') throw new Error('mirror session is not open')
        if (params.model === 'rejected') throw new Error('remote model unavailable')
        return { selected: { provider: params.provider as string, model: params.model as string } }
      },
    } as unknown as RemoteProjectsApi
    const dispose = installMirrorPromptInterception(ctx, mirrorBridge, api)

    // When the operator selects models on mirror root, mirror child, rejected model, and local sessions
    const rootResult = await (sessionService.selectModel as (r: unknown) => Promise<unknown>)({ sessionId: 'root-local', provider: 'p', model: 'm1', reasoningEffort: 'high' })
    const childResult = await (subagentsService.selectModelByUser as (r: unknown) => Promise<unknown>)({ childSessionId: 'child-local', provider: 'p', model: 'm2' })
    const failedResult = await (subagentsService.selectModelByUser as (r: unknown) => Promise<unknown>)({ childSessionId: 'child-local', provider: 'p', model: 'rejected' })
    const localResult = await (sessionService.selectModel as (r: unknown) => Promise<unknown>)({ sessionId: 'plain-local', provider: 'p', model: 'm3' })
    const localSubResult = await (subagentsService.selectModelByUser as (r: unknown) => Promise<unknown>)({ childSessionId: 'plain-child', provider: 'p', model: 'm4' })

    // Then mirror ids hit mirror API and non-mirror ids reach original methods once
    expect(rootResult).toEqual({ ok: true, value: { selected: { provider: 'p', model: 'm1' } } })
    expect(childResult).toEqual({ ok: true, value: { selected: { provider: 'p', model: 'm2' } } })
    expect(failedResult).toEqual({ ok: false, error: { code: 'gateway/bad-request', message: 'remote model unavailable' } })
    expect(localResult).toEqual({ ok: true, value: { origin: 'local' } })
    expect(localSubResult).toEqual({ ok: true, value: { origin: 'local-sub' } })
    expect(modelCalls).toEqual([
      { localSessionId: 'root-local', provider: 'p', model: 'm1', reasoningEffort: 'high' },
      { localSessionId: 'child-local', provider: 'p', model: 'm2' },
      { localSessionId: 'child-local', provider: 'p', model: 'rejected' },
      { localSessionId: 'plain-child', provider: 'p', model: 'm4' },
    ])
    expect(localSelectCalls).toEqual([{ sessionId: 'plain-local', provider: 'p', model: 'm3' }])
    expect(localSubSelectCalls).toEqual([{ childSessionId: 'plain-child', provider: 'p', model: 'm4' }])

    // When interception is disposed
    dispose()

    // Then original methods are restored by identity
    expect(sessionService.selectModel).toBe(originalSelect)
    expect(subagentsService.selectModelByUser).toBe(originalSubSelect)
  })
})

describe('mirror session address and environment panel routing on client', () => {
  it('operator opening mirror child targets via sessions or uiWorkspace passes normalized local subagent addresses', async () => {
    // Given sessions and uiWorkspace services on the client
    const retainArgs: Array<unknown> = []
    const openArgs: Array<unknown> = []
    const originalSubagentAddress = (_id: string): unknown => undefined
    const sessionsService: Record<string, unknown> = {
      subagentAddress: originalSubagentAddress,
      retain: (target: unknown, opts?: unknown) => { retainArgs.push(target, opts); return { target } },
    }
    const workspaceService: Record<string, unknown> = {
      openSession: (target: unknown) => { openArgs.push(target); return undefined },
    }
    let mirrorCalls = 0
    const ensureParams: Array<Record<string, unknown>> = []
    let releaseMirror: (() => void) | undefined
    const api = {
      mirrorRemoteSession: (params: { alias: string; sessionId: string }) => {
        mirrorCalls += 1
        ensureParams.push(params as unknown as Record<string, unknown>)
        return new Promise<{ sessionId: string; mirrorSessionIds: string[] }>(resolve => {
          releaseMirror = () => resolve({ sessionId: 'child-local', mirrorSessionIds: ['child-local'] })
        })
      },
    } as unknown as RemoteProjectsApi
    const { ctx } = makeCtx({ sessions: sessionsService, uiWorkspace: workspaceService })
    const dispose = installMirrorRoutingInterception(ctx, mirrorBridge, api)

    // When the operator opens or retains mirror children by string or partial object, and non-mirror ids
    const addressFallback = (sessionsService.subagentAddress as (id: string) => unknown)('child-local')
    const nonMirrorAddress = (sessionsService.subagentAddress as (id: string) => unknown)('plain-session')
    ;(sessionsService.retain as (...a: unknown[]) => unknown)('child-local', { source: 'mainView' })
    ;(sessionsService.retain as (...a: unknown[]) => unknown)('root-local')
    ;(sessionsService.retain as (...a: unknown[]) => unknown)('plain-session')
    ;(workspaceService.openSession as (target: unknown) => void)('child-local')
    ;(workspaceService.openSession as (target: unknown) => void)({ parentSessionId: 'wrong-parent', childSessionId: 'child-local', mode: 'continuable' })

    // Then retain and openSession receive normalized subagent addresses and non-mirror targets pass through
    expect(addressFallback).toEqual({ parentSessionId: 'root-local', childSessionId: 'child-local', mode: 'unknown' })
    expect(nonMirrorAddress).toBe(undefined)
    expect(retainArgs).toEqual([
      { parentSessionId: 'root-local', childSessionId: 'child-local', mode: 'unknown' }, { source: 'mainView' },
      'root-local', undefined,
      'plain-session', undefined,
    ])
    expect(openArgs).toEqual([
      { parentSessionId: 'root-local', childSessionId: 'child-local', mode: 'unknown' },
      { parentSessionId: 'root-local', childSessionId: 'child-local', mode: 'continuable' },
    ])
    expect(mirrorCalls).toBe(2)
    expect(ensureParams).toEqual([{ alias: 'mac', sessionId: 'child-remote' }, { alias: 'mac', sessionId: 'root-remote' }])
    releaseMirror?.()

    // When interception is disposed
    dispose()

    // Then original methods are restored
    expect(sessionsService.subagentAddress).toBe(originalSubagentAddress)
  })

  it('operator resolving a mirror child subagentAddress upgrades unknown mode to descriptor mode for model selector availability', async () => {
    // Given mirror metadata carrying a continuable mode for the local child id and a retain spy list
    const retainedTargets: Array<unknown> = []
    const sessionsService: Record<string, unknown> = {
      subagentAddress: () => ({ parentSessionId: 'root-local', childSessionId: 'child-local', mode: 'unknown' }),
      retain: (target: unknown) => { retainedTargets.push(target); return target },
    }
    const { ctx } = makeCtx({ sessions: sessionsService })
    const originalRetain = sessionsService.retain
    const bridge: MirrorRoutingBridge = {
      ...mirrorBridge,
      mirrorModeOf: (id: string) => (id === 'child-local' ? 'continuable' : undefined),
    }
    const dispose = installMirrorRoutingInterception(ctx, bridge, {} as RemoteProjectsApi)

    // When subagentAddress and string retain are resolved for the mirror child
    const address = (sessionsService.subagentAddress as (id: string) => unknown)('child-local')
    ;(sessionsService.retain as (target: unknown) => unknown)('child-local')

    // Then both report continuable mode so model selection stays available
    expect(address).toEqual({ parentSessionId: 'root-local', childSessionId: 'child-local', mode: 'continuable' })
    expect(retainedTargets).toEqual([{ parentSessionId: 'root-local', childSessionId: 'child-local', mode: 'continuable' }])
    dispose()
    expect(sessionsService.retain).toBe(originalRetain)
  })

  it('operator opening session panel environment on a mirror session keeps stream open without local git probes', async () => {
    // Given a forgePanel namespace with original methods and a local session alongside a mirror session
    let localFollowArgs: Array<unknown> = []
    let localRevisitCount = 0
    const localStream = { async *[Symbol.asyncIterator]() { yield { directory: '/local' } } }
    const originalFollow = (...args: unknown[]): unknown => { localFollowArgs = args; return localStream }
    const originalRevisit = async (sessionId: string): Promise<unknown> => { localRevisitCount += 1; return { ok: true, value: sessionId } }
    const originalRefresh = async (sessionId: string): Promise<unknown> => { localRevisitCount += 1; return { ok: true, value: sessionId } }
    const forgeService: Record<string, unknown> = {
      follow: originalFollow,
      revisit: originalRevisit,
      refresh: originalRefresh,
    }
    const { ctx } = makeCtx({ 'remote.forgePanel': forgeService })
    const dispose = installMirrorRoutingInterception(ctx, mirrorBridge, {} as RemoteProjectsApi)

    // When the operator opens forge follow for a mirror session and consumes one frame until abort
    const ac = new AbortController()
    const mirrorStream = (forgeService.follow as (id: string, signal: AbortSignal) => AsyncIterable<unknown> & { dispose(): void })('child-local', ac.signal)
    const iterator = mirrorStream[Symbol.asyncIterator]()
    let settled = false
    const pending = iterator.next().then(result => { settled = true; return result })
    for (let i = 0; i < 10; i += 1) await Promise.resolve()
    const settledBeforeAbort = settled
    ac.abort()
    const afterAbort = await pending
    const afterDone = await iterator.next()

    // And when revisit/refresh are called for mirror and local sessions
    const mirrorRevisit = await (forgeService.revisit as (id: string) => Promise<unknown>)('child-local')
    const mirrorRefresh = await (forgeService.refresh as (id: string) => Promise<unknown>)('child-local')
    const localFollow = (forgeService.follow as (...a: unknown[]) => unknown)('local-plain', undefined)
    const localRevisit = await (forgeService.revisit as (id: string) => Promise<unknown>)('local-plain')

    // Then mirror stream stayed open without emitting until abort, and revisit/refresh avoided local git calls
    expect(settledBeforeAbort).toBe(false)
    expect(afterAbort).toEqual({ done: true, value: undefined })
    expect(afterDone).toEqual({ done: true, value: undefined })
    expect(mirrorRevisit).toEqual({ ok: true, value: null })
    expect(mirrorRefresh).toEqual({ ok: true, value: null })
    expect(localFollow).toBe(localStream)
    expect(localFollowArgs).toEqual(['local-plain', undefined])
    expect(localRevisit).toEqual({ ok: true, value: 'local-plain' })
    expect(localRevisitCount).toBe(1)

    // When interception is disposed
    dispose()

    // Then original forgePanel methods are restored by identity
    expect(forgeService.follow).toBe(originalFollow)
    expect(forgeService.revisit).toBe(originalRevisit)
    expect(forgeService.refresh).toBe(originalRefresh)
  })
})

describe('mirror model selection fallback codes and live ensure lifecycle', () => {
  it('operator selecting a model on an unsynced child falls back only on not-open errors and preserves error codes', async () => {
    // Given an unsynced child id when mirror sessions exist and a bridge error carrying a code
    const localSubCalls: Array<Record<string, unknown>> = []
    const originalSubSelect = async (request: Record<string, unknown>): Promise<unknown> => { localSubCalls.push(request); return { ok: true, value: { origin: 'local' } } }
    const subagentsService: Record<string, unknown> = { selectModelByUser: originalSubSelect }
    const { ctx } = makeCtx({ 'remote.subagents': subagentsService })
    const api = {
      selectMirrorModel: async (params: Record<string, unknown>) => {
        if (params.localSessionId === 'bridge-down-child') {
          const error = new Error('remote DSH host is not running') as Error & { code?: string }
          error.code = 'ssh/host-turn-unavailable'
          throw error
        }
        if (params.localSessionId === 'business-fail-child') throw new Error('subagent model unavailable')
        throw new Error('mirror session is not open')
      },
    } as unknown as RemoteProjectsApi
    const dispose = installMirrorPromptInterception(ctx, mirrorBridge, api)

    // When selecting models on three unsynced children with different host outcomes
    const notOpenResult = await (subagentsService.selectModelByUser as (r: unknown) => Promise<unknown>)({ childSessionId: 'unlisted-local-child', provider: 'p', model: 'm' })
    const bridgeResult = await (subagentsService.selectModelByUser as (r: unknown) => Promise<unknown>)({ childSessionId: 'bridge-down-child', provider: 'p', model: 'm' })
    const bizResult = await (subagentsService.selectModelByUser as (r: unknown) => Promise<unknown>)({ childSessionId: 'business-fail-child', provider: 'p', model: 'm' })

    // Then only the not-open response falls back to local while business/bridge errors and codes are preserved
    expect(notOpenResult).toEqual({ ok: true, value: { origin: 'local' } })
    expect(bridgeResult).toEqual({ ok: false, error: { code: 'ssh/host-turn-unavailable', message: 'remote DSH host is not running' } })
    expect(bizResult).toEqual({ ok: false, error: { code: 'gateway/bad-request', message: 'subagent model unavailable' } })
    expect(localSubCalls).toEqual([{ childSessionId: 'unlisted-local-child', provider: 'p', model: 'm' }])
    dispose()
    expect(subagentsService.selectModelByUser).toBe(originalSubSelect)
  })

  it('operator retaining a mirror child ensures it live once after success and retries after failure via controller meta backfill', async () => {
    // Given a real RemoteProjectsController seeded with mirror routing targets and a controllable mirror API
    const { RemoteProjectsController } = await import('../src/client/remote-projects/controller.ts')
    const retainedTargets: Array<unknown> = []
    let mode = 'ok-first'
    let calls = 0
    const requestedParams: Array<{ alias: string; sessionId: string }> = []
    const api = {
      mirrorRemoteSession: async (params: { alias: string; sessionId: string }) => {
        calls += 1
        requestedParams.push(params)
        if (mode === 'fail-once') { mode = 'ok-later'; throw new Error('temporary ssh read failure') }
        return {
          sessionId: 'child-local',
          mirrorSessionIds: ['child-local'],
          mirrorTargets: [{ localId: 'child-local', alias: 'mac', remoteId: 'child-remote' }],
          mirrorParents: { 'child-local': 'root-local' },
          mirrorModes: { 'child-local': 'continuable' },
        }
      },
    }
    const controller = new RemoteProjectsController(api as never, { openNativeSession: () => {} } as never)
    controller.acceptMirrorMeta({
      mirrors: ['child-local'],
      mirrorTargets: [{ localId: 'child-local', alias: 'mac', remoteId: 'child-remote' }],
    })
    const sessionsService: Record<string, unknown> = {
      subagentAddress: () => undefined,
      retain: (target: unknown) => { retainedTargets.push(target); return target },
    }
    const { ctx } = makeCtx({ sessions: sessionsService })
    const dispose = installMirrorRoutingInterception(ctx, controller, api as never)

    // When retain is called repeatedly after a successful ensure settles
    ;(sessionsService.retain as (target: unknown) => unknown)('child-local')
    for (let i = 0; i < 10; i += 1) await Promise.resolve()
    ;(sessionsService.retain as (target: unknown) => unknown)('child-local')
    for (let i = 0; i < 10; i += 1) await Promise.resolve()

    // Then ensure ran once, meta backfilled parent and mode into the controller, and retain received normalized addresses
    expect(calls).toBe(1)
    expect(controller.mirrorTargetsForAlias('mac')).toEqual([{ localId: 'child-local', remoteId: 'child-remote' }])
    expect(requestedParams[0]).toEqual({ alias: 'mac', sessionId: 'child-remote' })
    expect(controller.mirrorParentLocalId('child-local')).toBe('root-local')
    expect(controller.mirrorModeOf('child-local')).toBe('continuable')
    expect(retainedTargets).toEqual([
      'child-local',
      { parentSessionId: 'root-local', childSessionId: 'child-local', mode: 'continuable' },
    ])

    // And when a fresh ensure fails once then a later retain triggers a retry that succeeds
    const controller2 = new RemoteProjectsController(api as never, { openNativeSession: () => {} } as never)
    controller2.acceptMirrorMeta({
      mirrors: ['child-local'],
      mirrorTargets: [{ localId: 'child-local', alias: 'mac', remoteId: 'child-remote' }],
    })
    const sessionsService2: Record<string, unknown> = { subagentAddress: () => undefined, retain: (target: unknown) => target }
    const { ctx: ctx2 } = makeCtx({ sessions: sessionsService2 })
    const dispose2 = installMirrorRoutingInterception(ctx2, controller2, api as never)
    mode = 'fail-once'
    calls = 0
    ;(sessionsService2.retain as (target: unknown) => unknown)('child-local')
    for (let i = 0; i < 10; i += 1) await Promise.resolve()
    const callsAfterFailure = calls
    ;(sessionsService2.retain as (target: unknown) => unknown)('child-local')
    for (let i = 0; i < 10; i += 1) await Promise.resolve()

    // Then the failure did not block a subsequent ensure which succeeded
    expect(callsAfterFailure).toBe(1)
    expect(calls).toBe(2)
    expect(controller2.mirrorModeOf('child-local')).toBe('continuable')
    dispose()
    dispose2()
    controller.dispose()
    controller2.dispose()
  })
})

