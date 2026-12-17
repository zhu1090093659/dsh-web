import { gzipSync, zstdCompressSync } from 'node:zlib'
import { describe, expect, it } from 'vitest'
import {
  decompressSessionBytes,
  parseHeadlessEventLine,
  parseSessionJsonl,
  sliceSessionPage,
} from '../src/remote-projects/session-parser.ts'
import {
  buildRemoteTurnCommand,
  decodeFramedEnvelope,
  ENVELOPE_PREFIX,
  validatePermissionMode,
  validateRemotePath,
  validateSessionId,
} from '../src/remote-projects/remote-scripts.ts'

function sampleV4Log(): string {
  const lines = [
    JSON.stringify({ type: 'session', version: 4, id: 'session-abc', createdAt: 1700000000000, cwd: '/srv/app' }),
    JSON.stringify({ type: 'model/selection', seq: 0, time: 1700000001000, data: { provider: 'deepseek', model: 'deepseek-reasoner' } }),
    JSON.stringify({ type: 'session/title', seq: 1, time: 1700000002000, data: { title: 'Fix API latency' } }),
    JSON.stringify({ type: 'turn/start', seq: 2, time: 1700000003000, data: { turn: 1 } }),
    JSON.stringify({ type: 'user/message', seq: 3, time: 1700000003100, data: { content: [{ type: 'text', text: 'Check server load' }] } }),
    JSON.stringify({ type: 'job/registered', seq: 4, time: 1700000003200, data: { jobId: 'j1' } }),
    JSON.stringify({
      type: 'assistant/message',
      seq: 5,
      time: 1700000004000,
      data: {
        turn: 1,
        step: 1,
        usage: { inputTokens: 120, outputTokens: 45 },
        message: {
          role: 'assistant',
          content: [
            { type: 'reasoning', text: 'Inspect uptime first.' },
            { type: 'tool-call', id: 'call-1', name: 'bash', arguments: '{"cmd":"uptime"}' },
            { type: 'text', text: 'Running uptime check.' },
          ],
        },
      },
    }),
    JSON.stringify({
      type: 'tool/result',
      seq: 6,
      time: 1700000004500,
      data: {
        turn: 1,
        step: 1,
        message: {
          role: 'tool',
          toolCallId: 'call-1',
          content: [{ type: 'text', text: 'load average: ' + 'x'.repeat(300) }],
          isError: false,
        },
      },
    }),
    JSON.stringify({ type: 'turn/end', seq: 7, time: 1700000005000, data: { turn: 1, reason: 'completed' } }),
    JSON.stringify({ type: 'compaction/summary', seq: 8, time: 1700000006000, data: { summary: [{ type: 'text', text: 'Compacted earlier turns.' }] } }),
    JSON.stringify({ type: 'turn/start', seq: 9, time: 1700000007000, data: { turn: 2 } }),
    JSON.stringify({ type: 'user/message', seq: 10, time: 1700000007100, data: { content: 'Now check memory' } }),
  ]
  return lines.join('\n')
}

describe('remote session parser and wire framing', () => {
  it('operator opening a zstd v4 session sees projected turns, matched tool output, truncation metadata, and live running state', () => {
    // Given a zstd-compressed DSH v4 session log with reasoning, tool calls, large tool output, compaction, and an open turn
    const compressed = zstdCompressSync(Buffer.from(sampleV4Log(), 'utf8'))

    // When the host decompresses and parses the log with a 64-char tool preview bound
    const text = decompressSessionBytes(compressed)
    const parsed = parseSessionJsonl(text, { maxToolChars: 64 })

    // Then visible items are projected in order, noisy job events are dropped, tool outputs match and truncate cleanly, and open turn is flagged running
    expect(parsed.sessionId).toBe('session-abc')
    expect(parsed.cwd).toBe('/srv/app')
    expect(parsed.title).toBe('Fix API latency')
    expect(parsed.model).toBe('deepseek-reasoner')
    expect(parsed.provider).toBe('deepseek')
    expect(parsed.running).toBe(true)
    expect(parsed.items.map(i => i.kind)).toEqual(['user', 'assistant', 'compaction', 'user'])

    const assistant = parsed.items[1]!
    expect(assistant.reasoning).toBe('Inspect uptime first.')
    expect(assistant.text).toBe('Running uptime check.')
    expect(assistant.usage).toEqual({ inputTokens: 120, outputTokens: 45 })
    expect(assistant.toolCalls).toHaveLength(1)
    expect(assistant.toolCalls![0]!.name).toBe('bash')
    expect(assistant.toolCalls![0]!.outputTruncated).toBe(true)
    expect(assistant.toolCalls![0]!.output!.length).toBe(64)
    expect(assistant.toolCalls![0]!.outputTotalBytes).toBeGreaterThan(300)
  })

  it('operator paging through a long session receives bounded tail windows, earlier pages via beforeSeq, and incremental deltas via afterSeq', () => {
    // Given a parsed session containing four projected items at seqs 3, 5, 8, and 10
    const parsed = parseSessionJsonl(sampleV4Log())
    const transport = { mode: 'local-projected' as const, compressed: true, wireBytes: 512, durationMs: 12 }

    // When slicing the latest 2 items, then requesting earlier items before earliestSeq, and requesting deltas after seq 5
    const tail = sliceSessionPage(parsed, { alias: 'devbox', sessionId: 'session-abc', limit: 2, transport })
    const earlier = sliceSessionPage(parsed, { alias: 'devbox', sessionId: 'session-abc', limit: 2, beforeSeq: tail.earliestSeq!, transport })
    const delta = sliceSessionPage(parsed, { alias: 'devbox', sessionId: 'session-abc', limit: 10, afterSeq: 5, transport })

    // Then each slice returns exact non-overlapping seq windows and accurate pagination flags
    expect(tail.items.map(i => i.seq)).toEqual([8, 10])
    expect(tail.hasMoreBefore).toBe(true)
    expect(tail.earliestSeq).toBe(8)
    expect(tail.latestSeq).toBe(10)

    expect(earlier.items.map(i => i.seq)).toEqual([3, 5])
    expect(earlier.hasMoreBefore).toBe(false)

    expect(delta.items.map(i => i.seq)).toEqual([8, 10])
  })

  it('operator streaming a remote headless turn receives decoded session, delta, tool, and final events', () => {
    // Given NDJSON lines emitted by dsh headless --json
    const lines = [
      JSON.stringify({ type: 'session', sessionId: 'session-new-1' }),
      JSON.stringify({ type: 'reasoning_delta', text: 'Planning fix' }),
      JSON.stringify({ type: 'text_delta', text: 'Done!' }),
      JSON.stringify({ type: 'tool_start', callId: 'c1', name: 'read_file', arguments: '{"path":"a.ts"}' }),
      JSON.stringify({ type: 'tool_end', callId: 'c1', name: 'read_file', output: 'ok', isError: false }),
      JSON.stringify({ type: 'final', sessionId: 'session-new-1', text: 'Done!', reason: { kind: 'completed' } }),
    ]

    // When decoding each line
    const decoded = lines.map(parseHeadlessEventLine)

    // Then each event maps to the typed live-stream contract
    expect(decoded[0]?.event).toEqual({ kind: 'session', sessionId: 'session-new-1' })
    expect(decoded[1]?.event).toEqual({ kind: 'delta', text: '', reasoning: 'Planning fix' })
    expect(decoded[2]?.event).toEqual({ kind: 'delta', text: 'Done!' })
    expect(decoded[3]?.event).toEqual({ kind: 'tool_start', callId: 'c1', name: 'read_file', arguments: '{"path":"a.ts"}' })
    expect(decoded[4]?.event).toEqual({ kind: 'tool_end', callId: 'c1', name: 'read_file', output: 'ok' })
    expect(decoded[5]?.final).toEqual({ ok: true, text: 'Done!' })
  })

  it('operator decoding a remote probe ignores MOTD banners and unpacks both raw and gzipped envelopes', () => {
    // Given stdout buffers containing noisy shell banners before raw and gzip-compressed envelopes
    const payload = { ok: true, projects: [{ id: 'w1', title: 'demo' }] }
    const rawOut = Buffer.from(`Welcome to Ubuntu!\n${ENVELOPE_PREFIX}raw:${JSON.stringify(payload)}\n`, 'utf8')
    const gzB64 = gzipSync(Buffer.from(JSON.stringify(payload), 'utf8')).toString('base64')
    const gzOut = Buffer.from(`MOTD line 1\n${ENVELOPE_PREFIX}gz:${gzB64}\n`, 'utf8')

    // When decoding both framed outputs
    const decodedRaw = decodeFramedEnvelope<typeof payload>(rawOut)
    const decodedGz = decodeFramedEnvelope<typeof payload>(gzOut)

    // Then both produce identical payloads with accurate compression flags
    expect(decodedRaw.payload).toEqual(payload)
    expect(decodedRaw.compressed).toBe(false)
    expect(decodedGz.payload).toEqual(payload)
    expect(decodedGz.compressed).toBe(true)
  })

  it('operator invoking remote turn builder gets quoted shell arguments and rejects unsafe identifiers', () => {
    // Given safe and malicious session ids, paths, and permission modes
    const safeCmd = buildRemoteTurnCommand({
      cwd: "/srv/my'project",
      sessionId: 'session-123_abc',
      permissionMode: 'workspace-write',
    })

    // When validating unsafe inputs
    const badId = () => validateSessionId('../etc/passwd')
    const badPath = () => validateRemotePath('/srv/ok\nrm -rf /')
    const badMode = () => validatePermissionMode('root-shell')

    // Then safe inputs are POSIX-quoted and unsafe inputs throw before reaching SSH
    expect(safeCmd).toContain("cd '/srv/my'\\''project'")
    expect(safeCmd).toContain("--session-id 'session-123_abc'")
    expect(safeCmd).toContain("--permission-mode 'workspace-write'")
    expect(badId).toThrow()
    expect(badPath).toThrow()
    expect(badMode).toThrow()
  })
})
