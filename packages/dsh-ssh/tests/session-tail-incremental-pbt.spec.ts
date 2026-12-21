import { describe, expect, it } from 'vitest'
import { createPrng, type Prng } from '../../../shared/testing/pbt.ts'
import {
  createSessionJsonlProjector,
  parseSessionJsonl,
  sliceSessionPage,
  type ParseSessionOptions,
  type ParsedSessionLog,
  type SliceSessionOptions,
} from '../src/remote-projects/session-parser.ts'

type JsonRecord = Record<string, unknown>

const TRIGGER_KINDS = ['agent-message', 'team-message', 'subagent-settled', 'goal', 'schedule', 'webhook', 'tool-jobs', 'cordis-host-runner']
const SOURCE_KINDS = [undefined, '', 'user', 'compact-checkpoint', 'file-edit', ...TRIGGER_KINDS]
const SHA_A = 'sha256:' + 'a'.repeat(64)
const TEXT_NOISE = ['ok', 'héllo 你好', '\u{1F600} astral', 'line\ninside', '  padded  ', 'x'.repeat(180)]

function pickText(rng: Prng): string {
  return rng.pick(TEXT_NOISE) + ' ' + rng.int(0, 999)
}

function genContent(rng: Prng, allowTools: boolean): unknown {
  const mode = rng.int(0, 6)
  if (mode === 0) return rng.bool(0.85) ? pickText(rng) : ''
  if (mode === 1) return []
  const parts: unknown[] = []
  const n = rng.int(1, 4)
  for (let i = 0; i < n; i += 1) {
    const k = rng.int(0, allowTools ? 6 : 4)
    if (k === 0 || k === 1) parts.push({ type: rng.pick(['text', 'output_text', 'input_text']), text: rng.bool(0.85) ? pickText(rng) : '' })
    else if (k === 2) parts.push({ type: rng.pick(['reasoning', 'thinking']), text: pickText(rng) })
    else if (k === 3) parts.push(rng.bool(0.7) ? pickText(rng) : { type: 'file', name: 'notes.txt' })
    else if (k === 4) {
      const style = rng.int(0, 4)
      if (style === 0) parts.push({ type: 'image', attachment: { attachmentId: SHA_A, mediaType: 'image/png', width: 32, height: 32, bytes: 100 } })
      else if (style === 1) parts.push({ type: 'image', data: 'data:image/png;base64,aGVsbG8=' })
      else if (style === 2) parts.push({ type: 'image_url', image_url: { url: 'https://example.com/a.png' } })
      else if (style === 3) parts.push({ type: 'image', path: '/tmp/pic.webp' })
      else parts.push({ type: 'image', path: '/tmp/not-image.bin' })
    } else {
      parts.push({
        type: rng.pick(['tool-call', 'tool_call', 'tool_use']),
        ...(rng.bool(0.8) ? { id: 'tc-' + rng.int(0, 20) } : {}),
        name: rng.pick(['bash', 'read', 'edit']),
        arguments: rng.bool(0.6) ? { cmd: 'echo ' + rng.int(0, 9) } : 'raw-args-' + rng.int(0, 9),
      })
    }
  }
  return parts
}

function genSource(rng: Prng): JsonRecord | undefined {
  if (rng.bool(0.2)) return undefined
  const kind = rng.pick(SOURCE_KINDS)
  return {
    ...(kind !== undefined ? { kind } : {}),
    form: rng.bool(0.5) ? '' : rng.pick(['diff', 'summary', 'patch']),
    baseline: rng.bool(0.3),
    name: rng.bool(0.5) ? '' : 'ctx-name',
    summary: rng.bool(0.5) ? '' : 'ctx summary',
    senderName: rng.bool(0.5) ? '' : 'sender-a',
    label: 'label-fallback',
    senderSessionId: rng.bool(0.5) ? '' : 's-123',
    senderId: 's-fallback',
    stopReason: rng.bool(0.5) ? '' : 'end_turn',
    provider: rng.bool(0.5) ? '' : 'deepseek',
    changes: [{ path: 'a.ts', action: '' }, { path: '', action: 'add' }, { path: 'b.ts', action: 'edit' }],
    references: [{ label: 'ref1' }, { label: 'ref1' }, { label: '' }, { label: 'ref2' }],
  }
}

function usageRecord(rng: Prng): JsonRecord | undefined {
  const mode = rng.int(0, 4)
  if (mode === 0) return undefined
  if (mode === 1) return {}
  if (mode === 2) return { inputTokens: rng.int(50, 9000), cachedInputTokens: rng.int(0, 2000), outputTokens: rng.int(1, 800) }
  if (mode === 3) return { uncachedInputTokens: rng.int(0, 400), cacheReadTokens: rng.int(0, 3000), cacheWriteTokens: rng.int(0, 100), completion_tokens: rng.int(1, 500) }
  return { inputTokens: rng.int(10, 500), outputTokens: rng.int(1, 200), reasoningTokens: rng.int(0, 50) }
}

function genLines(rng: Prng): string[] {
  const lines: string[] = [JSON.stringify({ type: 'session', id: 'pbt-sess-' + rng.int(0, 99), cwd: '/srv/work', createdAt: 1 })]
  const callIds: string[] = []
  const subIds: string[] = []
  const retryIds: string[] = []
  const cmdIds: string[] = []
  let turnCounter = 0
  let seq = rng.int(0, 4)
  const count = rng.int(24, 150)
  for (let i = 0; i < count; i += 1) {
    const time = rng.bool(0.85) ? 1797000000000 + i * 120 + rng.int(0, 40) : (rng.bool(0.5) ? 0 : -5)
    const hasSeq = rng.bool(0.86)
    if (hasSeq && rng.bool(0.92)) seq += rng.int(1, 3)
    else if (hasSeq && rng.bool(0.5)) seq = rng.int(0, 20)
    const base: JsonRecord = { ...(hasSeq ? { seq } : {}), time, ...(rng.bool(0.05) ? { ignorable: true } : {}) }
    const k = rng.int(0, 29)
    if (k === 0) {
      turnCounter += 1
      lines.push(JSON.stringify({ type: 'turn/start', ...base, data: { ...(rng.bool(0.85) ? { turn: turnCounter } : {}), ...(rng.bool(0.1) ? { turn: rng.int(1, 5) } : {}) } }))
    } else if (k === 1) {
      const reason = rng.pick(['stop', 'error', 'max-tokens', { kind: 'error', error: { message: 'failed ' + i, code: 'E' + i } }, { kind: 'other' }, undefined])
      lines.push(JSON.stringify({ type: 'turn/end', ...base, data: { ...(rng.bool(0.8) ? { turn: turnCounter } : {}), ...(reason !== undefined ? { reason } : {}) } }))
    } else if (k === 2) {
      lines.push(JSON.stringify({ type: 'step/start', ...base, data: { turn: rng.bool(0.9) ? turnCounter : undefined, step: rng.int(1, 4) } }))
    } else if (k === 3) {
      lines.push(JSON.stringify({ type: 'model/selection', ...base, data: { model: rng.pick(['m-a', 'm-b']), provider: rng.pick(['deepseek', 'anthropic']), reasoningEffort: rng.pick(['low', 'high', 'xhigh']) } }))
    } else if (k === 4) {
      lines.push(JSON.stringify({ type: rng.pick(['session/title', 'request/context', 'permission/preset', 'sandbox/mode', 'agent-preset/selected']), ...base, data: { title: ' Title ' + i, contextWindow: 128000 + i, mode: rng.pick(['workspace-write', 'read-only', 'bogus']), agentPreset: 'preset-' + (i % 2), dshSshPreset: 'fallback-preset' } }))
    } else if (k === 5) {
      lines.push(JSON.stringify({ type: rng.pick(['request/header', 'working-directory/change', 'workspace-root/change']), ...base, data: { header: { config: { model: 'cfg-model', provider: 'cfg-prov', reasoningEffort: 'medium' } }, cwd: '/srv/other-' + (i % 3), path: '/srv/path-' + (i % 3) } }))
    } else if (k === 6 || k === 14) {
      const source = genSource(rng)
      const content = genContent(rng, false)
      const data: JsonRecord = { ...(source !== undefined ? { source } : {}), ...(rng.bool(0.85) ? { content } : { message: { content } }) }
      lines.push(JSON.stringify({ type: 'user/message', ...base, data }))
    } else if (k === 7 || k === 15) {
      const content = genContent(rng, true)
      const msg: JsonRecord = { content, model: 'msg-model-' + (i % 3), ...(rng.bool(0.5) ? { reasoning: 'fallback reasoning ' + i } : {}), ...(rng.bool(0.4) ? { provider: 'msg-prov' } : {}) }
      const cid = 'mc-' + i
      callIds.push(cid, 'tc-' + i)
      const data: JsonRecord = {
        ...(rng.bool(0.85) ? { turn: turnCounter } : {}),
        ...(rng.bool(0.85) ? { step: rng.int(1, 4) } : {}),
        ...(rng.bool(0.8) ? { message: msg } : { content, model: msg.model }),
        ...(usageRecord(rng) !== undefined ? { usage: usageRecord(rng) } : {}),
        ...(rng.bool(0.15) ? { interrupted: true } : {}),
      }
      lines.push(JSON.stringify({ type: 'assistant/message', ...base, data }))
    } else if (k === 8 || k === 9 || k === 10) {
      const cid = rng.bool(0.7) && callIds.length > 0 ? rng.pick(callIds) : 'c-new-' + i
      callIds.push(cid)
      const data: JsonRecord = {
        ...(rng.bool(0.94) ? { callId: cid } : {}),
        ...(rng.bool(0.03) ? { callId: '' } : {}),
        name: rng.pick(['bash', 'grep', 'custom-tool']),
        arguments: rng.bool(0.8) ? { command: 'run ' + i, n: i } : undefined,
        ...(rng.bool(0.6) ? { step: rng.int(1, 5) } : {}),
        ...(rng.bool(0.85) ? { turn: rng.bool(0.75) ? turnCounter : turnCounter + 1 } : {}),
      }
      lines.push(JSON.stringify({ type: 'tool/call', ...base, data }))
    } else if (k === 11 || k === 12) {
      const cid = callIds.length > 0 && rng.bool(0.85) ? rng.pick(callIds) : 'unknown-' + i
      const content = genContent(rng, false)
      const msg: JsonRecord = { toolCallId: cid, content, ...(rng.bool(0.2) ? { isError: true } : {}), source: { callId: cid } }
      const errVal = rng.bool(0.15) ? { message: 'tool boom ' + i } : (rng.bool(0.1) ? 'string error ' + i : undefined)
      const data: JsonRecord = rng.bool(0.8)
        ? { message: msg, ...(errVal !== undefined ? { error: errVal } : {}), callId: cid }
        : { callId: cid, content, ...(errVal !== undefined ? { error: errVal } : {}) }
      lines.push(JSON.stringify({ type: 'tool/result', ...base, data }))
    } else if (k === 16 || k === 17) {
      const rootCallId = callIds.length > 0 && rng.bool(0.85) ? rng.pick(callIds) : 'missing-root'
      const subCallId = 'sub-' + rng.int(0, 6)
      subIds.push(subCallId)
      const parentId = rng.bool(0.5) ? rootCallId : rng.pick(subIds)
      lines.push(JSON.stringify({
        type: rng.bool(0.5) ? 'tool/ptc-dispatch' : 'tool/ptc-dispatch-start', ...base,
        data: { rootCallId, parentCallId: rng.bool(0.8) ? parentId : undefined, subCallId: rng.bool(0.85) ? subCallId : '', name: 'ptc-tool', arguments: 'a' + i, content: pickText(rng), ...(rng.bool(0.2) ? { isError: true } : {}), ...(rng.bool(0.15) ? { error: { message: 'ptc err' } } : {}) },
      }))
    } else if (k === 18 || k === 19) {
      const retryId = k === 18 ? 'retry-' + rng.int(0, 15) : (retryIds.length > 0 && rng.bool(0.8) ? rng.pick(retryIds) : 'retry-unknown')
      retryIds.push(retryId)
      lines.push(JSON.stringify({ type: k === 18 ? 'llm/retry' : 'llm/retry-started', ...base, data: { retryId, retry: rng.int(1, 3), maxRetries: 5, delayMs: rng.int(0, 500), failure: { message: 'net fail ' + i, code: 'ETIMEDOUT' }, ...(rng.bool(0.7) ? { turn: turnCounter } : {}), step: rng.int(1, 3), provider: 'deepseek' } }))
    } else if (k === 20 || k === 21) {
      const commandId = k === 20 ? 'cmd-' + rng.int(0, 12) : (cmdIds.length > 0 && rng.bool(0.8) ? rng.pick(cmdIds) : 'cmd-unknown')
      cmdIds.push(commandId)
      const data = k === 20
        ? { commandId, name: 'ls', args: '-la', ...(rng.bool(0.6) ? { turn: turnCounter } : {}) }
        : { commandId, text: 'out ' + i, kind: rng.bool(0.3) ? 'error' : 'ok' }
      lines.push(JSON.stringify({ type: k === 20 ? 'command/run' : 'command/done', ...base, data }))
    } else if (k === 22) {
      lines.push(JSON.stringify({ type: 'todo/write', ...base, data: { todos: rng.bool(0.9) ? [{ content: 'task ' + i, status: rng.pick(['pending', 'in_progress', 'completed']) }, { content: '', status: 'pending' }, { content: 'bad', status: 'weird' }] : 'not-array' } }))
    } else if (k === 23) {
      lines.push(JSON.stringify({ type: 'compaction/summary', ...base, data: { summary: rng.bool(0.8) ? pickText(rng) : '' } }))
    } else if (k === 24) {
      lines.push(rng.pick(['not json {', '123', 'null', 'true', '"plain string"', '[1,2,3]', '{}', '{"noType":1}', '   ', '']))
    } else if (k === 25) {
      lines.push(JSON.stringify({ type: 'plugin/custom-ignorable', ignorable: true, ...base, data: { foo: i } }))
    } else {
      lines.push(JSON.stringify({ type: 'user/message', ...base, data: { source: { kind: 'compact-checkpoint' }, content: 'checkpoint ' + i } }))
    }
  }
  return lines
}

function buildLogText(rng: Prng, lines: readonly string[]): string {
  const sep = rng.bool(0.25) ? '\r\n' : '\n'
  const padded = lines.map(l => (l !== '' && rng.bool(0.15) ? '  ' + l + ' ' : l))
  const body = padded.join(sep)
  return rng.bool(0.55) ? body + sep : body
}

function randomOptions(rng: Prng): ParseSessionOptions {
  if (rng.bool(0.45)) return {}
  return { maxToolChars: rng.int(1, 120), maxTextChars: rng.int(1, 160) }
}

function makeSliceOptions(rng: Prng): SliceSessionOptions {
  const limits: Array<number | undefined> = [undefined, 1, 3, 10, 40, 200, 500, 0, -5, 2.7, NaN, Number.POSITIVE_INFINITY]
  const mode = rng.int(0, 3)
  const seqBase = rng.int(-5, 250)
  return {
    alias: 'dev-' + rng.int(0, 3),
    sessionId: 'sess-' + rng.int(0, 5),
    ...(rng.bool(0.5) ? { fileVersion: 'v' + rng.int(1, 50) } : {}),
    ...(rng.bool(0.8) ? { limit: rng.pick(limits) } : {}),
    ...(mode === 1 || mode === 3 ? { afterSeq: seqBase } : {}),
    ...(mode === 2 || mode === 3 ? { beforeSeq: seqBase + rng.int(-20, 20) } : {}),
    transport: { mode: 'cache', compressed: false, wireBytes: 0, durationMs: 0 },
  }
}

function deepFreeze<T>(value: T, seen = new Set<object>()): T {
  if (typeof value !== 'object' || value === null || seen.has(value)) return value
  seen.add(value)
  for (const key of Reflect.ownKeys(value)) {
    deepFreeze((value as Record<PropertyKey, unknown>)[key], seen)
  }
  return Object.freeze(value)
}

function randomCuts(rng: Prng, length: number, segments: number): number[] {
  const cuts: number[] = []
  for (let i = 0; i < segments - 1; i += 1) cuts.push(rng.int(0, length))
  cuts.sort((a, b) => a - b)
  cuts.push(length)
  return cuts
}

describe('session tail incremental projector', () => {
  it('operator appending random segments sees exact full-parse results and untouched earlier snapshots', () => {
    // Given 320 seeded session logs with rich event mixes split into 3 to 12 append segments
    const runCount = 320
    const scenarios = Array.from({ length: runCount }, (_, run) => {
      const rng = createPrng(0x3c100000 + run)
      const text = buildLogText(rng, genLines(rng))
      const segments = rng.int(3, 12)
      return { run, rng, text, cuts: randomCuts(rng, text.length, segments), options: randomOptions(rng) }
    })
    // When each growing prefix is projected incrementally and compared with a fresh full parse
    let totalChecks = 0
    for (const { run, text, cuts, options } of scenarios) {
      const projector = createSessionJsonlProjector(options)
      const saved: Array<{ result: ParsedSessionLog; snapshot: ParsedSessionLog }> = []
      for (const cut of cuts) {
        const prefix = text.slice(0, cut)
        const inc = projector.parse(prefix)
        const full = parseSessionJsonl(prefix, options)
        expect({ run, cut, value: inc }).toStrictEqual({ run, cut, value: full })
        totalChecks += 1
        const prev = saved[saved.length - 1]
        if (prev !== undefined) expect(prev.result).toStrictEqual(prev.snapshot)
        saved.push({ result: inc, snapshot: structuredClone(inc) })
      }
      for (const entry of saved) expect(entry.result).toStrictEqual(entry.snapshot)
    }
    // Then every incremental result and every earlier snapshot matched its full-parse snapshot
    expect(totalChecks).toBeGreaterThanOrEqual(runCount * 3)
  }, 45000)

  it('operator rewriting truncating or repeating input triggers exact full-parse fallback', () => {
    // Given 96 seeded logs mutated by compaction rewrites middle edits truncations and repeats
    const runCount = 96
    // When each mutated text is passed to the same projector
    let totalChecks = 0
    for (let run = 0; run < runCount; run += 1) {
      const rng = createPrng(0x7a220000 + run)
      const options = randomOptions(rng)
      const projector = createSessionJsonlProjector(options)
      const initial = buildLogText(rng, genLines(rng))
      let cur = initial.slice(0, rng.int(0, initial.length))
      expect({ run, step: -1, value: projector.parse(cur) }).toStrictEqual({ run, step: -1, value: parseSessionJsonl(cur, options) })
      const steps = rng.int(10, 18)
      for (let step = 0; step < steps; step += 1) {
        const op = rng.int(0, 7)
        if (op === 0) cur = cur.slice(0, rng.int(0, cur.length))
        else if (op === 1) cur = cur.slice(0)
        else if (op === 2) {
          const pos = cur.length > 0 ? rng.int(0, cur.length - 1) : 0
          const span = cur.length > pos ? rng.int(1, Math.min(40, cur.length - pos)) : 1
          const replacement = op % 2 === 0 ? 'X'.repeat(span) : pickText(rng).slice(0, span + rng.int(1, 5))
          cur = cur.slice(0, pos) + replacement + cur.slice(pos + span)
        } else if (op === 3) {
          const summary = JSON.stringify({ type: 'session', id: 'compact-' + step }) + '\n' + JSON.stringify({ type: 'compaction/summary', seq: 1, time: 9, data: { summary: 'rewritten ' + step } }) + '\n'
          cur = summary + cur.slice(rng.int(0, cur.length))
        } else if (op === 4) cur = ''
        else if (op === 5) cur = cur + buildLogText(rng, genLines(rng).slice(0, rng.int(1, 20)))
        else if (op === 6) cur = cur.includes('\r\n') ? cur.replace(/\r\n/g, '\n') : cur.replace(/\n/g, '\r\n')
        else cur = cur.slice(0, Math.max(0, cur.length - rng.int(1, 30)))
        if (rng.bool(0.08)) projector.reset()
        const inc = projector.parse(cur)
        const full = parseSessionJsonl(cur, options)
        expect({ run, step, value: inc }).toStrictEqual({ run, step, value: full })
        totalChecks += 1
      }
    }
    // Then every non-append fallback and subsequent append matched fresh full parsing
    expect(totalChecks).toBeGreaterThanOrEqual(runCount * 10)
  })

  it('operator slicing incremental pages matches slices of full-parse results', () => {
    // Given 72 seeded logs with 4 to 8 segments and randomized pagination options
    const runCount = 72
    // When sliceSessionPage is called on incremental and full results with identical options
    let totalPages = 0
    for (let run = 0; run < runCount; run += 1) {
      const rng = createPrng(0x11c40000 + run)
      const text = buildLogText(rng, genLines(rng))
      const options = randomOptions(rng)
      const projector = createSessionJsonlProjector(options)
      const cuts = randomCuts(rng, text.length, rng.int(4, 8))
      for (let seg = 0; seg < cuts.length; seg += 1) {
        const prefix = text.slice(0, cuts[seg]!)
        const inc = projector.parse(prefix)
        const full = parseSessionJsonl(prefix, options)
        expect({ run, seg, value: inc }).toStrictEqual({ run, seg, value: full })
        for (let s = 0; s < 3; s += 1) {
          const sliceOptions = makeSliceOptions(rng)
          const incPage = sliceSessionPage(inc, sliceOptions)
          const fullPage = sliceSessionPage(full, sliceOptions)
          expect({ run, seg, sliceOptions, value: incPage }).toStrictEqual({ run, seg, sliceOptions, value: fullPage })
          totalPages += 1
        }
      }
    }
    // Then every paged projection matched the corresponding full-parse page exactly
    expect(totalPages).toBeGreaterThanOrEqual(runCount * 4 * 3)
  })

  it('operator parsing unterminated tail lines across tiny appends matches EOF full parsing', () => {
    // Given seeded logs cut into 8 to 120 character increments plus explicit EOF partial-JSON cases
    const runCount = 20
    // When the projector sees each growing prefix including partial unterminated lines
    let totalChecks = 0
    for (let run = 0; run < runCount; run += 1) {
      const rng = createPrng(0x9e0f0000 + run)
      const options = randomOptions(rng)
      const text = buildLogText(rng, genLines(rng))
      const projector = createSessionJsonlProjector(options)
      let pos = 0
      while (pos < text.length) {
        pos = Math.min(text.length, pos + rng.int(8, 120))
        const prefix = text.slice(0, pos)
        const inc = projector.parse(prefix)
        expect(inc).toStrictEqual(parseSessionJsonl(prefix, options))
        totalChecks += 1
      }
    }
    const eofLines = [
      JSON.stringify({ type: 'session', id: 'eof-s', cwd: '/tmp' }),
      JSON.stringify({ type: 'turn/start', seq: 1, time: 100, data: { turn: 1 } }),
    ].join('\n') + '\n'
    const eofFragments = [
      '{"type":"turn/end","seq":2,"time":200,"data":{"turn":1,"reason":"st',
      '{"type":"turn/end","seq":2,"time":200,"data":{"turn":1,"reason":"stop"}}',
      '{"type":"turn/end","seq":2,"time":200,"data":{"turn":1,"reason":"stop"},"extra":1}',
      '{"type":"turn/end"}BROKEN',
      '\r\n{"type":"user/message","seq":3,"data":{"content":"\u{1F600}',
      '\r\n{"type":"user/message","seq":3,"data":{"content":"astral \u{1F600} tail"}}',
    ]
    const eofProjector = createSessionJsonlProjector()
    for (let i = 1; i <= eofFragments.length; i += 1) {
      const prefix = eofLines + eofFragments.slice(0, i).join('')
      expect(eofProjector.parse(prefix)).toStrictEqual(parseSessionJsonl(prefix))
      totalChecks += 1
    }
    // Then all tiny-step and EOF projections matched fresh full parses
    expect(totalChecks).toBeGreaterThan(1000)
  }, 25000)

  it('operator appending late updates never mutates deeply frozen earlier snapshots', () => {
    // Given a frozen snapshot containing running turn, tool calls, nested subCalls, retries, commands and todos
    const j = (v: unknown): string => JSON.stringify(v)
    const baseLines = [
      j({ type: 'session', id: 'freeze-s', cwd: '/a' }),
      j({ type: 'turn/start', seq: 1, time: 100, data: { turn: 1 } }),
      j({ type: 'assistant/message', seq: 2, time: 200, data: { turn: 1, step: 1, message: { content: [{ type: 'tool-call', id: 'call-A', name: 'bash' }] } } }),
      j({ type: 'tool/ptc-dispatch-start', seq: 3, time: 300, data: { rootCallId: 'call-A', subCallId: 'sub-1', name: 'subbash', arguments: 'in' } }),
      j({ type: 'llm/retry', seq: 4, time: 400, data: { retryId: 'r-untagged', retry: 1, failure: { message: 'u' } } }),
      j({ type: 'llm/retry', seq: 5, time: 500, data: { retryId: 'r-tagged', retry: 1, turn: 1, failure: { message: 't' } } }),
      j({ type: 'command/run', seq: 6, time: 600, data: { commandId: 'cmd-1', name: 'echo', turn: 1 } }),
      j({ type: 'todo/write', seq: 7, time: 700, data: { todos: [{ content: 'todo-a', status: 'pending' }] } }),
      j({ type: 'assistant/message', seq: 8, time: 800, data: { turn: 1, step: 2, message: { content: 'assistant without tools' } } }),
    ].join('\n') + '\n'
    const tailRetry = j({ type: 'llm/retry', seq: 9, time: 810, data: { retryId: 'r-tail', retry: 1, failure: { message: 'tail' } } })
    const text1 = baseLines + tailRetry.slice(0, Math.floor(tailRetry.length * 0.7))
    const projector = createSessionJsonlProjector()
    const snap1 = projector.parse(text1)
    const snap1Copy = structuredClone(snap1)
    deepFreeze(snap1)

    const moreLines = [
      j({ type: 'tool/call', seq: 10, time: 900, data: { callId: 'call-B', name: 'ls', arguments: { p: 1 }, turn: 1 } }),
      j({ type: 'tool/call', seq: 11, time: 950, data: { callId: 'call-A', name: 'bash', step: 3, arguments: { updated: true } } }),
      j({ type: 'tool/ptc-dispatch', seq: 12, time: 1000, data: { rootCallId: 'call-A', subCallId: 'sub-1', content: 'sub done', isError: true } }),
      j({ type: 'tool/ptc-dispatch-start', seq: 13, time: 1050, data: { rootCallId: 'call-A', parentCallId: 'sub-1', subCallId: 'sub-2', name: 'nested' } }),
      j({ type: 'tool/result', seq: 14, time: 1100, data: { message: { toolCallId: 'call-A', content: [{ type: 'image', path: '/tmp/a.png' }] } } }),
      j({ type: 'llm/retry-started', seq: 15, time: 1150, data: { retryId: 'r-untagged' } }),
      j({ type: 'command/done', seq: 16, time: 1200, data: { commandId: 'cmd-1', text: 'done', kind: 'success' } }),
      j({ type: 'turn/end', seq: 17, time: 1300, data: { turn: 1, reason: { kind: 'done', error: { message: 'note', code: 'N1' } } } }),
      j({ type: 'todo/write', seq: 18, time: 1400, data: { todos: [{ content: 'todo-b', status: 'completed' }] } }),
      j({ type: 'turn/start', seq: 19, time: 1500, data: { turn: 2 } }),
    ].join('\n')

    // When later lines mutate toolCalls subCalls retries commands turns and merge into prior assistant
    let acc = text1
    let pos = 0
    let steps = 0
    while (pos < moreLines.length) {
      pos = Math.min(moreLines.length, pos + (pos % 3 === 0 ? 17 : 53))
      acc = text1 + moreLines.slice(0, pos)
      const inc = projector.parse(acc)
      expect(inc).toStrictEqual(parseSessionJsonl(acc))
      expect(snap1).toStrictEqual(snap1Copy)
      steps += 1
    }
    const finalInc = projector.parse(text1 + moreLines + '\n')
    // Then every intermediate result matched full parsing and the frozen snapshot stayed intact
    expect(finalInc).toStrictEqual(parseSessionJsonl(text1 + moreLines + '\n'))
    expect(snap1).toStrictEqual(snap1Copy)
    expect(Object.isFrozen(snap1.items)).toBe(true)
    expect(steps).toBeGreaterThan(5)
  })
})
