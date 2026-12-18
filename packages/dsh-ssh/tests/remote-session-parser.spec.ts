import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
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
  buildRemoteTurnCommand,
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
    expect(assistant.usage).toEqual({ inputTokens: 120, outputTokens: 45 })
    expect(assistant.toolCalls).toHaveLength(1)
    expect(assistant.toolCalls![0]!.name).toBe('bash')
    expect(assistant.toolCalls![0]!.outputTruncated).toBe(true)
    expect(assistant.toolCalls![0]!.output!.length).toBe(64)
    expect(assistant.toolCalls![0]!.outputTotalBytes).toBeGreaterThan(300)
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
      '$HOME/.local/share/fnm/aliases/default/bin',
      '$HOME/.local/share/pnpm',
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

    // Then safe inputs are wrapped in POSIX sh -c with positional quoting and unsafe inputs throw before reaching SSH
    expect(safeCmd.startsWith("sh -c '")).toBe(true)
    expect(safeCmd).toContain("'/srv/my'\\''project'")
    expect(safeCmd).toContain("'--session-id' 'session-123_abc'")
    expect(safeCmd).toContain("'--permission-mode' 'workspace-write'")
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

  it('operator configuring tilde paths for remote dshHome, dshBin, and cwd gets safe HOME expansion under POSIX sh', () => {
    // Given a fake HOME directory containing a project folder and a custom dsh wrapper binary
    const fakeHome = mkdtempSync(join(tmpdir(), 'dsh-tilde-test-'))
    try {
      const projDir = join(fakeHome, 'my project')
      const binDir = join(fakeHome, 'bin')
      mkdirSync(projDir, { recursive: true })
      mkdirSync(binDir, { recursive: true })
      const fakeDsh = join(binDir, 'dsh')
      writeFileSync(
        fakeDsh,
        '#!/bin/sh\nprintf "PWD=%s|DSH_HOME=%s|ARGS=%s" "$(pwd)" "$DSH_HOME" "$*"\n',
        'utf8',
      )
      chmodSync(fakeDsh, 0o755)

      // When executing buildRemoteTurnCommand with tilde paths via /bin/sh
      const cmd = buildRemoteTurnCommand({
        cwd: '~/my project',
        dshHome: '~/.dsh-custom',
        dshBin: '~/bin/dsh',
        sessionId: 'sess-tilde-1',
      })
      const output = execFileSync('/bin/sh', ['-c', cmd], {
        env: { ...process.env, HOME: fakeHome },
        input: 'hello\n',
        encoding: 'utf8',
      })

      // Then cwd, DSH_HOME, and dshBin all expand $HOME safely without breaking spaces
      expect(output).toBe(
        `PWD=${projDir}|DSH_HOME=${join(fakeHome, '.dsh-custom')}|ARGS=headless --json --session-id sess-tilde-1 -`,
      )
    } finally {
      rmSync(fakeHome, { recursive: true, force: true })
    }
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

  it('operator overriding model, provider, and reasoning effort on a remote turn passes an ephemeral --patch YAML and cleans it up', () => {
    // Given a fake HOME with a project directory and a mock dsh binary that prints --patch contents and stdin
    const fakeHome = mkdtempSync(join(tmpdir(), 'dsh-patch-test-'))
    try {
      const projDir = join(fakeHome, 'repo')
      const binDir = join(fakeHome, 'bin')
      mkdirSync(projDir, { recursive: true })
      mkdirSync(binDir, { recursive: true })
      const fakeDsh = join(binDir, 'dsh')
      writeFileSync(
        fakeDsh,
        [
          '#!/bin/sh',
          'PATCH=""',
          'ARGS="$*"',
          'while [ $# -gt 0 ]; do',
          '  if [ "$1" = "--patch" ]; then shift; PATCH="$1"; fi',
          '  shift',
          'done',
          'PROMPT="$(cat)"',
          'printf "ARGS=%s\nPATCH_PATH=%s\nPROMPT=%s\n---PATCH---\n" "$ARGS" "$PATCH" "$PROMPT"',
          'cat "$PATCH"',
        ].join('\n') + '\n',
        'utf8',
      )
      chmodSync(fakeDsh, 0o755)

      // When running buildRemoteTurnCommand with model, provider, reasoningEffort, and permissionMode under /bin/sh
      const cmd = buildRemoteTurnCommand({
        cwd: projDir,
        dshHome: join(fakeHome, '.dsh'),
        dshBin: fakeDsh,
        sessionId: 'sess-patch-1',
        permissionMode: 'danger-full-access',
        provider: 'anthropic',
        model: 'gemini-4-neon',
        reasoningEffort: 'xhigh',
      })
      const output = execFileSync('/bin/sh', ['-c', cmd], {
        env: { ...process.env, HOME: fakeHome },
        input: 'ship native composer\n',
        encoding: 'utf8',
      })
      const patchPathMatch = output.match(/^PATCH_PATH=(.+)$/m)
      const patchPath = patchPathMatch?.[1] ?? ''

      // Then dsh receives --permission-mode, --patch YAML, and original stdin, and the temp patch is removed on exit
      expect(output).toContain('--permission-mode danger-full-access')
      expect(output).toContain('PROMPT=ship native composer')
      expect(output).toContain('id: agent-default-model')
      expect(output).toContain('provider: "anthropic"')
      expect(output).toContain('model: "gemini-4-neon"')
      expect(output).toContain('reasoningEffort: "xhigh"')
      expect(patchPath).not.toBe('')
      expect(existsSync(patchPath)).toBe(false)

      // And unsafe shell metacharacters in provider/model/effort are rejected before command construction
      expect(() => buildRemoteTurnCommand({
        cwd: projDir,
        model: 'bad;rm -rf /',
      })).toThrow(/invalid model/i)
      expect(() => buildRemoteTurnCommand({
        cwd: projDir,
        reasoningEffort: 'high;rm -rf /',
      })).toThrow(/invalid reasoningEffort/i)
    } finally {
      rmSync(fakeHome, { recursive: true, force: true })
    }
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
            { type: 'image_url', image_url: { url: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aK1sAAAAASUVORK5CYII=' } },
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
})
