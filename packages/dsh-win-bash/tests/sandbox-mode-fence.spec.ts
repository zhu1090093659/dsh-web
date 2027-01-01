import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { registerWinBash } from '../src/index.ts'
import { ShellRegistry } from '../src/shell.ts'
import { resolveConfig } from '../src/config.ts'
import type { RuntimeReady } from '../src/runtime.ts'

describe('dsh-win-bash sandbox/mode fence', () => {
  const fakeRuntime = {
    root: 'C:\\fake',
    bin: 'C:\\fake\\bin',
    bash: 'C:\\fake\\bin\\bash.exe',
    key: 'fake-key',
    source: 'bundle',
  } as unknown as RuntimeReady

  it('operator sees none, idle, and busy states tracked deterministically in ShellRegistry', async () => {
    // Given a ShellRegistry with a fake live shell
    const owner = { id: 'agent-1' }
    const fakeSubprocess = {} as never
    const registry = new ShellRegistry(fakeSubprocess)
    expect(registry.stateOf(owner)).toBe('none')

    // When a shell handle is marked live and idle
    const internal = registry as unknown as {
      shells: Map<object, { exited: boolean; handle: { terminate(): void; waitForExit(): Promise<void> }; temp: string }>
      running: WeakMap<object, number>
    }
    internal.shells.set(owner, {
      exited: false,
      temp: 'C:\\nonexistent-dsh-win-bash-test',
      handle: { terminate: () => undefined, waitForExit: async () => undefined },
    })
    expect(registry.stateOf(owner)).toBe('idle')

    // When a command is marked in flight
    internal.running.set(owner, 1)
    expect(registry.stateOf(owner)).toBe('busy')

    // Then exiting clears active state
    internal.shells.get(owner)!.exited = true
    expect(registry.stateOf(owner)).toBe('none')
  })

  it('operator sees sandbox/mode downgrade refused while busy and idle shells disposed via session/event', async () => {
    // Given a registered win_bash plugin with a fake agent and session
    const ctx = new Context()
    const disposedReasons: string[] = []
    const agent = { id: 'agent-1' }
    ctx.provide('tools', { register: () => () => undefined } as never)
    ctx.provide('subprocess', {} as never)
    ctx.provide('agents', { get: (id: string) => (id === 's-1' ? agent : undefined) } as never)

    const origStateOf = ShellRegistry.prototype.stateOf
    const origDispose = ShellRegistry.prototype.dispose
    let mode: 'none' | 'idle' | 'busy' = 'busy'
    ShellRegistry.prototype.stateOf = function () { return mode }
    ShellRegistry.prototype.dispose = async function (_owner, reason) {
      disposedReasons.push(reason)
      mode = 'none'
    }

    try {
      registerWinBash(ctx, resolveConfig({ replacePwsh: false }), fakeRuntime)

      // When downgrading to read-only while a command is busy
      const busyResult = (ctx as unknown as {
        bail: (name: string, session: unknown, event: unknown) => Error | undefined
      }).bail('session/before-append', { id: 's-1' }, { type: 'sandbox/mode', data: { mode: 'read-only' } })

      // Then the append is synchronously rejected
      expect(busyResult).toBeInstanceOf(Error)
      expect(busyResult?.message).toContain('win_bash command is still running')
      expect(disposedReasons).toEqual([])

      // When switching to danger-full-access or unrelated events while busy
      expect((ctx as unknown as {
        bail: (name: string, session: unknown, event: unknown) => Error | undefined
      }).bail('session/before-append', { id: 's-1' }, { type: 'sandbox/mode', data: { mode: 'danger-full-access' } })).toBeUndefined()
      expect((ctx as unknown as {
        bail: (name: string, session: unknown, event: unknown) => Error | undefined
      }).bail('session/before-append', { id: 's-1' }, { type: 'user/message', data: {} })).toBeUndefined()

      // When downgrading while the shell is idle
      mode = 'idle'
      const idleResult = (ctx as unknown as {
        bail: (name: string, session: unknown, event: unknown) => Error | undefined
      }).bail('session/before-append', { id: 's-1' }, { type: 'sandbox/mode', data: { mode: 'workspace-write' } })

      // Then the switch proceeds and nothing is disposed before the append commits
      expect(idleResult).toBeUndefined()
      expect(disposedReasons).toEqual([])

      // When the sandbox/mode event commits
      ;(ctx as unknown as { emit(name: string, ...args: unknown[]): void }).emit('session/event', { id: 's-1' }, { type: 'sandbox/mode', data: { mode: 'workspace-write' } })

      // Then the idle shell is disposed
      expect(disposedReasons).toHaveLength(1)
    } finally {
      ShellRegistry.prototype.stateOf = origStateOf
      ShellRegistry.prototype.dispose = origDispose
      await ctx.fiber.dispose()
    }
  })

  it('operator without a composed agents service gets no mode fence veto and no session event failure', async () => {
    // Given a real context with tools and subprocess but no agents registry
    const ctx = new Context()
    ctx.provide('tools', { register: () => () => undefined } as never)
    ctx.provide('subprocess', {} as never)
    try {
      const fakeRuntime = {
        root: 'C:\\fake',
        bin: 'C:\\fake\\bin',
        bash: 'C:\\fake\\bin\\bash.exe',
        key: 'fake-key',
        source: 'bundle',
      } as unknown as RuntimeReady
      registerWinBash(ctx, resolveConfig({ replacePwsh: false }), fakeRuntime)

      // When a sandbox/mode downgrade is proposed and then committed for an open session
      const veto = (ctx as unknown as {
        bail: (name: string, session: unknown, event: unknown) => Error | undefined
      }).bail('session/before-append', { id: 's-no-agents' }, { type: 'sandbox/mode', data: { mode: 'read-only' } })
      ctx.events.emit('session/event', { id: 's-no-agents' }, { type: 'sandbox/mode', data: { mode: 'read-only' } })

      // Then neither path throws or vetoes the switch
      expect(veto).toBeUndefined()
    } finally {
      await ctx.fiber.dispose()
    }
  })
})
