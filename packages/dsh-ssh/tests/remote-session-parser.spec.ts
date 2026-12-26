import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gzipSync, zstdCompressSync } from 'node:zlib'
import { describe, expect, it } from 'vitest'
import {
  decompressSessionBytes,
  parseHeadlessEventLine,
  parseSessionJsonl,
  sliceSessionPage,
} from '../src/remote-projects/session-parser.ts'
import {
  buildProjectSkillsStdin,
  buildSessionReadStdin,
  buildRemoteTurnCommand,
  buildRemoteTurnStdin,
  decodeFramedEnvelope,
  ENVELOPE_PREFIX,
  REMOTE_PATH_SETUP,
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
    expect(assistant.usage).toEqual({ inputTokens: 120, outputTokens: 45, totalTokens: 165, uncachedInputTokens: 120 })
    expect(assistant.toolCalls).toHaveLength(1)
    expect(assistant.toolCalls![0]!.name).toBe('bash')
    expect(assistant.toolCalls![0]!.outputTruncated).toBe(true)
    expect(assistant.toolCalls![0]!.output!.length).toBe(64)
    expect(assistant.toolCalls![0]!.outputTotalBytes).toBeGreaterThan(300)
  })

  it('operator reading a session log sees the remote agent preset recorded by headless normalization', () => {
    // Given a headless session log that records the preset, a plugin marker, and the normalized null projection
    const text = [
      JSON.stringify({ type: 'session', version: 4, id: 'session-preset', cwd: '/srv/app' }),
      JSON.stringify({ type: 'turn/start', seq: 0, time: 1700000001000, data: { turn: 1 } }),
      JSON.stringify({ type: 'agent-preset/selected', seq: 1, time: 1700000002000, data: { agentPreset: 'standard' } }),
      JSON.stringify({ type: 'agent-preset/selected', seq: 2, time: 1700000003000, data: { agentPreset: null, dshSshPreset: 'standard' } }),
    ].join('\n')

    // When parsing and slicing the session page
    const parsed = parseSessionJsonl(text)
    const page = sliceSessionPage(parsed, {
      alias: 'devbox',
      sessionId: 'session-preset',
      limit: 10,
      transport: { mode: 'cache', compressed: false, wireBytes: 0, durationMs: 0 },
    })

    // Then the remote session carries the preset for later turns
    expect(parsed.agentPreset).toBe('standard')
    expect(page.agentPreset).toBe('standard')
  })

  it('operator with system node still discovers dsh installed under nvm, fnm, pnpm, bun, yarn, or asdf paths', () => {
    // Given a non-interactive SSH shell whose PATH setup runs before every remote probe
    // When the shell already has a system node, version-managed Node bins must still be scanned
    // Then common user-level package locations participate in dsh discovery without the old node-presence guard
    expect(REMOTE_PATH_SETUP).not.toContain('command -v node')
    expect(REMOTE_PATH_SETUP).not.toMatch(/if\s+!\s+command\s+-v\s+node/)
    for (const dir of [
      '"$HOME/.nvm/versions/node"/*/bin',
      '"$HOME/.local/share/fnm/node-versions"/*/installation/bin',
      '"$HOME/Library/Application Support/fnm/node-versions"/*/installation/bin',
      '$HOME/.local/share/fnm/aliases/default/bin',
      '$HOME/Library/Application Support/fnm/aliases/default/bin',
      '$HOME/Library/pnpm/bin',
      '$HOME/Library/pnpm',
      '$HOME/.local/share/pnpm',
      '$HOME/.local/share/pnpm/bin',
      '$HOME/.bun/bin',
      '$HOME/.yarn/bin',
      '$HOME/.asdf/shims',
    ]) {
      expect(REMOTE_PATH_SETUP).toContain(dir)
    }
    const versionScanStart = REMOTE_PATH_SETUP.indexOf('for _d in "$HOME/.nvm/versions/node"')
    expect(versionScanStart).toBeGreaterThan(-1)
    expect(REMOTE_PATH_SETUP.slice(versionScanStart)).toContain('[ -x "$_d/dsh" ]')
    expect(REMOTE_PATH_SETUP.trimEnd().endsWith('export PATH')).toBe(true)
  })

  it('operator reading a session log sees injected system reminders as context rows and compaction checkpoints as compaction', () => {
    // Given a log with instruction/runtime context injections, a compaction checkpoint, and one real user prompt
    const log = [
      JSON.stringify({ type: 'session', version: 4, id: 'session-ctx', cwd: '/srv/app' }),
      JSON.stringify({ type: 'compaction/summary', seq: 1, time: 1700000001000, data: { summary: 'Earlier work was compacted.' } }),
      JSON.stringify({
        type: 'user/message',
        seq: 2,
        time: 1700000002000,
        data: {
          source: { kind: 'compact-checkpoint' },
          content: [{ type: 'text', text: 'This is an automatically generated checkpoint.' }],
        },
      }),
      JSON.stringify({
        type: 'user/message',
        seq: 3,
        time: 1700000003000,
        data: {
          source: {
            kind: 'agent-instructions',
            form: 'instructions',
            changes: [
              { action: 'set', path: '.agents/notes/AGENTS.md' },
              { action: 'set', path: '.agents/notes/implemented/AGENTS.md' },
            ],
          },
          content: [{ type: 'text', text: '<system-reminder>\nAdditional instructions\n</system-reminder>' }],
        },
      }),
      JSON.stringify({
        type: 'user/message',
        seq: 4,
        time: 1700000004000,
        data: {
          source: { kind: 'runtime-context', form: 'snapshot' },
          content: [{ type: 'text', text: '<system-reminder>\nCurrent session info\n</system-reminder>' }],
        },
      }),
      JSON.stringify({
        type: 'user/message',
        seq: 5,
        time: 1700000005000,
        data: {
          source: { kind: 'user' },
          content: [{ type: 'text', text: 'actual prompt' }],
        },
      }),
    ].join('\n')

    // When the host parses the session log
    const parsed = parseSessionJsonl(log)

    // Then the checkpoint is represented once as compaction, injected reminders become context items, and only the human prompt stays user
    expect(parsed.items.map(item => item.kind)).toEqual(['compaction', 'context', 'context', 'user'])
    expect(parsed.items[1]?.context).toMatchObject({
      kind: 'agent-instructions',
      form: 'instructions',
      changes: [
        { action: 'set', path: '.agents/notes/AGENTS.md' },
        { action: 'set', path: '.agents/notes/implemented/AGENTS.md' },
      ],
    })
    expect(parsed.items[2]?.context).toMatchObject({ kind: 'runtime-context', form: 'snapshot' })
    expect(parsed.items[3]?.text).toBe('actual prompt')
  })

  it('operator reading a session log sees subagent, team, and job notices as trigger rows instead of context injections', () => {
    // Given a log with an agent relay, a team message, a settled subagent notice, a job notice, and runtime context
    const log = [
      JSON.stringify({ type: 'session', version: 4, id: 'session-trigger', cwd: '/srv/app' }),
      JSON.stringify({ type: 'turn/start', seq: 1, time: 1700000001000, data: { turn: 1 } }),
      JSON.stringify({
        type: 'user/message',
        seq: 2,
        time: 1700000002000,
        data: {
          source: { kind: 'agent-message', form: 'relay', senderSessionId: 'session-child-a' },
          content: [{ type: 'text', text: 'Agent lead sent a message: inspect progress' }],
        },
      }),
      JSON.stringify({
        type: 'user/message',
        seq: 3,
        time: 1700000003000,
        data: {
          source: { kind: 'team-message', teamId: 'team-1', messageId: 'msg-1', senderId: 'session-child-b', senderName: 'reviewer' },
          content: [{ type: 'text', text: 'Agent reviewer sent a message: LGTM' }],
        },
      }),
      JSON.stringify({
        type: 'user/message',
        seq: 4,
        time: 1700000004000,
        data: {
          source: {
            kind: 'subagent-settled',
            form: 'notice',
            summary: 'Background subagent child-a failed before it finished.',
            stopReason: 'error',
            senderSessionId: 'session-child-a',
          },
          content: [{ type: 'text', text: 'Background subagent child-a failed before it finished.\nSubagent failure' }],
        },
      }),
      JSON.stringify({
        type: 'user/message',
        seq: 5,
        time: 1700000005000,
        data: {
          source: { kind: 'tool-jobs', form: 'notice', summary: 'background job j1 finished' },
          content: [{ type: 'text', text: 'background job j1 finished [status: completed]' }],
        },
      }),
      JSON.stringify({
        type: 'user/message',
        seq: 6,
        time: 1700000006000,
        data: {
          source: { kind: 'runtime-context', form: 'snapshot' },
          content: [{ type: 'text', text: '<system-reminder>runtime</system-reminder>' }],
        },
      }),
      JSON.stringify({ type: 'turn/end', seq: 7, time: 1700000007000, data: { turn: 1, reason: 'completed' } }),
    ].join('\n')

    // When the host parses the session log
    const parsed = parseSessionJsonl(log)

    // Then subagent and team notices are trigger items with source attribution while runtime context stays context
    expect(parsed.items.map(item => item.kind)).toEqual(['trigger', 'trigger', 'trigger', 'trigger', 'context'])
    expect(parsed.items[0]?.sourceKind).toBe('agent-message')
    expect(parsed.items[0]?.context).toMatchObject({ kind: 'agent-message', form: 'relay', senderSessionId: 'session-child-a' })
    expect(parsed.items[1]?.sourceKind).toBe('team-message')
    expect(parsed.items[1]?.context).toMatchObject({ kind: 'team-message', senderSessionId: 'session-child-b', senderName: 'reviewer' })
    expect(parsed.items[2]?.sourceKind).toBe('subagent-settled')
    expect(parsed.items[2]?.context).toMatchObject({
      kind: 'subagent-settled',
      form: 'notice',
      summary: 'Background subagent child-a failed before it finished.',
      stopReason: 'error',
      senderSessionId: 'session-child-a',
    })
    expect(parsed.items[3]?.sourceKind).toBe('tool-jobs')
    expect(parsed.items[3]?.context).toMatchObject({ kind: 'tool-jobs', form: 'notice', summary: 'background job j1 finished' })
    expect(parsed.items[4]?.context).toMatchObject({ kind: 'runtime-context', form: 'snapshot' })
  })

  it('operator opening a remote-hosted session sees projected instructions context without duplicate checkpoints', () => {
    // Given a remote DSH home containing context injections and a compaction checkpoint
    const dshHome = mkdtempSync(join(tmpdir(), 'dsh-remote-context-'))
    try {
      const sessionId = 'session-ctx-remote'
      const sessionDir = join(dshHome, 'sessions', 'project', sessionId)
      mkdirSync(sessionDir, { recursive: true })
      const sessionFile = join(sessionDir, 'session.v4.jsonl.zstd')
      const log = [
        JSON.stringify({ type: 'session', version: 4, id: sessionId, cwd: '/srv/app' }),
        JSON.stringify({ type: 'compaction/summary', seq: 1, time: 1700000001000, data: { summary: 'Compacted.' } }),
        JSON.stringify({
          type: 'user/message',
          seq: 2,
          time: 1700000002000,
          data: { source: { kind: 'compact-checkpoint' }, content: [{ type: 'text', text: 'checkpoint text' }] },
        }),
        JSON.stringify({
          type: 'user/message',
          seq: 3,
          time: 1700000003000,
          data: {
            source: { kind: 'agent-instructions', form: 'instructions', changes: [{ action: 'set', path: 'AGENTS.md' }] },
            content: [{ type: 'text', text: '<system-reminder>rules</system-reminder>' }],
          },
        }),
        JSON.stringify({
          type: 'user/message',
          seq: 4,
          time: 1700000004000,
          data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'hello remote' }] },
        }),
      ].join('\n')
      writeFileSync(sessionFile, zstdCompressSync(Buffer.from(log, 'utf8')))

      // When the remote projection script reads the session
      const stdin = buildSessionReadStdin({
        dshHome,
        sessionId,
        filePath: sessionFile,
        limit: 20,
        maxToolChars: 4096,
        maxTextChars: 64_000,
        maxRawBytes: 1024 * 1024,
      })
      const output = execFileSync(process.execPath, ['-'], { input: stdin, encoding: 'utf8', timeout: 15_000, killSignal: 'SIGKILL' })
      const decoded = decodeFramedEnvelope<{
        ok: boolean
        items: Array<{ kind: string; context?: { kind?: string; changes?: Array<{ path: string }> } }>
      }>(Buffer.from(output, 'utf8'))

      // Then it classifies the reminder as context and does not emit the checkpoint as another user message
      expect(decoded.payload.ok).toBe(true)
      expect(decoded.payload.items.map(item => item.kind)).toEqual(['compaction', 'context', 'user'])
      expect(decoded.payload.items[1]?.context).toMatchObject({
        kind: 'agent-instructions',
        changes: [{ path: 'AGENTS.md' }],
      })
    } finally {
      rmSync(dshHome, { recursive: true, force: true })
    }
  })

  it('operator reading a remote-hosted session sees the embedded script project subagent notices as trigger rows', () => {
    // Given a remote DSH home whose session log carries an agent relay, a settled subagent notice, and a human prompt
    const dshHome = mkdtempSync(join(tmpdir(), 'dsh-remote-trigger-'))
    try {
      const sessionId = 'session-trigger-remote'
      const sessionDir = join(dshHome, 'sessions', 'project', sessionId)
      mkdirSync(sessionDir, { recursive: true })
      const sessionFile = join(sessionDir, 'session.v4.jsonl.zstd')
      const log = [
        JSON.stringify({ type: 'session', version: 4, id: sessionId, cwd: '/srv/app' }),
        JSON.stringify({
          type: 'user/message',
          seq: 1,
          time: 1700000001000,
          data: {
            source: { kind: 'agent-message', form: 'relay', senderSessionId: 'session-child-a' },
            content: [{ type: 'text', text: 'Agent lead sent a message: inspect progress' }],
          },
        }),
        JSON.stringify({
          type: 'user/message',
          seq: 2,
          time: 1700000002000,
          data: {
            source: {
              kind: 'subagent-settled',
              form: 'notice',
              summary: 'Background subagent child-a failed before it finished.',
              stopReason: 'error',
              senderSessionId: 'session-child-a',
            },
            content: [{ type: 'text', text: 'Background subagent child-a failed before it finished.' }],
          },
        }),
        JSON.stringify({
          type: 'user/message',
          seq: 3,
          time: 1700000003000,
          data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'hello remote' }] },
        }),
      ].join('\n')
      writeFileSync(sessionFile, zstdCompressSync(Buffer.from(log, 'utf8')))

      // When the remote projection script reads the session
      const stdin = buildSessionReadStdin({
        dshHome,
        sessionId,
        filePath: sessionFile,
        limit: 20,
        maxToolChars: 4096,
        maxTextChars: 64_000,
        maxRawBytes: 1024 * 1024,
      })
      const output = execFileSync(process.execPath, ['-'], { input: stdin, encoding: 'utf8', timeout: 15_000, killSignal: 'SIGKILL' })
      const decoded = decodeFramedEnvelope<{
        ok: boolean
        items: Array<{ kind: string; sourceKind?: string; context?: Record<string, unknown> }>
      }>(Buffer.from(output, 'utf8'))

      // Then the remote projection marks subagent messages as trigger rows with their source metadata
      expect(decoded.payload.ok).toBe(true)
      expect(decoded.payload.items.map(item => item.kind)).toEqual(['trigger', 'trigger', 'user'])
      expect(decoded.payload.items[0]?.context).toMatchObject({
        kind: 'agent-message',
        form: 'relay',
        senderSessionId: 'session-child-a',
      })
      expect(decoded.payload.items[1]?.context).toMatchObject({
        kind: 'subagent-settled',
        form: 'notice',
        summary: 'Background subagent child-a failed before it finished.',
        stopReason: 'error',
        senderSessionId: 'session-child-a',
      })
    } finally {
      rmSync(dshHome, { recursive: true, force: true })
    }
  })

  it('operator mirroring a remote session reads raw header and only event lines newer than afterSeq', () => {
    // Given a remote DSH home whose session log has three sequenced events
    const dshHome = mkdtempSync(join(tmpdir(), 'dsh-remote-raw-'))
    try {
      const sessionId = 'session-raw-remote'
      const sessionDir = join(dshHome, 'sessions', 'project', sessionId)
      mkdirSync(sessionDir, { recursive: true })
      const sessionFile = join(sessionDir, 'session.v4.jsonl.zstd')
      const log = [
        JSON.stringify({ type: 'session', version: 4, id: sessionId, createdAt: 1700000000000, cwd: '/srv/app', isSeeded: false, delegationDepth: 0 }),
        JSON.stringify({ type: 'turn/start', seq: 0, time: 1700000001000, data: { turn: 1 } }),
        JSON.stringify({ type: 'user/message', seq: 1, time: 1700000002000, data: { content: [{ type: 'text', text: 'first' }], source: { kind: 'user' } }, surfaceOp: 'append' }),
        JSON.stringify({ type: 'assistant/message', seq: 2, time: 1700000003000, data: { turn: 1, step: 1, message: { role: 'assistant', content: [] } }, surfaceOp: 'append' }),
      ].join('\n')
      writeFileSync(sessionFile, zstdCompressSync(Buffer.from(log, 'utf8')))

      // When the remote read runs in raw mirror mode after seq 0
      const stdin = buildSessionReadStdin({
        dshHome,
        sessionId,
        filePath: sessionFile,
        limit: 1,
        afterSeq: 0,
        maxToolChars: 4096,
        maxTextChars: 64_000,
        maxRawBytes: 1024 * 1024,
        raw: true,
      })
      const output = execFileSync(process.execPath, ['-'], { input: stdin, encoding: 'utf8', timeout: 15_000, killSignal: 'SIGKILL' })
      const decoded = decodeFramedEnvelope<{ ok: boolean; mode?: string; rawBase64?: string }>(Buffer.from(output, 'utf8'))

      // Then the payload carries the physical header and only later raw event lines
      expect(decoded.payload.ok).toBe(true)
      expect(decoded.payload.mode).toBe('raw-mirror')
      const packed = JSON.parse(Buffer.from(decoded.payload.rawBase64 ?? '', 'base64').toString('utf8')) as {
        header: string
        lines: string[]
      }
      expect(JSON.parse(packed.header)).toMatchObject({ id: sessionId, version: 4 })
      expect(packed.lines.map(line => (JSON.parse(line) as { seq: number }).seq)).toEqual([1, 2])
    } finally {
      rmSync(dshHome, { recursive: true, force: true })
    }
  })

  it('operator paging through a long session receives bounded tail windows, earlier pages via beforeSeq, and incremental deltas via afterSeq', () => {
    // Given a parsed session containing four projected items at seqs 3, 5, 8, and 10
    const parsed = parseSessionJsonl(sampleV4Log())
    const transport = { mode: 'local-projected' as const, compressed: true, wireBytes: 512, durationMs: 12 }

    // When slicing the latest 2 items, requesting earlier items, and requesting deltas across tool/result seq 6
    const tail = sliceSessionPage(parsed, { alias: 'devbox', sessionId: 'session-abc', limit: 2, transport })
    const earlier = sliceSessionPage(parsed, { alias: 'devbox', sessionId: 'session-abc', limit: 2, beforeSeq: tail.earliestSeq!, transport })
    const deltaAt5 = sliceSessionPage(parsed, { alias: 'devbox', sessionId: 'session-abc', limit: 10, afterSeq: 5, transport })
    const deltaAt6 = sliceSessionPage(parsed, { alias: 'devbox', sessionId: 'session-abc', limit: 10, afterSeq: 6, transport })

    // Then each slice returns exact seq windows and includes item seq 5 when its tool/result updatedSeq is 6
    expect(tail.items.map(i => i.seq)).toEqual([8, 10])
    expect(tail.hasMoreBefore).toBe(true)
    expect(tail.earliestSeq).toBe(8)
    expect(tail.latestSeq).toBe(10)

    expect(earlier.items.map(i => i.seq)).toEqual([3, 5])
    expect(earlier.hasMoreBefore).toBe(false)

    expect(deltaAt5.items.map(i => i.seq)).toEqual([5, 8, 10])
    expect(deltaAt5.items[0]?.updatedSeq).toBe(6)
    expect(deltaAt6.items.map(i => i.seq)).toEqual([8, 10])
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
    expect(parseHeadlessEventLine(JSON.stringify({ type: 'prompt_accepted', sessionId: 'session-new-1' }))).toEqual({ sessionId: 'session-new-1', accepted: true })
    expect(parseHeadlessEventLine(JSON.stringify({ type: 'heartbeat' }))).toBeUndefined()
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

  it('operator invoking remote turn builder builds a shell-safe launcher and rejects unsafe identifiers', () => {
    // Given safe and malicious session ids, paths, and permission modes
    const safeInput = {
      cwd: "/srv/my'project",
      sessionId: 'session-123_abc',
      permissionMode: 'workspace-write',
      provider: 'anthropic',
      model: 'claude-4',
    }
    const safeCmd = buildRemoteTurnCommand(safeInput)
    const stdin = JSON.parse(buildRemoteTurnStdin(safeInput, 'hello'))

    // When validating unsafe identifiers and serializing safe prompt input
    const badId = () => validateSessionId('../etc/passwd')
    const badPath = () => validateRemotePath('/srv/ok\nrm -rf /')
    const badMode = () => validatePermissionMode('root-shell')

    // Then safe inputs travel inside JSON stdin rather than shell arguments and unsafe inputs throw
    expect(safeCmd.startsWith("sh -c '")).toBe(true)
    expect(safeCmd).not.toContain("my'project")
    expect(stdin.config).toMatchObject({ cwd: "/srv/my'project", sessionId: 'session-123_abc', permissionMode: 'workspace-write' })
    expect(badId).toThrow()
    expect(badPath).toThrow()
    expect(badMode).toThrow()
  })
  it('operator streaming real dsh headless json events receives actual tool names, tool results, error status, and null-reason failures', () => {
    // Given real NDJSON event shapes emitted by @deepseek-ai/dsh-headless json-stream
    const lines = [
      JSON.stringify({ type: 'session', sessionId: 'sess-real-1', cwd: '/srv/app' }),
      JSON.stringify({ type: 'thinking', text: 'Checking disk usage' }),
      JSON.stringify({ type: 'tool_call', callId: 'call_42', tool: 'bash', input: { command: 'df -h' } }),
      JSON.stringify({ type: 'tool_result', callId: 'call_42', status: 'completed', result: 'Filesystem /dev/sda1 42%' }),
      JSON.stringify({ type: 'tool_call', callId: 'call_43', tool: 'read_file', input: { path: '/etc/shadow' } }),
      JSON.stringify({ type: 'tool_result', callId: 'call_43', status: 'error', result: 'EACCES: permission denied' }),
      JSON.stringify({ type: 'final', sessionId: 'sess-real-1', reason: null, text: '' }),
    ]

    // When decoding each real headless JSON line
    const decoded = lines.map(parseHeadlessEventLine)

    // Then tool names, outputs, error statuses, and null-reason incomplete turns decode accurately
    expect(decoded[0]?.event).toEqual({ kind: 'session', sessionId: 'sess-real-1' })
    expect(decoded[1]?.event).toEqual({ kind: 'delta', text: '', reasoning: 'Checking disk usage' })
    expect(decoded[2]?.event).toEqual({
      kind: 'tool_start',
      callId: 'call_42',
      name: 'bash',
      arguments: '{"command":"df -h"}',
    })
    expect(decoded[3]?.event).toEqual({
      kind: 'tool_end',
      callId: 'call_42',
      name: '',
      output: 'Filesystem /dev/sda1 42%',
    })
    expect(decoded[4]?.event).toEqual({
      kind: 'tool_start',
      callId: 'call_43',
      name: 'read_file',
      arguments: '{"path":"/etc/shadow"}',
    })
    expect(decoded[5]?.event).toEqual({
      kind: 'tool_end',
      callId: 'call_43',
      name: '',
      output: 'EACCES: permission denied',
      isError: true,
    })
    expect(decoded[6]?.final).toEqual({
      ok: false,
      text: '',
      error: 'remote turn did not complete',
    })
  })

  it('operator configuring tilde paths for remote dshHome, dshBin, and cwd keeps them inside JSON stdin for launcher expansion', () => {
    // Given tilde paths containing spaces and a safe session identity
    const input = {
      cwd: '~/my project',
      dshHome: '~/.dsh-custom',
      dshBin: '~/bin/dsh',
      sessionId: 'sess-tilde-1',
    }

    // When building the launcher command and its stdin payload
    const cmd = buildRemoteTurnCommand(input)
    const payload = JSON.parse(buildRemoteTurnStdin(input, 'hello')) as { prompt: string; config: Record<string, string> }

    // Then raw tilde paths never touch shell quoting and the launcher receives them verbatim in config
    expect(cmd.startsWith("sh -c '")).toBe(true)
    expect(cmd).not.toContain('my project')
    expect(cmd).not.toContain('.dsh-custom')
    expect(payload.prompt).toBe('hello')
    expect(payload.config).toMatchObject({ cwd: '~/my project', dshHome: '~/.dsh-custom', dshBin: '~/bin/dsh', sessionId: 'sess-tilde-1' })
  })
  it('operator inspecting a remote session with model selection, permission preset, and usage gets reasoningEffort, permissionMode, and folded stats', () => {
    // Given a session JSONL recording model selection, permission preset, turns, steps, and cached token usage
    const raw = [
      JSON.stringify({ type: 'session', version: 4, id: 'sess-stats-1', createdAt: 1797000000000, cwd: '/srv/app' }),
      JSON.stringify({ type: 'permission/preset', seq: 1, time: 1797000001000, data: { mode: 'workspace-write' } }),
      JSON.stringify({ type: 'model/selection', seq: 2, time: 1797000002000, data: { provider: 'anthropic', model: 'gemini-4-neon', reasoningEffort: 'xhigh' } }),
      JSON.stringify({ type: 'turn/start', seq: 3, time: 1797000003000, data: { turn: 1 } }),
      JSON.stringify({ type: 'step/start', seq: 4, time: 1797000004000, data: { turn: 1, step: 1 } }),
      JSON.stringify({ type: 'user/message', seq: 5, time: 1797000005000, data: { content: 'Analyze latency' } }),
      JSON.stringify({
        type: 'assistant/message',
        seq: 6,
        time: 1797000006000,
        data: {
          turn: 1,
          provider: 'anthropic',
          model: 'gemini-4-neon',
          durationMs: 1200,
          usage: {
            uncachedInputTokens: 200,
            outputTokens: 360,
            cacheReadTokens: 9800,
            cacheWriteTokens: 100,
          },
          message: { role: 'assistant', content: 'Latency breakdown ready.' },
        },
      }),
      JSON.stringify({ type: 'turn/end', seq: 7, time: 1797000007000, data: { turn: 1 } }),
    ].join('\n')

    // When parsing the session JSONL
    const parsed = parseSessionJsonl(raw)

    // Then reasoningEffort, permissionMode, and folded RemoteSessionStats match the session history
    expect(parsed.provider).toBe('anthropic')
    expect(parsed.model).toBe('gemini-4-neon')
    expect(parsed.reasoningEffort).toBe('xhigh')
    expect(parsed.permissionMode).toBe('workspace-write')
    expect(parsed.stats).toEqual({
      turns: 1,
      steps: 1,
      uncachedInputTokens: 200,
      outputTokens: 360,
      cacheReadTokens: 9800,
      cacheWriteTokens: 100,
      contextTokens: 10100,
      lastOutputTokens: 360,
      lastDurationMs: 4000,
    })
    const assistantMsg = parsed.items.find(i => i.kind === 'assistant')
    expect(assistantMsg?.usage?.inputTokens).toBe(10100)
    expect(assistantMsg?.usage?.outputTokens).toBe(360)

    // And legacy { inputTokens, cachedInputTokens } subtracts cached reads instead of double-counting
    const legacyParsed = parseSessionJsonl([
      JSON.stringify({ type: 'session', version: 4, id: 'sess-legacy-usage', createdAt: 1797000000000, cwd: '/srv/app' }),
      JSON.stringify({
        type: 'assistant/message',
        seq: 1,
        time: 1797000001000,
        data: {
          turn: 1,
          usage: { inputTokens: 10000, cachedInputTokens: 9500, outputTokens: 300 },
          message: { role: 'assistant', content: 'Cached reply' },
        },
      }),
    ].join('\n'))
    expect(legacyParsed.stats?.uncachedInputTokens).toBe(500)
    expect(legacyParsed.stats?.cacheReadTokens).toBe(9500)
    expect(legacyParsed.stats?.contextTokens).toBe(10000)
    expect(legacyParsed.items[0]?.usage?.inputTokens).toBe(10000)
  })

  it('operator overriding model, provider, and reasoning effort on a remote turn passes them in launcher config and validates tokens', () => {
    // Given a model and preset override alongside shell metacharacters in invalid values
    const input = {
      cwd: '/srv/app',
      sessionId: 'sess-patch-1',
      permissionMode: 'danger-full-access',
      provider: 'anthropic',
      model: 'gemini-4-neon',
      reasoningEffort: 'xhigh',
      agentPreset: 'standard',
    }

    // When building launcher stdin and probing invalid override tokens
    const payload = JSON.parse(buildRemoteTurnStdin(input, 'ship native composer'))
    const presetOnly = JSON.parse(buildRemoteTurnStdin({ cwd: '/srv/app', agentPreset: 'standard' }, 'hi'))

    // Then config carries the overrides and invalid tokens are rejected before SSH execution
    expect(payload.config).toMatchObject({
      permissionMode: 'danger-full-access',
      provider: 'anthropic',
      model: 'gemini-4-neon',
      reasoningEffort: 'xhigh',
      agentPreset: 'standard',
    })
    expect(presetOnly.config.agentPreset).toBe('standard')
    expect(presetOnly.config.provider).toBe('')
    expect(() => buildRemoteTurnCommand({ cwd: '/srv/app', model: 'bad;rm -rf /' })).toThrow(/invalid model/i)
    expect(() => buildRemoteTurnCommand({ cwd: '/srv/app', reasoningEffort: 'high;rm -rf /' })).toThrow(/invalid reasoningEffort/i)
    expect(() => buildRemoteTurnCommand({ cwd: '/srv/app', agentPreset: 'bad;rm -rf /' })).toThrow(/invalid agentPreset/i)
  })
  it('operator opening a session with DSH attachment images, inline data images, and tool-result screenshots gets structured image refs instead of [image]', () => {
    // Given a v4 session containing an image-only user attachment, an inline base64 user image, an unsafe url, and a tool result screenshot
    const raw = [
      JSON.stringify({ type: 'session', version: 4, id: 'sess-img-1', createdAt: 1797000000000, cwd: '/srv/app' }),
      JSON.stringify({
        type: 'user/message',
        seq: 1,
        time: 1797000001000,
        data: {
          content: [
            {
              type: 'image',
              attachment: {
                attachmentId: 'sha256:850a58d24cb1f8e691425ba9e5190bd6f51c1003fc4d41ee064fa3407d78dacf',
                mediaType: 'image/webp',
                width: 1526,
                height: 364,
                bytes: 13042,
                name: 'shot.png',
              },
            },
          ],
        },
      }),
      JSON.stringify({
        type: 'user/message',
        seq: 2,
        time: 1797000002000,
        data: {
          content: [
            { type: 'image_url', image_url: { url: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAEUlEQVR4nGM4YWODFTEMLQkAZZlQAVIPr1MAAAAASUVORK5CYII=' } },
            { type: 'image_url', image_url: { url: 'javascript:alert(1)' } },
            { type: 'text', text: 'check this' },
          ],
        },
      }),
      JSON.stringify({
        type: 'assistant/message',
        seq: 3,
        time: 1797000003000,
        data: {
          turn: 1,
          message: {
            role: 'assistant',
            content: [{ type: 'tool-call', id: 'call_shot', name: 'cua_screenshot', arguments: '{}' }],
          },
        },
      }),
      JSON.stringify({
        type: 'tool/result',
        seq: 4,
        time: 1797000004000,
        data: {
          message: {
            role: 'tool',
            toolCallId: 'call_shot',
            content: [
              { type: 'text', text: 'captured' },
              {
                type: 'image',
                attachment: {
                  attachmentId: 'sha256:850a58d24cb1f8e691425ba9e5190bd6f51c1003fc4d41ee064fa3407d78dacf',
                  mediaType: 'image/png',
                  width: 800,
                  height: 600,
                  name: 'desktop.png',
                },
              },
            ],
          },
        },
      }),
    ].join('\n')

    // When parsing the session log
    const parsed = parseSessionJsonl(raw)

    // Then attachment/inline/tool images are structured without leaking base64 or [image] text for valid images
    expect(parsed.items[0]?.text).toBe('')
    expect(parsed.items[0]?.images).toEqual([
      {
        source: 'attachment',
        attachmentId: 'sha256:850a58d24cb1f8e691425ba9e5190bd6f51c1003fc4d41ee064fa3407d78dacf',
        mediaType: 'image/webp',
        width: 1526,
        height: 364,
        bytes: 13042,
        name: 'shot.png',
      },
    ])
    expect(parsed.items[1]?.images).toEqual([
      { source: 'inline', seq: 2, partIndex: 0, mediaType: 'image/png' },
    ])
    expect(JSON.stringify(parsed.items[1])).not.toContain('iVBORw0KGgoAAAANSUhE')
    expect(parsed.items[1]?.text).toContain('[image]')
    expect(parsed.items[1]?.text).toContain('check this')
    expect(parsed.items[2]?.toolCalls?.[0]?.images?.[0]?.attachmentId).toBe('sha256:850a58d24cb1f8e691425ba9e5190bd6f51c1003fc4d41ee064fa3407d78dacf')
    expect(parsed.items[2]?.updatedSeq).toBe(4)
  })

  it('operator reading a modern remote log sees turn boundaries, todos, retry, command, usage buckets, and nested tool calls', () => {
    // Given a modern remote session log with turn, todo, retry, command, and nested tool events
    const raw = [
      JSON.stringify({ type: 'session', version: 4, id: 'session-modern', createdAt: 1797000000000, cwd: '/srv/app' }),
      JSON.stringify({ type: 'turn/start', seq: 1, time: 1797000001000, data: { turn: 1 } }),
      JSON.stringify({ type: 'step/start', seq: 2, time: 1797000001100, data: { turn: 1, step: 1 } }),
      JSON.stringify({ type: 'todo/write', seq: 3, time: 1797000001200, data: { todos: [
        { content: 'first', status: 'completed' }, { content: 'second', status: 'in_progress' },
      ] } }),
      JSON.stringify({ type: 'user/message', seq: 4, time: 1797000001300, data: { content: [{ type: 'text', text: 'go' }], source: { kind: 'user' } } }),
      JSON.stringify({ type: 'assistant/message', seq: 5, time: 1797000002000, data: {
        turn: 1,
        step: 1,
        message: {
          role: 'assistant',
          content: [
            { type: 'reasoning', text: 'thinking' },
            { type: 'text', text: 'running' },
            { type: 'tool-call', id: 'call_root', name: 'run_code', arguments: '{"code":"go"}' },
          ],
        },
        usage: { inputTokens: 1000, uncachedInputTokens: 100, cacheReadTokens: 800, cacheWriteTokens: 100, outputTokens: 50, reasoningTokens: 10 },
      } }),
      JSON.stringify({ type: 'tool/call', seq: 6, time: 1797000002100, data: { turn: 1, step: 1, callId: 'call_root', name: 'run_code', arguments: '{"code":"go"}' } }),
      JSON.stringify({ type: 'tool/ptc-dispatch-start', seq: 7, time: 1797000002200, data: { rootCallId: 'call_root', parentCallId: 'call_root', subCallId: 'sub-1', name: 'read', arguments: { file_path: 'a.ts' } } }),
      JSON.stringify({ type: 'tool/ptc-dispatch', seq: 8, time: 1797000002300, data: { rootCallId: 'call_root', parentCallId: 'call_root', subCallId: 'sub-1', name: 'read', arguments: { file_path: 'a.ts' }, isError: false, content: [{ type: 'text', text: 'nested ok' }] } }),
      JSON.stringify({ type: 'tool/result', seq: 9, time: 1797000002400, data: { message: { role: 'tool', toolCallId: 'call_root', content: [{ type: 'text', text: 'root ok' }] } } }),
      JSON.stringify({ type: 'llm/retry', seq: 10, time: 1797000002500, data: { retryId: 'retry-1', turn: 1, step: 1, retry: 1, maxRetries: 3, delayMs: 500, provider: 'p', failure: { message: 'rate limited', code: '429' } } }),
      JSON.stringify({ type: 'llm/retry-started', seq: 11, time: 1797000002800, data: { retryId: 'retry-1', turn: 1, step: 1, retry: 1 } }),
      JSON.stringify({ type: 'command/run', seq: 12, time: 1797000002900, data: { commandId: 'cmd-1', name: 'compact', args: ' now', source: { kind: 'user' } } }),
      JSON.stringify({ type: 'command/done', seq: 13, time: 1797000003000, data: { commandId: 'cmd-1', kind: 'success', text: 'compacted' } }),
      JSON.stringify({ type: 'turn/end', seq: 14, time: 1797000004000, data: { turn: 1, reason: { kind: 'error', error: { message: 'boom', code: 'E_FAIL' } } } }),
    ].join('\n')

    // When the parser projects the log
    const parsed = parseSessionJsonl(raw)
    // Then the projected facts carry native turn, todo, retry, command, and usage detail
    expect(parsed.turns).toEqual([{
      turn: 1,
      startedAt: 1797000001000,
      endedAt: 1797000004000,
      reason: 'error',
      error: { message: 'boom', code: 'E_FAIL' },
    }])
    expect(parsed.todos).toEqual([
      { content: 'first', status: 'completed' },
      { content: 'second', status: 'in_progress' },
    ])
    const assistant = parsed.items.find(item => item.kind === 'assistant')!
    expect(assistant.turn).toBe(1)
    expect(assistant.step).toBe(1)
    expect(assistant.usage).toEqual({
      inputTokens: 1000,
      outputTokens: 50,
      reasoningTokens: 10,
      uncachedInputTokens: 100,
      cacheReadTokens: 800,
      cacheWriteTokens: 100,
      totalTokens: 1050,
    })
    const rootCall = assistant.toolCalls?.[0]
    expect(rootCall).toMatchObject({ time: 1797000002100, done: true, output: 'root ok' })
    expect(rootCall?.subCalls?.[0]).toMatchObject({ callId: 'sub-1', name: 'read', done: true, output: 'nested ok' })
    expect(parsed.items.some(item => item.kind === 'retry' && item.retry?.state === 'started' && item.retry.message === 'rate limited')).toBe(true)
    expect(parsed.items.some(item => item.kind === 'command' && item.command?.status === 'success' && item.command.output === 'compacted')).toBe(true)
    expect(parsed.items.some(item => item.kind === 'turn-error' && item.error?.message === 'boom')).toBe(true)
    expect(parsed.stats?.turns).toBe(1)
    expect(parsed.stats?.steps).toBe(1)
    expect(parsed.stats?.llmMs).toBeGreaterThan(0)
    expect(parsed.stats?.toolMs).toBeGreaterThanOrEqual(0)
  })

  it('operator attaching remote prompt images encodes raster blocks alongside text and rejects invalid manifests', () => {
    // Given a small valid PNG and invalid or oversized prompt manifests
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAEUlEQVR4nGM4YWODFTEMLQkAZZlQAVIPr1MAAAAASUVORK5CYII=', 'base64')

    // When encoding an image-only turn and a mixed text-plus-image turn
    const imageOnly = JSON.parse(buildRemoteTurnStdin({ cwd: '/srv/app', provider: 'anthropic', model: 'claude-4' }, '', [{ mediaType: 'image/png', data: png, name: 'shot.png' }]))
    const mixed = JSON.parse(buildRemoteTurnStdin({ cwd: '/srv/app' }, 'describe this', [{ mediaType: 'image/png', data: png }]))

    // Then image blocks carry mediaType and base64 data and invalid inputs are rejected
    expect(imageOnly.images).toEqual([{ type: 'image', mediaType: 'image/png', data: png.toString('base64'), name: 'shot.png' }])
    expect(imageOnly.prompt).toBe('')
    expect(mixed.images[0]).toEqual({ type: 'image', mediaType: 'image/png', data: png.toString('base64') })
    expect(() => buildRemoteTurnStdin({ cwd: '/srv/app' }, '   ', [])).toThrow(/cannot be empty/i)
    expect(() => buildRemoteTurnStdin({ cwd: '/srv/app' }, 'hi', [{ mediaType: 'image/svg+xml' as never, data: png }])).toThrow(/unsupported prompt image media type/i)
    expect(() => buildRemoteTurnStdin({ cwd: '/srv/app' }, 'hi', [{ mediaType: 'image/png', data: Buffer.alloc(0) }])).toThrow(/non-empty Buffer/i)
    expect(() => buildRemoteTurnStdin({ cwd: '/srv/app' }, 'hi', [{ mediaType: 'image/png', data: Buffer.alloc(15 * 1024 * 1024 + 1) }])).toThrow(/exceeds size limit/i)
  })
  it('operator listing remote project skills merges project and user roots with precedence and frontmatter invocation flags', () => {
    // Given project and user skill roots with duplicate names, block/quoted descriptions, and a skipped system directory
    const fakeHome = mkdtempSync(join(tmpdir(), 'dsh-skills-test-'))
    try {
      const projectRoot = join(fakeHome, 'repo')
      mkdirSync(join(projectRoot, '.git'), { recursive: true })
      mkdirSync(join(projectRoot, '.agents', 'skills', 'proj-only'), { recursive: true })
      mkdirSync(join(projectRoot, '.dsh', 'skills', 'alpha'), { recursive: true })
      mkdirSync(join(fakeHome, '.agents', 'skills', 'alpha'), { recursive: true })
      mkdirSync(join(fakeHome, '.dsh', 'skills', '.system', 'hidden'), { recursive: true })
      writeFileSync(join(projectRoot, '.agents', 'skills', 'proj-only', 'SKILL.md'), [
        '---',
        'name: proj-only',
        'description: >-',
        '  Line one',
        '  line two',
        'disable-model-invocation: true',
        '---',
        '# body',
      ].join('\n'), 'utf8')
      writeFileSync(join(projectRoot, '.dsh', 'skills', 'alpha', 'SKILL.md'), [
        '---',
        'name: alpha',
        'description: project alpha',
        '---',
      ].join('\n'), 'utf8')
      writeFileSync(join(fakeHome, '.agents', 'skills', 'alpha', 'SKILL.md'), [
        '---',
        'name: alpha',
        'description: user alpha',
        '---',
      ].join('\n'), 'utf8')
      writeFileSync(join(fakeHome, '.dsh', 'skills', 'user-only.md'), [
        '---',
        'name: user-only',
        'description: "Quoted: skill"',
        'user-invocable: false',
        '---',
      ].join('\n'), 'utf8')
      writeFileSync(join(fakeHome, '.dsh', 'skills', '.system', 'hidden', 'SKILL.md'), [
        '---',
        'name: hidden',
        'description: hidden',
        '---',
      ].join('\n'), 'utf8')

      // When the remote skill probe runs from a subdirectory of the git project
      const stdin = buildProjectSkillsStdin({ cwd: join(projectRoot, 'nested', 'dir'), dshHome: join(fakeHome, '.dsh') })
      const output = execFileSync(process.execPath, ['-'], {
        input: stdin,
        encoding: 'utf8',
        timeout: 15_000,
        killSignal: 'SIGKILL',
        env: { ...process.env, HOME: fakeHome, DSH_AGENTS_HOME: join(fakeHome, '.agents') },
      })
      const decoded = decodeFramedEnvelope<{
        ok: boolean
        skills: Array<{ name: string; description: string; userInvocable: boolean; modelInvocable: boolean }>
      }>(Buffer.from(output, 'utf8'))

      // Then project roots win duplicates, block/quoted descriptions parse, and invocation flags and system skip apply
      expect(decoded.payload.ok).toBe(true)
      expect(decoded.payload.skills).toEqual([
        { name: 'alpha', description: 'project alpha', userInvocable: true, modelInvocable: true },
        { name: 'proj-only', description: 'Line one line two', userInvocable: true, modelInvocable: false },
        { name: 'user-only', description: 'Quoted: skill', userInvocable: false, modelInvocable: true },
      ])
    } finally {
      rmSync(fakeHome, { recursive: true, force: true })
    }
  })
})
