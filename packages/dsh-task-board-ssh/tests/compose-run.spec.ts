/** @vitest-environment jsdom */

import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { createElement } from 'react'
import { SshComposeSection } from '../src/client/ssh/compose-section.tsx'
import { acceptPublishedSummary, resetSummaryStore } from '../src/client/ssh/summary.ts'
import type { TaskBoardExtensionPayload } from '../src/core/contract.ts'
import { stateDirForHome } from '../src/core/launcher.ts'
import { parseSshLedgerPayload } from '../src/core/ledger.ts'
import { NOW, createBoard, executionsOf } from './support/board.ts'
import { mountEngine } from './support/engine.ts'
import { createLocalSsh } from './support/fake-ssh.ts'
import { dshLines, printingPrompt } from './support/output.ts'
import { fakeWorkspaces } from './support/workspaces.ts'
import { noPosixHost } from './support/posix-host.ts'

const cleanups: Array<() => void> = []

afterEach(() => {
  cleanup()
  resetSummaryStore()
  for (const cleanup of cleanups.splice(0)) cleanup()
})

function scratch(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  cleanups.push(() => { rmSync(dir, { recursive: true, force: true }) })
  return dir
}

const SCRIPTED_AGENT = { agentCommands: { dsh: { command: 'sh {prompt_file}' } } }

describe.skipIf(noPosixHost)('a card created with its target already chosen', () => {
  it('operator creating a pinned card sees the run taken over on the host, with no local session and no detail-seat write', async () => {
    // Given a mounted provider whose published summary is the board's own
    const home = scratch('dsh-ssh-home-')
    const work = scratch('dsh-ssh-work-')
    const ssh = createLocalSsh({ home })
    const board = createBoard({ sessions: false })
    cleanups.push(() => { board.dispose() })
    const mounted = mountEngine({
      board,
      ssh: ssh.service,
      workspaces: fakeWorkspaces({ cwd: work }).resolver,
      now: () => NOW,
      settings: SCRIPTED_AGENT,
    })
    cleanups.push(() => { mounted.release() })
    acceptPublishedSummary(board.board.snapshot().extensions ?? {})

    // When the operator picks a target in the create dialog's own row
    const contribute = vi.fn<(extensionId: string, payload: TaskBoardExtensionPayload | undefined) => void>()
    render(createElement(SshComposeSection, { contribute }))
    fireEvent.click(screen.getByLabelText('在远程主机上执行'))
    fireEvent.change(screen.getByLabelText('主机'), { target: { value: 'build-box' } })
    fireEvent.change(screen.getByLabelText('远端路径'), { target: { value: work } })
    const seats = contribute.mock.calls.filter(call => call[0] === 'ssh')
    const draft = seats[seats.length - 1]?.[1]
    if (draft === undefined) throw new Error('the seat reported no draft for a complete target')

    // Then that draft is one the provider's own reader accepts, and the board
    expect(parseSshLedgerPayload(draft).ok).toBe(true)
    const task = board.createCard('task-compose', {
      title: 'build the thing',
      prompt: printingPrompt(dshLines({ sessionId: 'sess-compose', text: 'the work is done' })),
      integrations: { ssh: draft },
    })
    expect(board.task(task.id)?.integrations?.['ssh']).toEqual(draft)

    board.apply({ kind: 'run', taskId: task.id })
    await vi.waitFor(() => { expect(ssh.calls.filter(call => call.verb === 'start')).toHaveLength(1) })

    expect(board.task(task.id)?.status).toBe('running')
    expect(board.prompts).toEqual([])
    expect(executionsOf(board.task(task.id))).toHaveLength(0)
    const started = parseSshLedgerPayload(board.task(task.id)?.integrations?.['ssh'])
    expect(started.ok).toBe(true)
    if (!started.ok) throw new Error('the running card lost its payload')
    expect(started.value.target).toEqual(draft.target)
    expect(started.value.activeRun?.phase).toBe('running')
    const runId = started.value.activeRun?.runId ?? ''

    await vi.waitFor(() => { expect(existsSync(join(stateDirForHome(home), 'runs', runId, 'exit'))).toBe(true) })
    await vi.waitFor(async () => {
      await mounted.tick()
      expect(board.task(task.id)?.status).toBe('done')
    })

    const executions = executionsOf(board.task(task.id))
    expect(executions).toHaveLength(1)
    expect(executions[0]?.external).toBe(true)
    expect(executions[0]?.result).toBe('succeeded')
    expect(executions[0]?.summary?.text).toBe('the work is done')
    expect(executions[0]?.initiatedBy).toBe('ssh:' + runId)
    const settled = parseSshLedgerPayload(board.task(task.id)?.integrations?.['ssh'])
    expect(settled.ok).toBe(true)
    if (!settled.ok) throw new Error('the settled card lost its payload')
    expect(settled.value.activeRun).toBeUndefined()
    expect(settled.value.history.map(run => [run.phase, run.sessionId, run.exitCode]))
      .toEqual([['succeeded', 'sess-compose', 0]])
    expect(ssh.calls.filter(call => call.verb === 'start')).toHaveLength(1)
  })
})
