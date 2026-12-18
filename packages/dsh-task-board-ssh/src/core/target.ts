/**
 * Targets and run records are untrusted wire shapes; parsing reports every invalid
 * path instead of throwing into the board action channel.
 */

import { validateCustomTemplate } from './adapters/custom.ts'

export type SshExecutionMode = 'direct' | 'proxy'

export const SSH_AGENT_KINDS = ['dsh', 'claude', 'codex', 'custom'] as const

export type SshAgentKind = (typeof SSH_AGENT_KINDS)[number]

export type SshWorkspaceKind = 'in-place' | 'git'

export type SshGitSource =
  | {
      kind: 'url'
      /**
       * A leading dash is refused because git would treat the URL as an option such as `--upload-pack`.
       */
      url: string
      /**
       * A leading dash is refused because the value becomes a bare ref or refspec argument.
       */
      base?: string
    }
  | {
      kind: 'workspace'
      workspaceId: string
    }

export interface SshInPlaceWorkspace {
  kind: 'in-place'
  path: string
}

export interface SshGitWorkspace {
  kind: 'git'
  source: SshGitSource
}

export type SshWorkspaceTarget = SshInPlaceWorkspace | SshGitWorkspace

export interface SshAgentTarget {
  kind: SshAgentKind
  command?: string
  /**
   * Omission degrades a follow-up to a fresh run.
   */
  resumeCommand?: string
}

export interface SshTarget {
  mode: SshExecutionMode
  host: string
  agent: SshAgentTarget
  workspace: SshWorkspaceTarget
}

export type SshRunPhase = 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled' | 'lost'

/**
 * Terminal phases schedule no further work.
 */
export const SSH_TERMINAL_RUN_PHASES: readonly SshRunPhase[] = ['succeeded', 'failed', 'cancelled', 'lost']

export interface SshRunRecord {
  /**
   * The remote launcher treats this id idempotently.
   */
  runId: string
  phase: SshRunPhase
  /**
   * Request instant in milliseconds.
   */
  startedAt: number
  /**
   * Settlement instant in milliseconds.
   */
  finishedAt?: number
  exitCode?: number
  sessionId?: string
  bytes?: number
  branch?: string
  summary?: string
  error?: string
  followUps?: number
  /**
   * Execution id handed out at launch; the settled board record takes it.
   */
  executionId?: string
  /**
   * Last log-growth instant in milliseconds.
   */
  lastActivityAt?: number
  errorCode?: string
}

export interface SshValidationIssue {
  path: string
  message: string
}

export type SshValidationResult<T> =
  | { ok: true; value: T }
  | { ok: false; errors: readonly SshValidationIssue[] }

export const HOST_ALIAS_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/

/**
 * Maximum free-text field length in characters.
 */
const FIELD_MAX = 2_048

function oneOf<T extends string>(value: unknown, allowed: readonly T[]): value is T {
  return typeof value === 'string' && (allowed as readonly string[]).includes(value)
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

const OPTION_INJECTION_REASON = 'must not start with "-": git reads a leading dash as an option, not as a word'

function startsWithDash(value: string): boolean {
  return value.startsWith('-')
}

function isAbsolutePath(value: string): boolean {
  return value.startsWith('/') && !value.includes('\u0000') && !value.includes('\n') && !value.includes('\r')
}

function isSafeGitRefSegment(value: string): boolean {
  // oxlint-disable-next-line no-control-regex -- rejecting control characters in a ref name IS the check.
  if (/[\u0000-\u001f\u007f\s~^:?*[\\]/.test(value)) return false
  if (value.includes('..') || value.includes('@{') || value.startsWith('/') || value.endsWith('/') || value.endsWith('.') || value.endsWith('.lock') || value.includes('//')) {
    return false
  }
  return true
}

class IssueList {
  readonly errors: SshValidationIssue[] = []
  add(path: string, message: string): void {
    this.errors.push({ path, message })
  }
  static join(path: string, key: string | number): string {
    return path === '' ? String(key) : `${path}.${String(key)}`
  }
}

/**
 * Unknown keys are refused so misspelled fields cannot be ignored.
 */
function rejectUnknownKeys(value: Record<string, unknown>, allowed: readonly string[], path: string, issues: IssueList): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) issues.add(IssueList.join(path, key), `unknown field (accepted: ${allowed.join(', ')})`)
  }
}

function readText(value: unknown, path: string, issues: IssueList): string | undefined {
  if (typeof value !== 'string') {
    issues.add(path, 'must be a string')
    return undefined
  }
  if (value.length === 0) {
    issues.add(path, 'must not be empty')
    return undefined
  }
  if (value.length > FIELD_MAX) {
    issues.add(path, `must be at most ${FIELD_MAX} characters`)
    return undefined
  }
  return value
}

function parseGitSource(value: unknown, path: string, issues: IssueList): SshGitSource | undefined {
  if (!isPlainObject(value)) {
    issues.add(path, 'must be an object')
    return undefined
  }
  if (value.kind === 'url') {
    rejectUnknownKeys(value, ['kind', 'url', 'base'], path, issues)
    const urlPath = IssueList.join(path, 'url')
    const basePath = IssueList.join(path, 'base')
    const url = readText(value.url, urlPath, issues)
    const base = value.base === undefined ? undefined : readText(value.base, basePath, issues)
    if (url === undefined) return undefined
    // Reject option injection before whitespace so `--upload-pack=touch /x` reports
    // the dangerous leading dash instead of a generic blank-value error.
    if (startsWithDash(url)) {
      issues.add(urlPath, OPTION_INJECTION_REASON)
      return undefined
    }
    if (url.includes('\u0000')) {
      issues.add(urlPath, 'must not contain NUL bytes')
      return undefined
    }
    if (/\s/.test(url)) {
      issues.add(urlPath, 'must not contain whitespace')
      return undefined
    }
    if (base !== undefined && startsWithDash(base)) {
      issues.add(basePath, OPTION_INJECTION_REASON)
      return undefined
    }
    if (base !== undefined && !isSafeGitRefSegment(base)) {
      issues.add(basePath, 'must be a valid git branch name without whitespace or control characters')
      return undefined
    }
    return base === undefined ? { kind: 'url', url } : { kind: 'url', url, base }
  }
  if (value.kind === 'workspace') {
    rejectUnknownKeys(value, ['kind', 'workspaceId'], path, issues)
    const workspaceIdPath = IssueList.join(path, 'workspaceId')
    const workspaceId = readText(value.workspaceId, workspaceIdPath, issues)
    if (workspaceId === undefined) return undefined
    if (workspaceId.includes('\u0000')) {
      issues.add(workspaceIdPath, 'must not contain NUL bytes')
      return undefined
    }
    return { kind: 'workspace', workspaceId }
  }
  issues.add(IssueList.join(path, 'kind'), 'must be "url" or "workspace"')
  return undefined
}

function parseWorkspace(value: unknown, path: string, issues: IssueList): SshWorkspaceTarget | undefined {
  if (!isPlainObject(value)) {
    issues.add(path, 'must be an object')
    return undefined
  }
  if (value.kind === 'in-place') {
    rejectUnknownKeys(value, ['kind', 'path'], path, issues)
    const p = readText(value.path, IssueList.join(path, 'path'), issues)
    if (p === undefined) return undefined
    if (!isAbsolutePath(p)) {
      issues.add(IssueList.join(path, 'path'), 'must be an absolute remote path')
      return undefined
    }
    return { kind: 'in-place', path: p }
  }
  if (value.kind === 'git') {
    rejectUnknownKeys(value, ['kind', 'source'], path, issues)
    const source = parseGitSource(value.source, IssueList.join(path, 'source'), issues)
    return source === undefined ? undefined : { kind: 'git', source }
  }
  issues.add(IssueList.join(path, 'kind'), 'must be "in-place" or "git"')
  return undefined
}

function parseAgentTarget(value: unknown, path: string, issues: IssueList): SshAgentTarget | undefined {
  if (!isPlainObject(value)) {
    issues.add(path, 'must be an object')
    return undefined
  }
  rejectUnknownKeys(value, ['kind', 'command', 'resumeCommand'], path, issues)
  if (!oneOf(value.kind, SSH_AGENT_KINDS)) {
    issues.add(IssueList.join(path, 'kind'), `must be one of: ${SSH_AGENT_KINDS.join(', ')}`)
    return undefined
  }
  if (value.kind !== 'custom') {
    if (value.command !== undefined || value.resumeCommand !== undefined) {
      issues.add(path, 'command templates apply to kind "custom" only')
      return undefined
    }
    return { kind: value.kind }
  }
  const commandPath = IssueList.join(path, 'command')
  const resumePath = IssueList.join(path, 'resumeCommand')
  const command = readText(value.command, commandPath, issues)
  const resumeCommand = value.resumeCommand === undefined
    ? undefined
    : readText(value.resumeCommand, resumePath, issues)
  if (command === undefined) {
    issues.add(commandPath, 'a custom agent needs a start template')
    return undefined
  }
  const commandProblem = validateCustomTemplate(command)
  if (commandProblem !== undefined) {
    issues.add(commandPath, commandProblem)
    return undefined
  }
  if (resumeCommand !== undefined) {
    const resumeProblem = validateCustomTemplate(resumeCommand)
    if (resumeProblem !== undefined) {
      issues.add(resumePath, resumeProblem)
      return undefined
    }
  }
  return resumeCommand === undefined ? { kind: 'custom', command } : { kind: 'custom', command, resumeCommand }
}

export function parseSshTarget(value: unknown): SshValidationResult<SshTarget> {
  const issues = new IssueList()
  if (!isPlainObject(value)) return { ok: false, errors: [{ path: '', message: 'must be an object' }] }
  rejectUnknownKeys(value, ['mode', 'host', 'agent', 'workspace'], '', issues)
  if (!oneOf(value.mode, ['direct', 'proxy'] as const)) {
    issues.add('mode', 'must be "direct" or "proxy"')
  }
  const host = typeof value.host === 'string' && HOST_ALIAS_RE.test(value.host) ? value.host : undefined
  if (host === undefined) issues.add('host', 'must be a dshSsh host alias (letters, digits, dots, hyphens, underscores)')
  const agent = parseAgentTarget(value.agent, 'agent', issues)
  const workspace = parseWorkspace(value.workspace, 'workspace', issues)
  if (issues.errors.length > 0) return { ok: false, errors: issues.errors }
  return { ok: true, value: { mode: value.mode as SshExecutionMode, host: host as string, agent: agent as SshAgentTarget, workspace: workspace as SshWorkspaceTarget } }
}

export function parseSshRunRecord(value: unknown): SshValidationResult<SshRunRecord> {
  const issues = new IssueList()
  if (!isPlainObject(value)) return { ok: false, errors: [{ path: '', message: 'must be an object' }] }
  rejectUnknownKeys(
    value,
    ['runId', 'phase', 'startedAt', 'finishedAt', 'exitCode', 'sessionId', 'bytes', 'branch', 'summary', 'error', 'followUps', 'executionId', 'lastActivityAt', 'errorCode'],
    '',
    issues,
  )
  const runId = typeof value.runId === 'string' && value.runId !== '.' && value.runId !== '..' && /^[A-Za-z0-9._-]{1,128}$/.test(value.runId) ? value.runId : undefined
  if (runId === undefined) issues.add('runId', 'must be 1-128 characters of letters, digits, dots, underscores or hyphens')
  if (!oneOf(value.phase, ['queued', 'running', 'succeeded', 'failed', 'cancelled', 'lost'] as const)) {
    issues.add('phase', 'must be one of: queued, running, succeeded, failed, cancelled, lost')
  }
  if (typeof value.startedAt !== 'number' || !Number.isFinite(value.startedAt)) issues.add('startedAt', 'must be a finite millisecond timestamp')
  for (const key of ['finishedAt', 'exitCode', 'bytes', 'followUps', 'lastActivityAt'] as const) {
    if (value[key] === undefined) continue
    if (typeof value[key] !== 'number' || !Number.isFinite(value[key])) issues.add(key, 'must be a finite number')
  }
  for (const key of ['sessionId', 'branch', 'summary', 'error', 'executionId', 'errorCode'] as const) {
    if (value[key] === undefined) continue
    readText(value[key], key, issues)
  }
  if (issues.errors.length > 0) return { ok: false, errors: issues.errors }
  return { ok: true, value: { ...(value as unknown as SshRunRecord) } }
}

export function isTerminalRunPhase(phase: SshRunPhase): boolean {
  return SSH_TERMINAL_RUN_PHASES.includes(phase)
}
