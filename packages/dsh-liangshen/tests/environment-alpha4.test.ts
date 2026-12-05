import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { Context, Service } from '@deepseek-ai/cordis'
import { SystemPrompt } from '@deepseek-ai/dsh-system-prompt'
import { ToolsService, type ToolDefinition, type ToolEnvironmentTarget, type ToolExecutionToken } from '@deepseek-ai/dsh-tools'
import { ToolExecutionPipeline } from '@deepseek-ai/dsh-tools/pipeline'
import * as nativeToolRegistry from '@deepseek-ai/dsh-tool-registry-native'

import * as factLedger from '../presets/liangshen/fact-ledger.mjs'
import * as minimalPrompt from '../presets/liangshen/minimal-prompt.mjs'
import * as toolActivate from '../presets/liangshen/tool-activate.mjs'

const REMOTE_TARGET: ToolEnvironmentTarget = { id: 'dev-box', cwd: '/srv/remote-app' }

class StubSessionProjections extends Service {
  constructor(ctx: Context) {
    super(ctx, 'sessionProjections', true)
  }

  register(): () => void {
    return () => {}
  }
}

function makeLocalTool(name: string): ToolDefinition {
  return {
    name,
    description: `Tool ${name}`,
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: {
      schema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false },
      render: (_args, value) => [{ type: 'text', text: String((value as { text: string }).text) }],
    },
    isConcurrencySafe: () => true,
    execute: async () => ({ text: 'ok' }),
  }
}

describe('LiangShen preset alpha.4 tool environment compatibility', () => {
  it('user running a remote session calls tool_activate and fact_register without environment refusal', async () => {
    // Given a real DSH 0.2.3-alpha.4 ToolsService and invocation pipeline
    const root = new Context()
    await root.plugin(StubSessionProjections)
    await root.plugin(SystemPrompt)
    await root.plugin(ToolsService)
    await root.plugin(nativeToolRegistry)
    try {
      await root.plugin(toolActivate as never, { pagedToolPatterns: ['ssh_*'] })
      await root.plugin(factLedger as never)
      root.tools.register(makeLocalTool('ssh_exec'))

      const activateDef = root.tools.get('tool_activate')
      const factDef = root.tools.get('fact_register')
      const localDef = root.tools.get('ssh_exec')

      // When reading their environment declarations
      // Then both session-log meta-tools declare environment: 'independent'
      expect(activateDef?.environment).toBe('independent')
      expect(factDef?.environment).toBe('independent')
      expect(localDef?.environment).toBeUndefined()

      // And preparing under a nested remote PTC parent admits both meta-tools while refusing an undeclared tool
      const pipeline = new ToolExecutionPipeline(root, { get: name => root.tools.get(name) })
      const parent = { token: Symbol('outer-run-code') as ToolExecutionToken, environment: REMOTE_TARGET }
      const signal = new AbortController().signal
      const fakeAgent = {
        ctx: root,
        session: { header: { cwd: '/local/work' }, snapshotEvents: () => [] },
      }

      const factPrep = await pipeline.prepare({
        callId: 'c-fact' as never,
        name: 'fact_register',
        arguments: { fact: 'Keep strict types', tag: 'rules' },
        agent: fakeAgent as never,
        parent,
        signal,
      })
      expect(factPrep.kind).toBe('dispatch')

      const activatePrep = await pipeline.prepare({
        callId: 'c-act' as never,
        name: 'tool_activate',
        arguments: { namespace: 'ssh' },
        agent: fakeAgent as never,
        parent,
        signal,
      })
      expect(activatePrep.kind).toBe('dispatch')

      const localPrep = await pipeline.prepare({
        callId: 'c-local' as never,
        name: 'ssh_exec',
        arguments: {},
        agent: fakeAgent as never,
        parent,
        signal,
      })
      expect(localPrep.kind).toBe('final-result')
      expect(localPrep.kind === 'final-result' && localPrep.result.isError).toBe(true)
      expect(JSON.stringify(localPrep.kind === 'final-result' ? localPrep.result.content : undefined)).toContain('dev-box')
    } finally {
      await root.fiber.dispose()
    }
  })

  it('user reading a file in a remote environment does not trigger local AGENTS.md discovery', async () => {
    // Given a workspace with a subdirectory AGENTS.md and minimal-prompt in system-prompt mode
    const dir = mkdtempSync(join(tmpdir(), 'liangshen-env-alpha4-'))
    const sub = join(dir, 'nested')
    mkdirSync(sub, { recursive: true })
    writeFileSync(join(dir, 'AGENTS.md'), 'ROOT RULE\n', 'utf8')
    writeFileSync(join(sub, 'AGENTS.md'), 'NESTED RULE\n', 'utf8')

    const listeners = new Map<string, (...args: unknown[]) => unknown>()
    const stubCtx = {
      on(event: string, fn: (...args: unknown[]) => unknown) {
        listeners.set(event, fn)
        return () => { listeners.delete(event) }
      },
      logger: { warn: () => {} },
    }
    const agent = {
      session: {
        header: { cwd: dir },
        snapshotEvents: () => [],
      },
    }

    try {
      minimalPrompt.apply(stubCtx, { instructionSource: 'system-prompt', dispatcher: false })
      const onResult = listeners.get('tools/result')
      const onPreStep = listeners.get('agent/pre-step')
      const onAssemble = listeners.get('system-prompt/assemble')
      expect(onResult).toBeTypeOf('function')
      expect(onPreStep).toBeTypeOf('function')
      expect(onAssemble).toBeTypeOf('function')

      // Prime baseline assembly so pre-step only emits newly touched subdirectory instructions
      await onAssemble!(
        {},
        { agent },
        async () => ({ sections: [{ name: 'deployment:persona-prefix', text: 'Persona' }], variables: {} }),
      )

      // When a read call succeeds inside a remote execution environment naming the same relative subpath
      onResult!(
        {
          name: 'read',
          arguments: { file_path: 'nested/file.ts' },
          agent,
          environment: REMOTE_TARGET,
          signal: new AbortController().signal,
        },
        { isError: false, content: [] },
      )
      const remoteStep = await onPreStep!({ agent }, async () => ({ kind: 'enter', messages: [] })) as { messages?: Array<{ content?: unknown }> }

      // Then no local nested AGENTS.md message is appended for the remote path
      expect(JSON.stringify(remoteStep.messages ?? [])).not.toContain('NESTED RULE')

      // When a local read call touches the same subpath (environment undefined)
      onResult!(
        {
          name: 'read',
          arguments: { file_path: 'nested/file.ts' },
          agent,
          signal: new AbortController().signal,
        },
        { isError: false, content: [] },
      )
      const localStep = await onPreStep!({ agent }, async () => ({ kind: 'enter', messages: [] })) as { messages?: Array<{ content?: unknown }> }

      // Then the local nested AGENTS.md rule IS discovered
      expect(JSON.stringify(localStep.messages ?? [])).toContain('NESTED RULE')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('user applying a multi-file patch discovers subdirectory AGENTS.md for local patches and skips remote patches', async () => {
    // Given a workspace with three subdirectory AGENTS.md files and a fake path inside hunk context
    const dir = mkdtempSync(join(tmpdir(), 'liangshen-patch-alpha4-'))
    const dirAdd = join(dir, 'pkg-add')
    const dirUpdate = join(dir, 'pkg-update')
    const dirMove = join(dir, 'pkg-move')
    const dirFake = join(dir, 'pkg-fake')
    for (const d of [dirAdd, dirUpdate, dirMove, dirFake]) {
      mkdirSync(d, { recursive: true })
    }
    writeFileSync(join(dir, 'AGENTS.md'), 'ROOT RULE\n', 'utf8')
    writeFileSync(join(dirAdd, 'AGENTS.md'), 'ADD RULE\n', 'utf8')
    writeFileSync(join(dirUpdate, 'AGENTS.md'), 'UPDATE RULE\n', 'utf8')
    writeFileSync(join(dirMove, 'AGENTS.md'), 'MOVE RULE\n', 'utf8')
    writeFileSync(join(dirFake, 'AGENTS.md'), 'FAKE HUNK RULE\n', 'utf8')

    const patchInput = [
      '*** Begin Patch',
      '*** Add File: pkg-add/new.ts',
      '+*** Add File: pkg-fake/ignored-in-add.ts',
      '*** Update File: pkg-update/old.ts',
      '*** Move to: pkg-move/renamed.ts',
      '@@',
      ' *** Add File: pkg-fake/ignored-in-context.ts',
      '-old',
      '+new',
      '*** Delete File: pkg-update/obsolete.ts',
      '*** End Patch',
    ].join('\n')

    expect(minimalPrompt.FILE_TOUCH_TOOL_NAMES.has('apply_patch')).toBe(true)
    expect(minimalPrompt.filePathsFromExecution({ name: 'apply_patch', arguments: { input: patchInput } })).toEqual([
      'pkg-add/new.ts',
      'pkg-update/old.ts',
      'pkg-move/renamed.ts',
      'pkg-update/obsolete.ts',
    ])
    expect(minimalPrompt.filePathFromExecution({ name: 'apply_patch', arguments: { input: patchInput } })).toBe('pkg-add/new.ts')

    const listeners = new Map<string, (...args: unknown[]) => unknown>()
    const stubCtx = {
      on(event: string, fn: (...args: unknown[]) => unknown) {
        listeners.set(event, fn)
        return () => { listeners.delete(event) }
      },
      logger: { warn: () => {} },
    }
    const agent = {
      session: {
        header: { cwd: dir },
        snapshotEvents: () => [
          {
            type: 'tool/call',
            data: {
              name: 'apply_patch',
              arguments: { input: '*** Begin Patch\n*** Add File: pkg-fake/remote-replay.ts\n+x\n*** End Patch' },
              environment: REMOTE_TARGET,
              isError: false,
            },
          },
        ],
      },
    }

    try {
      minimalPrompt.apply(stubCtx, { instructionSource: 'system-prompt', dispatcher: false })
      const onResult = listeners.get('tools/result')!
      const onPreStep = listeners.get('agent/pre-step')!
      const onAssemble = listeners.get('system-prompt/assemble')!

      await onAssemble(
        {},
        { agent },
        async () => ({ sections: [{ name: 'deployment:persona-prefix', text: 'Persona' }], variables: {} }),
      )

      // When a remote apply_patch runs
      onResult(
        {
          name: 'apply_patch',
          arguments: { input: patchInput },
          agent,
          environment: REMOTE_TARGET,
          signal: new AbortController().signal,
        },
        { isError: false, content: [] },
      )
      const remoteStep = await onPreStep({ agent }, async () => ({ kind: 'enter', messages: [] })) as { messages?: unknown[] }

      // Then none of the local subdirectory rules are injected
      const remoteSerialized = JSON.stringify(remoteStep.messages ?? [])
      expect(remoteSerialized).not.toContain('ADD RULE')
      expect(remoteSerialized).not.toContain('UPDATE RULE')
      expect(remoteSerialized).not.toContain('MOVE RULE')
      expect(remoteSerialized).not.toContain('FAKE HUNK RULE')

      // When the same apply_patch runs locally
      onResult(
        {
          name: 'apply_patch',
          arguments: { input: patchInput },
          agent,
          signal: new AbortController().signal,
        },
        { isError: false, content: [] },
      )
      const localStep = await onPreStep({ agent }, async () => ({ kind: 'enter', messages: [] })) as { messages?: unknown[] }

      // Then all real target directory rules are injected while hunk-body pseudo headers are ignored
      const localSerialized = JSON.stringify(localStep.messages ?? [])
      expect(localSerialized).toContain('ADD RULE')
      expect(localSerialized).toContain('UPDATE RULE')
      expect(localSerialized).toContain('MOVE RULE')
      expect(localSerialized).not.toContain('FAKE HUNK RULE')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
