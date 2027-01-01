// The scoped tool proxy binds effects to the caller fiber, so disposal must be refused by cordis itself.

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import type { TypertGateway } from '@deepseek-ai/dsh-api-gateway'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Config, apply } from '../src/index.ts'
import {
  TASK_BOARD_API_VERSION,
  type TaskBoardExtension,
  type TaskBoardExtensionHost,
} from '../src/core/extension.ts'

// The real Host service resolves its ledger from DSH_HOME, so this suite must isolate and restore it.
let previousHome: string | undefined
let scratchHome: string | undefined

beforeEach(() => {
  previousHome = process.env.DSH_HOME
  scratchHome = mkdtempSync(join(tmpdir(), 'dsh-task-board-fiber-'))
  process.env.DSH_HOME = scratchHome
})

afterEach(() => {
  if (scratchHome !== undefined) rmSync(scratchHome, { recursive: true, force: true })
  scratchHome = undefined
  if (previousHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = previousHome
})

function emptyRosterGateway(): TypertGateway {
  return {
    invoke: async () => ({ items: [] }),
    stream: async () => ({ async *[Symbol.asyncIterator]() {} }),
  } as unknown as TypertGateway
}

function toolDefinition(name: string): ToolDefinition {
  return { name, description: 'provider tool', parameters: {}, execute: async () => ({}) } as unknown as ToolDefinition
}

function provider(id: string, toolNames: string[]): TaskBoardExtension {
  return {
    id,
    apiVersion: TASK_BOARD_API_VERSION,
    start: (face: TaskBoardExtensionHost) => {
      for (const name of toolNames) face.registerTool(toolDefinition(name))
    },
  }
}

describe('real cordis fiber shutdown', () => {
  it('operator stopping dsh web through a real fiber disposes without a registration failure', async () => {
    // Given a real cordis application mounting the board on its own fiber,
    const app = new Context()
    const published: Array<{ registerExtension?: (extension: TaskBoardExtension) => () => void }> = []
    const boardFiber = app.registry.plugin({
      name: '@linxin666/dsh-client-ui-task-board-probe',
      apply: (ctx: Context) => {
        const tools = {
          register: (definition: ToolDefinition) =>
            ctx.effect(() => () => {}, 'register ' + definition.name) as () => void,
        }
        const shim = {
          get: (name: string) => name === 'typertGateway' ? emptyRosterGateway() : name === 'tools' ? tools : undefined,
          typertGateway: emptyRosterGateway(),
          workspaceRegistry: {},
          agents: { get: () => undefined },
          commands: { execute: async () => undefined },
          systemPrompt: { section: () => () => {} },
          webServer: { register: () => () => {} },
          effect: (body: () => unknown) => {
            const disposer = body()
            const release = typeof disposer === 'function' ? disposer as () => void : () => {}
            return ctx.effect(() => release, 'board effect')
          },
          on: () => {},
          provide: (name: string, value: unknown) => {
            if (name === 'taskBoard') published.push(value as { registerExtension?: (extension: TaskBoardExtension) => () => void })
          },
        }
        apply(shim as never, Config({ enabled: true }))
      },
    })
    await boardFiber

    // When a provider contributes three tools while the fiber is still live,
    // and the fiber is then disposed the way a Ctrl+C shutdown does
    published[0]?.registerExtension?.(provider('reports', ['reports_list', 'reports_get', 'reports_refresh']))
    const reported: string[] = []
    const originalError = console.error
    console.error = (...args: unknown[]) => { reported.push(args.map(value => String(value)).join(' ')) }
    try {
      await boardFiber.dispose()
    } finally {
      console.error = originalError
    }

    expect(reported.filter(line => line.includes('registration failed'))).toEqual([])
    expect(boardFiber.state).toBe(4)
  })
})
