import { describe, expect, it } from 'vitest'
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type { RemoteProjectsApi, RemoteProjectsController } from '../src/client/remote-projects/controller.ts'
import { installMirrorPromptInterception } from '../src/client/remote-projects/mirror-prompt.ts'
import { installMirrorSessionActions } from '../src/client/remote-projects/mirror-session-actions.ts'
import { installMethodInterceptors } from '../src/client/remote-projects/method-interceptors.ts'

function makeSyncInjectCtx(services: Record<string, Record<string, unknown>>): ClientContext {
  return {
    get: (name: string) => services[name],
    inject: (deps: readonly string[], cb: (inner: ClientContext) => (() => void) | void) => {
      const inner = { get: (name: string) => services[name] } as unknown as ClientContext
      const cleanup = cb(inner)
      void deps
      return { dispose: () => { if (typeof cleanup === 'function') cleanup() } }
    },
  } as unknown as ClientContext
}

function makeSshApi(log: string[]) {
  return {
    promptMirrorSession: async (req: { localSessionId: string }) => {
      log.push('ssh-prompt:' + req.localSessionId)
      return { accepted: true as const }
    },
    cancelMirrorSession: async (req: { localSessionId: string }) => {
      log.push('ssh-cancel:' + req.localSessionId)
      return { accepted: true as const }
    },
  } as unknown as RemoteProjectsApi
}

describe('dsh-ssh mirror prompt interception alongside other client interceptors', () => {
  it('operator routes agent harness sessions to their own bridge while dsh-ssh owns SSH mirror sessions', async () => {
    // Given dsh-ssh prompt interception and a dsh-agents-style harness bridge on the same namespace
    const nativeCalls: string[] = []
    const remoteSession = {
      async prompt(req: { sessionId: string }) {
        nativeCalls.push('native:' + req.sessionId)
        return { ok: true, value: { via: 'native' } }
      },
      async cancel(req: { sessionId: string }) {
        nativeCalls.push('native-cancel:' + req.sessionId)
        return { ok: true, value: {} }
      },
    }
    const originalPrompt = remoteSession.prompt
    const originalCancel = remoteSession.cancel
    const subagentsService = {
      async prompt() { return { ok: true, value: {} } },
      async interruptByUser() { return { ok: true, value: {} } },
    }
    const services = { 'remote.session': remoteSession, 'remote.subagents': subagentsService }
    const sshLog: string[] = []
    const agentLog: string[] = []
    const sshBridge = { isMirrorSessionId: (id: string) => id === 'ssh-mirror-1', hasMirrorSessions: () => true }
    const disposeSsh = installMirrorPromptInterception(makeSyncInjectCtx(services), sshBridge, makeSshApi(sshLog))
    const disposeAgent = installMethodInterceptors(makeSyncInjectCtx(services), 'remote.session', {
      prompt: (args) => {
        const id = (args[0] as { sessionId: string }).sessionId
        if (id !== 'agent-harness-1') return undefined
        agentLog.push('agent:' + id)
        return Promise.resolve({ ok: true, value: { via: 'agent-harness' } })
      },
    })

    // When prompts target an SSH mirror, an agent harness session, and an ordinary local session
    const r1 = await remoteSession.prompt({ sessionId: 'ssh-mirror-1' })
    const r2 = await remoteSession.prompt({ sessionId: 'agent-harness-1' })
    const r3 = await remoteSession.prompt({ sessionId: 'local-1' })

    // Then each prompt lands on its own owner exactly once
    expect(r1).toEqual({ ok: true, value: { accepted: true } })
    expect(r2).toEqual({ ok: true, value: { via: 'agent-harness' } })
    expect(r3).toEqual({ ok: true, value: { via: 'native' } })
    expect(sshLog).toEqual(['ssh-prompt:ssh-mirror-1'])
    expect(agentLog).toEqual(['agent:agent-harness-1'])
    expect(nativeCalls).toEqual(['native:local-1'])

    // And after dsh-ssh disposes, the agent harness bridge still intercepts its sessions
    disposeSsh()
    const afterSshDispose = await remoteSession.prompt({ sessionId: 'agent-harness-1' })
    expect(afterSshDispose).toEqual({ ok: true, value: { via: 'agent-harness' } })
    expect(agentLog).toEqual(['agent:agent-harness-1', 'agent:agent-harness-1'])

    // And after both dispose, original function references return untouched
    disposeAgent()
    expect(remoteSession.prompt).toBe(originalPrompt)
    expect(remoteSession.cancel).toBe(originalCancel)
  })

  it('operator keeps the new dsh-ssh generation active when an old generation disposes late and twice', async () => {
    // Given an old and a new dsh-ssh mirror bridge mounted on the same service (HMR overlap)
    const nativeCalls: string[] = []
    const remoteSession = {
      async prompt(req: { sessionId: string }) {
        nativeCalls.push(req.sessionId)
        return { ok: true, value: { via: 'native' } }
      },
      async cancel() { return { ok: true, value: {} } },
    }
    const services = { 'remote.session': remoteSession }
    const logOld: string[] = []
    const logNew: string[] = []
    const ctxOld = makeSyncInjectCtx(services)
    const ctxNew = makeSyncInjectCtx(services)
    const disposeOld = installMirrorPromptInterception(ctxOld, { isMirrorSessionId: id => id === 'gen-old', hasMirrorSessions: () => true }, makeSshApi(logOld))
    const disposeNew = installMirrorPromptInterception(ctxNew, { isMirrorSessionId: id => id === 'gen-new', hasMirrorSessions: () => true }, makeSshApi(logNew))

    // When old generation disposes twice after the new generation has mounted
    disposeOld()
    disposeOld()
    const rNew = await remoteSession.prompt({ sessionId: 'gen-new' })
    const rOld = await remoteSession.prompt({ sessionId: 'gen-old' })

    // Then only the new generation intercepts and old sessions fall through to native
    expect(rNew).toEqual({ ok: true, value: { accepted: true } })
    expect(rOld).toEqual({ ok: true, value: { via: 'native' } })
    expect(logNew).toEqual(['ssh-prompt:gen-new'])
    expect(logOld).toEqual([])
    expect(nativeCalls).toEqual(['gen-old'])
    disposeNew()
  })

  it('user prompts through a gateway-style getter service with getter-only descriptors preserved', async () => {
    // Given a RemoteNamespaceService-like object whose prompt is a getter-only property
    const nativeCalls: string[] = []
    const raw: Record<string, unknown> = {}
    Object.defineProperty(raw, 'prompt', {
      configurable: true,
      enumerable: true,
      get() {
        return (req: { sessionId: string }) => {
          nativeCalls.push(req.sessionId)
          return Promise.resolve({ ok: true, value: { via: 'native-getter' } })
        }
      },
    })
    const proxy = new Proxy(raw, {
      get(target, prop, receiver) {
        if (prop === Symbol.for('cordis.original')) return target
        const desc = Object.getOwnPropertyDescriptor(target, prop)
        const value = desc && 'value' in desc ? desc.value : Reflect.get(target, prop, receiver)
        return typeof value === 'function' ? new Proxy(value, { apply: (fn, thisArg, args) => Reflect.apply(fn, thisArg, args) }) : value
      },
    }) as Record<string, unknown>
    const services = { 'remote.session': proxy }
    const sshLog: string[] = []
    const disposeSsh = installMirrorPromptInterception(makeSyncInjectCtx(services), { isMirrorSessionId: id => id === 'ssh-g', hasMirrorSessions: () => true }, makeSshApi(sshLog))
    const disposeOther = installMethodInterceptors(makeSyncInjectCtx(services), 'remote.session', {
      prompt: (args) => (args[0] as { sessionId: string }).sessionId === 'other-g' ? Promise.resolve({ ok: true, value: { via: 'other' } }) : undefined,
    })

    // When prompting through the proxy reference
    const a = await (proxy.prompt as (req: unknown) => Promise<unknown>)({ sessionId: 'ssh-g' })
    const b = await (proxy.prompt as (req: unknown) => Promise<unknown>)({ sessionId: 'other-g' })
    disposeOther()
    const c = await (proxy.prompt as (req: unknown) => Promise<unknown>)({ sessionId: 'ssh-g' })
    disposeSsh()
    const d = await (proxy.prompt as (req: unknown) => Promise<unknown>)({ sessionId: 'local-g' })

    // Then all routes work across proxy boundary and original getter descriptor is restored at the end
    expect(a).toEqual({ ok: true, value: { accepted: true } })
    expect(b).toEqual({ ok: true, value: { via: 'other' } })
    expect(c).toEqual({ ok: true, value: { accepted: true } })
    expect(d).toEqual({ ok: true, value: { via: 'native-getter' } })
    expect(nativeCalls).toEqual(['local-g'])
    expect(typeof Object.getOwnPropertyDescriptor(raw, 'prompt')?.get).toBe('function')
  })

  it('operator disposes session-action interceptors without disturbing prompt interceptors on remote.session', async () => {
    // Given both session actions and prompt interception on the same remote.session
    const nativePrompts: string[] = []
    const nativeRenames: string[] = []
    const remoteSession = {
      async prompt(req: { sessionId: string }) {
        nativePrompts.push(req.sessionId)
        return { ok: true, value: {} }
      },
      async cancel() { return { ok: true, value: {} } },
      async rename(req: { sessionId: string; title?: string }) {
        nativeRenames.push(req.sessionId)
        return { ok: true, value: { title: 'native' } }
      },
    }
    const workspaces = { archiveSession: async () => true, unarchiveSession: async () => true, pinSession: async () => true, unpinSession: async () => true }
    const services = { 'remote.session': remoteSession, workspaces }
    const ctx = makeSyncInjectCtx(services)
    const actionsLog: string[] = []
    const fakeController = {
      remoteTargetForLocal: (id: string) => id === 'ssh-act' ? { alias: 'mac', remoteId: 'remote-act' } : undefined,
      renameRemoteSession: async (alias: string, remoteId: string, title: string) => {
        actionsLog.push('rename:' + alias + ':' + remoteId + ':' + title)
        return { title }
      },
      subscribe: () => () => {},
      getSnapshot: () => ({ devices: [] }),
    } as unknown as RemoteProjectsController
    const disposeActions = installMirrorSessionActions(ctx, fakeController)
    const sshLog: string[] = []
    const disposePrompts = installMirrorPromptInterception(ctx, { isMirrorSessionId: id => id === 'ssh-act', hasMirrorSessions: () => true }, makeSshApi(sshLog))

    // When renaming and prompting an SSH mirror, then disposing only actions
    const rRename = await remoteSession.rename({ sessionId: 'ssh-act', title: 'new title' })
    await remoteSession.prompt({ sessionId: 'ssh-act' })
    disposeActions()
    const rPromptAfter = await remoteSession.prompt({ sessionId: 'ssh-act' })
    const rNativeRenameAfter = await remoteSession.rename({ sessionId: 'ssh-act', title: 'back' })

    // Then prompt bridge survives actions teardown while rename returns to native
    expect(rRename).toEqual({ ok: true, value: { title: 'new title', seq: 0 } })
    expect(rPromptAfter).toEqual({ ok: true, value: { accepted: true } })
    expect(rNativeRenameAfter).toEqual({ ok: true, value: { title: 'native' } })
    expect(actionsLog).toEqual(['rename:mac:remote-act:new title'])
    expect(sshLog).toEqual(['ssh-prompt:ssh-act', 'ssh-prompt:ssh-act'])
    expect(nativeRenames).toEqual(['ssh-act'])
    expect(nativePrompts).toEqual([])
    disposePrompts()
  })
})
