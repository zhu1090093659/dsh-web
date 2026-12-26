import { describe, expect, it } from 'vitest'
import { createTask, hasOpenExecution, startExecution, type TaskRecord } from '../src/core/tasks.ts'
import {
  BOARD_CONTEXT_MARKER,
  BOARD_LAST_REPLY_MAX_LENGTH,
  BOARD_REVIEW_HOLD_MS,
  appendFollowUpBoardContext,
  buildBoardContextBlock,
  chatStopHoldStatus,
  chatStopReviewStatus,
  isPendingInputBlocked,
  normalizeLastReply,
  normalizeParallel,
  placeTaskInColumn,
  planParallelTopUp,
  splitBoardContext,
} from '../src/core/board-rules.ts'
import { createPrng } from '../../../shared/testing/pbt.ts'

function makeTask(id: string, overrides: Partial<TaskRecord> = {}): TaskRecord {
  const base = createTask({ title: 'Title ' + id, description: '', prompt: 'Prompt ' + id }, 1_000, id)
  return { ...base, ...overrides }
}

describe('board column rules and board context', () => {
  it('operator holds a stopped chat in running before done and only failed lands in failed', () => {
    // Given outcomes reported by a session turn
    const outcomes = ['succeeded', 'failed', 'cancelled'] as const
    // When chat stop columns are derived for the hold and the post-hold landing
    const held = outcomes.map(chatStopHoldStatus)
    const afterHold = outcomes.map(chatStopReviewStatus)
    // Then failed stays failed, non-failed lands in done after hold, and never in todo
    expect(held).toEqual(['running', 'failed', 'running'])
    expect(afterHold).toEqual(['done', 'failed', 'done'])
    expect(afterHold).not.toContain('todo')
    expect(BOARD_REVIEW_HOLD_MS).toBe(4_000)
  })

  it('user sees board context describing done landing after the 4s hold and open-column sibling grouping', () => {
    // Given a running card and siblings across open columns plus one done card
    const task = makeTask('self', { status: 'running' })
    const siblings = [
      task,
      makeTask('t', { title: 'Todo sibling', status: 'todo' }),
      makeTask('r', { title: 'Running sibling', status: 'running' }),
      makeTask('f', { title: 'Failed sibling', status: 'failed' }),
      makeTask('d', { title: 'Done sibling', status: 'done' }),
    ]
    // When building the board context block
    const block = buildBoardContextBlock(task, { siblings })
    // Then it states the 4s hold moves to done, people may move back, agent must not self-mark done, and lists open columns only
    expect(block).toContain('once a stop holds for 4 seconds the Host moves this card to done with your last reply')
    expect(block).toContain('move this card back to todo or another column, but do not mark this card done yourself')
    expect(block).toContain('- todo: t "Todo sibling"')
    expect(block).toContain('- running: r "Running sibling"')
    expect(block).toContain('- failed: f "Failed sibling"')
    expect(block).not.toContain('Done sibling')
    expect(block).not.toContain('review')
    expect(block).not.toContain('backlog')
  })

  it('user sees needs you only when the session reports pending input', () => {
    // Given session pending-input payloads
    // When checked for blocking user prompts
    const results = [[], ['approval'], ['question'], undefined, null, 'approval'].map(isPendingInputBlocked)
    // Then only non-empty arrays block
    expect(results).toEqual([false, true, true, false, false, false])
  })

  it('operator places moved cards at the requested column index with deterministic order and cleared stale flags', () => {
    // Given todo cards with stale error or needsYou flags
    let tasks = [
      makeTask('a', { status: 'todo', error: 'old failure' }),
      makeTask('b', { status: 'todo', needsYou: true }),
      makeTask('c', { status: 'todo' }),
      makeTask('d', { status: 'running' }),
    ]
    // When moving b to todo index 0 and a to done
    tasks = placeTaskInColumn(tasks, 'b', 'todo', 2_000, 0)
    tasks = placeTaskInColumn(tasks, 'a', 'done', 2_100)
    // Then orders are contiguous per column and moved flags clear
    const todos = tasks.filter(task => task.status === 'todo').sort((x, y) => (x.order ?? 0) - (y.order ?? 0))
    expect(todos.map(task => task.id)).toEqual(['b', 'c'])
    expect(todos.map(task => task.order)).toEqual([0, 1])
    expect(tasks.find(task => task.id === 'b')?.needsYou).toBeUndefined()
    expect(tasks.find(task => task.id === 'a')?.error).toBeUndefined()
    expect(tasks.find(task => task.id === 'a')?.movedAt).toBe(2_100)
  })

  it('operator auto-run fills only free parallel slots from the top of todo without touching error cards', () => {
    // Given parallel 2 with one card already running and three todo candidates
    const tasks = [
      makeTask('r1', { status: 'running' }),
      makeTask('t1', { status: 'todo', order: 1 }),
      makeTask('t0', { status: 'todo', order: 0, error: 'failed to start' }),
      makeTask('t2', { status: 'todo', order: 2 }),
      makeTask('t3', { status: 'todo', order: 3 }),
    ]
    // When planning top-up with parallel 2 and then with parallel 0
    const plan = planParallelTopUp(tasks, 2)
    const off = planParallelTopUp(tasks, 0)
    // Then failed card t0 is skipped and only one free slot is filled in order
    expect(plan).toEqual(['t1'])
    expect(off).toEqual([])
  })

  it('operator auto-run counts open executions and hand-parked cards as occupying doing slots', () => {
    // Given two running-column occupants and parallel 2
    const runningOpen = startExecution(makeTask('open'), 1_000, 'e1').task
    const parked = makeTask('parked', { status: 'running' })
    const next = makeTask('next', { status: 'todo' })
    // When computing free parallel slots
    const full = planParallelTopUp([runningOpen, parked, next], 2)
    const room = planParallelTopUp([parked, next], 2)
    // Then two occupants leave no slot and one occupant leaves one slot for next
    expect(hasOpenExecution(runningOpen)).toBe(true)
    expect(full).toEqual([])
    expect(room).toEqual(['next'])
  })

  it('user folds everything after the Board context marker and keeps the task text intact', () => {
    // Given a task prompt and a follow-up message carrying board context
    const task = makeTask('t1', { title: 'Fix login', workspaceId: 'ws-1', status: 'running' })
    const prompt = 'Fix login timeout' + buildBoardContextBlock(task, {
      siblings: [task, makeTask('t2', { title: 'Other work', status: 'todo' }), makeTask('t3', { title: 'Done work', status: 'done' })],
    })
    const followUp = appendFollowUpBoardContext('Please also add tests', task)
    // When splitting at the marker
    const splitPrompt = splitBoardContext(prompt)
    const splitFollow = splitBoardContext(followUp)
    // Then body is the task text and context carries card and sibling metadata without done cards
    expect(splitPrompt.body).toBe('Fix login timeout')
    expect(splitPrompt.context).toContain('t2')
    expect(splitPrompt.context).not.toContain('Done work')
    expect(splitFollow.body).toBe('Please also add tests')
    expect(splitFollow.context).toContain('t1')
    expect(splitPrompt.body).not.toContain(BOARD_CONTEXT_MARKER)
    expect(splitBoardContext('plain text without marker')).toEqual({ body: 'plain text without marker' })
  })

  it('operator last reply clipping and parallel normalization stay bounded under generated inputs', () => {
    const prng = createPrng(0x51a7e)
    const oracleReply = (text: string): string | undefined => {
      const trimmed = text.trim()
      return trimmed.length === 0 ? undefined : trimmed.slice(0, 1500)
    }
    // Given arbitrary strings and non-integer numbers
    // When checked across 200 seeded samples
    for (let run = 0; run < 200; run += 1) {
      const raw = String.fromCharCode(prng.int(32, 126)).repeat(prng.int(0, 1600)) + (prng.bool() ? '  ' : '')
      expect(normalizeLastReply(raw)).toEqual(oracleReply(raw))
      const p = normalizeParallel(prng.int(-20, 60) - 0.5)
      expect(Number.isInteger(p) && p >= 0 && p <= 20).toBe(true)
    }
    // Then every sample matched the oracle and two mutated oracle outputs disagree
    expect(normalizeLastReply('x'.repeat(BOARD_LAST_REPLY_MAX_LENGTH + 50))).toHaveLength(BOARD_LAST_REPLY_MAX_LENGTH)
    expect(oracleReply('   ') !== normalizeLastReply('valid')).toBe(true)
    expect(BOARD_LAST_REPLY_MAX_LENGTH).toBe(1500)
  })
})
