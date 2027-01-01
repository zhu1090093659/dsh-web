import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { SandboxMode } from '@deepseek-ai/dsh-sandbox'
import { installPwshReplacement, registerWinBash } from '../src/index.ts'
import { CONFIG_DEFAULTS, resolveConfig } from '../src/config.ts'
import { resolveRuntime } from '../src/runtime.ts'

const runtime = resolveRuntime({ platform: process.platform, arch: process.arch })
const isWindowsX64 = process.platform === 'win32' && process.arch === 'x64'

interface Session {
  readonly names: string[]
  readonly restrictions: string[][]
  lifts: number
  readonly handlers: Map<string, (...args: any[]) => void>
  mode: SandboxMode
  readonly session: { readonly id: string, readonly header?: { readonly cwd?: string } }
}

let sessionCounter = 0

function session(
  names: readonly string[],
  mode: SandboxMode = 'danger-full-access',
): { agent: { ctx: { tools: { restrict: any } }, session: { id: string, header: { cwd: string } } }, state: Session } {
  sessionCounter += 1
  // Real sessions carry cwd because tool.ts refuses a session without one.
  const sessionRef = { id: 'session-' + sessionCounter.toString(), header: { cwd: 'C:/workspace' } }
  const state: Session = {
    names: [...names], restrictions: [], lifts: 0, handlers: new Map(), mode, session: sessionRef,
  }
  const tools = {
    restrict: (filter: { deny: readonly string[] }) => {
      state.restrictions.push([...filter.deny])
      state.names.splice(0, state.names.length, ...state.names.filter(name => !filter.deny.includes(name)))
      return () => {
        state.lifts += 1
        state.names.splice(0, state.names.length, ...names)
      }
    },
  }
  return { agent: { ctx: { tools }, session: sessionRef }, state }
}

interface Recorded {
  readonly sessions: { agent: unknown, state: Session }[]
  readonly listeners: string[]
  readonly globalListeners: string[]
  readonly handlers: Map<string, (...args: any[]) => void>
  readonly sessionEventHandlers: Array<(session: unknown, event: unknown) => void>
  readonly sessionEventGlobalOptions: boolean[]
  readonly injectNames: string[][]
  readonly disposedEvents: string[]
  effects: number
  readonly warnings: string[]
  schemaReads: number
  rosterReads: number
  policyReads: number
  syncPolicyService(): void
}

type PolicyShape = 'service' | 'absent' | 'throws' | 'invalid'

function hostContext(
  sessions: { agent: unknown, state: Session }[] = [],
  options: { rosterThrows?: boolean, policy?: PolicyShape } = {},
): { ctx: Context, recorded: Recorded } {
  const recorded: Recorded = {
    sessions, listeners: [], globalListeners: [], handlers: new Map(), effects: 0, warnings: [],
    sessionEventHandlers: [], sessionEventGlobalOptions: [], injectNames: [], disposedEvents: [],
    schemaReads: 0, rosterReads: 0, policyReads: 0, syncPolicyService: () => {},
  }
  const byAgent = new Map(sessions.map(entry => [entry.agent, entry.state]))
  const bySession = new Map(sessions.map(entry => [entry.state.session, entry.state]))
  let policyCallback: ((scope: Context) => unknown) | undefined
  let policyActive = false
  let policyCleanup: (() => void) | undefined
  const deactivatePolicy = (): void => {
    if (!policyActive) return
    policyActive = false
    const cleanup = policyCleanup
    policyCleanup = undefined
    cleanup?.()
  }
  const syncPolicyService = (): void => {
    const available = options.policy !== 'absent'
    if (available && !policyActive) {
      policyActive = true
      const cleanups: Array<() => void> = []
      const scope = {
        effect: (body: () => unknown) => {
          const dispose = body()
          if (typeof dispose === 'function') cleanups.push(dispose as () => void)
          return () => undefined
        },
      } as unknown as Context
      policyCallback?.(scope)
      policyCleanup = () => {
        for (const dispose of cleanups.splice(0)) dispose()
      }
    } else if (!available && policyActive) {
      deactivatePolicy()
    }
  }
  recorded.syncPolicyService = syncPolicyService
  const context = {
    logger: { info: () => {}, warn: (message: string) => { recorded.warnings.push(message) }, error: () => {} },
    get: (service: string) => {
      if (service === 'tools') {
        return {
          schemas: (agent?: unknown) => {
            recorded.schemaReads += 1
            return (byAgent.get(agent)?.names ?? []).map(name => ({ name }))
          },
        }
      }
      if (service === 'sandboxPolicy') {
        if (options.policy === 'absent') return undefined
        return {
          resolve: (request?: { session?: unknown }) => {
            recorded.policyReads += 1
            if (options.policy === 'throws') throw new Error('policy unavailable')
            if (options.policy === 'invalid') return { mode: 'root-access', workspaceRoot: process.cwd() }
            // Omitting a session must exercise the module's unknown verdict, not a permissive service default.
            return {
              mode: bySession.get(request?.session as Session['session'])?.mode ?? 'danger-full-access',
              workspaceRoot: process.cwd(),
            }
          },
        }
      }
      if (service !== 'agents') return undefined
      return {
        list: () => {
          recorded.rosterReads += 1
          if (options.rosterThrows === true) throw new Error('roster unavailable')
          return sessions.map(entry => entry.agent)
        },
      }
    },
    on: (event: string, handler: (...args: any[]) => void, listenerOptions?: { global?: boolean }) => {
      recorded.listeners.push(event)
      if (listenerOptions?.global === true) recorded.globalListeners.push(event)
      if (event === 'session/event') {
        recorded.sessionEventHandlers.push(handler as (session: unknown, event: unknown) => void)
        recorded.sessionEventGlobalOptions.push(listenerOptions?.global === true)
      }
      recorded.handlers.set(event, handler)
      for (const entry of sessions) entry.state.handlers.set(event, handler)
      return () => {
        recorded.disposedEvents.push(event)
        const index = recorded.sessionEventHandlers.indexOf(handler as (session: unknown, event: unknown) => void)
        if (index >= 0) recorded.sessionEventHandlers.splice(index, 1)
        if (recorded.handlers.get(event) === handler) recorded.handlers.delete(event)
        for (const entry of sessions) {
          if (entry.state.handlers.get(event) === handler) entry.state.handlers.delete(event)
        }
      }
    },
    inject: (names: string[], callback: (scope: Context) => unknown) => {
      recorded.injectNames.push([...names])
      policyCallback = callback
      syncPolicyService()
      return {
        dispose: async () => {
          if (policyCallback !== callback) return
          policyCallback = undefined
          deactivatePolicy()
        },
      }
    },
    effect: (body: () => unknown) => { recorded.effects += 1; return body() },
  } as unknown as Context
  return { ctx: context, recorded }
}

function emitSessionEvent(recorded: Recorded, session: unknown, event: unknown): void {
  for (const handler of [...recorded.sessionEventHandlers]) handler(session, event)
}

/** The host commits the log and folds sessionData state before session/event observers run. */
function switchMode(state: Session, recorded: Recorded, mode: SandboxMode): void {
  state.mode = mode
  emitSessionEvent(recorded, state.session, { type: 'sandbox/mode', data: { mode } })
}

describe('the host pwsh replacement on Windows', () => {
  it('operator whose session sees pwsh loses that one tool and keeps every other', () => {
    // Given a Windows host whose full-access session surface carries the
    const { agent, state } = session(['win_bash', 'pwsh', 'read'])
    const { ctx } = hostContext([{ agent, state }])
    // When the replacement is installed for Windows,
    installPwshReplacement(ctx, { platform: 'win32' })
    // Then exactly pwsh was withdrawn from that session and nothing else was
    expect(state.restrictions).toEqual([['pwsh']])
    expect(state.names).toEqual(['win_bash', 'read'])
  })

  it('operator sees the host shell come back when that session is disposed', () => {
    // Given a full-access session whose pwsh was withdrawn,
    const { agent, state } = session(['win_bash', 'pwsh'])
    const { ctx } = hostContext([{ agent, state }])
    installPwshReplacement(ctx, { platform: 'win32' })
    // When that session ends,
    state.handlers.get('agent/disposed')?.({ agent })
    // Then the restriction was lifted exactly once and the host shell is back
    expect(state.lifts).toBe(1)
    expect(state.names).toEqual(['win_bash', 'pwsh'])
  })

  it('operator whose session never saw pwsh gets no restriction at all', () => {
    // Given a full-access session whose surface carries win_bash and nothing else,
    const { agent, state } = session(['win_bash'])
    const { ctx } = hostContext([{ agent, state }])
    // When the replacement is installed,
    installPwshReplacement(ctx, { platform: 'win32' })
    // Then nothing is restricted and nothing is reported: a registry that does
    expect(state.restrictions).toEqual([])
    expect(state.names).toEqual(['win_bash'])
  })

  it('operator mounting before the host shell row registers still gets it hidden when it lands', () => {
    // Given a full-access session whose surface does not carry pwsh yet,
    const { agent, state } = session(['win_bash'])
    const { ctx, recorded } = hostContext([{ agent, state }])
    installPwshReplacement(ctx, { platform: 'win32' })
    expect(recorded.listeners).toContain('tools/change')
    expect(state.restrictions).toEqual([])
    // When that row lands and the registry announces the surface change,
    state.names.push('pwsh')
    state.handlers.get('tools/change')?.()
    // Then the session loses pwsh from that moment on, with no boot-time wait
    expect(state.restrictions).toEqual([['pwsh']])
    expect(state.names).toEqual(['win_bash'])
  })

  it('operator unloading the plugin gets the host shell back for every session it hid', () => {
    // Given two full-access sessions whose pwsh was withdrawn and a third that
    const a = session(['win_bash', 'pwsh'])
    const b = session(['win_bash', 'pwsh'])
    const c = session(['win_bash'])
    const { ctx, recorded } = hostContext([a, b, c])
    let unload: (() => void) | undefined
    ;(ctx as unknown as { effect: (body: () => unknown) => unknown }).effect = (body) => {
      recorded.effects += 1
      const disposer = body()
      if (typeof disposer === 'function') unload = disposer as () => void
      return disposer
    }
    installPwshReplacement(ctx, { platform: 'win32' })
    expect(a.state.names).toEqual(['win_bash'])
    expect(c.state.restrictions).toEqual([])
    // When the plugin fiber unloads,
    unload?.()
    // Then every session has the host shell back, and the one that never lost
    expect(a.state.names).toEqual(['win_bash', 'pwsh'])
    expect(b.state.names).toEqual(['win_bash', 'pwsh'])
    expect(c.state.names).toEqual(['win_bash'])
  })

  it('operator whose session roster cannot be read keeps the host shell and gets a warning', () => {
    // Given a deployment whose agent registry refuses its own roster read,
    const { ctx, recorded } = hostContext([], { rosterThrows: true })
    // When the replacement is installed,
    installPwshReplacement(ctx, { platform: 'win32' })
    // Then it reports the reach it did not have, instead of failing silently
    expect(recorded.warnings.length).toBeGreaterThan(0)
    expect(recorded.warnings.join('\n')).toContain('could not be read')
    expect(recorded.schemaReads).toBe(0)
  })

  it('operator whose session has no working directory keeps the host shell, because win_bash refuses it too', () => {
    // Given a full-access session with no cwd — SessionHeader.cwd is optional in
    const state: Session = {
      names: ['win_bash', 'pwsh'], restrictions: [], lifts: 0, handlers: new Map(),
      mode: 'danger-full-access', session: { id: 'session-no-cwd' },
    }
    const agent = { ctx: { tools: { restrict: (filter: { deny: readonly string[] }) => {
      state.restrictions.push([...filter.deny])
      return () => {}
    } } }, session: state.session }
    const { ctx } = hostContext([{ agent, state }])
    // When the replacement is installed,
    installPwshReplacement(ctx, { platform: 'win32' })
    // Then pwsh stays: the mode alone would have withdrawn it, and this session
    expect(state.restrictions).toEqual([])
    expect(state.names).toContain('pwsh')
  })

  it('operator whose session exposes no scoped tools view keeps the host shell and gets a warning', () => {
    // Given a full-access session that exposes no scoped view to restrict through,
    const state: Session = {
      names: ['win_bash', 'pwsh'], restrictions: [], lifts: 0, handlers: new Map(),
      mode: 'danger-full-access', session: { id: 'session-no-scope', header: { cwd: 'C:/workspace' } },
    }
    const agent = { ctx: {}, session: state.session }
    const { ctx, recorded } = hostContext([{ agent, state }])
    // When the replacement is installed,
    installPwshReplacement(ctx, { platform: 'win32' })
    // Then no restriction is attempted and the operator is told why the host
    expect(state.restrictions).toEqual([])
    expect(recorded.warnings.join('\n')).toContain('no scoped tools view')
  })
})

describe('the replacement follows whether win_bash can serve the session', () => {
  it('operator on a read-only session keeps the host shell, because win_bash refuses it', () => {
    // Given a session the user restricted to read-only, where win_bash refuses
    const { agent, state } = session(['win_bash', 'pwsh'], 'read-only')
    const { ctx } = hostContext([{ agent, state }])
    // When the replacement is installed,
    installPwshReplacement(ctx, { platform: 'win32' })
    // Then pwsh is still there: withdrawing it would leave the session with no
    expect(state.restrictions).toEqual([])
    expect(state.names).toEqual(['win_bash', 'pwsh'])
  })

  it('operator on a workspace-write session keeps the host shell by the same rule', () => {
    // Given a session in the other restricted mode,
    const { agent, state } = session(['win_bash', 'pwsh'], 'workspace-write')
    const { ctx } = hostContext([{ agent, state }])
    // When the replacement is installed,
    installPwshReplacement(ctx, { platform: 'win32' })
    // Then the answer is the same as for read-only: only danger-full-access is
    expect(state.restrictions).toEqual([])
    expect(state.names).toEqual(['win_bash', 'pwsh'])
  })

  it('operator whose deployment composes no policy service keeps the host shell and is warned', () => {
    // Given a deployment with no sandbox policy service at all, where win_bash
    const { agent, state } = session(['win_bash', 'pwsh'])
    const { ctx, recorded } = hostContext([{ agent, state }], { policy: 'absent' })
    // When the replacement is installed,
    installPwshReplacement(ctx, { platform: 'win32' })
    // Then pwsh stays, and the operator is told why rather than left to read
    expect(state.restrictions).toEqual([])
    expect(state.names).toEqual(['win_bash', 'pwsh'])
    expect(recorded.warnings.join('\n')).toContain('could not be resolved')
  })

  it('operator whose policy service throws keeps the host shell', () => {
    // Given a policy service that refuses to answer,
    const { agent, state } = session(['win_bash', 'pwsh'])
    const { ctx } = hostContext([{ agent, state }], { policy: 'throws' })
    // When the replacement is installed,
    installPwshReplacement(ctx, { platform: 'win32' })
    // Then an unreadable policy is not treated as a yes: the session keeps the
    expect(state.restrictions).toEqual([])
    expect(state.names).toEqual(['win_bash', 'pwsh'])
  })

  it('operator whose policy answers outside the closed vocabulary keeps the host shell', () => {
    // Given a policy service that answers with a mode this vocabulary does not
    const { agent, state } = session(['win_bash', 'pwsh'])
    const { ctx } = hostContext([{ agent, state }], { policy: 'invalid' })
    // When the replacement is installed,
    installPwshReplacement(ctx, { platform: 'win32' })
    // Then the answer is not read as danger-full-access, and pwsh stays.
    expect(state.restrictions).toEqual([])
    expect(state.names).toEqual(['win_bash', 'pwsh'])
  })

  it('operator whose agent exposes no session keeps the host shell', () => {
    // Given an agent whose session cannot be read, so its mode cannot be asked
    const state: Session = {
      names: ['win_bash', 'pwsh'], restrictions: [], lifts: 0, handlers: new Map(),
      mode: 'danger-full-access', session: { id: 'session-absent' },
    }
    const calls: string[][] = []
    const agent = { ctx: { tools: { restrict: (filter: { deny: readonly string[] }) => { calls.push([...filter.deny]); return () => {} } } } }
    const { ctx } = hostContext([{ agent, state }])
    // When the replacement is installed,
    installPwshReplacement(ctx, { platform: 'win32' })
    // Then no restriction was even attempted, and the session's surface still
    expect(calls).toEqual([])
    expect(state.names).toEqual(['win_bash', 'pwsh'])
  })

  it('operator using an injected policy decision has it honoured over the composed service', () => {
    // Given a deployment whose composed service would say full access, and a
    const { agent, state } = session(['win_bash', 'pwsh'], 'danger-full-access')
    const { ctx, recorded } = hostContext([{ agent, state }])
    // When the replacement is installed with an injected read-only verdict,
    installPwshReplacement(ctx, {
      platform: 'win32',
      policy: { resolve: () => ({ mode: 'read-only' }) },
    })
    // Then the injected authority decided and the composed service was never
    expect(state.restrictions).toEqual([])
    expect(state.names).toEqual(['win_bash', 'pwsh'])
    expect(recorded.policyReads).toBe(0)
    expect(recorded.injectNames).toEqual([])
  })
})

describe('the replacement on a cold start, before the policy service exists', () => {
  it('operator creating a full-access session after the policy service registers gets pwsh withdrawn', () => {
    // Given a cold start where win_bash mounts before the sandbox policy
    const { agent, state } = session(['win_bash', 'pwsh'])
    const deployment: { policy: PolicyShape } = { policy: 'absent' }
    const { ctx, recorded } = hostContext([{ agent, state }], deployment)
    installPwshReplacement(ctx, { platform: 'win32', warn: () => {} })
    expect(state.restrictions).toEqual([])
    // When the service registers and the host announces a session afterwards,
    deployment.policy = 'service'
    recorded.handlers.get('agent/created')?.({ agent })
    // Then the policy is read at that moment rather than from the mount-time
    expect(recorded.policyReads).toBeGreaterThan(0)
    expect(state.restrictions).toEqual([['pwsh']])
    expect(state.names).toEqual(['win_bash'])
  })

  it('operator whose session was open before the policy service registered gets pwsh withdrawn when it lands', () => {
    // Given a full-access session already running when win_bash mounted
    // Given a full-access session already running when win_bash mounted
    const { agent, state } = session(['win_bash', 'pwsh'])
    const deployment: { policy: PolicyShape } = { policy: 'absent' }
    const { ctx, recorded } = hostContext([{ agent, state }], deployment)
    installPwshReplacement(ctx, { platform: 'win32', warn: () => {} })
    expect(state.names).toEqual(['win_bash', 'pwsh'])
    deployment.policy = 'service'
    recorded.syncPolicyService()
    // Then the injection activation alone decides the open session, with no session
    expect(state.restrictions).toEqual([['pwsh']])
    expect(state.names).toEqual(['win_bash'])
  })

  it('operator unrelated session events change nothing while the policy service is absent', () => {
    // Given a session left undecided because no policy service exists yet,
    const { agent, state } = session(['win_bash', 'pwsh'])
    const { ctx, recorded } = hostContext([{ agent, state }], { policy: 'absent' })
    installPwshReplacement(ctx, { platform: 'win32', warn: () => {} })
    // When an unrelated committed session event arrives,
    emitSessionEvent(recorded, state.session, { type: 'user/message', data: {} })
    // Then only sandboxPolicy was injected and the session keeps its host shell.
    expect(recorded.injectNames).toEqual([['sandboxPolicy']])
    expect(state.restrictions).toEqual([])
    expect(state.names).toEqual(['win_bash', 'pwsh'])
  })

  it('operator policy service removal restores pwsh and its return withdraws pwsh again', () => {
    // Given a full-access session whose pwsh was withdrawn once policy landed,
    const { agent, state } = session(['win_bash', 'pwsh'])
    const deployment: { policy: PolicyShape } = { policy: 'absent' }
    const { ctx, recorded } = hostContext([{ agent, state }], deployment)
    installPwshReplacement(ctx, { platform: 'win32', warn: () => {} })
    deployment.policy = 'service'
    recorded.syncPolicyService()
    expect(state.names).toEqual(['win_bash'])
    // When the policy service is removed from the composition,
    deployment.policy = 'absent'
    recorded.syncPolicyService()
    // Then the injection cleanup restores pwsh without needing a session restart
    expect(state.names).toEqual(['win_bash', 'pwsh'])
    expect(state.lifts).toBe(1)
    // When the policy service registers again,
    deployment.policy = 'service'
    recorded.syncPolicyService()
    // Then the re-run injection withdraws pwsh once more
    expect(state.names).toEqual(['win_bash'])
    expect(state.restrictions).toEqual([['pwsh'], ['pwsh']])
  })

  it('operator unloading the plugin disposes listeners, injection and restrictions together', () => {
    // Given a full-access session whose pwsh was withdrawn and whose plugin fiber is live,
    const { agent, state } = session(['win_bash', 'pwsh'])
    const { ctx, recorded } = hostContext([{ agent, state }])
    let unload: (() => void) | undefined
    ;(ctx as unknown as { effect: (body: () => unknown) => unknown }).effect = (body) => {
      const disposer = body()
      if (typeof disposer === 'function') unload = disposer as () => void
      return disposer
    }
    installPwshReplacement(ctx, { platform: 'win32' })
    expect(state.names).toEqual(['win_bash'])
    // When the plugin fiber unloads,
    unload?.()
    // Then every listener and restriction is released and later events are ignored
    expect(recorded.disposedEvents).toEqual(expect.arrayContaining(['agent/created', 'agent/disposed', 'tools/change', 'session/event']))
    expect(recorded.sessionEventHandlers).toEqual([])
    expect(state.names).toEqual(['win_bash', 'pwsh'])
    switchMode(state, recorded, 'read-only')
    expect(state.names).toEqual(['win_bash', 'pwsh'])
  })
})

describe('the replacement follows a mode switch made mid-session', async () => {
  it('operator restricting a running session gets the host shell back immediately', async () => {
    // Given a full-access session whose pwsh was already withdrawn,
    const { agent, state } = session(['win_bash', 'pwsh'])
    const { ctx, recorded } = hostContext([{ agent, state }])
    installPwshReplacement(ctx, { platform: 'win32' })
    expect(state.names).toEqual(['win_bash'])
    // When the user switches that session to read-only, which the host records
    await switchMode(state, recorded, 'read-only')
    // Then the restriction is lifted at once: the session has its shell back
    expect(state.lifts).toBe(1)
    expect(state.names).toEqual(['win_bash', 'pwsh'])
    expect(state.restrictions).toEqual([['pwsh']])
  })

  it('operator returning a session to full access gets the host shell withdrawn again', async () => {
    // Given a session that started restricted, so pwsh was never withdrawn,
    const { agent, state } = session(['win_bash', 'pwsh'], 'read-only')
    const { ctx, recorded } = hostContext([{ agent, state }])
    installPwshReplacement(ctx, { platform: 'win32' })
    expect(state.restrictions).toEqual([])
    // When the user grants that session danger-full-access,
    await switchMode(state, recorded, 'danger-full-access')
    // Then win_bash can serve it from that moment, and pwsh comes off the
    expect(state.restrictions).toEqual([['pwsh']])
    expect(state.names).toEqual(['win_bash'])
  })

  it('operator switching one session leaves another session of the same host alone', async () => {
    // Given two full-access sessions whose pwsh was withdrawn,
    const a = session(['win_bash', 'pwsh'])
    const b = session(['win_bash', 'pwsh'])
    const { ctx, recorded } = hostContext([a, b])
    installPwshReplacement(ctx, { platform: 'win32' })
    // When only the first is restricted,
    await switchMode(a.state, recorded, 'read-only')
    // Then only that session's shell came back: the mode event belongs to one
    expect(a.state.names).toEqual(['win_bash', 'pwsh'])
    expect(b.state.names).toEqual(['win_bash'])
    expect(b.state.lifts).toBe(0)
  })

  it('operator switching modes on an unrelated session leaves this one untouched', async () => {
    // Given a withdrawn full-access session and a different session's log,
    const { agent, state } = session(['win_bash', 'pwsh'])
    const other = session(['win_bash', 'pwsh'], 'read-only')
    const { ctx, recorded } = hostContext([{ agent, state }, other])
    installPwshReplacement(ctx, { platform: 'win32' })
    expect(state.names).toEqual(['win_bash'])
    // When that other session switches mode,
    await switchMode(other.state, recorded, 'danger-full-access')
    // Then this session's restriction is neither lifted nor re-installed.
    expect(state.names).toEqual(['win_bash'])
    expect(state.lifts).toBe(0)
  })

  it('operator switching a session that win_bash still cannot serve changes nothing', async () => {
    // Given a restricted session whose pwsh was deliberately kept,
    const { agent, state } = session(['win_bash', 'pwsh'], 'read-only')
    const { ctx, recorded } = hostContext([{ agent, state }])
    installPwshReplacement(ctx, { platform: 'win32' })
    // When it switches to the other restricted mode,
    await switchMode(state, recorded, 'workspace-write')
    // Then nothing is withdrawn and nothing is lifted: both restricted modes
    expect(state.restrictions).toEqual([])
    expect(state.lifts).toBe(0)
    expect(state.names).toEqual(['win_bash', 'pwsh'])
  })

  it('operator relies on a global mode listener, because the log event is not scoped to this plugin', async () => {
    // Given an installed replacement,
    const { agent, state } = session(['win_bash', 'pwsh'])
    const { ctx, recorded } = hostContext([{ agent, state }])
    // When the install registered its listeners,
    installPwshReplacement(ctx, { platform: 'win32' })
    // Then the mode listener is public session/event with global reach and no internal hooks
    expect(recorded.sessionEventGlobalOptions).toEqual([true])
    expect(recorded.globalListeners).toEqual(['session/event'])
    expect(recorded.listeners.filter(name => name.startsWith('internal/'))).toEqual([])
  })

  it('operator restarting a session leaves no stale restriction behind', async () => {
    // Given a full-access session whose pwsh was withdrawn and then restored by
    // Given a full-access session whose pwsh was withdrawn and then restored by
    const { agent, state } = session(['win_bash', 'pwsh'])
    const { ctx, recorded } = hostContext([{ agent, state }])
    installPwshReplacement(ctx, { platform: 'win32' })
    await switchMode(state, recorded, 'read-only')
    expect(state.lifts).toBe(1)
    // When the user grants full access again,
    await switchMode(state, recorded, 'danger-full-access')
    expect(state.restrictions).toEqual([['pwsh'], ['pwsh']])
    expect(state.names).toEqual(['win_bash'])
    expect(state.lifts).toBe(1)
  })

  it('operator committed sandbox/mode event applies synchronously before the next microtask', () => {
    // Given a full-access session whose pwsh was already withdrawn,
    const { agent, state } = session(['win_bash', 'pwsh'])
    const { ctx, recorded } = hostContext([{ agent, state }])
    installPwshReplacement(ctx, { platform: 'win32' })
    expect(state.names).toEqual(['win_bash'])
    // When the committed sandbox/mode event is delivered after the mode updated,
    switchMode(state, recorded, 'read-only')
    // Then pwsh is back immediately without deferring to a microtask
    expect(state.lifts).toBe(1)
    expect(state.names).toEqual(['win_bash', 'pwsh'])
  })

  it('operator non-mode session event leaves a withdrawn shell restriction unchanged', () => {
    // Given a full-access session whose pwsh was withdrawn,
    const { agent, state } = session(['win_bash', 'pwsh'])
    const { ctx, recorded } = hostContext([{ agent, state }])
    installPwshReplacement(ctx, { platform: 'win32' })
    // When an unrelated committed session event is delivered,
    emitSessionEvent(recorded, state.session, { type: 'assistant/message', data: {} })
    // Then the restriction is neither lifted nor stacked
    expect(state.restrictions).toEqual([['pwsh']])
    expect(state.lifts).toBe(0)
    expect(state.names).toEqual(['win_bash'])
  })
})

describe('the replacement on a real Cordis context', () => {
  it('operator with late sandboxPolicy registration withdraws pwsh through ctx.inject and restores on unload', async () => {
    // Given a real Cordis context with tools and agents but no sandboxPolicy at mount time
    const ctx = new Context()
    try {
      const { agent, state } = session(['win_bash', 'pwsh'])
      const modes = new Map<unknown, SandboxMode>([[state.session, 'danger-full-access']])
      ctx.provide('tools', {
        schemas: () => state.names.map(name => ({ name })),
      } as never)
      ctx.provide('agents', { list: () => [agent] } as never)
      installPwshReplacement(ctx, { platform: 'win32', warn: () => {} })
      expect(state.restrictions).toEqual([])

      // When sandboxPolicy registers after this plugin has already mounted
      ctx.provide('sandboxPolicy', {
        resolve: (request?: { session?: unknown }) => ({ mode: modes.get(request?.session) ?? 'danger-full-access' }),
      } as never)
      await vi.waitFor(() => {
        expect(state.names).toEqual(['win_bash'])
      })
      expect(state.restrictions).toEqual([['pwsh']])

      // And when a committed global session/event switches the session to read-only
      modes.set(state.session, 'read-only')
      ctx.events.emit('session/event', state.session, { type: 'sandbox/mode', data: { mode: 'read-only' } })

      // Then the committed mode is read synchronously and pwsh returns
      expect(state.names).toEqual(['win_bash', 'pwsh'])
      expect(state.lifts).toBe(1)
    } finally {
      await ctx.fiber.dispose()
    }
  })
})

describe('the host pwsh replacement off Windows', () => {
  it('operator on a POSIX host gets no listener, no effect and no restriction', () => {
    // Given a POSIX host whose full-access session surface would match the deny
    const { agent, state } = session(['win_bash', 'pwsh'])
    const { ctx, recorded } = hostContext([{ agent, state }])
    // When the replacement is installed there,
    installPwshReplacement(ctx, { platform: 'linux' })
    // Then not one side effect was produced: no event listener, no fiber
    expect(recorded.listeners).toEqual([])
    expect(recorded.effects).toBe(0)
    expect(recorded.schemaReads).toBe(0)
    expect(recorded.rosterReads).toBe(0)
    expect(recorded.policyReads).toBe(0)
    expect(state.restrictions).toEqual([])
    expect(state.names).toEqual(['win_bash', 'pwsh'])
  })

  it('operator on macOS gets the same total no-op, and a later session is unaffected', () => {
    // Given a macOS host where the install produced nothing,
    const { ctx, recorded } = hostContext([])
    installPwshReplacement(ctx, { platform: 'darwin' })
    // When a session starts afterwards and the host would have announced it,
    const { agent, state } = session(['win_bash', 'pwsh'])
    recorded.sessions.push({ agent, state })
    // Then there is no listener registered to receive that event, so the later
    expect(recorded.listeners).toEqual([])
    expect(recorded.effects).toBe(0)
    expect(state.restrictions).toEqual([])
    expect(state.names).toEqual(['win_bash', 'pwsh'])
  })
})

describe('the replacement follows the win_bash registration', () => {
  const registrationIt = isWindowsX64 ? it : it.skip

  function mountContext() {
    const { agent, state } = session(['win_bash', 'pwsh'])
    const { ctx } = hostContext([{ agent, state }])
    const registered: string[] = []
    const context = {
      ...(ctx as unknown as Record<string, unknown>),
      tools: { register: (tool: { name: string }) => { registered.push(tool.name); return () => {} } },
      subprocess: { spawn: () => { throw new Error('this host must never reach a spawn') } },
    } as unknown as Context
    return { context, registered, state }
  }

  registrationIt('operator whose win_bash registers gets the host pwsh tool withdrawn in the same mount', () => {
    const { context, registered, state } = mountContext()
    if ('code' in runtime) throw new Error('this host cannot serve the vendored payload')
    registerWinBash(context, resolveConfig(undefined), runtime)
    expect(registered).toEqual(['win_bash'])
    expect(state.restrictions).toEqual([['pwsh']])
    expect(state.names).toEqual(['win_bash'])
  })

  registrationIt('operator turning replacement off gets both shells side by side', () => {
    const { context, registered, state } = mountContext()
    if ('code' in runtime) throw new Error('this host cannot serve the vendored payload')
    registerWinBash(context, resolveConfig({ replacePwsh: false }), runtime)
    expect(registered).toEqual(['win_bash'])
    expect(state.restrictions).toEqual([])
    expect(state.names).toEqual(['win_bash', 'pwsh'])
  })
})

describe('the shipped description states the shell preference', () => {
  it('operator reading the catalog-truncated description sees the preference inside 200 characters', () => {
    // Given the tool description a preset catalog truncates at 200 characters,
    const description = CONFIG_DEFAULTS.description
    const visible = description.slice(0, 200)
    // When that visible window is read,
    // Then it names this tool as the one for command work and points at pwsh
    expect(visible).toContain('pinned bash shell')
    expect(visible).toContain('prefer it over pwsh')
    expect(description).toContain('persist across win_bash calls')
    expect(description).toContain('real exit code')
    expect(description).toContain('run_in_background')
    expect(description).toContain('job_output')
    expect(description).toContain('job_kill')
    expect(/^[\x20-\x7e]+$/u.test(description)).toBe(true)
  })
})

describe('the replacement works with DSH 0.2.3-alpha.3 tool-registry-roots', () => {
  it('operator on a 0.2.3-alpha.3 native host without tools.schemas() gets pwsh withdrawn via getAll()', () => {
    // Given a Windows deployment exposing only 0.2.3-alpha.3 get()/getAll() (no legacy schemas()),
    const { agent, state } = session(['win_bash', 'pwsh'])
    const context = {
      logger: { info: () => {}, warn: () => {}, error: () => {} },
      get: (service: string) => {
        if (service === 'tools') {
          return {
            get: (name: string) => (state.names.includes(name) ? { name } : undefined),
            getAll: () => state.names.map(name => ({ name })),
          }
        }
        if (service === 'sandboxPolicy') {
          return { resolve: () => ({ mode: 'danger-full-access', workspaceRoot: process.cwd() }) }
        }
        if (service === 'agents') return { list: () => [agent] }
        return undefined
      },
      on: () => () => {},
      inject: () => ({ dispose: async () => undefined }),
      effect: (body: () => unknown) => body(),
    } as unknown as Context
    // When the replacement installs on win32,
    installPwshReplacement(context, { platform: 'win32' })
    // Then pwsh is discovered through getAll() and withdrawn from the session.
    expect(state.restrictions).toEqual([['pwsh']])
    expect(state.names).toEqual(['win_bash'])
  })

  it('operator on a third-party Code Mode root exposing code_run still gets pwsh denied', () => {
    // Given a Windows deployment whose third-party Code Mode root exposes
    // code_run plus a native whitelist, but no pwsh through getAll(),
    const { agent, state } = session(['code_run', 'cache_warmup_result', 'structured_output'])
    const context = {
      logger: { info: () => {}, warn: () => {}, error: () => {} },
      get: (service: string) => {
        if (service === 'tools') {
          return {
            get: (name: string) => (state.names.includes(name) ? { name } : undefined),
            getAll: () => state.names.map(name => ({ name })),
          }
        }
        if (service === 'sandboxPolicy') {
          return { resolve: () => ({ mode: 'danger-full-access', workspaceRoot: process.cwd() }) }
        }
        if (service === 'agents') return { list: () => [agent] }
        return undefined
      },
      on: () => () => {},
      inject: () => ({ dispose: async () => undefined }),
      effect: (body: () => unknown) => body(),
    } as unknown as Context
    // When the replacement installs on win32,
    installPwshReplacement(context, { platform: 'win32' })
    // Then the program transport is recognized and pwsh is denied on the scope,
    // so program bindings drop it even though getAll() never listed it.
    expect(state.restrictions).toEqual([['pwsh']])
  })

  it('operator on a 0.2.3-alpha.3 PTC root where getAll() returns only run_code still gets pwsh denied', () => {
    // Given a Windows deployment on a PTC root exposing only run_code through get()/getAll(),
    const { agent, state } = session(['run_code'])
    const context = {
      logger: { info: () => {}, warn: () => {}, error: () => {} },
      get: (service: string) => {
        if (service === 'tools') {
          return {
            get: (name: string) => (name === 'run_code' ? { name: 'run_code' } : undefined),
            getAll: () => [{ name: 'run_code' }],
          }
        }
        if (service === 'sandboxPolicy') {
          return { resolve: () => ({ mode: 'danger-full-access', workspaceRoot: process.cwd() }) }
        }
        if (service === 'agents') return { list: () => [agent] }
        return undefined
      },
      on: () => () => {},
      inject: () => ({ dispose: async () => undefined }),
      effect: (body: () => unknown) => body(),
    } as unknown as Context
    // When the replacement installs on win32,
    installPwshReplacement(context, { platform: 'win32' })
    // Then pwsh is still denied on the scope so PTC program bindings drop it too.
    expect(state.restrictions).toEqual([['pwsh']])
  })
})
