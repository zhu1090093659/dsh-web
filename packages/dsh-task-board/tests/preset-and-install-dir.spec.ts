import { describe, expect, it, vi } from 'vitest'
import { HostExecutionRunner } from '../src/host-runner.ts'
import type { TaskRecord } from '../src/core/tasks.ts'
import { isInstallationDirectoryError, createWorkspaceWithInstallDirPrompt, WorkspaceCreateCancelledError } from '../src/client/index.ts'
import { isBuiltinPreset, presetChoiceRows, presetLabel } from '../src/client/board/preset-label.ts'
import { t } from '../src/client/locales.ts'

function taskWithMode(mode: string): TaskRecord {
  return {
    id: 'task-1',
    title: 'Legacy preset card',
    description: 'Run on a pinned preset',
    status: 'todo',
    tags: [],
    createdAt: 1,
    updatedAt: 1,
    workspaceId: 'ws-1',
    mode,
    permission: 'workspace-write',
  } as unknown as TaskRecord
}

describe('task-board 0.4.1-alpha.1 preset compatibility and install-dir guard', () => {
  it('operator launches a card pinned to an unavailable legacy preset and rejects a broken one', async () => {
    // Given a host returning ptc in presets and standard/broken-legacy in unavailable
    const createCalls: unknown[] = []
    const gateway = {
      stream: async () => ({ async *[Symbol.asyncIterator]() { yield { type: 'snapshot', events: [], seq: 0, running: false } } }),
      invoke: async (request: { namespace: string; method: string; args?: unknown }) => {
        if (request.namespace === 'agentPresets' && request.method === 'list') {
          return {
            presets: [{ id: 'ptc', isDefault: true }],
            unavailable: [
              { id: 'standard', isDefault: false },
              { id: 'broken-legacy', isDefault: false, broken: 'missing dependency' },
            ],
          }
        }
        if (request.namespace === 'session' && request.method === 'create') {
          createCalls.push(request.args)
          return { sessionId: 'session-legacy-1' }
        }
        if (request.namespace === 'session' && request.method === 'rename') return { title: 'ok', seq: 1 }
        if (request.namespace === 'session' && request.method === 'prompt') return {}
        throw new Error(`unexpected ${request.namespace}.${request.method}`)
      },
    }
    const runner = new HostExecutionRunner(gateway as never, { execute: async () => ({ kind: 'success' }) })

    // When launching a card pinned to standard (in unavailable)
    const sessionId = await runner.launch(taskWithMode('standard'))
    // Then it succeeds using standard
    expect(sessionId).toBe('session-legacy-1')
    expect(createCalls).toHaveLength(1)

    // When launching a card pinned to a broken unavailable preset
    // Then it fails closed naming the broken reason
    await expect(runner.launch(taskWithMode('broken-legacy'))).rejects.toThrow(/missing dependency/)
  })

  it('operator reuses a session canonicalized from cordis to standard', async () => {
    // Given a session whose recorded agentPreset was canonicalized from cordis to standard
    const gateway = {
      stream: async () => ({ async *[Symbol.asyncIterator]() { yield { type: 'snapshot', events: [], seq: 0, running: false } } }),
      invoke: async (request: { namespace: string; method: string }) => {
        if (request.namespace === 'agentPresets' && request.method === 'list') {
          return { presets: [{ id: 'ptc' }], unavailable: [{ id: 'cordis' }, { id: 'standard' }] }
        }
        if (request.namespace === 'session' && request.method === 'projections') {
          return { values: { agentPreset: 'standard' } }
        }
        if (request.namespace === 'session' && request.method === 'prompt') return {}
        throw new Error(`unexpected ${request.namespace}.${request.method}`)
      },
    }
    const runner = new HostExecutionRunner(gateway as never, { execute: async () => ({ kind: 'success' }) })

    // When reusing that session for a task pinned to cordis
    const sessionId = await runner.launch(taskWithMode('cordis'), { reuseSessionId: 'session-cordis-1' })

    // Then reuse succeeds without preset mismatch refusal
    expect(sessionId).toBe('session-cordis-1')
  })

  it('user sees installation-directory confirmation matched via rpcError.code and cleanly cancelled', async () => {
    // Given a WorkspaceCreateError-shaped failure carrying rpcError.code only
    const rpcErr = Object.assign(new Error('folder rejected'), {
      rpcError: { code: 'workspace/installation-directory' },
    })
    expect(isInstallationDirectoryError(rpcErr)).toBe(true)
    expect(isInstallationDirectoryError(new Error('other failure'))).toBe(false)

    // When the user confirms the dialog
    const createConfirm = vi.fn()
      .mockRejectedValueOnce(rpcErr)
      .mockResolvedValueOnce({ workspaceId: 'ws-ok' })
    const confirmYes = vi.fn(() => true)
    const created = await createWorkspaceWithInstallDirPrompt(
      createConfirm,
      'C:\\App',
      confirmYes,
      p => `confirm:${p}`,
    )
    // Then it retries once with acceptInstallationDirectory: true
    expect(created).toEqual({ workspaceId: 'ws-ok' })
    expect(confirmYes).toHaveBeenCalledWith('confirm:C:\\App')
    expect(createConfirm).toHaveBeenNthCalledWith(2, { path: 'C:\\App', acceptInstallationDirectory: true })

    // When the user cancels the dialog
    const createCancel = vi.fn().mockRejectedValueOnce(rpcErr)
    await expect(createWorkspaceWithInstallDirPrompt(
      createCancel,
      'C:\\App',
      () => false,
      p => `confirm:${p}`,
    )).rejects.toBeInstanceOf(WorkspaceCreateCancelledError)
  })

  it('user sees built-in chat grouped under built-in presets and nameKey resolved cleanly', () => {
    // Given built-in chat and nameKey-only ptc options
    // When grouping preset choices and resolving labels
    expect(isBuiltinPreset('chat')).toBe(true)
    expect(presetLabel({ id: 'ptc', nameKey: 'presetAgentName' })).toBe(t('preset.builtin.ptc'))
    const grouped = presetChoiceRows([
      { id: 'ptc', nameKey: 'presetAgentName', isDefault: true },
      { id: 'chat', nameKey: 'presetChatName', isDefault: false },
      { id: 'custom-team', name: 'Custom Team', isDefault: false },
    ])
    // Then chat and ptc live in builtin and custom-team lives in custom
    expect(grouped.builtin.map(row => row.id)).toEqual(['ptc', 'chat'])
    expect(grouped.custom.map(row => row.id)).toEqual(['custom-team'])
  })
})
