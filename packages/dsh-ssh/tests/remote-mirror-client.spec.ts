import { describe, expect, it, vi } from 'vitest'
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import { RemoteProjectsController } from '../src/client/remote-projects/controller.ts'
import { installMirrorPromptInterception } from '../src/client/remote-projects/mirror-prompt.ts'
import type { RemoteProjectsApi, RemoteProjectsNavigation } from '../src/client/remote-projects/controller.ts'

function makeController(apiOverrides: Record<string, unknown>, navOverrides: Partial<RemoteProjectsNavigation> = {}): {
  controller: RemoteProjectsController
  nav: RemoteProjectsNavigation & { openNativeSession: ReturnType<typeof vi.fn> }
} {
  const api = apiOverrides as unknown as RemoteProjectsApi
  const openNativeSession = vi.fn()
  const nav = {
    selectPanel: vi.fn(),
    openSshPanel: vi.fn(),
    openNativeSession,
    ...navOverrides,
  } as unknown as RemoteProjectsNavigation & { openNativeSession: ReturnType<typeof vi.fn> }
  return { controller: new RemoteProjectsController(api, nav), nav }
}

function makeNamespace(methods: Record<string, (...args: unknown[]) => unknown>): Record<string, unknown> {
  return { ...methods }
}

describe('remote session native mirror client flow', () => {
  it('operator opening a remote session mirrors it and navigates to the native local session', async () => {
    // Given a Host with the mirror route and a native-session navigation seat
    const mirrorRemoteSession = vi.fn(async () => ({
      sessionId: 'session-1',
      mirrorSessionIds: ['session-1', 'child-1'],
    }))
    const { controller, nav } = makeController({ mirrorRemoteSession })
    // When the operator opens the remote session
    const opened = await controller.openRemoteSessionMirrored({
      alias: 'mac',
      projectPath: '/Users/zcl/app',
      projectTitle: 'app',
      sessionId: 'session-1',
    })
    // Then the mirror is requested and the native local session opens
    expect(opened).toBe(true)
    expect(mirrorRemoteSession).toHaveBeenCalledWith({ alias: 'mac', sessionId: 'session-1' })
    expect(nav.openNativeSession).toHaveBeenCalledWith('session-1')
    expect(controller.isMirrorSessionId('session-1')).toBe(true)
    expect(controller.isMirrorSessionId('child-1')).toBe(true)
    expect([...controller.getSnapshot().mirrorSessionIds]).toEqual(['session-1', 'child-1'])
    controller.dispose()
  })

  it('operator without a mirror-capable Host keeps the existing remote session path', async () => {
    // Given a Host with no mirror route
    const { controller } = makeController({})
    // When the operator tries to open the mirrored path
    expect(controller.canMirrorRemoteSession()).toBe(false)
    const opened = await controller.openRemoteSessionMirrored({
      alias: 'mac',
      projectPath: '/Users/zcl/app',
      projectTitle: 'app',
      sessionId: 'session-1',
    })
    // Then the call reports unavailable so callers keep the legacy view
    expect(opened).toBe(false)
    controller.dispose()
  })

  it('operator starting a new remote session opens an empty native mirror shell instead of the custom draft view', async () => {
    // Given a Host that can create mirror shells and open native sessions
    const createMirrorSession = vi.fn(async () => ({ sessionId: 'session-new', mirrorSessionIds: ['session-new'] }))
    const { controller, nav } = makeController({ createMirrorSession })
    // When the operator starts a new remote session
    controller.startNewRemoteSession({ alias: 'mac', projectPath: '/Users/zcl/app', projectTitle: 'app' })
    await Promise.resolve()
    await Promise.resolve()
    // Then the native shell owns the main view instead of the custom draft view
    expect(createMirrorSession).toHaveBeenCalledWith({ alias: 'mac', cwd: '/Users/zcl/app' })
    expect(nav.openNativeSession).toHaveBeenCalledWith('session-new')
    expect(controller.isMirrorSessionId('session-new')).toBe(true)
    expect(controller.getSnapshot().activeSession).toBeNull()
    controller.dispose()
  })
})

function makeInjectCtx(services: Record<string, Record<string, unknown>>): {
  ctx: ClientContext
  callbacks: Array<(inner: ClientContext) => (() => void) | void>
} {
  const callbacks: Array<(inner: ClientContext) => (() => void) | void> = []
  const inner = {
    get: (name: string): unknown => services[name],
  } as unknown as ClientContext
  const ctx = {
    inject: (deps: readonly string[], callback: (inner: ClientContext) => (() => void) | void) => {
      void deps
      callbacks.push(callback)
      const disposer = callback(inner)
      return { dispose: () => { disposer?.() } }
    },
  } as unknown as ClientContext
  return { ctx, callbacks }
}

describe('remote session native mirror prompt interception', () => {
  it('operator prompts and stops a mirrored session through the Host mirror while local sessions stay on the original remote', async () => {
    // Given intercepted remote session and subagent namespaces
    const originalPrompt = vi.fn(async () => ({ ok: true, value: { original: true } }))
    const originalCancel = vi.fn(async () => ({ ok: true, value: { original: true } }))
    const sessionService = makeNamespace({ prompt: originalPrompt, cancel: originalCancel })
    const subagentsService = makeNamespace({
      prompt: vi.fn(async () => ({ ok: true, value: { original: true } })),
      interruptByUser: vi.fn(async () => ({ ok: true, value: { original: true } })),
    })
    const { ctx } = makeInjectCtx({
      'remote.session': sessionService,
      'remote.subagents': subagentsService,
    })
    const promptMirrorSession = vi.fn(async () => ({ accepted: true as const }))
    const cancelMirrorSession = vi.fn(async () => ({ accepted: true as const }))
    const bridge = {
      isMirrorSessionId: (id: string): boolean => id === 'session-mirror',
      hasMirrorSessions: (): boolean => true,
    }
    const dispose = installMirrorPromptInterception(ctx, bridge, { promptMirrorSession, cancelMirrorSession } as unknown as RemoteProjectsApi)
    // When the operator prompts, cancels, and prompts a child on mirror and local sessions
    const mirrorPrompt = sessionService.prompt as (...args: unknown[]) => Promise<unknown>
    const localPrompt = sessionService.prompt as (...args: unknown[]) => Promise<unknown>
    const result = await mirrorPrompt({ sessionId: 'session-mirror', requestId: 'req-1', mode: 'queue', content: [{ type: 'text', text: 'hi' }] })
    expect(result).toEqual({ ok: true, value: { accepted: true } })
    expect(promptMirrorSession).toHaveBeenCalledWith({
      localSessionId: 'session-mirror',
      requestId: 'req-1',
      mode: 'queue',
      content: [{ type: 'text', text: 'hi' }],
    })
    const localResult = await localPrompt({ sessionId: 'session-local', requestId: 'req-2', mode: 'queue', content: [] })
    // Then mirror ids use the mirror API while local ids call the original remote
    expect(localResult).toEqual({ ok: true, value: { original: true } })
    expect(originalPrompt).toHaveBeenCalledTimes(1)
    expect(sessionService.prompt).not.toBe(originalPrompt)

    await (sessionService.cancel as (...args: unknown[]) => Promise<unknown>)({ sessionId: 'session-mirror' })
    expect(cancelMirrorSession).toHaveBeenCalledWith({ localSessionId: 'session-mirror' })

    const childPrompt = await (subagentsService.prompt as (...args: unknown[]) => Promise<unknown>)({
      childSessionId: 'child-unknown',
      requestId: 'req-3',
      delivery: 'queue',
      content: [{ type: 'text', text: 'continue child' }],
    })
    expect(promptMirrorSession).toHaveBeenLastCalledWith({
      localSessionId: 'child-unknown',
      requestId: 'req-3',
      mode: 'queue',
      content: [{ type: 'text', text: 'continue child' }],
    })
    expect(childPrompt).toEqual({ ok: true, value: { accepted: true } })
    dispose()
    expect(sessionService.prompt).toBe(originalPrompt)
    expect(sessionService.cancel).toBe(originalCancel)
  })

  it('operator prompting an unrelated subagent while a mirror is open falls back when the Host reports no mirror', async () => {
    // Given a mirror is open and the Host reports the child is not a mirror
    const originalSubagentPrompt = vi.fn(async () => ({ ok: true, value: { original: true } }))
    const subagentsService = makeNamespace({
      prompt: originalSubagentPrompt,
      interruptByUser: vi.fn(async () => ({ ok: true, value: { original: true } })),
    })
    const sessionService = makeNamespace({
      prompt: vi.fn(async () => ({ ok: true, value: { original: true } })),
      cancel: vi.fn(async () => ({ ok: true, value: { original: true } })),
    })
    const { ctx } = makeInjectCtx({
      'remote.session': sessionService,
      'remote.subagents': subagentsService,
    })
    const promptMirrorSession = vi.fn(async () => { throw new Error('mirror session is not open') })
    const bridge = { isMirrorSessionId: (): boolean => false, hasMirrorSessions: (): boolean => true }
    const dispose = installMirrorPromptInterception(ctx, bridge, {
      promptMirrorSession,
      cancelMirrorSession: vi.fn(),
    } as unknown as RemoteProjectsApi)
    // When the operator prompts an unrelated local subagent
    const result = await (subagentsService.prompt as (...args: unknown[]) => Promise<unknown>)({
      childSessionId: 'local-child',
      requestId: 'req-local',
      delivery: 'queue',
      content: [{ type: 'text', text: 'local work' }],
    })
    // Then the original subagent remote receives the call
    expect(result).toEqual({ ok: true, value: { original: true } })
    expect(originalSubagentPrompt).toHaveBeenCalledTimes(1)
    dispose()
  })
})
