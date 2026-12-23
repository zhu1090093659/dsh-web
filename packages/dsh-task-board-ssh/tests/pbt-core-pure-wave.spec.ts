import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { describe, expect, it } from 'vitest'
import { createPrng, forAll, type Arbitrary, type Prng } from '../../../shared/testing/pbt.ts'
import { posixPathForShell, posixShellAvailable, runPosixSh } from '../../../shared/testing/posix-shell.ts'
import { SSH_ACTION_NAMES, parseSshActionRequest } from '../src/core/action.ts'
import {
  LAUNCHER_VERBS,
  agentScript,
  buildLauncherCommand,
  buildRunFileCommands,
  buildStatusAndTailCommand,
  parseLauncherStatus,
  parseStatusAndTailOutput,
  type LauncherRunState,
  type LauncherStatus,
  type LauncherVerb,
} from '../src/core/launcher.ts'
import { parseSshTarget } from '../src/core/target.ts'
import { parseSshSettings } from '../src/host/settings.ts'

const KNOWN_STATES = new Set<string>(['running', 'exited', 'cancelled', 'lost', 'missing', 'not-running'])
const AGENT_KINDS = new Set<string>(['dsh', 'claude', 'codex', 'custom'])
const PLACEHOLDERS = new Set<string>(['prompt_file', 'cwd', 'session'])
const SQ = String.fromCharCode(39)
const BS = String.fromCharCode(92)
const NUL = String.fromCharCode(0)
const DASH_REASON = 'must not start with "-": git reads a leading dash as an option, not as a word'
const REF_REASON = 'must be a valid git branch name without whitespace or control characters'
const TAIL_TAG = '\n__dsh_tb_ssh_status_tail__\n'

const oracleMatches = (got: unknown, expected: unknown): boolean => isDeepStrictEqual(got, expected)

function isWs(code: number): boolean {
  if (code === 0x09 || code === 0x0a || code === 0x0b || code === 0x0c || code === 0x0d || code === 0x20) return true
  if (code === 0xa0 || code === 0x1680 || code === 0x2028 || code === 0x2029 || code === 0x202f) return true
  if (code === 0x205f || code === 0x3000 || code === 0xfeff) return true
  return code >= 0x2000 && code <= 0x200a
}

function trimStr(text: string): string {
  let start = 0
  let end = text.length
  while (start < end && isWs(text.charCodeAt(start))) start += 1
  while (end > start && isWs(text.charCodeAt(end - 1))) end -= 1
  return text.slice(start, end)
}

function hasWs(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) if (isWs(text.charCodeAt(i))) return true
  return false
}

function isAlnum(code: number): boolean {
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122)
}

function isLowerUnder(code: number): boolean {
  return (code >= 97 && code <= 122) || code === 95
}

function isHostAlias(text: string): boolean {
  if (text.length < 1 || text.length > 128 || !isAlnum(text.charCodeAt(0))) return false
  for (let i = 1; i < text.length; i += 1) {
    const c = text.charCodeAt(i)
    if (!isAlnum(c) && c !== 0x2e && c !== 0x5f && c !== 0x2d) return false
  }
  return true
}

function isSafeRef(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const c = text.charCodeAt(i)
    if (c <= 0x1f || c === 0x7f || isWs(c)) return false
    switch (text[i]) {
      case '~': case '^': case ':': case '?': case '*': case '[': case BS: return false
      default: break
    }
  }
  return !(text.includes('..') || text.includes('@{') || text.startsWith('/') || text.endsWith('/') || text.endsWith('.') || text.endsWith('.lock') || text.includes('//'))
}

function isPlainObj(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function refQuote(value: string): string {
  let out = SQ
  for (let i = 0; i < value.length; i += 1) out += value[i] === SQ ? SQ + BS + SQ + SQ : value[i]
  return out + SQ
}
function oracleTemplateProblem(template: string): string | undefined {
  if (trimStr(template).length === 0) return 'the template must not be empty'
  if (template.length > 2048) return 'the template must be at most 2048 characters'
  if (template.includes(NUL)) return 'the template must not contain a NUL byte'
  for (let i = 0; i < template.length; i += 1) {
    if (template[i] !== '{') continue
    let j = i + 1
    while (j < template.length && isLowerUnder(template.charCodeAt(j))) j += 1
    if (j > i + 1 && template[j] === '}') {
      const name = template.slice(i + 1, j)
      if (!PLACEHOLDERS.has(name)) return 'unknown placeholder {' + name + '} (accepted: {prompt_file}, {cwd}, {session})'
      i = j
    }
  }
  if (!template.includes('{prompt_file}')) return 'the start template must reference {prompt_file}'
  return undefined
}

type Issue = { path: string; message: string }

function oracleReadText(value: unknown, path: string, issues: Issue[]): string | undefined {
  if (typeof value !== 'string') {
    issues.push({ path, message: 'must be a string' })
    return undefined
  }
  if (value.length === 0) {
    issues.push({ path, message: 'must not be empty' })
    return undefined
  }
  if (value.length > 2048) {
    issues.push({ path, message: 'must be at most 2048 characters' })
    return undefined
  }
  return value
}

function oracleRejectKeys(value: Record<string, unknown>, allowed: string[], path: string, issues: Issue[]): void {
  const set = new Set(allowed)
  for (const key of Object.keys(value)) {
    if (!set.has(key)) issues.push({ path: path === '' ? key : path + '.' + key, message: 'unknown field (accepted: ' + allowed.join(', ') + ')' })
  }
}
function oracleDecimalToken(raw: string | undefined): number | undefined {
  if (raw === undefined || raw.length === 0) return undefined
  let i = raw.charCodeAt(0) === 45 ? 1 : 0
  if (i >= raw.length) return undefined
  for (; i < raw.length; i += 1) {
    const c = raw.charCodeAt(i)
    if (c < 48 || c > 57) return undefined
  }
  const value = Number(raw)
  return Number.isSafeInteger(value) ? value : undefined
}

function oracleLauncherStatus(output: string): LauncherStatus {
  const lines = trimStr(output).split('\n')
  let line = ''
  for (const part of lines) {
    if (trimStr(part).length > 0) {
      line = part
      break
    }
  }
  const tokens: string[] = []
  let pos = 0
  while (pos < line.length) {
    while (pos < line.length && isWs(line.charCodeAt(pos))) pos += 1
    const start = pos
    while (pos < line.length && !isWs(line.charCodeAt(pos))) pos += 1
    if (pos > start) tokens.push(line.slice(start, pos))
  }
  const fields = new Map<string, string>()
  for (const token of tokens) {
    const sep = token.indexOf('=')
    if (sep <= 0) continue
    fields.set(token.slice(0, sep), token.slice(sep + 1))
  }
  const state = fields.get('state')
  if (state === undefined || !KNOWN_STATES.has(state)) return { state: 'unknown' }
  const status: LauncherStatus = { state: state as LauncherRunState }
  const pid = oracleDecimalToken(fields.get('pid'))
  if (pid !== undefined && pid > 0) status.pid = pid
  const exitCode = oracleDecimalToken(fields.get('exit'))
  if (exitCode !== undefined) status.exitCode = exitCode
  const bytes = oracleDecimalToken(fields.get('bytes'))
  if (bytes !== undefined && bytes >= 0) status.bytes = bytes
  const started = fields.get('started')
  if (started === '1') status.started = true
  if (started === '0') status.started = false
  return status
}
function oracleParseAgent(value: unknown, path: string, issues: Issue[]): Record<string, unknown> | undefined {
  if (!isPlainObj(value)) { issues.push({ path, message: 'must be an object' }); return undefined }
  oracleRejectKeys(value, ['kind', 'command', 'resumeCommand'], path, issues)
  const kind = typeof value.kind === 'string' && AGENT_KINDS.has(value.kind) ? value.kind : undefined
  if (kind === undefined) { issues.push({ path: path + '.kind', message: 'must be one of: dsh, claude, codex, custom' }); return undefined }
  if (kind !== 'custom') {
    if (value.command !== undefined || value.resumeCommand !== undefined) {
      issues.push({ path, message: 'command templates apply to kind "custom" only' })
      return undefined
    }
    return { kind }
  }
  const command = oracleReadText(value.command, path + '.command', issues)
  const resume = value.resumeCommand === undefined ? undefined : oracleReadText(value.resumeCommand, path + '.resumeCommand', issues)
  if (command === undefined) {
    issues.push({ path: path + '.command', message: 'a custom agent needs a start template' })
    return undefined
  }
  const cp = oracleTemplateProblem(command)
  if (cp !== undefined) { issues.push({ path: path + '.command', message: cp }); return undefined }
  if (resume !== undefined) {
    const rp = oracleTemplateProblem(resume)
    if (rp !== undefined) { issues.push({ path: path + '.resumeCommand', message: rp }); return undefined }
  }
  return resume === undefined ? { kind, command } : { kind, command, resumeCommand: resume }
}

function oracleParseWorkspace(value: unknown, path: string, issues: Issue[]): Record<string, unknown> | undefined {
  if (!isPlainObj(value)) { issues.push({ path, message: 'must be an object' }); return undefined }
  if (value.kind === 'in-place') {
    oracleRejectKeys(value, ['kind', 'path'], path, issues)
    const p = oracleReadText(value.path, path + '.path', issues)
    if (p === undefined) return undefined
    if (!p.startsWith('/') || p.includes(NUL) || p.includes('\n') || p.includes('\r')) {
      issues.push({ path: path + '.path', message: 'must be an absolute remote path' })
      return undefined
    }
    return { kind: 'in-place', path: p }
  }
  if (value.kind === 'git') {
    oracleRejectKeys(value, ['kind', 'source'], path, issues)
    const source = oracleParseGitSource(value.source, path + '.source', issues)
    return source === undefined ? undefined : { kind: 'git', source }
  }
  issues.push({ path: path + '.kind', message: 'must be "in-place" or "git"' })
  return undefined
}
function oracleParseGitSource(value: unknown, path: string, issues: Issue[]): Record<string, unknown> | undefined {
  if (!isPlainObj(value)) { issues.push({ path, message: 'must be an object' }); return undefined }
  if (value.kind === 'url') {
    oracleRejectKeys(value, ['kind', 'url', 'base'], path, issues)
    const url = oracleReadText(value.url, path + '.url', issues)
    const base = value.base === undefined ? undefined : oracleReadText(value.base, path + '.base', issues)
    if (url === undefined) return undefined
    if (url.startsWith('-')) { issues.push({ path: path + '.url', message: DASH_REASON }); return undefined }
    if (url.includes(NUL)) { issues.push({ path: path + '.url', message: 'must not contain NUL bytes' }); return undefined }
    if (hasWs(url)) { issues.push({ path: path + '.url', message: 'must not contain whitespace' }); return undefined }
    if (base !== undefined && base.startsWith('-')) { issues.push({ path: path + '.base', message: DASH_REASON }); return undefined }
    if (base !== undefined && !isSafeRef(base)) { issues.push({ path: path + '.base', message: REF_REASON }); return undefined }
    return base === undefined ? { kind: 'url', url } : { kind: 'url', url, base }
  }
  if (value.kind === 'workspace') {
    oracleRejectKeys(value, ['kind', 'workspaceId'], path, issues)
    const wid = oracleReadText(value.workspaceId, path + '.workspaceId', issues)
    if (wid === undefined) return undefined
    if (wid.includes(NUL)) { issues.push({ path: path + '.workspaceId', message: 'must not contain NUL bytes' }); return undefined }
    return { kind: 'workspace', workspaceId: wid }
  }
  issues.push({ path: path + '.kind', message: 'must be "url" or "workspace"' })
  return undefined
}

type OracleTargetVerdict = { ok: true; value: unknown } | { ok: false; errors: Issue[] }

function oracleTargetResult(value: unknown): OracleTargetVerdict {
  const issues: Issue[] = []
  if (!isPlainObj(value)) return { ok: false, errors: [{ path: '', message: 'must be an object' }] }
  oracleRejectKeys(value, ['mode', 'host', 'agent', 'workspace'], '', issues)
  if (value.mode !== 'direct' && value.mode !== 'proxy') issues.push({ path: 'mode', message: 'must be "direct" or "proxy"' })
  if (typeof value.host !== 'string' || !isHostAlias(value.host)) {
    issues.push({ path: 'host', message: 'must be a dshSsh host alias (letters, digits, dots, hyphens, underscores)' })
  }
  const agent = oracleParseAgent(value.agent, 'agent', issues)
  const workspace = oracleParseWorkspace(value.workspace, 'workspace', issues)
  if (issues.length > 0 || agent === undefined || workspace === undefined) return { ok: false, errors: issues }
  return { ok: true, value: { mode: value.mode, host: value.host, agent, workspace } }
}
const ACTION_NAME_SET = new Set<string>(['run', 'cancel', 'follow-up', 'rework', 'set-target', 'refresh'])

function oracleReadActionId(value: unknown, path: string, issues: Issue[], required: boolean): string | undefined {
  if (value === undefined) {
    if (required) issues.push({ path, message: 'is required' })
    return undefined
  }
  if (typeof value !== 'string') {
    issues.push({ path, message: 'must be a string' })
    return undefined
  }
  const text = trimStr(value)
  if (text.length === 0) { issues.push({ path, message: 'must not be empty' }); return undefined }
  if (text.length > 128) { issues.push({ path, message: 'must be at most 128 characters' }); return undefined }
  if (hasWs(text)) { issues.push({ path, message: 'must not contain whitespace' }); return undefined }
  return text
}

function oracleReadActionMessage(value: unknown, path: string, issues: Issue[]): string | undefined {
  if (typeof value !== 'string') {
    issues.push({ path, message: 'must be a string' })
    return undefined
  }
  if (trimStr(value).length === 0) { issues.push({ path, message: 'must not be empty' }); return undefined }
  if (value.length > 4000) { issues.push({ path, message: 'must be at most 4000 characters' }); return undefined }
  return value
}

function oracleActionFailure(issues: Issue[]): unknown {
  return { ok: false, errors: issues }
}

function oracleParseAction(value: unknown): unknown {
  const issues: Issue[] = []
  if (!isPlainObj(value)) return oracleActionFailure([{ path: '', message: 'must be an object' }])
  oracleRejectKeys(value, ['extensionId', 'action', 'taskId', 'payload'], '', issues)
  if (value.extensionId !== 'ssh') issues.push({ path: 'extensionId', message: 'must be "ssh"' })
  const action = typeof value.action === 'string' && ACTION_NAME_SET.has(value.action) ? value.action : undefined
  if (action === undefined) {
    issues.push({ path: 'action', message: 'must be one of: run, cancel, follow-up, rework, set-target, refresh' })
    return oracleActionFailure(issues)
  }
  const payload = value.payload === undefined ? {} : value.payload
  if (!isPlainObj(payload)) {
    issues.push({ path: 'payload', message: 'must be an object' })
    return oracleActionFailure(issues)
  }
  const taskId = oracleReadActionId(value.taskId, 'taskId', issues, action !== 'refresh')
  if (action === 'run' || action === 'cancel') {
    oracleRejectKeys(payload, [], 'payload', issues)
    if (issues.length > 0) return oracleActionFailure(issues)
    return { ok: true, value: { action, taskId } }
  }
  if (action === 'follow-up') {
    oracleRejectKeys(payload, ['text'], 'payload', issues)
    const text = oracleReadActionMessage(payload.text, 'payload.text', issues)
    if (issues.length > 0) return oracleActionFailure(issues)
    return { ok: true, value: { action, taskId, text } }
  }
  if (action === 'rework') {
    oracleRejectKeys(payload, ['instructions'], 'payload', issues)
    const instructions = oracleReadActionMessage(payload.instructions, 'payload.instructions', issues)
    if (issues.length > 0) return oracleActionFailure(issues)
    return { ok: true, value: { action, taskId, instructions } }
  }
  if (action === 'set-target') {
    oracleRejectKeys(payload, ['target'], 'payload', issues)
    const parsed = oracleTargetResult(payload.target)
    if (parsed.ok) {
      if (issues.length > 0) return oracleActionFailure(issues)
      return { ok: true, value: { action, taskId, target: parsed.value } }
    }
    for (const issue of parsed.errors) {
      issues.push({ path: issue.path === '' ? 'payload.target' : 'payload.target.' + issue.path, message: issue.message })
    }
    return oracleActionFailure(issues)
  }
  oracleRejectKeys(payload, ['runId', 'offset'], 'payload', issues)
  const runId = oracleReadActionId(payload.runId, 'payload.runId', issues, false)
  let offset: number | undefined
  if (payload.offset !== undefined) {
    if (typeof payload.offset !== 'number' || !Number.isInteger(payload.offset) || payload.offset < 0) {
      issues.push({ path: 'payload.offset', message: 'must be a non-negative integer' })
    } else {
      offset = payload.offset
    }
  }
  if (issues.length > 0) return oracleActionFailure(issues)
  const refresh: Record<string, unknown> = { action: 'refresh' }
  if (taskId !== undefined) refresh.taskId = taskId
  if (runId !== undefined) refresh.runId = runId
  if (offset !== undefined) refresh.offset = offset
  return { ok: true, value: refresh }
}
function readCfgField(field: unknown, fallback: unknown): unknown {
  if (field === undefined || field === null) return fallback
  if (typeof field === 'object' && typeof (field as { get?: unknown }).get === 'function') {
    return (field as { get: () => unknown }).get()
  }
  return field
}

function oracleCap(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 2
  const truncated = Math.trunc(value)
  if (truncated < 1) return 1
  if (truncated > 16) return 16
  return truncated
}

type Templates = { command: string; resumeCommand?: string }

function oracleCmdRow(row: unknown): { kind: string; templates: Templates } | undefined {
  if (typeof row !== 'object' || row === null) return undefined
  const record = row as Record<string, unknown>
  const kindText = String(record.kind)
  const command = typeof record.command === 'string' ? record.command : ''
  const resume = typeof record.resumeCommand === 'string' ? record.resumeCommand : ''
  if (!AGENT_KINDS.has(kindText) || trimStr(command).length === 0) return undefined
  if (oracleTemplateProblem(command) !== undefined) return undefined
  if (trimStr(resume).length !== 0 && oracleTemplateProblem(resume) !== undefined) return undefined
  const templates: Templates = { command }
  if (trimStr(resume).length !== 0) templates.resumeCommand = resume
  return { kind: kindText, templates }
}

function oracleParseSettings(config: unknown): Record<string, unknown> {
  const source = typeof config === 'object' && config !== null ? config as Record<string, unknown> : {}
  const agent = readCfgField(source.defaultAgent, 'dsh')
  const mode = readCfgField(source.defaultMode, 'direct')
  const host = readCfgField(source.defaultHost, '')
  const rows = readCfgField(source.agentCommands, [])
  const agentCommands: Record<string, Templates> = {}
  if (Array.isArray(rows)) {
    for (const row of rows) {
      const parsed = oracleCmdRow(row)
      if (parsed !== undefined) agentCommands[parsed.kind] = parsed.templates
    }
  }
  const hostTrim = typeof host === 'string' ? trimStr(host) : ''
  const agentText = String(agent)
  const defaultHost = typeof host === 'string' && isHostAlias(hostTrim) ? hostTrim : ''
  return {
    enabled: readCfgField(source.enabled, true) !== false,
    defaultHost,
    defaultAgent: AGENT_KINDS.has(agentText) ? agentText : 'dsh',
    defaultMode: mode === 'proxy' ? 'proxy' : 'direct',
    perHostCap: oracleCap(readCfgField(source.perHostCap, 2)),
    agentCommands,
  }
}
const HOSTILE_PIECES = ['a', 'Z', '0', ' ', '   ', '\t', '\n', '\r', '-', '--', '/', '.', '..', '~', '^', ':', '*', '?', '[', BS, SQ, '"', '$', String.fromCharCode(96), ';', '|', '&', '(', ')', NUL, '\u00a0', '中', String.fromCodePoint(0x1f680), '@{', '{', '}', '.lock']

function joinPieces(rng: Prng, pool: readonly string[], minLen: number, maxLen: number): string {
  const len = rng.int(minLen, maxLen)
  let out = ''
  for (let i = 0; i < len; i += 1) out += rng.pick(pool)
  return out
}

function strArb(minLen: number, maxLen: number, pool: readonly string[]): Arbitrary<string> {
  return {
    generate: (rng) => joinPieces(rng, pool, minLen, maxLen),
    *shrink(value) {
      if (value.length <= minLen) return
      if (minLen === 0) yield ''
      const half = value.slice(0, Math.max(minLen, Math.floor(value.length / 2)))
      if (half !== value) yield half
      if (minLen === 0) yield value.slice(1)
    },
  }
}

function statusToken(rng: Prng): string {
  const kind = rng.pick([0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 7, 8, 9, 10, 11])
  switch (kind) {
    case 0: return rng.pick([String(rng.int(1, 1000000)), '42', '9007199254740991'])
    case 1: return rng.pick(['0x10', '0X1F', '-0x1a', '0x0', '0xffff'])
    case 2: return rng.pick(['2e3', '1E5', '1e+3', '2e-1', '1.5e2'])
    case 3: return rng.pick(['9007199254740993', '9007199254740992', '-9007199254740993', '999999999999999999999'])
    case 4: return rng.pick(['01', '0012', '000', '00', '-01', '0009007199254740993'])
    case 5: return rng.pick(['0', '-0', '-1', '-99', '-9007199254740991'])
    case 6: return rng.pick(['1.5', '1.0', '+1', '1_000', '0b10', '0o17', 'Infinity', 'NaN', '', '--1', '-', '1-'])
    case 7: return rng.pick(['9007199254740990', '9007199254740991', '9007199254740992', '2147483648', '4294967296', '-2147483648'])
    case 8: return (rng.bool(0.3) ? '-' : '') + joinPieces(rng, ['0', '1', '2', '7', '8', '9'], 0, 22)
    case 9: return rng.pick([' 12', '12 ', '\t1', '\u00a01', '=5'])
    case 10: return rng.pick([String.fromCharCode(0x661, 0x662), String.fromCharCode(0xff11), String.fromCharCode(0x2212) + '1'])
    default: return rng.pick(['true', 'false', 'yes', '0x', 'e3'])
  }
}

const statusTokenArb: Arbitrary<string> = {
  generate: (rng) => statusToken(rng),
  *shrink(value) {
    if (value !== '0') yield '0'
    if (value.length > 1) yield value.slice(0, value.length - 1)
  },
}
const TEXT_PIECES = HOSTILE_PIECES.filter(p => !p.includes(NUL))

function isHex8(text: string): boolean {
  if (text.length !== 8) return false
  for (let i = 0; i < text.length; i += 1) {
    const c = text.charCodeAt(i)
    if (!((c >= 48 && c <= 57) || (c >= 97 && c <= 102))) return false
  }
  return true
}

function isScriptInState(scriptPath: string, stateDir: string): boolean {
  const prefix = stateDir + '/runner-'
  return scriptPath.startsWith(prefix) && scriptPath.endsWith('.sh') && scriptPath.length === prefix.length + 11 && isHex8(scriptPath.slice(prefix.length, prefix.length + 8))
}

function oracleParseStatusAndTail(output: string, offset: number): unknown {
  const idx = output.indexOf(TAIL_TAG)
  if (idx === -1) return undefined
  const text = output.slice(idx + TAIL_TAG.length)
  return { status: oracleLauncherStatus(output.slice(0, idx)), text, bytes: offset + Buffer.byteLength(text, 'utf8') }
}

// runPosixSh normalizes CRLF script text, so carry literal carriage returns through a shell variable.
function keepRawCarriageReturns(script: string): string {
  return "DSH_TEST_CR=$(printf '\\r')\n" + script.replace(/\r/g, "'\"$DSH_TEST_CR\"'")
}

function runSh(script: string, extraEnv?: Record<string, string>): string {
  const result = runPosixSh(keepRawCarriageReturns(script), {
    maxBuffer: 16 * 1024 * 1024,
    ...(extraEnv === undefined ? {} : { env: extraEnv }),
  })
  expect(result.status).toBe(0)
  return result.stdout.toString('utf8')
}

type LaunchShape = { stateEnv: string; argcMatch: boolean; argCount: number; scriptOk: boolean; tail: string[] }

function throwsRange(fn: () => unknown): boolean {
  try {
    fn()
    return false
  } catch (err) {
    return err instanceof RangeError
  }
}

const PRINTF_NUL = "printf '%s" + BS + "0'"

describe('task-board ssh core pure wave properties', () => {
  it('operator reading launcher status pid tokens rejects hex scientific unsafe and non-positive integers', () => {
    // SUT: parseLauncherStatus
    // Given malformed and boundary decimal tokens across pid bytes and exit fields
    const tokens = ['0x10', '0X1f', '-0x10', '2e3', '1e+3', '9007199254740993', '9007199254740992', '-9007199254740993', '-1', '0', '-0', '01', '0012', '+1', '1.5', '1_000', '0b101', '', 'NaN', '--1', '-', '9007199254740991', '123']
    const matrix: Array<{ real: LauncherStatus; expected: LauncherStatus }> = []
    for (const token of tokens) for (const field of ['pid', 'bytes', 'exit']) {
      const line = 'state=running ' + field + '=' + token
      matrix.push({ real: parseLauncherStatus(line), expected: oracleLauncherStatus(line) })
    }
    const gen: Arbitrary<{ first: string; second: string; duplicate: boolean; state: string }> = {
      generate(rng) {
        return {
          first: statusToken(rng),
          second: statusToken(rng),
          duplicate: rng.bool(0.35),
          state: rng.pick(['running', 'exited', 'cancelled', 'lost', 'missing', 'not-running', 'weird']),
        }
      },
      *shrink(value) {
        yield { ...value, duplicate: false }
        if (value.first !== '0') yield { ...value, first: '0' }
        if (value.second !== '1') yield { ...value, second: '1' }
      },
    }
    // When parsing each status line
    const report = forAll(gen, ({ first, second, duplicate, state }) => {
      const line = 'state=' + state + ' pid=' + first + (duplicate ? ' pid=' + second : '')
      const real = parseLauncherStatus(line)
      const expected = oracleLauncherStatus(line)
      expect(oracleMatches(real, expected)).toBe(true)
    }, { seed: 0x6b1501, runs: 220 })
    // Then every matrix row and random sample matches the strict decimal oracle
    for (const item of matrix) expect(oracleMatches(item.real, item.expected)).toBe(true)
    expect(report.passed).toBe(220)
    const exp = oracleLauncherStatus('state=running pid=12 bytes=34 started=1')
    const mutant1 = { state: 'running', pid: 16, bytes: 34, started: true }
    const mutant2 = { state: 'running', bytes: 34, started: true }
    expect(oracleMatches(mutant1, exp)).toBe(false)
    expect(oracleMatches(mutant2, exp)).toBe(false)
  })

  it('operator reading bytes exit and started fields applies field specific ranges and the known state gate', () => {
    // SUT: parseLauncherStatus
    // Given boundary tokens for bytes, exit and started alongside known and unknown states
    const startedTokens = [undefined, '0', '1', '00', '01', '2', 'true', 'false', '-1', ' 1', '']
    const states = ['running', 'exited', 'cancelled', 'lost', 'missing', 'not-running', 'unknown', 'RUNNING', '']
    const rows: Array<{ real: LauncherStatus; expected: LauncherStatus }> = []
    for (const state of states) for (const started of startedTokens) {
      const line = 'state=' + state + ' bytes=-0 exit=-143' + (started === undefined ? '' : ' started=' + started)
      rows.push({ real: parseLauncherStatus(line), expected: oracleLauncherStatus(line) })
    }
    // When parsing generated combinations of the three numeric and flag fields
    const gen = {
      generate(rng: Prng) {
        const parts = ['state=' + rng.pick(states)]
        if (rng.bool(0.85)) parts.push('bytes=' + statusToken(rng))
        if (rng.bool(0.85)) parts.push('exit=' + statusToken(rng))
        if (rng.bool(0.8)) parts.push('started=' + rng.pick(startedTokens.slice(1)))
        return parts.join(rng.pick([' ', '  ', '\t', '\r\n']))
      },
      *shrink(value: string) {
        yield value.split(' ')[0] ?? ''
        if (value.length > 4) yield value.slice(0, 12)
      },
    }
    const report = forAll(gen, (line) => {
      const real = parseLauncherStatus(line)
      const expected = oracleLauncherStatus(line)
      expect(oracleMatches(real, expected)).toBe(true)
    }, { seed: 0x6b1502, runs: 220 })
    // Then negative bytes and hex or scientific tokens are ignored while negative exit codes survive
    for (const row of rows) expect(oracleMatches(row.real, row.expected)).toBe(true)
    expect(report.passed).toBe(220)
    const exp = oracleLauncherStatus('state=exited exit=-2 bytes=0 started=0')
    const mutant1 = { state: 'exited', bytes: 0, started: false }
    const mutant2 = { state: 'exited', exitCode: -2, bytes: 0, started: true }
    expect(oracleMatches(mutant1, exp)).toBe(false)
    expect(oracleMatches(mutant2, exp)).toBe(false)
  })

  it('operator feeding multiline status output reads the first non-blank line with last duplicate key winning', () => {
    // SUT: parseLauncherStatus
    // Given leading blank lines CRLF unicode spaces duplicate keys and trailing noise lines
    const prefixes = ['', '\n', '   \n', '\t\r\n  \n', '\u00a0\n']
    const noiseLines = ['noise without equals', 'state=exited pid=999', '\t\nstate=running', '=emptykey']
    const lines: string[] = []
    for (const prefix of prefixes) for (const noise of noiseLines) {
      lines.push(prefix + '  state=bogus state=running pid=7 meta=a=b started=0 \r\n' + noise)
    }
    const rawRows = lines.map(line => ({ real: parseLauncherStatus(line), expected: oracleLauncherStatus(line) }))
    // When parsing generated multi-line token streams
    const tokenPool = ['state=running', 'state=exited', 'state=bogus', 'pid=3', 'pid=0x10', 'bytes=9', 'started=1', 'started=0', '=5', 'pid', 'a=b=c', '  ', '\u00a0', '\t', '\r']
    const gen = {
      generate(rng: Prng) {
        const head = rng.pick(['', '\n', '   \n', '\u00a0\n'])
        const body = Array.from({ length: rng.int(1, 8) }, () => rng.pick(tokenPool)).join(rng.pick([' ', '\t', '\u00a0']))
        return head + body + '\n' + rng.pick(noiseLines)
      },
      *shrink(value: string) {
        if (value.length > 0) yield value.slice(0, Math.floor(value.length / 2))
        yield 'state=running'
      },
    }
    const report = forAll(gen, (output) => {
      const real = parseLauncherStatus(output)
      const expected = oracleLauncherStatus(output)
      expect(oracleMatches(real, expected)).toBe(true)
    }, { seed: 0x6b1503, runs: 220 })
    // Then framing and token splitting match the independent line model and unknown state drops fields
    for (const row of rawRows) expect(oracleMatches(row.real, row.expected)).toBe(true)
    expect(report.passed).toBe(220)
    const exp = oracleLauncherStatus('state=bogus pid=9')
    const mutant1 = { state: 'unknown', pid: 9 }
    const mutant2 = { state: 'running' }
    expect(oracleMatches(mutant1, exp)).toBe(false)
    expect(oracleMatches(mutant2, exp)).toBe(false)
  })

  it('operator pinning git urls and branches gets exact issue paths and option dash priority before whitespace or NUL', () => {
    // SUT: parseSshTarget
    // Given weighted URL and branch families covering leading dashes blanks control chars and git ref syntax
    const urlArb: Arbitrary<string> = {
      generate(rng) {
        const pool = rng.pick([0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 6, 7])
        if (pool === 0) return rng.pick(['https://example.com/team/repo.git', 'git@example.com:team/repo.git', 'ssh://git@host:2222/a.git', 'host:path/repo.git', 'a=b'])
        if (pool === 1) return rng.pick(['--upload-pack=touch /x', '-oProxyCommand=x', '-', '--'])
        if (pool === 2) return rng.pick([' --upload-pack=x', '  -x', '\t-foo', '\n-x', '\r--x', '\u00a0-x'])
        if (pool === 3) return rng.pick(['https://x' + NUL + 'y', '-dash' + NUL, ' \u0000 -x', 'https://x' + NUL + ' y'])
        if (pool === 4) return rng.pick(['https://exa mple.com/r', 'a\tb', 'a\nb', 'a\rb', 'a\u00a0b', 'git@example.com:repo.git\n'])
        if (pool === 5) return rng.pick(['', '   ', '\t\n', 'x'.repeat(2049)])
        if (pool === 6) return rng.pick(['https://user:pw@example.com/a.git', 'file:///srv/repo.git', '中'.repeat(680)])
        return joinPieces(rng, ['a', 'b', '/', ':', '?', '@', '.', '-', '_', '~', ' ', '\t', '\n', NUL], 0, 14)
      },
      *shrink(value) {
        if (value.length > 0) yield value.slice(0, Math.max(1, Math.floor(value.length / 2)))
      },
    }
    const basePool = [undefined, 'main', 'release/2.0', 'feature/x', '中文分支', 'a]b', '--upload-pack=x', '-b', '-', ' -x', '\t-b', 'a..b', 'a~b', 'a^b', 'a:b', 'a b', 'a@{b}', 'a*b', 'a?b', 'a[b', 'a' + BS + 'b', 'a\u00a0b', '/abs', 'a/', 'a.', 'x.lock', 'a.lock/b', 'a//b', '', '   ', 'x'.repeat(2049)]
    const gen: Arbitrary<Record<string, unknown>> = {
      generate(rng) {
        const url = urlArb.generate(rng, 50)
        const hasBase = rng.bool(0.72)
        const base = rng.pick(basePool)
        const source: Record<string, unknown> = { kind: 'url', url }
        if (hasBase) source.base = base
        if (rng.bool(0.15)) source.extra = 'x'
        return { mode: 'direct', host: 'build-box', agent: { kind: 'dsh' }, workspace: { kind: 'git', source } }
      },
      *shrink(value) {
        const ws = value.workspace as Record<string, unknown>
        yield { ...value, workspace: { ...ws, source: { kind: 'url', url: 'https://example.com/r.git' } } }
      },
    }
    // When parsing every generated git target
    const report = forAll(gen, (input) => {
      const real = parseSshTarget(input)
      const expected = oracleTargetResult(input)
      expect(oracleMatches(real, expected)).toBe(true)
    }, { seed: 0x6b1504, runs: 250 })
    // Then verdicts match the full oracle and dash refusal precedes whitespace diagnostics
    expect(report.passed).toBe(250)
    const dashLine = parseSshTarget({ mode: 'direct', host: 'build-box', agent: { kind: 'dsh' }, workspace: { kind: 'git', source: { kind: 'url', url: '--upload-pack=x y' + NUL } } })
    const exp = { ok: false, errors: [{ path: 'workspace.source.url', message: DASH_REASON }] }
    expect(dashLine).toStrictEqual(exp)
    const mutant1 = { ok: false, errors: [{ path: 'workspace.source.url', message: 'must not contain whitespace' }] }
    const mutant2 = { ok: false, errors: [{ path: 'workspace.source.url', message: 'must not contain NUL bytes' }] }
    expect(oracleMatches(mutant1, exp)).toBe(false)
    expect(oracleMatches(mutant2, exp)).toBe(false)
  })

  it('operator parsing complete ssh targets accumulates exact ordered issues across host agent and workspace', () => {
    // SUT: parseSshTarget
    // Given targets combining hostile hosts modes agent templates paths workspace sources and unknown keys
    const hosts = ['build-box', 'a.b-c_d', 'A1', '-bad', '.x', '_x', 'a b', '', 'a'.repeat(128), 'a'.repeat(129), '中']
    const paths = ['/work/dir', '/abs path', '/a\tb', 'rel/path', '/a' + NUL + 'b', '/a\nb', '/a\rb', '/', '', '   ']
    const commands = ['cat {prompt_file}', ' {prompt_file} ', '', '   ', 'run {bad}', 'run {foo-bar}', '{{prompt_file}}', 'run', 'x'.repeat(2049), NUL + '{prompt_file}']
    const gen: Arbitrary<Record<string, unknown>> = {
      generate(rng) {
        const kind = rng.pick(['dsh', 'claude', 'codex', 'custom', 'bogus'])
        const agent: Record<string, unknown> = { kind }
        if (rng.bool(0.5)) agent.command = rng.pick(commands)
        if (rng.bool(0.4)) agent.resumeCommand = rng.pick(commands)
        if (rng.bool(0.12)) agent.surprise = 1
        const wKind = rng.pick(['in-place', 'git', 'bogus'])
        let workspace: Record<string, unknown>
        if (wKind === 'in-place') workspace = { kind: wKind, path: rng.pick(paths) }
        else if (wKind === 'git') {
          const source = rng.bool(0.5)
            ? { kind: 'workspace', workspaceId: rng.pick(['ws 1', 'ws1', '', 'a' + NUL]) }
            : { kind: 'url', url: 'https://example.com/r.git', base: rng.pick(['main', '-b', 'a..b', '']) }
          workspace = { kind: wKind, source }
        } else workspace = { kind: wKind }
        const out: Record<string, unknown> = { mode: rng.pick(['direct', 'proxy', 'other']), host: rng.pick(hosts), agent, workspace }
        if (rng.bool(0.2)) out.extraTop = true
        return out
      },
      *shrink(value) {
        yield { ...value, extraTop: undefined }
      },
    }
    // When parsing each complete target
    const report = forAll(gen, (input) => {
      const real = parseSshTarget(input)
      const expected = oracleTargetResult(input)
      expect(oracleMatches(real, expected)).toBe(true)
    }, { seed: 0x6b1505, runs: 250 })
    // Then full verdicts match the independent model and multiple issues are all preserved
    expect(report.passed).toBe(250)
    const fixed = { mode: 'bogus', host: '-bad', agent: { kind: 'dsh' }, workspace: { kind: 'in-place', path: 'rel' } }
    const exp = oracleTargetResult(fixed)
    if (exp.ok) throw new Error('fixture target must be rejected')
    expect(exp.errors).toHaveLength(3)
    expect(oracleMatches(parseSshTarget(fixed), exp)).toBe(true)
    const mutant1 = { ok: false, errors: exp.errors.slice(0, 2) }
    const mutant2 = { ok: true, value: fixed }
    expect(oracleMatches(mutant1, exp)).toBe(false)
    expect(oracleMatches(mutant2, exp)).toBe(false)
  })

  it('operator sending run cancel and malformed envelopes gets exact short circuit and trimmed task id semantics', () => {
    // SUT: parseSshActionRequest
    // Given envelopes mixing valid run cancel unknown actions non-object payloads and id boundaries
    const ids = [undefined, 'task-1', '  task-2  ', '', '   ', 'a b', '\u00a0a\u00a0', 'a\tb', 'x'.repeat(128), ' ' + 'x'.repeat(128) + ' ', 'x'.repeat(129), 123, null]
    const payloads = [undefined, {}, { extra: 1 }, null, [], 'str']
    const gen: Arbitrary<unknown> = {
      generate(rng) {
        if (rng.bool(0.1)) return rng.pick([null, [], 1, 'ssh', undefined, true])
        const env: Record<string, unknown> = { extensionId: rng.bool(0.85) ? 'ssh' : rng.pick(['other', undefined, 1]) }
        env.action = rng.pick(['run', 'run', 'cancel', 'cancel', ...SSH_ACTION_NAMES, 'bogus', '', undefined])
        const id = rng.pick(ids)
        if (id !== undefined || rng.bool(0.5)) env.taskId = id
        if (rng.bool(0.85)) env.payload = rng.pick(payloads)
        if (rng.bool(0.15)) env.surprise = 'k'
        return env
      },
      *shrink(value) {
        if (value !== null && typeof value === 'object' && !Array.isArray(value)) yield { action: 'run', taskId: 't1' }
      },
    }
    // When parsing each envelope
    const report = forAll(gen, (input) => {
      const real = parseSshActionRequest(input)
      const expected = oracleParseAction(input)
      expect(oracleMatches(real, expected)).toBe(true)
      if (real.ok && (real.value.action === 'run' || real.value.action === 'cancel')) {
        const again = parseSshActionRequest({ extensionId: 'ssh', action: real.value.action, taskId: real.value.taskId })
        expect(oracleMatches(again, { ok: true, value: real.value })).toBe(true)
      }
    }, { seed: 0x6b1506, runs: 200 })
    // Then verdicts match the oracle and unknown actions skip taskId and payload validation
    expect(report.passed).toBe(200)
    const exp = { ok: true, value: { action: 'run', taskId: 't1' } }
    expect(oracleMatches(parseSshActionRequest({ extensionId: 'ssh', action: 'run', taskId: '  t1  ', payload: {} }), exp)).toBe(true)
    const mutant1 = { ok: true, value: { action: 'run', taskId: '  t1  ' } }
    const mutant2 = { ok: false, errors: [{ path: 'taskId', message: 'must be a string' }] }
    expect(oracleMatches(mutant1, exp)).toBe(false)
    expect(oracleMatches(mutant2, exp)).toBe(false)
  })

  it('operator sending follow-up and rework text preserves raw message bytes and enforces four thousand char cap', () => {
    // SUT: parseSshActionRequest
    // Given follow-up and rework payloads with padded blank oversized unicode and mistyped text
    const texts = ['hello', '  keep my padding \n', '   ', '', '中' + String.fromCodePoint(0x1f680) + ' text', 'x'.repeat(4000), 'x'.repeat(4001), '   ' + 'x'.repeat(4000), undefined, 123, null, ['a']]
    const gen = {
      generate(rng: Prng) {
        const action = rng.pick(['follow-up', 'follow-up', 'rework', 'rework', 'run'])
        const payload: Record<string, unknown> = {}
        if (rng.bool(0.85)) payload[action === 'rework' ? 'instructions' : 'text'] = rng.pick(texts)
        if (rng.bool(0.25)) payload[rng.pick(['text', 'instructions', 'extra'])] = rng.pick(texts)
        if (rng.bool(0.15)) payload.extra = true
        return { extensionId: 'ssh', action, taskId: rng.pick(['t1', ' t2 ']), payload }
      },
      *shrink(value: { action: string; payload: Record<string, unknown>; extensionId: string; taskId: string }) {
        yield { ...value, payload: {} }
      },
    }
    // When parsing each message action envelope
    const report = forAll(gen, (input) => {
      const real = parseSshActionRequest(input)
      const expected = oracleParseAction(input)
      expect(oracleMatches(real, expected)).toBe(true)
    }, { seed: 0x6b1507, runs: 200 })
    // Then only non-blank at-most-4000 raw strings pass and pass through without trimming
    expect(report.passed).toBe(200)
    const exp = oracleParseAction({ extensionId: 'ssh', action: 'follow-up', taskId: 't1', payload: { text: '  hi\n' } })
    expect(oracleMatches(parseSshActionRequest({ extensionId: 'ssh', action: 'follow-up', taskId: 't1', payload: { text: '  hi\n' } }), exp)).toBe(true)
    const mutant1 = { ok: true, value: { action: 'follow-up', taskId: 't1', text: 'hi' } }
    const mutant2 = { ok: false, errors: [{ path: 'payload.text', message: 'must be a string' }] }
    expect(oracleMatches(mutant1, exp)).toBe(false)
    expect(oracleMatches(mutant2, exp)).toBe(false)
  })

  it('operator setting an ssh target gets target issues prefixed under payload.target without losing envelope issues', () => {
    // SUT: parseSshActionRequest
    // Given set-target payloads carrying valid invalid or root-non-object targets plus unknown keys
    const targets = [null, 42, [], {}, { mode: 'bad', host: '-x' }, { mode: 'direct', host: 'ok-host', agent: { kind: 'dsh' }, workspace: { kind: 'in-place', path: '/srv/a' } }, { mode: 'direct', host: 'ok-host', agent: { kind: 'dsh' }, workspace: { kind: 'git', source: { kind: 'url', url: '-bad url' } } }]
    const gen = {
      generate(rng: Prng) {
        const payload: Record<string, unknown> = { target: rng.pick(targets) }
        if (rng.bool(0.5)) delete payload.target
        if (rng.bool(0.3)) payload.extra = 1
        return {
          extensionId: rng.bool(0.85) ? 'ssh' : 'other',
          action: rng.pick(['set-target', 'set-target', 'set-target', 'run']),
          taskId: rng.pick(['t1', '', 'bad id']),
          payload,
        }
      },
      *shrink(value: { payload: Record<string, unknown> }) {
        yield { ...value, payload: { target: null } }
      },
    }
    // When parsing each set-target envelope
    const report = forAll(gen, (input) => {
      const real = parseSshActionRequest(input)
      const expected = oracleParseAction(input)
      expect(oracleMatches(real, expected)).toBe(true)
    }, { seed: 0x6b1508, runs: 200 })
    // Then nested issues are prefixed with payload.target while root target errors use payload.target itself
    expect(report.passed).toBe(200)
    const exp = oracleParseAction({ extensionId: 'ssh', action: 'set-target', taskId: 't1', payload: { target: null } })
    expect(exp).toStrictEqual({ ok: false, errors: [{ path: 'payload.target', message: 'must be an object' }] })
    const mutant1 = { ok: false, errors: [{ path: 'payload.target.', message: 'must be an object' }] }
    const mutant2 = { ok: false, errors: [{ path: '', message: 'must be an object' }] }
    expect(oracleMatches(mutant1, exp)).toBe(false)
    expect(oracleMatches(mutant2, exp)).toBe(false)
  })

  it('operator sending refresh actions gets optional ids and non negative integer offsets round tripped', () => {
    // SUT: parseSshActionRequest
    // Given refresh envelopes with optional taskId runId and boundary offsets including unsafe integers
    const offsets = [undefined, 0, -0, 1, 4096, -1, -100, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '0', '10', null, Number.MAX_SAFE_INTEGER, 2 ** 53]
    const gen: Arbitrary<Record<string, unknown>> = {
      generate(rng) {
        const payload: Record<string, unknown> = {}
        const runId = rng.pick([undefined, 'run-1', ' run-2 ', '', '   ', 'r 1', 'x'.repeat(128), 'x'.repeat(129), 42])
        if (runId !== undefined || rng.bool(0.4)) payload.runId = runId
        const offset = rng.pick(offsets)
        if (offset !== undefined || rng.bool(0.3)) payload.offset = offset
        if (rng.bool(0.15)) payload.text = 'x'
        const env: Record<string, unknown> = { extensionId: 'ssh', action: 'refresh' }
        if (rng.bool(0.8)) env.taskId = rng.pick([undefined, 't1', ' t2 ', '', 'a b', 42])
        if (rng.bool(0.9)) env.payload = payload
        return env
      },
      *shrink() {
        yield { action: 'refresh', payload: {} }
      },
    }
    // When parsing each refresh envelope and re-parsing the accepted projection
    const report = forAll(gen, (input) => {
      const real = parseSshActionRequest(input)
      const expected = oracleParseAction(input)
      expect(oracleMatches(real, expected)).toBe(true)
      if (real.ok && real.value.action === 'refresh') {
        const payload: Record<string, unknown> = {}
        if (real.value.runId !== undefined) payload.runId = real.value.runId
        if (real.value.offset !== undefined) payload.offset = real.value.offset
        const again = parseSshActionRequest({ extensionId: 'ssh', action: 'refresh', taskId: real.value.taskId, payload })
        expect(oracleMatches(again, { ok: true, value: real.value })).toBe(true)
      }
    }, { seed: 0x6b1509, runs: 200 })
    // Then only non negative integer offsets and clean optional ids survive
    expect(report.passed).toBe(200)
    const exp = oracleParseAction({ extensionId: 'ssh', action: 'refresh', payload: { runId: ' r1 ', offset: 0 } })
    expect(exp).toStrictEqual({ ok: true, value: { action: 'refresh', runId: 'r1', offset: 0 } })
    const mutant1 = { ok: true, value: { action: 'refresh', runId: ' r1 ', offset: 0 } }
    const mutant2 = { ok: true, value: { action: 'refresh', offset: 0 } }
    expect(oracleMatches(mutant1, exp)).toBe(false)
    expect(oracleMatches(mutant2, exp)).toBe(false)
  })

  it('operator passing non object or volatile config values gets stable defaults and unwrapped references', () => {
    // SUT: parseSshSettings
    // Given primitive array nullish and volatile getter configs including getters returning undefined or null
    const scalarPool = [undefined, null, false, true, 0, 1, '', 'proxy', 'dsh', ' build-box ', 'claude']
    const wrap = (rng: Prng, value: unknown): unknown => rng.bool(0.5) ? { get: () => value } : value
    const gen: Arbitrary<unknown> = {
      generate(rng) {
        const kind = rng.int(0, 4)
        if (kind === 0) return rng.pick([null, undefined, 0, -1, Number.NaN, Number.POSITIVE_INFINITY, '', 'proxy', true, false])
        if (kind === 1) return rng.pick([[], ['dsh'], [1, 2]])
        if (kind === 2) return rng.pick([{}, { defaultMode: null }, { enabled: undefined, defaultHost: null, perHostCap: null }])
        const out: Record<string, unknown> = {}
        for (const key of ['enabled', 'defaultHost', 'defaultAgent', 'defaultMode', 'perHostCap']) {
          if (rng.bool(0.8)) out[key] = wrap(rng, rng.pick(scalarPool))
        }
        if (rng.bool(0.5)) out.agentCommands = wrap(rng, rng.pick([[], [{ kind: 'dsh', command: 'cat {prompt_file}' }], 'bad']))
        if (rng.bool(0.2)) out.defaultAgent = { get: 'not a function' }
        return out
      },
      *shrink(value) {
        if (typeof value === 'object' && value !== null) yield {}
      },
    }
    // When parsing each configuration value
    const report = forAll(gen, (config) => {
      const real = parseSshSettings(config)
      const expected = oracleParseSettings(config)
      expect(oracleMatches(real, expected)).toBe(true)
    }, { seed: 0x6b1510, runs: 200 })
    // Then non object inputs yield defaults and volatile getters supply live values
    expect(report.passed).toBe(200)
    const exp = oracleParseSettings(null)
    expect(exp).toStrictEqual({ enabled: true, defaultHost: '', defaultAgent: 'dsh', defaultMode: 'direct', perHostCap: 2, agentCommands: {} })
    expect(oracleMatches(parseSshSettings({ enabled: { get: () => false } }), { ...exp, enabled: false })).toBe(true)
    const mutant1 = { ...exp, perHostCap: 0 }
    const mutant2 = { ...exp, enabled: false }
    expect(oracleMatches(mutant1, exp)).toBe(false)
    expect(oracleMatches(mutant2, exp)).toBe(false)
  })

  it('operator reading scalar settings gets independent cap clamping mode fallback and host alias trimming', () => {
    // SUT: parseSshSettings
    // Given boundary floats infinities strings and whitespace hosts for every scalar setting field
    const caps = [-100, -1, 0, -0, 0.5, 1, 1.9, 2, 3.7, 15.9, 16, 16.1, 17, 999, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, '4', null, true, {}]
    const modes = ['proxy', 'direct', 'PROXY', ' proxy', 'other', '', null, undefined, 0, true, ['proxy']]
    const agents = ['dsh', 'claude', 'codex', 'custom', 'DSH', '', null, undefined, ['claude'], ['dsh', 'claude'], 123, {}]
    const hosts = ['build-box', ' build-box ', 'a.b-c_1', '-lead', '.dot', '_under', 'a b', 'a'.repeat(128), ' ' + 'a'.repeat(128) + ' ', 'a'.repeat(129), '', '   ', null, 123, '\u00a0host1\u00a0']
    const enabledVals = [true, false, null, undefined, 0, 1, '', 'false', '0', [], {}]
    // When parsing generated scalar combinations
    const report = forAll({
      generate(rng: Prng) {
        const capVal = rng.bool(0.25) ? statusTokenArb.generate(rng, 50) : rng.pick(caps)
        const modeVal = rng.pick(modes)
        return {
          perHostCap: rng.bool(0.3) ? { get: () => capVal } : capVal,
          defaultMode: rng.bool(0.2) ? { get: () => modeVal } : modeVal,
          defaultAgent: rng.pick(agents),
          defaultHost: rng.pick(hosts),
          enabled: rng.pick(enabledVals),
        }
      },
      *shrink(value: Record<string, unknown>) {
        yield { ...value, perHostCap: 2 }
      },
    }, (input) => {
      const real = parseSshSettings(input)
      const expected = oracleParseSettings(input)
      expect(oracleMatches(real, expected)).toBe(true)
    }, { seed: 0x6b1511, runs: 250 })
    // Then every field matches the standalone reference model without calling normalizePerHostCap
    expect(report.passed).toBe(250)
    const exp = oracleParseSettings({ perHostCap: 99.7, defaultMode: 'bogus', defaultHost: ' -bad ', enabled: 0 })
    expect(oracleMatches(parseSshSettings({ perHostCap: 99.7, defaultMode: 'bogus', defaultHost: ' -bad ', enabled: 0 }), exp)).toBe(true)
    expect(exp).toStrictEqual({ enabled: true, defaultHost: '', defaultAgent: 'dsh', defaultMode: 'direct', perHostCap: 16, agentCommands: {} })
    const mutant1 = { ...exp, perHostCap: 2 }
    const mutant2 = { ...exp, perHostCap: 100 }
    expect(oracleMatches(mutant1, exp)).toBe(false)
    expect(oracleMatches(mutant2, exp)).toBe(false)
  })

  it('operator supplying agent command rows filters dirty rows deduplicates by last valid row and round trips via config rows', () => {
    // SUT: parseSshSettings
    // Given clean malformed duplicate and non-array agentCommands collections
    const commands = ['dsh {prompt_file}', 'cat {prompt_file} {cwd} {session}', 'run {{prompt_file}}', 'echo {foo-bar} {prompt_file}', 'echo {Prompt} {prompt_file}', 'echo {bad} {prompt_file}', 'echo {cwd}', '   ', '', 'x'.repeat(2049), 'cat' + NUL + '{prompt_file}', '  {prompt_file}  ', 123]
    const resumes = [undefined, '', '   ', 'resume {session} {prompt_file}', ' resume {prompt_file} ', 'resume {bad}', 'resume {cwd}', null]
    const gen: Arbitrary<Record<string, unknown>> = {
      generate(rng) {
        const pickMode = rng.int(0, 5)
        if (pickMode === 0) return { agentCommands: rng.pick([null, {}, 'rows', 42, { dsh: { command: 'x {prompt_file}' } }]) }
        const rows: unknown[] = []
        const count = rng.int(0, 6)
        for (let i = 0; i < count; i += 1) {
          const shape = rng.int(0, 6)
          if (shape === 0) rows.push(rng.pick([null, undefined, 42, 'row', []]))
          else {
            const kind = rng.pick(['dsh', 'dsh', 'claude', 'codex', 'custom', 'bogus', ['dsh']])
            rows.push({ kind, command: rng.pick(commands), resumeCommand: rng.pick(resumes) })
          }
        }
        return { agentCommands: rows, defaultHost: rng.pick(['dev1', ' dev2 ']), perHostCap: rng.int(0, 20) }
      },
      *shrink(value) {
        const rows = Array.isArray(value.agentCommands) ? value.agentCommands.slice(0, 1) : value.agentCommands
        yield { ...value, agentCommands: rows }
      },
    }
    // When parsing twice once with reconstructed config rows and once with the runtime record
    const report = forAll(gen, (input) => {
      const first = parseSshSettings(input)
      const expected = oracleParseSettings(input)
      expect(oracleMatches(first, expected)).toBe(true)
      const rows = Object.entries(first.agentCommands).map(([kind, t]) => ({ kind, command: t.command, ...(t.resumeCommand !== undefined ? { resumeCommand: t.resumeCommand } : {}) }))
      const second = parseSshSettings({ ...input, agentCommands: rows })
      expect(oracleMatches(second, first)).toBe(true)
      expect(oracleMatches(parseSshSettings(first), { ...first, agentCommands: {} })).toBe(true)
    }, { seed: 0x6b1512, runs: 200 })
    // Then last valid row wins dirty rows never erase earlier rows and blank resume is omitted
    expect(report.passed).toBe(200)
    const fixed = { agentCommands: [{ kind: 'dsh', command: 'first {prompt_file}' }, { kind: 'dsh', command: 'bad {unknown}' }, { kind: 'dsh', command: 'last {prompt_file}', resumeCommand: '   ' }] }
    const exp = oracleParseSettings(fixed)
    expect(oracleMatches(parseSshSettings(fixed), exp)).toBe(true)
    expect(exp.agentCommands).toStrictEqual({ dsh: { command: 'last {prompt_file}' } })
    const mutant1 = { ...exp, agentCommands: { dsh: { command: 'first {prompt_file}' } } }
    const mutant2 = { ...exp, agentCommands: { dsh: { command: 'last {prompt_file}', resumeCommand: '   ' } } }
    expect(oracleMatches(mutant1, exp)).toBe(false)
    expect(oracleMatches(mutant2, exp)).toBe(false)
  })

  it.runIf(posixShellAvailable)('operator building launcher commands gets exact env and argv words back from a real sh for hostile paths', () => {
    // SUT: buildLauncherCommand
    // Given hostile state directories valid run ids and offset limit combinations across all verbs
    const dirPieces = ['srv', 'a b', 'q' + SQ + 's', 'dq' + String.fromCharCode(34), '$HOME', '$(printf nope)', '`printf nope`', BS, ';', '&', '|', '*', '?', '~', '中目录', String.fromCodePoint(0x1f680), '-flag', '\n']
    const makeCase = (rng: Prng) => {
      const stateDir = '/' + joinPieces(rng, dirPieces, 1, 4) + (rng.bool(0.2) ? '/' : '')
      const runId = rng.pick(['-r', '-run-1', 'run.' + rng.int(0, 9999), joinPieces(rng, ['a', 'Z', '0', '.', '_', '-'], 3, 30)])
      const verb: LauncherVerb = rng.pick(LAUNCHER_VERBS)
      const offset = rng.pick([undefined, 0, 1, 7, 65536, 2147483648])
      const limit = rng.pick([undefined, 1, 100, 1048576])
      let tail: string[]
      if (verb === 'tail') tail = [verb, runId, String(offset ?? 0), ...(limit === undefined ? [] : [String(limit)])]
      else if (verb === 'stderr') tail = [verb, runId, ...(limit === undefined ? [] : [String(limit)])]
      else tail = [verb, runId]
      return { stateDir, runId, verb, offset, limit, tail }
    }
    const results: Array<{ real: LaunchShape; expected: LaunchShape }> = []
    const stub = "sh() { printf '%s\\0' \"$TASK_BOARD_SSH_STATE\" \"$#\" \"$@\"; }"
    // When executing batches of twenty commands through an sh function that records env and argv
    for (let round = 0; round < 5; round += 1) {
      const rng = createPrng(0x6b1520 + round)
      const batch = Array.from({ length: 20 }, () => makeCase(rng))
      const commands = batch.map(c => buildLauncherCommand({ stateDir: c.stateDir, verb: c.verb, runId: c.runId, ...(c.offset === undefined ? {} : { offset: c.offset }), ...(c.limit === undefined ? {} : { limit: c.limit }) }))
      const tokens = runSh(stub + '\n' + commands.join('\n') + '\n').split(NUL)
      tokens.pop()
      let pos = 0
      for (const c of batch) {
        const argcText = tokens[pos + 1] ?? ''
        const argc = Number(argcText)
        const args = tokens.slice(pos + 2, pos + 2 + argc)
        const real: LaunchShape = { stateEnv: tokens[pos] ?? '', argcMatch: String(argc) === argcText, argCount: args.length, scriptOk: isScriptInState(args[0] ?? '', c.stateDir), tail: args.slice(1) }
        const expected: LaunchShape = { stateEnv: c.stateDir, argcMatch: true, argCount: c.tail.length + 1, scriptOk: true, tail: c.tail }
        results.push({ real, expected })
        pos += 2 + argc
      }
      expect(pos).toBe(tokens.length)
    }
    // Then all one hundred invocations round trip and invalid ids offsets limits or NUL paths throw RangeError
    expect(results).toHaveLength(100)
    for (const row of results) expect(oracleMatches(row.real, row.expected)).toBe(true)
    const badIds = ['', '.', '..', 'a/b', 'a b', 'a' + NUL + 'b', 'x'.repeat(129), '中文']
    expect(badIds.map(runId => throwsRange(() => buildLauncherCommand({ stateDir: '/s', verb: 'start', runId })))).toStrictEqual(badIds.map(() => true))
    expect(throwsRange(() => buildLauncherCommand({ stateDir: 'a' + NUL, verb: 'start', runId: 'r1' }))).toBe(true)
    expect(throwsRange(() => buildLauncherCommand({ stateDir: '/s', verb: 'tail', runId: 'r1', offset: -1 }))).toBe(true)
    expect(throwsRange(() => buildLauncherCommand({ stateDir: '/s', verb: 'stderr', runId: 'r1', limit: 0 }))).toBe(true)
    const exp = results[0]!.expected
    const mutant1: LaunchShape = { ...exp, stateEnv: exp.stateEnv + ' expanded' }
    const mutant2: LaunchShape = { ...exp, tail: [...exp.tail, 'injected'] }
    expect(oracleMatches(mutant1, exp)).toBe(false)
    expect(oracleMatches(mutant2, exp)).toBe(false)
  })

  it.runIf(posixShellAvailable)('operator combining status and tail commands gets delimiter separated output and exact utf8 byte offsets back', () => {
    // SUT: buildStatusAndTailCommand, parseStatusAndTailOutput
    // Given hostile state dirs and status or tail fixtures containing unicode and embedded tail tags
    const statusPool = ['state=running pid=42 bytes=0 started=1', 'state=exited exit=3 bytes=64', 'state=exited exit=-1 bytes=0', 'noise first line\nstate=running pid=9', '']
    const tailPool = ['abc', '中', String.fromCodePoint(0x1f680), ' ', '\n', '\r\n', SQ, '$x', TAIL_TAG]
    const dirPool = ['srv', 'a b', SQ, '$HOME', '中', ';', '*', '-x', String.fromCodePoint(0x1f600)]
    const root = mkdtempSync(join(tmpdir(), 'dsh-pbt-st-'))
    const outDir = join(root, 'out')
    mkdirSync(outDir)
    const combinedResults: Array<{ real: unknown; expected: unknown }> = []
    const realCalls: string[][] = []
    const expectedCalls: string[][] = []
    const stub = 'sh() { if [ "$2" = status ]; then cat "$FIXDIR/status-$3"; else cat "$FIXDIR/$3"; fi; ' + PRINTF_NUL + ' "$TASK_BOARD_SSH_STATE" "$2" "$3" "$4" "$5" >> "$OUTDIR/calls"; }'
    // When running five batches of twenty combined commands under sh and reading their output files
    try {
      for (let round = 0; round < 5; round += 1) {
        const rng = createPrng(0x6b1530 + round)
        const cases = Array.from({ length: 20 }, (_u, i) => {
          const runId = 'r' + round + '_' + i + '_' + rng.int(100, 999)
          const stateDir = '/' + joinPieces(rng, dirPool, 1, 3)
          const statusText = rng.pick(statusPool)
          const tailText = joinPieces(rng, tailPool, 0, 20)
          const offset = rng.pick([0, 5, 1024, 99999])
          const limit = rng.bool(0.6) ? rng.pick([1, 10, 4096]) : undefined
          writeFileSync(join(root, 'status-' + runId), statusText)
          writeFileSync(join(root, runId), tailText)
          const command = buildStatusAndTailCommand({ stateDir, runId, offset, ...(limit === undefined ? {} : { limit }) })
          return { runId, stateDir, tailText, offset, limit, statusText, command }
        })
        writeFileSync(join(outDir, 'calls'), '')
        runSh(stub + '\n' + cases.map(c => '{ ' + c.command + '; } > "$OUTDIR/o-' + c.runId + '"').join('\n') + '\n', { FIXDIR: posixPathForShell(root), OUTDIR: posixPathForShell(outDir) })
        for (const c of cases) {
          const out = readFileSync(join(outDir, 'o-' + c.runId), 'utf8')
          const expectedOut = c.statusText + TAIL_TAG + c.tailText
          expect(out).toBe(expectedOut)
          combinedResults.push({ real: parseStatusAndTailOutput(out, c.offset), expected: oracleParseStatusAndTail(expectedOut, c.offset) })
          expectedCalls.push([c.stateDir, 'status', c.runId, '', ''], [c.stateDir, 'tail', c.runId, String(c.offset), c.limit === undefined ? '' : String(c.limit)])
        }
        const tokens = readFileSync(join(outDir, 'calls'), 'utf8').split(NUL)
        tokens.pop()
        for (let i = 0; i < tokens.length; i += 5) realCalls.push(tokens.slice(i, i + 5))
      }
      // Then delimiter framing recorded argv and parsed utf8 byte counts all match the independent oracle
      expect(combinedResults).toHaveLength(100)
      for (const r of combinedResults) expect(oracleMatches(r.real, r.expected)).toBe(true)
      expect(oracleMatches(realCalls, expectedCalls)).toBe(true)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
    const rawArb = strArb(0, 24, ['state=running', 'pid=1', 'bytes=2', '\n', '\r\n', ' ', TAIL_TAG, '中', SQ])
    const pureReport = forAll(rawArb, (text) => {
      for (const off of [0, 5, 4096]) {
        expect(oracleMatches(parseStatusAndTailOutput(text, off), oracleParseStatusAndTail(text, off))).toBe(true)
      }
    }, { seed: 0x6b1531, runs: 160 })
    expect(pureReport.passed).toBe(160)
    expect(parseStatusAndTailOutput('no delimiter', 7)).toBe(undefined)
    const fixedOut = 'state=running pid=5 bytes=3' + TAIL_TAG + '  中\n'
    const exp = oracleParseStatusAndTail(fixedOut, 10) as { status: LauncherStatus; text: string; bytes: number }
    expect(oracleMatches(parseStatusAndTailOutput(fixedOut, 10), exp)).toBe(true)
    expect(exp.bytes).toBe(16)
    const mutant1 = { ...exp, bytes: exp.bytes - 1 }
    const mutant2 = { ...exp, text: exp.text.trim() }
    expect(oracleMatches(mutant1, exp)).toBe(false)
    expect(oracleMatches(mutant2, exp)).toBe(false)
  }, 25000)

  it.runIf(posixShellAvailable)('operator preparing run files through real sh writes exact prompt script cwd and spec bytes for hostile inputs', () => {
    // SUT: buildRunFileCommands, agentScript
    // Given hostile prompts commands stdinFile paths cwds and spec payloads without NUL bytes
    const suffixPool = [' ', 'a b', SQ, '$x', ';', '&', '中', '*', String.fromCharCode(34), '-', '.', '..']
    const localSuffixPool = process.platform === 'win32' ? suffixPool.filter(piece => piece !== '*' && piece !== String.fromCharCode(34)) : suffixPool
    const specPool = [null, 42, 'str' + SQ, { note: '中' + String.fromCodePoint(0x1f680), arr: [1, true, null] }, { k: 'v', nested: { a: 1 } }]
    const root = mkdtempSync(join(tmpdir(), 'dsh-pbt-rf-'))
    const shellRoot = posixPathForShell(root)
    type FilesShape = { prompt: string; cmd: string; cwd: string; specText: string; entries: string[] }
    const results: Array<{ real: FilesShape; expected: FilesShape }> = []
    const dirChecks: boolean[] = []
    // When executing four batches of twenty run-file command lists inside an isolated temp directory
    try {
      for (let round = 0; round < 4; round += 1) {
        const rng = createPrng(0x6b1540 + round)
        const batch = Array.from({ length: 20 }, (_u, i) => {
          const rawSuffix = joinPieces(rng, localSuffixPool, 0, 3)
          const stateDir = shellRoot + '/s' + round + '_' + i + (process.platform === 'win32' ? rawSuffix.replace(/[ .]+$/g, '') : rawSuffix)
          const runId = 'r' + round + '_' + i + joinPieces(rng, ['a', 'Z', '0', '.', '_', '-'], 1, 8)
          const prompt = joinPieces(rng, TEXT_PIECES, 0, 24)
          const cwd = joinPieces(rng, TEXT_PIECES, 0, 16)
          const cmd = rng.bool(0.5) ? { command: joinPieces(rng, TEXT_PIECES, 0, 10) } : { command: joinPieces(rng, TEXT_PIECES, 0, 10), stdinFile: joinPieces(rng, TEXT_PIECES, 0, 8) }
          const spec = rng.pick(specPool)
          const files = buildRunFileCommands({ stateDir, runId, prompt, command: cmd, cwd, spec })
          expect(files).toHaveLength(5)
          const scriptText = cmd.stdinFile === undefined ? cmd.command : cmd.command + ' < ' + refQuote(cmd.stdinFile)
          expect(agentScript(cmd)).toBe(scriptText)
          const expected: FilesShape = { prompt, cmd: scriptText, cwd, specText: JSON.stringify(spec), entries: ['cmd.sh', 'cwd', 'prompt.txt', 'spec.json'] }
          return { stateDir, runId, files, expected, safeState: stateDir.startsWith(shellRoot + '/') && !stateDir.slice(shellRoot.length + 1).includes('/') }
        })
        const result = runPosixSh(keepRawCarriageReturns(batch.map(b => b.files.join(' && ')).join('\n') + '\n'), { cwd: root })
        expect(result.status).toBe(0)
        expect(result.stderr.toString('utf8')).toBe('')
        for (const b of batch) {
          dirChecks.push(b.safeState)
          const dir = b.stateDir + '/runs/' + b.runId
          const real: FilesShape = {
            prompt: readFileSync(dir + '/prompt.txt', 'utf8'),
            cmd: readFileSync(dir + '/cmd.sh', 'utf8'),
            cwd: readFileSync(dir + '/cwd', 'utf8'),
            specText: readFileSync(dir + '/spec.json', 'utf8'),
            entries: readdirSync(dir).sort(),
          }
          results.push({ real, expected: b.expected })
        }
      }
      // Then every file on disk and directory listing matches the reference bytes and never escapes temp root
      expect(results).toHaveLength(80)
      expect(dirChecks.every(Boolean)).toBe(true)
      for (const r of results) expect(oracleMatches(r.real, r.expected)).toBe(true)
      expect(throwsRange(() => buildRunFileCommands({ stateDir: root, runId: 'r1', prompt: 'a' + NUL + 'b', command: { command: 'x' }, cwd: '/w', spec: {} }))).toBe(true)
      expect(throwsRange(() => agentScript({ command: 'cat', stdinFile: 'a' + NUL }))).toBe(true)
      expect(throwsRange(() => buildRunFileCommands({ stateDir: root, runId: '..', prompt: 'p', command: { command: 'x' }, cwd: '/w', spec: {} }))).toBe(true)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
    const exp = results[0]!.expected
    const mutant1: FilesShape = { ...exp, cmd: exp.cmd + ' < /dev/null' }
    const mutant2: FilesShape = { ...exp, prompt: exp.prompt + ' injected' }
    expect(oracleMatches(mutant1, exp)).toBe(false)
    expect(oracleMatches(mutant2, exp)).toBe(false)
  })
})