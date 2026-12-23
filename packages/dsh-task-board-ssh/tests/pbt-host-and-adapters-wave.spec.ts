import { spawnSync } from 'node:child_process'
import { describe, expect, it } from 'vitest'
import { createPrng, forAll, type Arbitrary, type Prng } from '../../../shared/testing/pbt.ts'
import { posixShellAvailable, posixShellEnv, posixShellPath, runPosixSh } from '../../../shared/testing/posix-shell.ts'
import {
  buildAgentCommandLine,
  CLAUDE_PROGRAM,
  claudeAgentCommand,
  CODEX_PROGRAM,
  codexAgentCommand,
  customAgentCommand,
  customResumeSupported,
  DSH_FULL_ACCESS_PRESET,
  DSH_PROGRAM,
  dshAgentCommand,
  readAgentOutput,
  readClaudeOutput,
  readCodexOutput,
  readDshOutput,
  type SshAgentCommand,
  type SshAgentOutput,
  type SshAgentRunInput,
  type SshCustomTemplates,
} from '../src/core/adapters/index.ts'
import type { SshAgentKind, SshRunPhase, SshRunRecord, SshTarget } from '../src/core/target.ts'
import { byteLength, SshLogWindows, type SshLogDelivery, type SshLogWindow } from '../src/host/logs.ts'
import { admitRuns, normalizePerHostCap, type SshAdmission, type SshQueueEntry } from '../src/host/queue.ts'
import { findRun, HOST_HISTORY_LIMIT, readHostPayload, withActiveRun, withSettledRun, writeHostPayload, type HostSshPayload } from '../src/host/payload.ts'
import { lastActivity, readLogAnswer, tailStart, type SshActivity, type SshLogQuery } from '../src/host/inspect.ts'

const utf8Len = (s: string): number => Buffer.byteLength(s, 'utf8')

function refQuote(word: string): string {
  let out = "'"
  for (let i = 0; i < word.length; i += 1) out += word[i] === "'" ? "'\\''" : word[i]
  return out + "'"
}

const refJoin = (words: readonly string[]): string => words.map(refQuote).join(' ')

const SHELL_EMIT = [
  'export LC_ALL=C',
  'emit() { printf "N=%s\\n" "$#"; for a; do printf "%s:" "${#a}"; printf "%s" "$a"; done; }',
  'dsh() { emit dsh "$@"; }',
  'claude() { emit claude "$@"; }',
  'codex() { emit codex "$@"; }',
  'mytool() { emit mytool "$@"; }',
  '',
].join('\n')

function decodeShellFrames(buf: Buffer): string[][] {
  const cases: string[][] = []
  let pos = 0
  while (pos < buf.length) {
    const nl = buf.indexOf(10, pos)
    if (nl === -1) throw new Error('missing frame newline')
    const header = buf.subarray(pos, nl).toString('utf8')
    if (!header.startsWith('N=')) throw new Error('bad frame header: ' + header)
    const count = Number(header.slice(2))
    pos = nl + 1
    const args: string[] = []
    for (let i = 0; i < count; i += 1) {
      const colon = buf.indexOf(58, pos)
      if (colon === -1) throw new Error('missing arg length colon')
      const len = Number(buf.subarray(pos, colon).toString('utf8'))
      pos = colon + 1
      if (pos + len > buf.length) throw new Error('truncated arg bytes')
      args.push(buf.subarray(pos, pos + len).toString('utf8'))
      pos += len
    }
    cases.push(args)
  }
  return cases
}

function runShellBatch(commands: readonly string[], expectedArgv: readonly (readonly string[])[]): void {
  const script = SHELL_EMIT + commands.join('\n')
  const syntax = spawnSync(posixShellPath(), ['-n'], { input: script, env: posixShellEnv() , windowsHide: true })
  expect(syntax.status).toBe(0)
  expect(syntax.stderr.toString('utf8')).toBe('')
  // runPosixSh normalizes CRLF script text, so carry literal carriage returns through a shell variable.
  const carried = "DSH_TEST_CR=$(printf '\\r')\n" + script.replace(/\r/g, "'\"$DSH_TEST_CR\"'")
  const ran = runPosixSh(carried)
  expect(ran.status).toBe(0)
  expect(ran.stderr.toString('utf8')).toBe('')
  expect(decodeShellFrames(ran.stdout)).toEqual(expectedArgv)
}

const HOSTILE_PIECES = [
  '', '', ' ', '   ', '-', '-1', '-c', '--', '--json', '0', '0x10', '2e3', 'NaN', 'Infinity',
  '\n', '\r\n', '\t', "'", '"', '\\', '\\"', "\\'", '\\\\', '`', '`id`', '$(id)', '$HOME',
  '${PWD}', ';', '&&', '||', '|', '>', '>>', '<', '*', '?', '[', ']', '{', '}', '#', '!', '=', ':',
  'a', 'Z', '7', '\u4e2d', '\u6587', '\u00e9', '\u0416', '\u{1F600}', '\u{1F680}',
]

function hostileString(rng: Prng, maxPieces = 8): string {
  const roll = rng.int(0, 99)
  if (roll < 22) {
    return rng.pick(['', '   ', '-1', '-c', '--', '0', '0x10', '2e3', '\n', '\r\n', String(Number.MAX_SAFE_INTEGER), "'a b'", '"$x"', '\u4e2d'.repeat(40)])
  }
  if (roll < 28) return 'x'.repeat(rng.int(60, 600))
  const count = rng.int(1, maxPieces)
  let out = ''
  for (let i = 0; i < count; i += 1) out += rng.pick(HOSTILE_PIECES)
  return out
}

function shrinkText(value: string, minLen = 0): string[] {
  if (value.length <= minLen) return []
  const out: string[] = []
  if (minLen === 0) out.push('')
  const half = Math.max(minLen, Math.floor(value.length / 2))
  if (half < value.length) {
    out.push(value.slice(0, half))
    out.push(value.slice(value.length - half))
  }
  if (minLen <= 1 && value.length > 1) out.push(value.slice(0, 1))
  return out
}

const sessionArb: Arbitrary<string | undefined> = {
  generate(rng) {
    const r = rng.int(0, 99)
    if (r < 40) return undefined
    if (r < 55) return ''
    return hostileString(rng, 6)
  },
  *shrink(value) {
    if (value === undefined) return
    yield undefined
    for (const s of shrinkText(value)) yield s
  },
}

function inputArbFor(agent: SshAgentKind): Arbitrary<SshAgentRunInput> {
  return {
    generate(rng) {
      const resumeSessionId = sessionArb.generate(rng, 10)
      return { agent, promptFile: hostileString(rng, 8), cwd: hostileString(rng, 8), resumeSessionId }
    },
    *shrink(value) {
      for (const p of shrinkText(value.promptFile)) yield { ...value, promptFile: p }
      for (const s of shrinkText(value.resumeSessionId ?? '')) yield { ...value, resumeSessionId: s }
    },
  }
}
function cmdMatches(got: SshAgentCommand, exp: SshAgentCommand): boolean {
  return got.command === exp.command
    && got.stdinFile === exp.stdinFile
    && Object.prototype.hasOwnProperty.call(got, 'stdinFile') === Object.prototype.hasOwnProperty.call(exp, 'stdinFile')
}

const dshArgvRef = (input: SshAgentRunInput): string[] => [
  'dsh', 'headless', '--json', '--permission-mode', 'danger-full-access',
  ...(input.resumeSessionId !== undefined ? ['--session-id', input.resumeSessionId] : []),
  '-',
]

const claudeArgvRef = (input: SshAgentRunInput): string[] => [
  'claude', '-p', '--output-format', 'stream-json', '--verbose', '--dangerously-skip-permissions',
  ...(input.resumeSessionId !== undefined ? ['--resume', input.resumeSessionId] : []),
]

const codexArgvRef = (input: SshAgentRunInput): string[] => [
  'codex', 'exec', '--json', '--sandbox', 'danger-full-access', '--skip-git-repo-check',
  ...(input.resumeSessionId !== undefined ? ['resume', input.resumeSessionId] : []),
]

const builtinCmdRef = (argv: readonly string[], stdinFile: string): SshAgentCommand => ({ command: refJoin(argv), stdinFile })
function customSubstRef(template: string, input: SshAgentRunInput): string {
  const tokens: Array<[string, string]> = [
    ['{prompt_file}', input.promptFile],
    ['{cwd}', input.cwd],
    ['{session}', input.resumeSessionId ?? ''],
  ]
  let out = ''
  let i = 0
  while (i < template.length) {
    const hit = tokens.find(([tok]) => template.startsWith(tok, i))
    if (hit === undefined) {
      out += template[i]
      i += 1
    } else {
      out += refQuote(hit[1])
      i += hit[0].length
    }
  }
  return out
}

function templateArb(): Arbitrary<SshCustomTemplates> {
  const literalWords = ['--prompt', '--dir', '--file', '--cwd', 'run', '{Prompt}', '{foo-bar}', '{}']
  const slots = ['{prompt_file}', '{cwd}', '{session}']
  const make = (rng: Prng): string => {
    const words = ['mytool', rng.pick(slots), '{prompt_file}']
    const extra = rng.int(0, 4)
    for (let i = 0; i < extra; i += 1) {
      words.splice(rng.int(1, words.length), 0, rng.bool(0.6) ? rng.pick(slots) : rng.pick(literalWords))
    }
    if (rng.bool(0.35)) return words.join(' ') + ' --dir={cwd} {Prompt} {foo-bar}'
    return words.join(' ')
  }
  return {
    generate(rng) {
      const command = make(rng)
      const resumeCommand = rng.bool(0.65) ? make(rng) : undefined
      return resumeCommand === undefined ? { command } : { command, resumeCommand }
    },
    *shrink(value) {
      if (value.resumeCommand !== undefined) yield { command: value.command }
      if (value.command !== 'mytool {prompt_file}') yield { ...value, command: 'mytool {prompt_file}' }
    },
  }
}

function refEvents(output: string): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = []
  for (const raw of output.split('\n')) {
    const line = raw.trim()
    if (!line.startsWith('{')) continue
    try {
      const v: unknown = JSON.parse(line)
      if (typeof v === 'object' && v !== null && !Array.isArray(v)) out.push(v as Record<string, unknown>)
    } catch {
      continue
    }
  }
  return out
}
function strField(v: unknown, key: string): string | undefined {
  if (typeof v !== 'object' || v === null) return undefined
  const x = (v as Record<string, unknown>)[key]
  return typeof x === 'string' ? x : undefined
}

function refDshOut(output: string): SshAgentOutput {
  let sessionId: string | undefined
  let outcome: SshAgentOutput['outcome']
  for (const ev of refEvents(output)) {
    const type = strField(ev, 'type')
    if (type === 'session' && sessionId === undefined) {
      const sid = strField(ev, 'sessionId')
      if (sid !== undefined) sessionId = sid
      continue
    }
    if (type === 'final') {
      const sid = strField(ev, 'sessionId')
      if (sid !== undefined) sessionId = sid
      const reason = ev.reason
      if (strField(reason, 'kind') === 'completed') outcome = { ok: true, text: strField(ev, 'text') ?? '' }
      else {
        const msg = strField(reason, 'error') ?? strField(reason, 'message')
        const nested = typeof reason === 'object' && reason !== null ? strField((reason as Record<string, unknown>).error, 'message') : undefined
        outcome = { ok: false, error: nested ?? msg ?? 'the run ended without a completed turn' }
      }
      continue
    }
    if (type === 'error' && outcome === undefined) {
      outcome = { ok: false, error: strField(ev, 'message') ?? 'the run reported a failure' }
    }
  }
  if (outcome === undefined) outcome = { ok: false, error: 'the dsh event stream ended without a final event' }
  return sessionId === undefined ? { outcome } : { sessionId, outcome }
}

function refClaudeOut(output: string): SshAgentOutput {
  let sessionId: string | undefined
  let outcome: SshAgentOutput['outcome']
  for (const ev of refEvents(output)) {
    const type = strField(ev, 'type')
    if (type === 'system' && strField(ev, 'subtype') === 'init' && sessionId === undefined) {
      const sid = strField(ev, 'session_id')
      if (sid !== undefined) sessionId = sid
      continue
    }
    if (type === 'result') {
      const sid = strField(ev, 'session_id')
      if (sid !== undefined) sessionId = sid
      const text = strField(ev, 'result') ?? ''
      if (ev.is_error === true) {
        const error = text.length > 0 ? text : `the run ended with subtype "${strField(ev, 'subtype') ?? 'error'}"`
        outcome = { ok: false, error }
      } else outcome = { ok: true, text }
    }
  }
  if (outcome === undefined) outcome = { ok: false, error: 'the Claude Code stream ended without a result event' }
  return sessionId === undefined ? { outcome } : { sessionId, outcome }
}
function refCodexOut(output: string): SshAgentOutput {
  let sessionId: string | undefined
  let outcome: SshAgentOutput['outcome']
  let lastMessage: string | undefined
  for (const ev of refEvents(output)) {
    const type = strField(ev, 'type')
    if (type === 'thread.started') {
      sessionId = strField(ev, 'thread_id')
      continue
    }
    if (type === 'item.completed') {
      if (strField(ev.item, 'type') === 'agent_message') {
        const text = strField(ev.item, 'text')
        if (text !== undefined) lastMessage = text
      }
      continue
    }
    if (type === 'turn.completed' && lastMessage !== undefined) outcome = { ok: true, text: lastMessage }
    if (type === 'turn.failed' || type === 'error') {
      outcome = { ok: false, error: strField(ev, 'message') ?? strField(ev.error, 'message') ?? 'the run reported a failure' }
    }
  }
  if (outcome === undefined) outcome = lastMessage === undefined ? { ok: false, error: 'the Codex event stream ended without an agent message' } : { ok: true, text: lastMessage }
  return sessionId === undefined ? { outcome } : { sessionId, outcome }
}

function outputMatches(got: SshAgentOutput, exp: SshAgentOutput): boolean {
  if (got.sessionId !== exp.sessionId) return false
  const a = got.outcome
  const b = exp.outcome
  if (a === undefined || b === undefined) return a === b
  if (a.ok !== b.ok) return false
  if (a.ok) return b.ok && a.text === b.text
  return !b.ok && a.error === b.error
}

function sampleEventLine(rng: Prng): string {
  const kind = rng.int(0, 18)
  const sid = rng.pick(['s-1', 's-2', '', '-c', '中\u{1F600}', 'a b'])
  const txt = hostileString(rng, 3)
  switch (kind) {
    case 0: return JSON.stringify({ type: 'session', sessionId: sid })
    case 1: return JSON.stringify({ type: 'session', sessionId: rng.pick([null, 7, undefined]) })
    case 2: return JSON.stringify({ type: 'final', sessionId: rng.bool() ? sid : undefined, reason: { kind: 'completed' }, text: txt })
    case 3: return JSON.stringify({ type: 'final', sessionId: sid, reason: { kind: 'failed', error: rng.bool() ? txt : undefined, message: 'm-' + sid } })
    case 4: return JSON.stringify({ type: 'final', reason: { kind: 'failed', error: { message: txt === '' ? '' : txt } } })
    case 5: return JSON.stringify({ type: 'final', reason: rng.pick([null, 'bad', {}]) })
    case 6: return JSON.stringify({ type: 'error', message: rng.bool() ? txt : undefined })
    case 7: return JSON.stringify({ type: 'system', subtype: 'init', session_id: sid })
    case 8: return JSON.stringify({ type: 'system', subtype: 'init', session_id: rng.pick([5, null]) })
    case 9: return JSON.stringify({ type: 'result', session_id: rng.bool() ? sid : undefined, result: txt, is_error: rng.pick([true, false, 1, 'true', 0]) })
    case 10: return JSON.stringify({ type: 'result', is_error: true, result: rng.bool() ? '' : txt, subtype: rng.pick(['error_during_execution', undefined, 4]) })
    case 11: return JSON.stringify({ type: 'thread.started', thread_id: rng.bool(0.8) ? sid : undefined })
    case 12: return JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: txt } })
    case 13: return JSON.stringify({ type: 'item.completed', item: { type: rng.pick(['reasoning', 'agent_message']), text: rng.bool() ? txt : 42 } })
    case 14: return JSON.stringify({ type: 'turn.completed' })
    case 15: return JSON.stringify({ type: rng.pick(['turn.failed', 'error']), message: rng.bool() ? txt : undefined, error: rng.bool() ? { message: txt } : { message: 9 } })
    case 16: return rng.pick(['', '   ', 'progress...', '[1,2]', 'null', '123', '{"cut'])
    case 17: return '  {"type":"result","result":"spaced","subtype":"ok"}  '
    default: return rng.bool() ? JSON.stringify({ type: 'delta', value: rng.int(0, 9) }) : '{"type":"final",'
  }
}

const eventStreamArb: Arbitrary<string> = {
  generate(rng, size) {
    const n = rng.int(0, Math.min(24, 4 + Math.floor(size / 5)))
    const lines = Array.from({ length: n }, () => sampleEventLine(rng))
    return rng.bool(0.5) ? lines.join('\n') : lines.join(rng.pick(['\r\n', '\n', '\n\n']))
  },
  *shrink(value) {
    if (value.length === 0) return
    yield ''
    const half = Math.floor(value.length / 2)
    if (half > 0) yield value.slice(0, half)
    yield value.slice(value.length - half)
  },
}
function refTake(s: string, budget: number): { text: string; bytes: number } {
  const enc = new TextEncoder()
  if (enc.encode(s).length <= budget) return { text: s, bytes: enc.encode(s).length }
  let bytes = 0
  let out = ''
  for (const ch of s) {
    const n = enc.encode(ch).length
    if (bytes + n > budget) break
    bytes += n
    out += ch
  }
  return { text: out, bytes }
}

function refSliceFrom(s: string, from: number): string {
  if (from <= 0) return s
  const enc = new TextEncoder()
  let bytes = 0
  let out = ''
  for (const ch of s) {
    const n = enc.encode(ch).length
    if (bytes + n > from) break
    bytes += n
    out += ch
  }
  return s.slice(out.length)
}
function hasLoneSurrogate(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const c = text.charCodeAt(i)
    if (c >= 0xd800 && c <= 0xdbff) {
      const next = text.charCodeAt(i + 1)
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true
      i += 1
    } else if (c >= 0xdc00 && c <= 0xdfff) return true
  }
  return false
}

const LOG_CODEPOINTS = [0x20, 0x61, 0x0a, 0x0d, 0x00a2, 0x0416, 0x4e2d, 0x1f600, 0x1f680, 0x10ffff]

function unicodeLogText(rng: Prng, maxChars: number): string {
  const len = rng.int(0, maxChars)
  let out = ''
  for (let i = 0; i < len; i += 1) {
    out += rng.bool(0.25) ? rng.pick([' ', '   ', '\n', '\r\n', '--', 'a']) : String.fromCodePoint(rng.pick(LOG_CODEPOINTS))
  }
  return out
}

interface ModelWinState {
  runId: string
  base: number
  end: number
  text: string
  truncated: boolean
  cursor: number
}

class WindowModel {
  private readonly states = new Map<string, ModelWinState>()
  private readonly card: number
  private readonly pub: number

  constructor(cardBudget: number, pubBudget: number) {
    this.card = Math.max(256, cardBudget)
    this.pub = Math.max(this.card, pubBudget)
  }

  clear(): void { this.states.clear() }
  remove(taskId: string): void { this.states.delete(taskId) }

  adopt(taskId: string, runId: string, startOffset: number): void {
    const cur = this.states.get(taskId)
    if (cur !== undefined && cur.runId === runId) return
    this.states.set(taskId, { runId, base: startOffset, end: startOffset, text: '', truncated: false, cursor: startOffset })
  }

  cursor(taskId: string, runId: string): number | undefined {
    const s = this.states.get(taskId)
    return s !== undefined && s.runId === runId ? s.cursor : undefined
  }
  push(taskId: string, runId: string, from: number, text: string, remoteBytes?: number): void {
    let s = this.states.get(taskId)
    if (s === undefined || s.runId !== runId) {
      s = { runId, base: from, end: from, text: '', truncated: false, cursor: from }
      this.states.set(taskId, s)
    }
    let body = text
    let at = from
    if (at < s.end) {
      body = refSliceFrom(body, s.end - at)
      at = s.end
    }
    const bodyBytes = utf8Len(body)
    const room = this.card - utf8Len(s.text)
    if (room <= 0) {
      s.cursor = s.end
      s.truncated = bodyBytes > 0 || (remoteBytes !== undefined && remoteBytes > s.end)
      return
    }
    const cut = refTake(body, room)
    if (cut.text !== '') {
      s.text = s.text + cut.text
      s.end = s.base + utf8Len(s.text)
    }
    s.cursor = Math.max(s.cursor, at + cut.bytes)
    s.truncated = cut.bytes < bodyBytes || (remoteBytes !== undefined && remoteBytes > s.end)
  }

  replay(taskId: string, runId: string, from: number, text: string, hasMore: boolean): void {
    const cut = refTake(text, this.card)
    this.states.set(taskId, {
      runId, base: from, end: from + cut.bytes, text: cut.text,
      truncated: hasMore || cut.bytes < utf8Len(text), cursor: from + cut.bytes,
    })
  }

  pending(): number {
    let n = 0
    for (const s of this.states.values()) if (s.text !== '' || s.truncated) n += 1
    return n
  }

  take(): SshLogDelivery {
    const logs: Record<string, SshLogWindow> = {}
    const delivered: string[] = []
    let used = 0
    for (const [taskId, s] of this.states) {
      if (s.text === '' && !s.truncated) continue
      const w: SshLogWindow = { runId: s.runId, baseOffset: s.base, endOffset: s.end, text: s.text }
      if (s.truncated) { w.truncated = true; w.hasMore = true }
      const cost = utf8Len(JSON.stringify({ [taskId]: w }))
      if (used + cost > this.pub && delivered.length !== 0) continue
      logs[taskId] = w
      delivered.push(taskId)
      used += cost
    }
    return { logs, delivered }
  }
  markDelivered(taskIds: readonly string[]): void {
    for (const taskId of taskIds) {
      const s = this.states.get(taskId)
      if (s === undefined) continue
      s.base = s.end
      s.text = ''
      s.truncated = s.cursor > s.end
    }
  }
}

function deliveryMatches(got: SshLogDelivery, exp: SshLogDelivery): boolean {
  if (got.delivered.length !== exp.delivered.length) return false
  if (Object.keys(got.logs).length !== Object.keys(exp.logs).length) return false
  for (let i = 0; i < got.delivered.length; i += 1) {
    const id = got.delivered[i]!
    if (id !== exp.delivered[i]) return false
    const gw = got.logs[id]
    const ew = exp.logs[id]
    if (gw === undefined || ew === undefined) return false
    if (gw.runId !== ew.runId || gw.baseOffset !== ew.baseOffset || gw.endOffset !== ew.endOffset || gw.text !== ew.text) return false
    if ((gw.truncated ?? false) !== (ew.truncated ?? false) || (gw.hasMore ?? false) !== (ew.hasMore ?? false)) return false
    if (Object.keys(gw).length !== Object.keys(ew).length) return false
  }
  return true
}

const LOG_TASKS = ['t0', 't1', 'card-\'q\'', '\u4e2d-card'] as const
const LOG_RUNS = ['r0', 'r1', 'r2'] as const

function assertWinSync(w: SshLogWindows, m: WindowModel): void {
  expect(w.pending()).toBe(m.pending())
  for (const t of LOG_TASKS) {
    for (const r of LOG_RUNS) expect(w.cursor(t, r)).toBe(m.cursor(t, r))
  }
  const exp = m.take()
  const got = w.take()
  expect(got.delivered).toEqual(exp.delivered)
  expect(got.logs).toEqual(exp.logs)
  expect(deliveryMatches(got, exp)).toBe(true)
  expect(w.take()).toEqual(exp)
}
function normCapRef(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 2
  const t = Math.trunc(value)
  if (t < 1) return 1
  return t > 16 ? 16 : t
}

function sortEntriesRef(entries: readonly SshQueueEntry[]): SshQueueEntry[] {
  return [...entries].sort((a, b) => {
    if (a.startedAt < b.startedAt) return -1
    if (a.startedAt > b.startedAt) return 1
    if (a.runId < b.runId) return -1
    if (a.runId > b.runId) return 1
    return 0
  })
}

function freeSlotsRef(running: number, cap: number): number {
  const r = Math.trunc(running)
  const free = normCapRef(cap) - (r > 0 ? r : 0)
  return free > 0 ? free : 0
}

function admissionRef(entries: readonly SshQueueEntry[], running: number, cap: number): SshAdmission {
  const ordered = sortEntriesRef(entries)
  const free = freeSlotsRef(running, cap)
  return { start: ordered.slice(0, free), waiting: ordered.slice(free) }
}

function entryListEq(a: readonly SshQueueEntry[], b: readonly SshQueueEntry[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    if (a[i]!.taskId !== b[i]!.taskId || a[i]!.runId !== b[i]!.runId || a[i]!.startedAt !== b[i]!.startedAt) return false
  }
  return true
}

function admissionMatches(got: SshAdmission, exp: SshAdmission): boolean {
  return entryListEq(got.start, exp.start) && entryListEq(got.waiting, exp.waiting)
}
const RUN_PHASE_LIST: readonly SshRunPhase[] = ['queued', 'running', 'succeeded', 'failed', 'cancelled', 'lost']

function shortToken(rng: Prng, tag: string): string {
  return rng.pick([tag + rng.int(0, 9), tag + '-\u4e2d-\u{1F600}', tag + ' space', tag + "'q'", '0x10'])
}

function runRecordGen(rng: Prng): SshRunRecord {
  const record: SshRunRecord = {
    runId: 'run-' + rng.int(0, 14),
    phase: rng.pick(RUN_PHASE_LIST),
    startedAt: rng.pick([0, -1, 1000, Number.MAX_SAFE_INTEGER, rng.int(0, 1000000)]),
  }
  if (rng.bool(0.4)) record.finishedAt = rng.int(0, 1000000)
  if (rng.bool(0.4)) record.exitCode = rng.pick([-1, 0, 1, 255])
  if (rng.bool(0.55)) record.sessionId = shortToken(rng, 'sess')
  if (rng.bool(0.4)) record.bytes = rng.int(0, 100000)
  if (rng.bool(0.35)) record.branch = shortToken(rng, 'br')
  if (rng.bool(0.45)) record.summary = shortToken(rng, 'sum')
  if (rng.bool(0.3)) record.error = shortToken(rng, 'err')
  if (rng.bool(0.35)) record.followUps = rng.int(0, 5)
  if (rng.bool(0.35)) record.executionId = shortToken(rng, 'ex')
  if (rng.bool(0.35)) record.lastActivityAt = rng.int(0, 1000000)
  if (rng.bool(0.3)) record.errorCode = shortToken(rng, 'ec')
  return record
}

function targetGen(rng: Prng): SshTarget {
  const agent = rng.bool(0.75)
    ? { kind: rng.pick(['dsh', 'claude', 'codex'] as const) }
    : { kind: 'custom' as const, command: 'mytool {prompt_file}', ...(rng.bool() ? { resumeCommand: 'mytool {prompt_file} --session {session}' } : {}) }
  const workspace = rng.bool()
    ? { kind: 'in-place' as const, path: '/srv/work/' + rng.int(0, 99) }
    : { kind: 'git' as const, source: { kind: 'url' as const, url: 'https://example.com/r' + rng.int(0, 99) + '.git', ...(rng.bool(0.5) ? { base: 'dev-' + rng.int(0, 9) } : {}) } }
  return { mode: rng.bool() ? 'direct' : 'proxy', host: 'devbox-' + rng.int(0, 9), agent, workspace }
}

function hostPayloadGen(rng: Prng): HostSshPayload {
  const history = Array.from({ length: rng.int(0, 25) }, () => runRecordGen(rng))
  const payload: HostSshPayload = { updatedAt: rng.int(0, 1000000), history }
  if (rng.bool(0.7)) payload.target = targetGen(rng)
  if (rng.bool(0.6)) payload.activeRun = runRecordGen(rng)
  if (rng.bool(0.5)) payload.pending = { kind: rng.bool() ? 'follow-up' : 'rework', text: 'go ' + shortToken(rng, 'p'), queuedAt: rng.int(0, 99999), ...(rng.bool(0.5) ? { resumeSessionId: shortToken(rng, 'rs') } : {}) }
  return payload
}

function payloadReadRef(p: HostSshPayload, now: number): HostSshPayload {
  const out: HostSshPayload = { updatedAt: now, history: p.history.slice(Math.max(0, p.history.length - 20)) }
  if (p.target !== undefined) out.target = p.target
  if (p.activeRun !== undefined) out.activeRun = p.activeRun
  if (p.pending !== undefined) out.pending = p.pending
  return out
}
function refInputLine(input: unknown): string {
  if (typeof input !== 'object' || input === null) return ''
  const row = input as Record<string, unknown>
  const keys = ['command', 'file_path', 'path', 'pattern', 'url', 'description', 'prompt']
  for (const k of keys) {
    const v = row[k]
    if (typeof v === 'string' && v !== '') return v.replace(/\s+/g, ' ').slice(0, 160)
  }
  return JSON.stringify(row).slice(0, 160)
}

function refLastActivity(text: string): SshActivity | undefined {
  const nonBlank: string[] = []
  for (const line of text.split('\n')) if (line.trim() !== '') nonBlank.push(line)
  for (let i = nonBlank.length - 1; i >= 0; i -= 1) {
    let ev: unknown
    try { ev = JSON.parse(nonBlank[i]!) } catch { continue }
    if (typeof ev !== 'object' || ev === null) continue
    const row = ev as Record<string, unknown>
    if (row.type === 'result') return { kind: 'result', detail: String(row.subtype ?? 'result') }
    if (row.type !== 'assistant') continue
    const msg = row.message as { content?: unknown } | null | undefined
    const content = msg !== null && typeof msg === 'object' ? msg.content : undefined
    if (!Array.isArray(content)) continue
    for (let j = content.length - 1; j >= 0; j -= 1) {
      const block = content[j] as Record<string, unknown>
      if (typeof block !== 'object' || block === null) continue
      if (block.type === 'tool_use') return { kind: 'tool_use', name: String(block.name ?? ''), detail: refInputLine(block.input) }
      if (block.type === 'text' && typeof block.text === 'string' && block.text.trim() !== '') {
        return { kind: 'assistant', detail: block.text.trim().replace(/\s+/g, ' ').slice(0, 160) }
      }
    }
  }
  return undefined
}

function activityMatches(got: SshActivity | undefined, exp: SshActivity | undefined): boolean {
  if (got === undefined || exp === undefined) return got === exp
  if (got.kind !== exp.kind || got.detail !== exp.detail || got.name !== exp.name) return false
  return Object.keys(got).length === Object.keys(exp).length
}
function capOfQuery(maxBytes: number | undefined): number {
  const raw = maxBytes === undefined ? 65536 : Math.trunc(maxBytes)
  return Math.max(1, Math.min(raw, 131072))
}

function tailStartRef(statsLines: number, tail: number): number {
  return Math.max(1, statsLines - (tail > 1 ? tail : 1) + 1)
}

function refReadLogAnswer(stdout: string, query: SshLogQuery): { stats: { rawBytes: number; lines: number; bytes: number } | undefined; text: string; lines: number; more: boolean } {
  const nl = stdout.indexOf('\n')
  const head = (nl === -1 ? stdout : stdout.slice(0, nl)).trim()
  const rest = nl === -1 ? '' : stdout.slice(nl + 1)
  const m = /^stats (\d+) (\d+) (\d+)$/.exec(head)
  const stats = m === null ? undefined : { rawBytes: Number(m[1]), lines: Number(m[2]), bytes: Number(m[3]) }
  const cap = capOfQuery(query.maxBytes)
  let text = rest
  let cut = false
  while (utf8Len(text) > cap) {
    cut = true
    const lastNl = text.slice(0, -1).lastIndexOf('\n')
    text = text.slice(0, lastNl + 1)
  }
  let lines = 0
  if (text !== '') {
    for (const ch of text) if (ch === '\n') lines += 1
    if (!text.endsWith('\n')) lines += 1
  }
  const firstLine = query.since !== undefined ? query.since : Math.max(1, (stats === undefined ? 0 : stats.lines) - Math.trunc(query.tail === undefined ? 40 : query.tail) + 1)
  const more = cut || (stats !== undefined && firstLine + lines - 1 < stats.lines)
  return { stats, text, lines, more }
}

function logAnswerMatches(got: ReturnType<typeof readLogAnswer>, exp: ReturnType<typeof readLogAnswer>): boolean {
  const statsOk = got.stats === undefined || exp.stats === undefined
    ? got.stats === exp.stats
    : got.stats.rawBytes === exp.stats.rawBytes && got.stats.lines === exp.stats.lines && got.stats.bytes === exp.stats.bytes
  return statsOk && got.text === exp.text && got.lines === exp.lines && got.more === exp.more
}
function blockGen(rng: Prng): Record<string, unknown> {
  const k = rng.int(0, 7)
  if (k <= 2) {
    const inputs: unknown[] = [
      { command: '  ls   -la\n', file_path: '/etc/passwd' },
      { file_path: '/a', path: '/b', pattern: 'p' },
      { path: '  /tmp/x  ' },
      { command: '', file_path: '/fallback' },
      { description: 'd'.repeat(200) },
      { pattern: '' },
      {},
      { foo: 1 },
      null,
      'plain',
    ]
    return { type: 'tool_use', name: rng.pick(['Bash', 'Read', '', 42, null, undefined]), input: rng.pick(inputs) }
  }
  if (k <= 5) return { type: 'text', text: rng.pick(['  echo\n\t\u4e2d  ', 'x'.repeat(175), '', '   ', 'ok']) }
  if (k === 6) return { type: 'thinking', thinking: 'hmm' }
  return { type: 'text', text: 123 }
}

function activityLine(rng: Prng): string {
  const k = rng.int(0, 9)
  if (k === 0) return JSON.stringify({ type: 'result', subtype: rng.pick([undefined, 'success', 7, null, false]) })
  if (k <= 5) {
    const n = rng.int(0, 4)
    const content = Array.from({ length: n }, () => blockGen(rng))
    const line = JSON.stringify({ type: 'assistant', message: { content } })
    return rng.bool(0.25) ? line + '\r' : line
  }
  if (k === 6) return rng.pick(['', '   ', 'progress', '{"cut', '[1,2]', 'null', '42'])
  if (k === 7) return '{"type":"assistant","message":{"content":[{"type":"text","text":"   "}]}}'
  if (k === 8) return '{"type":"assistant","message":{}}'
  return '  {"type":"result","subtype":"padded"}  '
}

const activityTextArb: Arbitrary<string> = {
  generate(rng) {
    const n = rng.int(0, 10)
    const sep = rng.pick(['\n', '\r\n'])
    return Array.from({ length: n }, () => activityLine(rng)).join(sep) + (rng.bool(0.5) ? '\n' : '')
  },
  *shrink(value) {
    if (value === '') return
    yield ''
    yield value.slice(0, Math.max(1, Math.floor(value.length / 2)))
  },
}
const logQueryArb: Arbitrary<{ stdout: string; query: SshLogQuery }> = {
  generate(rng) {
    const linesCount = rng.pick([0, 1, 5, 40, 100, rng.int(0, 200)])
    const b1 = rng.int(0, 99999)
    const b2 = rng.int(0, 99999)
    const headRoll = rng.int(0, 9)
    const head = headRoll < 6
      ? 'stats ' + b1 + ' ' + linesCount + ' ' + b2
      : headRoll === 6 ? '  stats ' + b1 + ' ' + linesCount + ' ' + b2 + '  ' : headRoll === 7 ? 'stats  ' + b1 + ' ' + linesCount + ' ' + b2 : headRoll === 8 ? 'stats none' : 'stats ' + b1 + ' ' + linesCount
    const bodyLines = Array.from({ length: rng.int(0, 12) }, (_, i) => rng.pick(['line' + i, '\u4e2d\u{1F600}'.repeat(rng.int(1, 30)), '', '   ']))
    const tailNl = rng.bool(0.7) ? '\n' : ''
    const body = bodyLines.join('\n') + tailNl
    const stdout = headRoll === 9 && rng.bool(0.3) ? head : head + '\n' + body
    const maxBytes = rng.pick([undefined, 0, 1, -10, 5, 20, 50, 2.7, 65536, 200000, 131072, 131073])
    const since = rng.bool(0.35) ? rng.pick([1, 2, 5, 0, -3, 2.7, 100]) : undefined
    const tail = rng.pick([undefined, 0, -5, 1, 2, 3, 5, 40, 2.7])
    return { stdout, query: { file: '/tmp/log', maxBytes, since, tail } }
  },
  *shrink(value) {
    yield { ...value, query: { ...value.query, since: undefined, tail: 40 } }
    const nl = value.stdout.indexOf('\n')
    if (nl !== -1) yield { ...value, stdout: value.stdout.slice(0, nl + 1) }
  },
}

describe('task-board ssh host log, queue, payload, inspect and adapter properties', () => {
  // SUT: dshAgentCommand, buildAgentCommandLine, DSH_PROGRAM, DSH_FULL_ACCESS_PRESET
  it.runIf(posixShellAvailable)('operator building a dsh command line gets exact headless JSON argv with quoted session and stdin prompt file', () => {
    // Given
    const gen = inputArbFor('dsh')
    // When
    const report = forAll(gen, (input) => {
      const direct = dshAgentCommand(input)
      const dispatched = buildAgentCommandLine(input)
      const exp = builtinCmdRef(dshArgvRef(input), input.promptFile)
      // Then
      expect(cmdMatches(direct, exp)).toBe(true)
      expect(direct).toEqual(exp)
      expect(dispatched).toEqual(direct)
      expect(direct.stdinFile).toBe(input.promptFile)
    }, { seed: 0x7a1001, runs: 180 })
    expect(report.passed).toBe(180)
    expect(DSH_PROGRAM).toBe('dsh')
    expect(DSH_FULL_ACCESS_PRESET).toBe('danger-full-access')
    // When
    const rng = createPrng(0x7a1002)
    const batchInputs = Array.from({ length: 40 }, () => inputArbFor('dsh').generate(rng, 60))
    // Then
    runShellBatch(batchInputs.map(dshAgentCommand).map(c => c.command), batchInputs.map(dshArgvRef))
    expect(() => dshAgentCommand({ agent: 'dsh', promptFile: 'p', cwd: '/', resumeSessionId: 'a\u0000b' })).toThrow(RangeError)
    const sample: SshAgentRunInput = { agent: 'dsh', promptFile: '/tmp/prompt', cwd: '/work', resumeSessionId: "s' 1" }
    const expSample = builtinCmdRef(dshArgvRef(sample), sample.promptFile)
    const mutant1: SshAgentCommand = { ...expSample, command: dshArgvRef(sample).join(' ') }
    const mutant2: SshAgentCommand = { command: refJoin(dshArgvRef(sample).slice(0, -1)), stdinFile: sample.promptFile }
    expect(cmdMatches(mutant1, expSample)).toBe(false)
    expect(cmdMatches(mutant2, expSample)).toBe(false)
  })

  // SUT: claudeAgentCommand, buildAgentCommandLine, CLAUDE_PROGRAM
  it.runIf(posixShellAvailable)('operator building a claude command line gets stream-json bypass argv with resume flag and stdin file', () => {
    // Given
    const gen = inputArbFor('claude')
    // When
    const report = forAll(gen, (input) => {
      const direct = claudeAgentCommand(input)
      const dispatched = buildAgentCommandLine(input)
      const exp = builtinCmdRef(claudeArgvRef(input), input.promptFile)
      // Then
      expect(cmdMatches(direct, exp)).toBe(true)
      expect(direct).toEqual(exp)
      expect(dispatched).toEqual(direct)
      expect(direct.stdinFile).toBe(input.promptFile)
    }, { seed: 0x7a1003, runs: 180 })
    expect(report.passed).toBe(180)
    expect(CLAUDE_PROGRAM).toBe('claude')
    // When
    const rng = createPrng(0x7a1004)
    const batchInputs = Array.from({ length: 40 }, () => inputArbFor('claude').generate(rng, 60))
    // Then
    runShellBatch(batchInputs.map(claudeAgentCommand).map(c => c.command), batchInputs.map(claudeArgvRef))
    const sample: SshAgentRunInput = { agent: 'claude', promptFile: '/tmp/p', cwd: '/w', resumeSessionId: 'id 2' }
    const expSample = builtinCmdRef(claudeArgvRef(sample), sample.promptFile)
    const mutant1: SshAgentCommand = { ...expSample, command: refJoin(['claude', '-p', '--resume', 'id 2']) }
    const mutant2: SshAgentCommand = { ...expSample, stdinFile: undefined }
    expect(cmdMatches(mutant1, expSample)).toBe(false)
    expect(cmdMatches(mutant2, expSample)).toBe(false)
  })
  // SUT: codexAgentCommand, buildAgentCommandLine, CODEX_PROGRAM
  it.runIf(posixShellAvailable)('operator building a codex command line gets exec sandbox argv with positional resume subcommand', () => {
    // Given
    const gen = inputArbFor('codex')
    // When
    const report = forAll(gen, (input) => {
      const direct = codexAgentCommand(input)
      const dispatched = buildAgentCommandLine(input)
      const exp = builtinCmdRef(codexArgvRef(input), input.promptFile)
      // Then
      expect(cmdMatches(direct, exp)).toBe(true)
      expect(direct).toEqual(exp)
      expect(dispatched).toEqual(direct)
    }, { seed: 0x7a1005, runs: 180 })
    expect(report.passed).toBe(180)
    expect(CODEX_PROGRAM).toBe('codex')
    // When
    const rng = createPrng(0x7a1006)
    const batchInputs = Array.from({ length: 40 }, () => inputArbFor('codex').generate(rng, 60))
    // Then
    runShellBatch(batchInputs.map(codexAgentCommand).map(c => c.command), batchInputs.map(codexArgvRef))
    const sample: SshAgentRunInput = { agent: 'codex', promptFile: 'p', cwd: '/w', resumeSessionId: 'th 1' }
    const expSample = builtinCmdRef(codexArgvRef(sample), sample.promptFile)
    const mutant1: SshAgentCommand = { ...expSample, command: refJoin(codexArgvRef(sample).map(w => w === 'resume' ? '--resume' : w)) }
    const mutant2: SshAgentCommand = { ...expSample, command: refJoin(codexArgvRef(sample).filter(w => w !== '--skip-git-repo-check')) }
    expect(cmdMatches(mutant1, expSample)).toBe(false)
    expect(cmdMatches(mutant2, expSample)).toBe(false)
  })

  // SUT: customAgentCommand, customResumeSupported, buildAgentCommandLine
  it.runIf(posixShellAvailable)('operator running a custom template gets single-pass quoted placeholders and resume template selection', () => {
    // Given
    const gen: Arbitrary<{ input: SshAgentRunInput; templates: SshCustomTemplates }> = {
      generate(rng, size) {
        return { input: inputArbFor('custom').generate(rng, size), templates: templateArb().generate(rng, size) }
      },
      *shrink(v) {
        if (v.templates.resumeCommand !== undefined) yield { ...v, templates: { command: v.templates.command } }
        yield { ...v, input: { ...v.input, resumeSessionId: undefined } }
      },
    }
    // When
    const report = forAll(gen, ({ input, templates }) => {
      const resume = input.resumeSessionId !== undefined ? templates.resumeCommand : undefined
      const chosen = input.resumeSessionId !== undefined && resume !== undefined ? resume : templates.command
      const got = customAgentCommand(input, templates)
      const exp: SshAgentCommand = { command: customSubstRef(chosen, input) }
      // Then
      expect(cmdMatches(got, exp)).toBe(true)
      expect('stdinFile' in got).toBe(false)
      expect(buildAgentCommandLine(input, templates)).toEqual(got)
      expect(customResumeSupported(templates)).toBe(templates.resumeCommand !== undefined)
      expect(customResumeSupported({ command: templates.command })).toBe(false)
      expect(customResumeSupported({ command: templates.command, resumeCommand: '   \n\t ' })).toBe(false)
    }, { seed: 0x7a1007, runs: 180 })
    expect(report.passed).toBe(180)
    expect(() => buildAgentCommandLine({ agent: 'custom', promptFile: 'p', cwd: '/' })).toThrow(RangeError)
    expect(() => customAgentCommand({ agent: 'custom', promptFile: 'p\u0000', cwd: '/' }, { command: 'mytool {prompt_file}' })).toThrow(RangeError)
    // When
    const nestedInput: SshAgentRunInput = { agent: 'custom', promptFile: '{cwd}', cwd: '/real dir', resumeSessionId: '' }
    const nestedGot = customAgentCommand(nestedInput, { command: 'mytool {prompt_file}', resumeCommand: 'mytool --again {prompt_file} --dir {cwd}' })
    // Then
    expect(nestedGot.command).toBe(`mytool --again '{cwd}' --dir '/real dir'`)
    // When
    const spaceTpls = ['mytool --prompt {prompt_file} --dir {cwd}', 'mytool {prompt_file} --file {cwd} {session}', 'mytool {prompt_file} --prompt {prompt_file} {session}']
    const rng = createPrng(0x7a1008)
    const batchInputs = Array.from({ length: 30 }, () => inputArbFor('custom').generate(rng, 60))
    const batchCommands: string[] = []
    const batchArgv: string[][] = []
    batchInputs.forEach((input, i) => {
      const tpl = spaceTpls[i % spaceTpls.length]!
      batchCommands.push(customAgentCommand(input, { command: tpl }).command)
      const words = tpl.split(' ').map(w => w === '{prompt_file}' ? input.promptFile : w === '{cwd}' ? input.cwd : w === '{session}' ? input.resumeSessionId ?? '' : w)
      batchArgv.push(words)
    })
    // Then
    runShellBatch(batchCommands, batchArgv)
    const expSample: SshAgentCommand = { command: customSubstRef('mytool {prompt_file} {prompt_file}', { agent: 'custom', promptFile: 'a', cwd: 'b' }) }
    const mutant1: SshAgentCommand = { command: "mytool 'a' {prompt_file}" }
    const mutant2: SshAgentCommand = { command: 'mytool a a' }
    expect(cmdMatches(mutant1, expSample)).toBe(false)
    expect(cmdMatches(mutant2, expSample)).toBe(false)
  })
  // SUT: readAgentOutput, readDshOutput, readClaudeOutput, readCodexOutput
  it('operator reading NDJSON agent output replays session and outcome precedence per adapter stream grammar', () => {
    // Given
    const gen: Arbitrary<{ agent: SshAgentKind; output: string }> = {
      generate(rng, size) {
        return { agent: rng.pick<SshAgentKind>(['dsh', 'claude', 'codex', 'custom']), output: eventStreamArb.generate(rng, size) }
      },
      *shrink(v) {
        for (const s of shrinkText(v.output)) yield { ...v, output: s }
      },
    }
    // When
    const report = forAll(gen, ({ agent, output }) => {
      const got = readAgentOutput({ agent, promptFile: '/p', cwd: '/w' }, output)
      const exp = agent === 'dsh' ? refDshOut(output) : agent === 'claude' ? refClaudeOut(output) : agent === 'codex' ? refCodexOut(output) : {}
      // Then
      expect(outputMatches(got, exp)).toBe(true)
      expect(got.sessionId).toBe(exp.sessionId)
      expect(got.outcome).toEqual(exp.outcome)
      if (agent === 'custom') expect(Object.keys(got)).toEqual([])
      if (agent === 'dsh') expect(outputMatches(readDshOutput(output), exp)).toBe(true)
      if (agent === 'claude') expect(outputMatches(readClaudeOutput(output), exp)).toBe(true)
      if (agent === 'codex') expect(outputMatches(readCodexOutput(output), exp)).toBe(true)
    }, { seed: 0x7a1009, runs: 200 })
    expect(report.passed).toBe(200)
    const stream = JSON.stringify({ type: 'session', sessionId: 's-1' }) + '\n' + JSON.stringify({ type: 'error', message: 'early' }) + '\n' + JSON.stringify({ type: 'final', sessionId: 's-1', reason: { kind: 'completed' }, text: 'done' })
    const expSample = refDshOut(stream)
    expect(outputMatches(readAgentOutput({ agent: 'dsh', promptFile: 'p', cwd: '/' }, stream), expSample)).toBe(true)
    const mutant1: SshAgentOutput = { sessionId: 's-1', outcome: { ok: false, error: 'early' } }
    const mutant2: SshAgentOutput = { sessionId: 's-2', outcome: { ok: true, text: 'done' } }
    expect(outputMatches(mutant1, expSample)).toBe(false)
    expect(outputMatches(mutant2, expSample)).toBe(false)
  })
  type WinOp =
    | { kind: 'push'; taskIdx: number; runIdx: number; from: number; text: string; remoteBytes: number | undefined }
    | { kind: 'adopt'; taskIdx: number; runIdx: number; startOffset: number }
    | { kind: 'replay'; taskIdx: number; runIdx: number; from: number; text: string; hasMore: boolean }
    | { kind: 'takeMark'; mode: number; taskIdx: number }
    | { kind: 'remove'; taskIdx: number }
    | { kind: 'clear' }

  function winOpArb(weights: readonly number[], maxTextChars: number): Arbitrary<WinOp[]> {
    const pickKind = (rng: Prng): number => {
      const total = weights.reduce((a, b) => a + b, 0)
      let roll = rng.int(0, total - 1)
      for (let i = 0; i < weights.length; i += 1) {
        roll -= weights[i]!
        if (roll < 0) return i
      }
      return weights.length - 1
    }
    return {
      generate(rng, size) {
        const n = rng.int(4, Math.min(30, 8 + Math.floor(size / 4)))
        const hints = [0, 0, 0, 0]
        const ops: WinOp[] = []
        for (let i = 0; i < n; i += 1) {
          const taskIdx = rng.int(0, LOG_TASKS.length - 1)
          const runIdx = rng.int(0, LOG_RUNS.length - 1)
          const kindIdx = pickKind(rng)
          const hint = hints[taskIdx]!
          const from = Math.max(0, rng.pick([0, hint, Math.max(0, hint - 2), Math.max(0, hint - 20), hint + rng.int(0, 12)]))
          if (kindIdx === 0) {
            const text = unicodeLogText(rng, maxTextChars)
            const remoteBytes = rng.bool(0.7) ? rng.pick([from, from + utf8Len(text), from + utf8Len(text) + rng.int(0, 50)]) : undefined
            ops.push({ kind: 'push', taskIdx, runIdx, from, text, remoteBytes })
            hints[taskIdx] = from + utf8Len(text)
          } else if (kindIdx === 1) {
            ops.push({ kind: 'adopt', taskIdx, runIdx, startOffset: rng.pick([0, hint, hint + 7, 256]) })
          } else if (kindIdx === 2) {
            ops.push({ kind: 'replay', taskIdx, runIdx, from, text: unicodeLogText(rng, maxTextChars * 2), hasMore: rng.bool() })
          } else if (kindIdx === 3) {
            ops.push({ kind: 'takeMark', mode: rng.int(0, 3), taskIdx })
          } else if (kindIdx === 4) ops.push({ kind: 'remove', taskIdx })
          else ops.push({ kind: 'clear' })
        }
        return ops
      },
      *shrink(ops) {
        if (ops.length === 0) return
        yield []
        yield ops.slice(0, Math.max(1, Math.floor(ops.length / 2)))
      },
    }
  }
  function applyWinOp(w: SshLogWindows, m: WindowModel, op: WinOp): void {
    if (op.kind === 'push') {
      const t = LOG_TASKS[op.taskIdx]!
      const r = LOG_RUNS[op.runIdx]!
      w.push(t, r, op.from, op.text, op.remoteBytes)
      m.push(t, r, op.from, op.text, op.remoteBytes)
    } else if (op.kind === 'adopt') {
      const t = LOG_TASKS[op.taskIdx]!
      const r = LOG_RUNS[op.runIdx]!
      w.adopt(t, r, op.startOffset)
      m.adopt(t, r, op.startOffset)
    } else if (op.kind === 'replay') {
      const t = LOG_TASKS[op.taskIdx]!
      const r = LOG_RUNS[op.runIdx]!
      w.replay(t, r, op.from, op.text, op.hasMore)
      m.replay(t, r, op.from, op.text, op.hasMore)
    } else if (op.kind === 'takeMark') {
      const d = w.take()
      const ids = op.mode === 0 ? d.delivered : op.mode === 1 ? d.delivered.slice(0, 1) : op.mode === 2 ? d.delivered.filter((_, i) => i % 2 === 0) : [LOG_TASKS[op.taskIdx]!]
      w.markDelivered(ids)
      m.markDelivered(ids)
    } else if (op.kind === 'remove') {
      w.remove(LOG_TASKS[op.taskIdx]!)
      m.remove(LOG_TASKS[op.taskIdx]!)
    } else {
      w.clear()
      m.clear()
    }
  }
  // SUT: SshLogWindows.push, SshLogWindows.adopt, SshLogWindows.cursor, SshLogWindows.take
  it('operator pushing overlapping and out-of-order log chunks dedupes bytes and isolates cursors by card and run', () => {
    // Given
    const opsArb = winOpArb([75, 15, 0, 10, 0, 0], 60)
    // When
    const report = forAll(opsArb, (ops) => {
      const cardBudget = ops.length > 10 ? 300 : 256
      const w = new SshLogWindows(cardBudget, 65536)
      const m = new WindowModel(cardBudget, 65536)
      for (const op of ops) {
        applyWinOp(w, m, op)
        assertWinSync(w, m)
      }
      // Then
      for (const t of LOG_TASKS) {
        const d = w.take()
        if (d.logs[t] !== undefined) {
          const win = d.logs[t]
          expect(win.endOffset - win.baseOffset).toBe(utf8Len(win.text))
          expect(hasLoneSurrogate(win.text)).toBe(false)
        }
      }
    }, { seed: 0x7a2001, runs: 160 })
    expect(report.passed).toBe(160)
    // When
    const w = new SshLogWindows(256, 65536)
    w.adopt('t0', 'r0', 10)
    w.push('t0', 'r0', 10, 'ab\u4e2d', 20)
    w.push('t0', 'r0', 12, '\u4e2dZ', 20)
    w.adopt('t0', 'r0', 999)
    // Then
    expect(w.cursor('t0', 'r0')).toBe(16)
    expect(w.cursor('t0', 'r1')).toBe(undefined)
    const exp0: SshLogDelivery = {
      logs: { t0: { runId: 'r0', baseOffset: 10, endOffset: 16, text: 'ab\u4e2dZ', truncated: true, hasMore: true } },
      delivered: ['t0'],
    }
    const got = w.take()
    expect(got).toEqual(exp0)
    expect(deliveryMatches(got, exp0)).toBe(true)
    const mutant1: SshLogDelivery = { logs: { t0: { ...exp0.logs.t0!, endOffset: 15 } }, delivered: ['t0'] }
    const mutant2: SshLogDelivery = { logs: { t0: { ...exp0.logs.t0!, text: 'ab\u4e2d\u4e2dZ' } }, delivered: ['t0'] }
    expect(deliveryMatches(mutant1, exp0)).toBe(false)
    expect(deliveryMatches(mutant2, exp0)).toBe(false)
  })
  // SUT: SshLogWindows.take, SshLogWindows.markDelivered, SshLogWindows.remove, SshLogWindows.pending
  it('operator publishing under a tight per-publish budget retains unmarked backlog and serves it later', () => {
    // Given
    const opsArb = winOpArb([42, 0, 10, 40, 8, 0], 120)
    // When
    const report = forAll(opsArb, (ops) => {
      const cardBudget = ops.length % 2 === 0 ? 256 : 512
      const pubBudget = [256, 600, 1200][ops.length % 3]!
      const w = new SshLogWindows(cardBudget, pubBudget)
      const m = new WindowModel(cardBudget, pubBudget)
      for (const op of ops) {
        applyWinOp(w, m, op)
        assertWinSync(w, m)
      }
      // Then
      const finalDelivery = w.take()
      expect(new Set(finalDelivery.delivered).size).toBe(finalDelivery.delivered.length)
      expect(Object.keys(finalDelivery.logs).slice().sort()).toEqual(finalDelivery.delivered.slice().sort())
    }, { seed: 0x7a2002, runs: 160 })
    expect(report.passed).toBe(160)
    // When
    const w = new SshLogWindows(256, 8192)
    w.push('t0', 'r0', 0, 'first', 5)
    w.push('t1', 'r0', 0, 'second', 6)
    const all = w.take()
    w.markDelivered(['t0'])
    w.remove('t1')
    // Then
    expect(all.delivered).toEqual(['t0', 't1'])
    expect(w.pending()).toBe(0)
    expect(w.take().delivered).toEqual([])
    const exp0 = all
    const m1w = { ...exp0.logs.t1! }
    const mutant1: SshLogDelivery = { logs: { t0: exp0.logs.t0!, t1: m1w }, delivered: ['t0'] }
    const mutant2: SshLogDelivery = { logs: { t0: { ...exp0.logs.t0!, baseOffset: 1 }, t1: m1w }, delivered: ['t0', 't1'] }
    expect(deliveryMatches(mutant1, exp0)).toBe(false)
    expect(deliveryMatches(mutant2, exp0)).toBe(false)
  })
  // SUT: SshLogWindows.replay, SshLogWindows.adopt, SshLogWindows.clear, SshLogWindows.cursor, byteLength
  it('operator replaying and adopting runs resets only the intended window while same-run adopt preserves cursor', () => {
    // Given
    const opsArb = winOpArb([10, 28, 42, 12, 4, 4], 120)
    // When
    const report = forAll(opsArb, (ops) => {
      const cardBudget = [0, 100, 255, 256, 300][ops.length % 5]!
      const pubBudget = [0, 512][ops.length % 2]!
      const w = new SshLogWindows(cardBudget, pubBudget)
      const m = new WindowModel(cardBudget, pubBudget)
      for (const op of ops) {
        applyWinOp(w, m, op)
        assertWinSync(w, m)
      }
      // Then
      for (const t of LOG_TASKS) {
        for (const r of LOG_RUNS) expect(w.cursor(t, r)).toBe(m.cursor(t, r))
      }
    }, { seed: 0x7a2003, runs: 160 })
    expect(report.passed).toBe(160)
    // When
    const w2 = new SshLogWindows(0, 0)
    w2.replay('t0', 'r0', 5, '\u4e2d'.repeat(100), false)
    // Then
    expect(w2.cursor('t0', 'r0')).toBe(260)
    expect(w2.pending()).toBe(1)
    const rw = w2.take().logs.t0!
    expect(byteLength(rw.text)).toBe(255)
    expect(rw.endOffset).toBe(260)
    expect(rw.baseOffset).toBe(5)
    expect(rw.text).toBe('\u4e2d'.repeat(85))
    expect(rw.truncated).toBe(true)
    expect(rw.hasMore).toBe(true)
    const exp0 = w2.take()
    expect(deliveryMatches(exp0, exp0)).toBe(true)
    // When
    w2.markDelivered(['t0'])
    w2.adopt('t0', 'r0', 999)
    // Then
    expect(w2.pending()).toBe(0)
    expect(w2.cursor('t0', 'r0')).toBe(260)
    // When
    w2.adopt('t0', 'r1', 77)
    // Then
    expect(w2.cursor('t0', 'r1')).toBe(77)
    expect(w2.cursor('t0', 'r0')).toBe(undefined)
    // When
    w2.clear()
    // Then
    expect(w2.cursor('t0', 'r1')).toBe(undefined)
    const mutant1: SshLogDelivery = { logs: {}, delivered: ['t0'] }
    const mutant2: SshLogDelivery = { logs: { t0: { ...exp0.logs.t0!, endOffset: 258 } }, delivered: ['t0'] }
    expect(deliveryMatches(mutant1, exp0)).toBe(false)
    expect(deliveryMatches(mutant2, exp0)).toBe(false)
  })
  // SUT: SshLogWindows constructor budgets, SshLogWindows.push remoteBytes/truncated, byteLength
  it('operator pushing multibyte logs across tiny budgets gets whole-character windows and consistent byte offsets', () => {
    // Given
    const opsArb = winOpArb([85, 0, 0, 15, 0, 0], 150)
    const gen: Arbitrary<{ card: number; pub: number; ops: WinOp[] }> = {
      generate(rng, size) {
        return { card: rng.pick([0, 1, 255, 256, 257, 263, 511, 513]), pub: rng.pick([0, 100, 256, 300, 1024, 8192]), ops: opsArb.generate(rng, size) }
      },
      *shrink(v) {
        if (v.card !== 256) yield { ...v, card: 256 }
        for (const ops of opsArb.shrink!(v.ops)) yield { ...v, ops }
      },
    }
    // When
    const report = forAll(gen, ({ card, pub, ops }) => {
      const w = new SshLogWindows(card, pub)
      const m = new WindowModel(card, pub)
      for (const op of ops) {
        applyWinOp(w, m, op)
        assertWinSync(w, m)
      }
      // Then
      const d = w.take()
      for (const key of Object.keys(d.logs)) {
        const win = d.logs[key]!
        expect(byteLength(win.text)).toBe(utf8Len(win.text))
        expect(byteLength(win.text)).toBe(win.endOffset - win.baseOffset)
        expect(hasLoneSurrogate(win.text)).toBe(false)
        expect(byteLength(win.text)).toBeLessThanOrEqual(Math.max(256, card))
        if ('truncated' in win) {
          expect(win.truncated).toBe(true)
          expect(win.hasMore).toBe(true)
        } else expect('hasMore' in win).toBe(false)
      }
    }, { seed: 0x7a2004, runs: 160 })
    expect(report.passed).toBe(160)
    // When
    const w = new SshLogWindows(256, 1024)
    w.push('t0', 'r0', 0, '\u4e2d\u6587\u{1F600}', 10)
    const got = w.take()
    // Then
    const exp0: SshLogDelivery = { logs: { t0: { runId: 'r0', baseOffset: 0, endOffset: 10, text: '\u4e2d\u6587\u{1F600}' } }, delivered: ['t0'] }
    expect(got).toEqual(exp0)
    expect(deliveryMatches(got, exp0)).toBe(true)
    const mutant1: SshLogDelivery = { logs: { t0: { ...exp0.logs.t0!, endOffset: 11 } }, delivered: ['t0'] }
    const mutant2: SshLogDelivery = { logs: { t0: { ...exp0.logs.t0!, truncated: true, hasMore: true } }, delivered: ['t0'] }
    expect(deliveryMatches(mutant1, exp0)).toBe(false)
    expect(deliveryMatches(mutant2, exp0)).toBe(false)
  })
  // SUT: admitRuns, normalizePerHostCap
  it('operator scheduling mixed enqueue, complete, cancel and tick ops enforces per-host cap, FIFO and cancellation', () => {
    // Given
    type QOp = { kind: 'enqueue' | 'tick' | 'complete' | 'cancel'; hostIdx: number; startedAt: number; tag: string }
    const qArb: Arbitrary<{ cap: number; ops: QOp[] }> = {
      generate(rng, size) {
        const n = rng.int(12, Math.min(42, 16 + Math.floor(size / 3)))
        const ops: QOp[] = Array.from({ length: n }, (_, i) => ({
          kind: rng.pick<QOp['kind']>(['enqueue', 'enqueue', 'tick', 'tick', 'complete', 'cancel']),
          hostIdx: rng.int(0, 2),
          startedAt: rng.pick([0, 1, 2, -5, 100, Number.MAX_SAFE_INTEGER, rng.int(0, 10)]),
          tag: 'r' + i,
        }))
        return { cap: rng.pick([0, 1, 2, 3, 16, 20, 2.7]), ops }
      },
      *shrink(v) {
        if (v.ops.length > 4) yield { ...v, ops: v.ops.slice(0, Math.max(4, Math.floor(v.ops.length / 2))) }
      },
    }
    // When
    const report = forAll(qArb, ({ cap, ops }) => {
      const queued: SshQueueEntry[][] = [[], [], []]
      const running: SshQueueEntry[][] = [[], [], []]
      const cancelled = new Set<string>()
      const capNorm = normalizePerHostCap(cap)
      const tickHost = (h: number): void => {
        let guard = 0
        while (guard < 100) {
          guard += 1
          const got = admitRuns(queued[h]!.slice().reverse(), running[h]!.length, cap)
          const exp = admissionRef(queued[h]!, running[h]!.length, cap)
          expect(admissionMatches(got, exp)).toBe(true)
          expect(got).toEqual(exp)
          const batchSeen = new Set<string>()
          for (const s of exp.start) {
            expect(cancelled.has(s.runId)).toBe(false)
            for (const w of queued[h]!) {
              const before = w.startedAt < s.startedAt || (w.startedAt === s.startedAt && w.runId < s.runId)
              if (before) expect(batchSeen.has(w.runId)).toBe(true)
            }
            batchSeen.add(s.runId)
          }
          const startIds = new Set(exp.start.map(e => e.runId))
          queued[h] = queued[h]!.filter(e => !startIds.has(e.runId))
          running[h] = [...running[h]!, ...exp.start]
          expect(running[h]!.length).toBeLessThanOrEqual(capNorm)
          if (exp.start.length === 0) break
        }
        expect(guard).toBeLessThan(100)
      }
      // Then
      for (const op of ops) {
        const h = op.hostIdx
        if (op.kind === 'enqueue') queued[h]!.push({ taskId: 'task-' + op.tag, runId: op.tag + '-h' + h, startedAt: op.startedAt })
        if (op.kind === 'tick') {
          const others = [0, 1, 2].filter(x => x !== h)
          const beforeQ = others.map(x => queued[x]!.slice())
          tickHost(h)
          expect(others.map(x => queued[x]!)).toEqual(beforeQ)
        }
        if (op.kind === 'complete' && running[h]!.length > 0) running[h]!.splice(0, 1)
        if (op.kind === 'cancel') {
          const victim = queued[h]!.shift() ?? running[h]!.shift()
          if (victim !== undefined) cancelled.add(victim.runId)
        }
        for (let x = 0; x < 3; x += 1) expect(running[x]!.length).toBeLessThanOrEqual(capNorm)
      }
    }, { seed: 0x7a3001, runs: 150 })
    expect(report.passed).toBe(150)
    const entries: SshQueueEntry[] = [
      { taskId: 't1', runId: 'a', startedAt: 5 },
      { taskId: 't2', runId: 'b', startedAt: 5 },
      { taskId: 't3', runId: 'c', startedAt: 1 },
    ]
    const expSample = admissionRef(entries, 1, 2)
    expect(admissionMatches(admitRuns(entries, 1, 2), expSample)).toBe(true)
    expect(expSample.start.map(e => e.runId)).toEqual(['c'])
    const mutant1: SshAdmission = { start: expSample.start, waiting: expSample.waiting.slice().reverse() }
    const mutant2: SshAdmission = { start: [...expSample.start, expSample.waiting[0]!], waiting: expSample.waiting.slice(1) }
    expect(admissionMatches(mutant1, expSample)).toBe(false)
    expect(admissionMatches(mutant2, expSample)).toBe(false)
  })
  // SUT: admitRuns, normalizePerHostCap
  it('operator admitting permuted frozen queues with duplicate task ids gets order-independent exact partition', () => {
    // Given
    const gen: Arbitrary<{ entries: SshQueueEntry[]; perm: number[]; running: number; cap: number }> = {
      generate(rng) {
        const n = rng.int(0, 22)
        const entries = Array.from({ length: n }, (_, i) => ({ taskId: 'task-' + rng.int(0, 3), runId: 'r' + i, startedAt: rng.pick([0, 1, -1, 5, Number.MAX_SAFE_INTEGER]) }))
        const perm = Array.from({ length: n }, (_, i) => i)
        for (let i = n - 1; i > 0; i -= 1) {
          const j = rng.int(0, i)
          const tmp = perm[i]!
          perm[i] = perm[j]!
          perm[j] = tmp
        }
        return { entries, perm, running: rng.pick([-5, 0, 0.9, 1, 1.9, 2.5, 16, 30]), cap: rng.pick([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -3, 0, 1, 2.7, 16.9, 50]) }
      },
      *shrink(v) {
        const k = Math.floor(v.entries.length / 2)
        if (k < v.entries.length) yield { ...v, entries: v.entries.slice(0, k), perm: Array.from({ length: k }, (_, i) => i) }
      },
    }
    // When
    const report = forAll(gen, ({ entries, perm, running, cap }) => {
      const frozen = Object.freeze(entries.map(e => Object.freeze({ ...e })))
      const snapshot = entries.map(e => ({ ...e }))
      const got = admitRuns(frozen, running, cap)
      const exp = admissionRef(entries, running, cap)
      // Then
      expect(admissionMatches(got, exp)).toBe(true)
      expect(got).toEqual(exp)
      expect(frozen).toEqual(snapshot)
      expect(got.start.length).toBe(Math.min(entries.length, freeSlotsRef(running, cap)))
      expect([...got.start, ...got.waiting].map(e => e.runId).sort()).toEqual(entries.map(e => e.runId).sort())
      expect(admitRuns(perm.map(i => frozen[i]!), running, cap)).toEqual(got)
      expect(normalizePerHostCap(cap)).toBe(normCapRef(cap))
    }, { seed: 0x7a3002, runs: 160 })
    expect(report.passed).toBe(160)
    const entries0: SshQueueEntry[] = [{ taskId: 'a', runId: 'r1', startedAt: 1 }, { taskId: 'a', runId: 'r2', startedAt: 2 }, { taskId: 'b', runId: 'r3', startedAt: 3 }]
    const expSample = admissionRef(entries0, 0, 2)
    expect(admissionMatches(admitRuns(entries0, 0, 2), expSample)).toBe(true)
    const mutant1: SshAdmission = { start: expSample.start.slice().reverse(), waiting: expSample.waiting }
    const mutant2: SshAdmission = { start: [...expSample.start, ...expSample.waiting], waiting: [] }
    expect(admissionMatches(mutant1, expSample)).toBe(false)
    expect(admissionMatches(mutant2, expSample)).toBe(false)
  })
  function hostPayloadMatches(got: HostSshPayload | undefined, exp: HostSshPayload): boolean {
    if (got === undefined || Object.prototype.hasOwnProperty.call(got, 'version')) return false
    if (got.updatedAt !== exp.updatedAt || got.history.length !== exp.history.length) return false
    for (let i = 0; i < got.history.length; i += 1) {
      if (JSON.stringify(got.history[i]) !== JSON.stringify(exp.history[i])) return false
    }
    if ((got.target !== undefined) !== (exp.target !== undefined)) return false
    if ((got.activeRun !== undefined) !== (exp.activeRun !== undefined)) return false
    if ((got.pending !== undefined) !== (exp.pending !== undefined)) return false
    return JSON.stringify(got.target) === JSON.stringify(exp.target)
      && JSON.stringify(got.activeRun) === JSON.stringify(exp.activeRun)
      && JSON.stringify(got.pending) === JSON.stringify(exp.pending)
  }

  // SUT: writeHostPayload, readHostPayload, HOST_HISTORY_LIMIT
  it('operator writing and reading host payloads strips version, keeps optional omission and caps history at twenty', () => {
    // Given
    const gen: Arbitrary<{ input: HostSshPayload; now: number }> = {
      generate(rng, size) {
        const input = hostPayloadGen(rng)
        if (input.history.length > Math.max(4, Math.floor(size / 3))) input.history = input.history.slice(0, Math.max(4, Math.floor(size / 3)))
        return { input, now: rng.pick([0, -1, Number.MAX_SAFE_INTEGER, rng.int(0, 1000000)]) }
      },
      *shrink(v) {
        yield { ...v, input: { ...v.input, history: v.input.history.slice(0, 2), target: undefined, pending: undefined } }
      },
    }
    // When
    const report = forAll(gen, ({ input, now }) => {
      const written = writeHostPayload(input, now)
      const got = readHostPayload(JSON.parse(JSON.stringify(written)))
      const exp = payloadReadRef(input, now)
      // Then
      expect(Object.prototype.hasOwnProperty.call(written, 'target')).toBe(true)
      expect(Object.prototype.hasOwnProperty.call(written, 'activeRun')).toBe(true)
      expect(Object.prototype.hasOwnProperty.call(written, 'pending')).toBe(true)
      expect(written.version).toBe(1)
      expect(written.updatedAt).toBe(now)
      expect(hostPayloadMatches(got, exp)).toBe(true)
      expect(got).toEqual(exp)
      if (got === undefined) throw new Error('expected parsed host payload')
      expect('version' in got).toBe(false)
      expect(Object.keys(got).sort()).toEqual(Object.keys(exp).sort())
      expect(got.history === input.history).toBe(false)
      expect(readHostPayload(writeHostPayload(got, now))).toEqual(got)
    }, { seed: 0x7a4001, runs: 160 })
    expect(report.passed).toBe(160)
    expect(HOST_HISTORY_LIMIT).toBe(20)
    expect(readHostPayload(null)).toBe(undefined)
    expect(readHostPayload(42)).toBe(undefined)
    expect(readHostPayload([])).toBe(undefined)
    expect(readHostPayload({ version: 2, updatedAt: 1, history: [] })).toBe(undefined)
    expect(readHostPayload({ version: 1, updatedAt: Number.NaN, history: [] })).toBe(undefined)
    expect(readHostPayload({ version: 1, updatedAt: 1, history: 'bad' })).toBe(undefined)
    const fixedSample: HostSshPayload = { updatedAt: 10, history: [runRecordGen(createPrng(1)), runRecordGen(createPrng(2))] }
    const expSample = payloadReadRef(fixedSample, 77)
    expect(hostPayloadMatches(readHostPayload(writeHostPayload(fixedSample, 77)), expSample)).toBe(true)
    const mutant1 = { ...expSample, version: 1 } as unknown as HostSshPayload
    const mutant2: HostSshPayload = { ...expSample, updatedAt: expSample.updatedAt + 1 }
    expect(hostPayloadMatches(mutant1, expSample)).toBe(false)
    expect(hostPayloadMatches(mutant2, expSample)).toBe(false)
  })
  function refFindRun(m: HostSshPayload | undefined, runId: string): SshRunRecord | undefined {
    if (m === undefined) return undefined
    const candidates: SshRunRecord[] = []
    if (m.activeRun !== undefined) candidates.push(m.activeRun)
    for (const r of m.history) candidates.push(r)
    for (const r of candidates) if (r.runId === runId) return r
    return undefined
  }

  function findMatches(got: SshRunRecord | undefined, exp: SshRunRecord | undefined): boolean {
    if (got === undefined || exp === undefined) return got === exp
    return got.runId === exp.runId && got.phase === exp.phase && JSON.stringify(got) === JSON.stringify(exp)
  }

  // SUT: findRun, withActiveRun, withSettledRun
  it('operator activating and settling colliding run ids resolves active run first and preserves unrelated payload fields', () => {
    // Given
    const gen: Arbitrary<{ base: HostSshPayload; ops: Array<{ settle: boolean; run: SshRunRecord }> }> = {
      generate(rng, size) {
        const count = rng.int(5, Math.min(24, 10 + Math.floor(size / 5)))
        const ops = Array.from({ length: count }, () => {
          const run = { ...runRecordGen(rng), runId: 'run-' + rng.int(0, 4) }
          return { settle: rng.bool(0.45), run }
        })
        return { base: hostPayloadGen(rng), ops }
      },
      *shrink(v) {
        if (v.ops.length > 1) yield { ...v, ops: v.ops.slice(0, Math.max(1, Math.floor(v.ops.length / 2))) }
      },
    }
    // When
    const report = forAll(gen, ({ base, ops }) => {
      let cur = base
      let model: HostSshPayload = JSON.parse(JSON.stringify(base))
      for (const op of ops) {
        const beforeActive = cur.activeRun
        const next = op.settle ? withSettledRun(cur, op.run) : withActiveRun(cur, op.run)
        // Then
        expect(next.target).toEqual(cur.target)
        expect(next.pending).toEqual(cur.pending)
        expect(next.updatedAt).toBe(cur.updatedAt)
        expect(cur.activeRun).toBe(beforeActive)
        if (op.settle) {
          expect(Object.prototype.hasOwnProperty.call(next, 'activeRun')).toBe(false)
          const hist = model.history.filter(r => r.runId !== op.run.runId)
          const combined = [...hist, op.run]
          const nextModel: HostSshPayload = { updatedAt: model.updatedAt, history: combined.slice(Math.max(0, combined.length - 20)) }
          if (cur.target !== undefined) nextModel.target = cur.target
          if (cur.pending !== undefined) nextModel.pending = cur.pending
          model = nextModel
          expect(next.history).toEqual(model.history)
        } else {
          model = { ...model, activeRun: op.run, history: [...model.history] }
          expect(next.activeRun).toBe(op.run)
        }
        cur = next
        for (const id of [op.run.runId, cur.activeRun?.runId ?? 'none', ...cur.history.slice(-3).map(r => r.runId), 'missing-' + op.run.runId]) {
          const expFound = refFindRun(model, id)
          expect(findRun(cur, id)).toEqual(expFound)
          expect(findMatches(findRun(cur, id), expFound)).toBe(true)
          if (cur.activeRun !== undefined && cur.activeRun.runId === id) expect(findRun(cur, id)).toBe(cur.activeRun)
        }
      }
    }, { seed: 0x7a4003, runs: 160 })
    expect(report.passed).toBe(160)
    expect(findRun(undefined, 'run-0')).toBe(undefined)
    const expSample: SshRunRecord = { runId: 'r1', phase: 'running', startedAt: 100, sessionId: 'sess-live' }
    expect(findMatches(expSample, expSample)).toBe(true)
    const mutant1: SshRunRecord = { runId: 'r1', phase: 'queued', startedAt: 50 }
    const mutant2 = undefined
    expect(findMatches(mutant1, expSample)).toBe(false)
    expect(findMatches(mutant2, expSample)).toBe(false)
  })
  // SUT: lastActivity
  it('operator reading mixed NDJSON activity lines gets the latest tool, assistant text or result with bounded detail', () => {
    // Given
    const gen = activityTextArb
    // When
    const report = forAll(gen, (text) => {
      const got = lastActivity(text)
      const exp = refLastActivity(text)
      // Then
      expect(activityMatches(got, exp)).toBe(true)
      expect(got).toEqual(exp)
      expect(got === undefined ? 0 : got.detail.length).toBeLessThanOrEqual(160)
      expect(got !== undefined && Object.prototype.hasOwnProperty.call(got, 'name')).toBe(exp !== undefined && exp.kind === 'tool_use')
    }, { seed: 0x7a5001, runs: 200 })
    expect(report.passed).toBe(200)
    expect(lastActivity('')).toBe(undefined)
    expect(lastActivity('not json\n{"type":"assistant"}')).toBe(undefined)
    const toolText = JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: '  echo  hi  ' } }] } })
    expect(lastActivity(toolText)).toEqual({ kind: 'tool_use', name: 'Bash', detail: ' echo hi ' })
    const priorityText = JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Read', input: { command: '', file_path: '/f', path: '/p' } }] } })
    expect(lastActivity(priorityText)).toEqual({ kind: 'tool_use', name: 'Read', detail: '/f' })
    const longText = JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'x'.repeat(175) }] } })
    const expSample: SshActivity = { kind: 'assistant', detail: 'x'.repeat(160) }
    expect(lastActivity(longText)).toEqual(expSample)
    expect(activityMatches(lastActivity(longText), expSample)).toBe(true)
    const mutant1: SshActivity = { kind: 'assistant', detail: 'x'.repeat(161) }
    const mutant2: SshActivity = { kind: 'tool_use', name: 'Bash', detail: expSample.detail }
    expect(activityMatches(mutant1, expSample)).toBe(false)
    expect(activityMatches(mutant2, expSample)).toBe(false)
  })
  // SUT: readLogAnswer, tailStart
  it('operator parsing filtered log replies computes exact stats, whole-line cap cuts, line counts and tail cursor', () => {
    // Given
    const gen = logQueryArb
    // When
    const report = forAll(gen, ({ stdout, query }) => {
      const got = readLogAnswer(stdout, query)
      const exp = refReadLogAnswer(stdout, query)
      // Then
      expect(logAnswerMatches(got, exp)).toBe(true)
      expect(got).toEqual(exp)
      expect(utf8Len(got.text)).toBeLessThanOrEqual(capOfQuery(query.maxBytes))
      for (const lines of [0, 1, 5, 40, 1000]) {
        expect(tailStart({ rawBytes: 0, lines, bytes: 0 }, query.tail === undefined ? 40 : query.tail)).toBe(tailStartRef(lines, query.tail === undefined ? 40 : query.tail))
      }
      for (const tail of [-5, 0, 1, 2.7, 40]) {
        expect(tailStart({ rawBytes: 0, lines: 5, bytes: 0 }, tail)).toBe(tailStartRef(5, tail))
      }
    }, { seed: 0x7a5002, runs: 200 })
    expect(report.passed).toBe(200)
    const plainQuery: SshLogQuery = { file: 'f', tail: 2 }
    const expSample = refReadLogAnswer('stats 100 10 80\nl1\nl2\n', plainQuery)
    expect(readLogAnswer('stats 100 10 80\nl1\nl2\n', plainQuery)).toEqual(expSample)
    expect(expSample).toEqual({ stats: { rawBytes: 100, lines: 10, bytes: 80 }, text: 'l1\nl2\n', lines: 2, more: false })
    expect(readLogAnswer('stats 100 10 80\nabcdef\nxyz\n', { file: 'f', maxBytes: 5, tail: 10 })).toEqual({
      stats: { rawBytes: 100, lines: 10, bytes: 80 }, text: '', lines: 0, more: true,
    })
    expect(tailStart({ rawBytes: 0, lines: 50, bytes: 0 }, 20)).toBe(31)
    expect(logAnswerMatches(readLogAnswer('stats 100 10 80\nl1\nl2\n', plainQuery), expSample)).toBe(true)
    const mutant1 = { ...expSample, lines: 3 }
    const mutant2 = { ...expSample, more: true }
    expect(logAnswerMatches(mutant1, expSample)).toBe(false)
    expect(logAnswerMatches(mutant2, expSample)).toBe(false)
  })
})
