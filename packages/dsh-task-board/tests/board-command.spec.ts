import { describe, expect, it } from 'vitest'
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import { installTaskBoardCommand, TASK_BOARD_COMMAND_NAME } from '../src/client/board-command.ts'

interface RegisteredCommand {
  readonly name: string
  readonly ui: {
    readonly kind: 'action'
    run(): void
  }
}

describe('task board client command', () => {
  it('user invoking /board when commandUi is immediately available opens the task board panel', () => {
    // Given a client context exposing commandUi immediately
    const commands: RegisteredCommand[] = []
    let disposed = 0
    let opened = 0
    const ctx = {
      get: (name: string) => name === 'commandUi'
        ? {
            register(contribution: RegisteredCommand) {
              commands.push(contribution)
              return () => { disposed += 1 }
            },
          }
        : undefined,
    } as unknown as ClientContext

    // When the command is installed, invoked, and torn down
    const dispose = installTaskBoardCommand(ctx, () => { opened += 1 })
    commands[0]?.ui.run()
    dispose()

    // Then /board is registered, invokes the panel opener, and cleans up on dispose
    expect(commands.map(entry => entry.name)).toEqual([TASK_BOARD_COMMAND_NAME])
    expect([opened, disposed]).toEqual([1, 1])
  })

  it('user gets /board registered when commandUi activates later through ctx.inject', () => {
    // Given a client context where commandUi appears only inside inject()
    const commands: RegisteredCommand[] = []
    let childDisposed = 0
    let opened = 0
    let injectCleanup: (() => void) | undefined
    const scope = {
      get: (name: string) => name === 'commandUi'
        ? {
            register(contribution: RegisteredCommand) {
              commands.push(contribution)
              return () => { childDisposed += 1 }
            },
          }
        : undefined,
      effect: (fn: () => (() => void)) => {
        injectCleanup = fn()
      },
    }
    const ctx = {
      get: () => undefined,
      inject: (deps: readonly string[], callback: (scoped: typeof scope) => void) => {
        if (deps.includes('commandUi')) callback(scope)
        return { dispose: () => { injectCleanup?.() } }
      },
    } as unknown as ClientContext

    // When the command installs before commandUi is directly reachable
    const dispose = installTaskBoardCommand(ctx, () => { opened += 1 })
    commands[0]?.ui.run()
    dispose()

    // Then the injected scope registers and disposes /board cleanly
    expect(commands.map(entry => entry.name)).toEqual([TASK_BOARD_COMMAND_NAME])
    expect([opened, childDisposed]).toEqual([1, 1])
  })

  it('user stays unaffected when commandUi is absent or rejects duplicate registration', () => {
    // Given contexts with no commandUi and a throwing duplicate registration
    const missingCtx = { get: () => undefined } as unknown as ClientContext
    const duplicateCtx = {
      get: (name: string) => name === 'commandUi'
        ? { register: () => { throw new Error('duplicate /board') } }
        : undefined,
    } as unknown as ClientContext

    // When installing and disposing on both contexts
    const disposeMissing = installTaskBoardCommand(missingCtx, () => {})
    const disposeDuplicate = installTaskBoardCommand(duplicateCtx, () => {})

    // Then neither path throws and both return callable disposers
    expect(() => { disposeMissing(); disposeDuplicate() }).not.toThrow()
  })
})
