import type { Context as ClientContext } from '@deepseek-ai/cordis'
import { t } from './locales.ts'

export const TASK_BOARD_COMMAND_NAME = 'board'

interface CommandUiFace {
  register?(contribution: {
    readonly name: string
    label?(): string
    description?(): string
    available(): boolean
    readonly ui: {
      readonly kind: 'action'
      run(): void
    }
  }): (() => void) | void
}

function readCommandUi(scope: ClientContext): CommandUiFace | undefined {
  try {
    const direct = (scope as unknown as { commandUi?: CommandUiFace }).commandUi
    if (direct !== undefined) return direct
  } catch {
    // Cordis refuses undeclared property reads; fall through to get().
  }
  try {
    const get = (scope as unknown as { get?: (name: string) => unknown }).get
    return get?.('commandUi') as CommandUiFace | undefined
  } catch {
    return undefined
  }
}

export function installTaskBoardCommand(ctx: ClientContext, openBoard: () => void): () => void {
  const registerOn = (scope: ClientContext): (() => void) => {
    const commandUi = readCommandUi(scope)
    if (typeof commandUi?.register !== 'function') return () => {}
    try {
      const dispose = commandUi.register({
        name: TASK_BOARD_COMMAND_NAME,
        label: () => t('command.board.label'),
        description: () => t('command.board.description'),
        available: () => true,
        ui: {
          kind: 'action',
          run: () => { openBoard() },
        },
      })
      return typeof dispose === 'function' ? dispose : () => {}
    } catch {
      // Ignore duplicate command registration so the board panel remains usable.
      return () => {}
    }
  }

  const immediate = readCommandUi(ctx)
  const injectService = (ctx as unknown as {
    inject?: (deps: readonly string[], callback: (scope: ClientContext) => void) => { dispose?: () => void } | undefined
  }).inject
  if (typeof immediate?.register === 'function' || typeof injectService !== 'function') {
    return registerOn(ctx)
  }
  const child = injectService.call(ctx, ['commandUi'], (scope) => {
    scope.effect(() => registerOn(scope), 'task-board: /board command')
  })
  return () => {
    child?.dispose?.()
  }
}
