import { describe, expect, it } from 'vitest'
import { buildSubagentStageTrace, stripInstructionWrappers, subagentAddressFor, subagentTimelineOf } from '../src/client/subagent-history.ts'
import type { SubagentActivityRow } from '../src/client/team-source.ts'

type Entry = Parameters<typeof subagentTimelineOf>[0][number]

function durable(seq: number, type: string, data: unknown): Entry {
  return { type: 'event', event: { type, seq, time: 1_000 + seq, data } } as unknown as Entry
}

function live(seq: number, attemptId: string, text: string): Entry {
  return { type: 'transient', event: { type: 'assistant/live-chunk', seq, time: 1_000 + seq, data: { attemptId, turn: 1, step: 1, chunk: { type: 'text-delta', index: 0, text } } } } as unknown as Entry
}

function row(overrides: Partial<SubagentActivityRow> = {}): SubagentActivityRow {
  return { id: 'child-1', label: '子代理', mode: 'continuable', createdAt: 1_000, ...overrides }
}

describe('subagent live stage-text history model', () => {
  it('operator addressing subagents keeps direct-parent lineage and excludes external children', () => {
    // Given direct, nested, unknown-mode and external catalog rows
    // When building browsing addresses against lead-1
    // Then local rows resolve their direct parent and external rows stay unaddressable
    expect(subagentAddressFor(row({ mode: 'continuable' }), 'lead-1')).toEqual({ parentSessionId: 'lead-1', childSessionId: 'child-1', mode: 'continuable' })
    expect(subagentAddressFor(row({ mode: 'one-shot', parentId: 'child-0' }), 'lead-1')).toEqual({ parentSessionId: 'child-0', childSessionId: 'child-1', mode: 'one-shot' })
    expect(subagentAddressFor(row({ mode: 'unknown' }), 'lead-1')).toEqual({ parentSessionId: 'lead-1', childSessionId: 'child-1', mode: 'unknown' })
    expect(subagentAddressFor(row({ mode: 'external' }), 'lead-1')).toBeUndefined()
  })

  it('operator reading task instructions sees mandate envelopes and relay prefixes stripped cleanly', () => {
    // Given a relayed prompt carrying a mandate JSON fence and Role line
    const raw = 'Agent lead sent a message:\n```dsh-mandate-v2\n{"role":"executor"}\n```\nRole: executor\n\n调研第一季度市场数据\n并给出结论'
    // When stripping protocol wrappers
    const clean = stripInstructionWrappers(raw)
    // Then only the human-readable task text remains
    expect(clean).toBe('调研第一季度市场数据\n并给出结论')
    expect(stripInstructionWrappers('```dsh-mandate-v2\n{}\n```\nRole: executor')).toBe('')
  })

  it('operator reading stage notes sees prompts, progress messages, replies and merged live text without per-tool rows', () => {
    // Given a window mixing noise, ordinary tools, progress_update calls, replies and live chunks
    const entries = [
      durable(1, 'system/message', { message: { content: [{ type: 'text', text: 'system instructions' }] } }),
      durable(2, 'user/message', { content: [{ type: 'text', text: '忽略我' }], source: { kind: 'subagent-settled' } }),
      durable(3, 'user/message', { content: [{ type: 'text', text: 'Agent "lead" sent a message:\n```dsh-mandate-v2\n{"v":2}\n```\nRole: executor\n先查资料再写结论' }, { type: 'text', text: 'Your final answer is delivered automatically if your parent is still online. Host note.' }], source: { kind: 'agent-message' } }),
      durable(4, 'tool/call', { turn: 1, step: 1, callId: 'a', name: 'read', arguments: '{"file_path":"README.md"}' }),
      durable(5, 'tool/result', { turn: 1, step: 1, message: { content: [{ type: 'text', text: 'RAW FILE BODY' }], toolCallId: 'a' } }),
      durable(6, 'tool/call', { turn: 1, step: 1, callId: 'p1', name: 'progress_update', arguments: '{"title":"完成核对","message":"已核对前两份财报"}' }),
      durable(7, 'assistant/message', { message: { content: [{ type: 'reasoning', text: 'hidden reasoning' }, { type: 'text', text: '接下来汇总口径差异' }] } }),
      durable(8, 'user/message', { content: [{ type: 'text', text: 'Agent "lead" sent a message: 补充一个约束' }], source: { kind: 'agent-message' } }),
      live(9, 'att-1', '第一段'),
      live(10, 'att-1', '第二段'),
      durable(11, 'turn/end', { turn: 1, reason: { kind: 'aborted' } }),
    ]
    // When folding the window into stage notes
    const items = subagentTimelineOf(entries, true)
    // Then stage texts appear in order while tool arguments, raw outputs and reasoning stay out
    expect(items.map(item => item.kind)).toEqual(['prompt', 'progress', 'assistant', 'relay', 'assistant', 'turn-aborted'])
    expect(items[0]?.text).toBe('先查资料再写结论')
    expect(items[1]?.text).toBe('完成核对: 已核对前两份财报')
    expect(items[2]?.text).toBe('接下来汇总口径差异')
    expect(items[3]?.text).toBe('补充一个约束')
    expect(items[4]).toMatchObject({ text: '第一段第二段', live: true })
    expect(JSON.stringify(items)).not.toContain('README.md')
    expect(JSON.stringify(items)).not.toContain('RAW FILE BODY')
    expect(JSON.stringify(items)).not.toContain('hidden reasoning')
    expect(JSON.stringify(items)).not.toContain('Host note')
  })

  it('operator checking current action tracks the latest open tool only while the session runs and bounds stage items', () => {
    // Given one open non-progress tool and later a completed result
    const openEvents = [
      durable(1, 'tool/call', { turn: 1, step: 1, callId: 'x', name: 'code_run', arguments: '{"command":"python check.py"}' }),
    ]
    const closedEvents = [...openEvents, durable(2, 'tool/result', { turn: 1, step: 1, message: { content: [{ type: 'text', text: 'ok' }], toolCallId: 'x' } })]
    // When building traces under running and idle flags
    const runningTrace = buildSubagentStageTrace(openEvents, true)
    const idleTrace = buildSubagentStageTrace(openEvents, false)
    const closedTrace = buildSubagentStageTrace(closedEvents, true)
    // Then runningToolName reflects live state only and produces zero tool rows
    expect(runningTrace).toMatchObject({ items: [], runningToolName: 'code_run' })
    expect(idleTrace).toEqual({ items: [] })
    expect(closedTrace).toEqual({ items: [] })
    const many = Array.from({ length: 20 }, (_, index) => durable(index + 1, 'assistant/message', { message: { content: [{ type: 'text', text: 'm' + String(index) }] } }))
    const bounded = subagentTimelineOf(many, true, 5)
    expect(bounded).toHaveLength(5)
    expect(bounded[0]?.text).toBe('m15')
  })
})
