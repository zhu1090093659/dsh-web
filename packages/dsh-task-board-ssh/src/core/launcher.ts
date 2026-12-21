/**
 * Every launcher command is built here from quoted words; callers never concatenate
 * paths or run ids into shell text.
 */
import type { SshAgentCommand } from './adapters/types.ts'
import { LAUNCHER_SCRIPT } from './launcher-script.ts'
import { shellEnsureDir, shellJoin, shellQuote, shellWriteFile } from './shell.ts'

export const LAUNCHER_VERBS = ['start', 'status', 'tail', 'stderr', 'cancel'] as const

export type LauncherVerb = (typeof LAUNCHER_VERBS)[number]

/**
 * State directory relative to remote `$HOME`; the caller resolves it so no command expands a tilde.
 */
export const REMOTE_STATE_SUFFIX = '.dsh/task-board-ssh'

export const RUN_FILE_NAMES = [
  'spec.json',
  'prompt.txt',
  'cmd.sh',
  'cwd',
  'stdout.log',
  'stderr.log',
  'pid',
  'exit',
  'session',
  'cancelled',
] as const

export type RunFileName = (typeof RUN_FILE_NAMES)[number]

/**
 * Mirrors the launcher run-id grammar so invalid ids fail before reaching the host.
 */
const RUN_ID_RE = /^[A-Za-z0-9._-]{1,128}$/

export function stateDirForHome(home: string): string {
  return `${home.replace(/\/+$/, '')}/${REMOTE_STATE_SUFFIX}`
}

/**
 * The content digest changes only when launcher text changes, so an installed
 * current script is left untouched; FNV-1a avoids a platform crypto dependency.
 */
export function launcherScriptHash(script: string = LAUNCHER_SCRIPT): string {
  let hash = 0x811c9dc5
  for (let index = 0; index < script.length; index += 1) {
    hash ^= script.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return hash.toString(16).padStart(8, '0')
}

export function launcherScriptPath(stateDir: string, hash: string = launcherScriptHash()): string {
  return `${stateDir}/runner-${hash}.sh`
}

export function isRunId(runId: string): boolean {
  return runId !== '.' && runId !== '..' && RUN_ID_RE.test(runId)
}

export function runDirectory(stateDir: string, runId: string): string {
  if (!isRunId(runId)) throw new RangeError(`invalid run id: ${runId}`)
  return `${stateDir}/runs/${runId}`
}

export function runFilePath(stateDir: string, runId: string, name: RunFileName): string {
  return `${runDirectory(stateDir, runId)}/${name}`
}

const LAUNCHER_STAGING_SUFFIX = '.install'

/**
 * Installs through a staging file and rename so replay cannot truncate a launcher
 * that a live wrapper is still executing.
 */
export function buildLauncherInstallCommand(stateDir: string, script: string = LAUNCHER_SCRIPT): string {
  const path = launcherScriptPath(stateDir, launcherScriptHash(script))
  // A per-shell PID suffix prevents concurrent installs from racing one staging file.
  const stagingExpr = `${shellQuote(path + LAUNCHER_STAGING_SUFFIX + '.')}$$`
  return [
    shellEnsureDir(stateDir),
    `printf '%s' ${shellQuote(script)} > ${stagingExpr}`,
    `chmod 700 ${stagingExpr}`,
    `mv -f ${stagingExpr} ${shellQuote(path)}`,
  ].join(' && ')
}

export function buildLauncherCommand(input: {
  stateDir: string
  verb: LauncherVerb
  runId: string
  offset?: number
  limit?: number
}): string {
  if (!isRunId(input.runId)) throw new RangeError(`invalid run id: ${input.runId}`)
  const scriptPath = launcherScriptPath(input.stateDir)
  const words = ['sh', scriptPath, input.verb, input.runId]
  if (input.verb === 'tail') {
    const offset = input.offset ?? 0
    if (!Number.isInteger(offset) || offset < 0) throw new RangeError(`invalid byte offset: ${String(offset)}`)
    words.push(String(offset))
    if (input.limit !== undefined) {
      if (!Number.isInteger(input.limit) || input.limit <= 0) throw new RangeError(`invalid byte limit: ${String(input.limit)}`)
      words.push(String(input.limit))
    }
  } else if (input.verb === 'stderr' && input.limit !== undefined) {
    if (!Number.isInteger(input.limit) || input.limit <= 0) throw new RangeError(`invalid byte limit: ${String(input.limit)}`)
    words.push(String(input.limit))
  }
  return `TASK_BOARD_SSH_STATE=${shellQuote(input.stateDir)} ${shellJoin(words)}`
}

const STATUS_TAIL_TAG = '__dsh_tb_ssh_status_tail__'
const STATUS_TAIL_DELIMITER = `\n${STATUS_TAIL_TAG}\n`

/**
 * Runs status then tail in one remote shell; the tag line separates the status line from raw tail bytes.
 */
export function buildStatusAndTailCommand(input: {
  stateDir: string
  runId: string
  offset?: number
  limit?: number
}): string {
  const status = buildLauncherCommand({ stateDir: input.stateDir, verb: 'status', runId: input.runId })
  const tail = buildLauncherCommand({
    stateDir: input.stateDir,
    verb: 'tail',
    runId: input.runId,
    offset: input.offset ?? 0,
    ...(input.limit === undefined ? {} : { limit: input.limit }),
  })
  return `${status}; printf '\\n%s\\n' ${shellQuote(STATUS_TAIL_TAG)}; ${tail}`
}

export function parseStatusAndTailOutput(output: string, offset: number): { status: LauncherStatus; text: string; bytes: number } | undefined {
  const index = output.indexOf(STATUS_TAIL_DELIMITER)
  if (index === -1) return undefined
  const text = output.slice(index + STATUS_TAIL_DELIMITER.length)
  return { status: parseLauncherStatus(output.slice(0, index)), text, bytes: offset + new TextEncoder().encode(text).length }
}

export function agentScript(command: SshAgentCommand): string {
  // `run_exec` already supplies stdin, so templates without `stdinFile` preserve
  // operator redirections and pipelines verbatim.
  if (command.stdinFile === undefined) return command.command
  return `${command.command} < ${shellQuote(command.stdinFile)}`
}

/**
 * The provider and launcher own disjoint run files, so neither overwrites the other's state.
 */
export function buildRunFileCommands(input: {
  stateDir: string
  runId: string
  prompt: string
  command: SshAgentCommand
  cwd: string
  spec: unknown
}): string[] {
  const directory = runDirectory(input.stateDir, input.runId)
  return [
    shellEnsureDir(directory),
    shellWriteFile(runFilePath(input.stateDir, input.runId, 'prompt.txt'), input.prompt),
    shellWriteFile(runFilePath(input.stateDir, input.runId, 'cmd.sh'), agentScript(input.command)),
    shellWriteFile(runFilePath(input.stateDir, input.runId, 'cwd'), input.cwd),
    shellWriteFile(runFilePath(input.stateDir, input.runId, 'spec.json'), JSON.stringify(input.spec)),
  ]
}

export type LauncherRunState = 'running' | 'exited' | 'cancelled' | 'lost' | 'missing' | 'not-running' | 'unknown'

export interface LauncherStatus {
  state: LauncherRunState
  pid?: number
  exitCode?: number
  bytes?: number
  started?: boolean
}

const LAUNCHER_STATES: readonly LauncherRunState[] = [
  'running',
  'exited',
  'cancelled',
  'lost',
  'missing',
  'not-running',
]

/**
 * Unexpected status text is preserved as `unknown` instead of becoming an exception.
 */
export function parseLauncherStatus(output: string): LauncherStatus {
  const line = output.trim().split('\n').find(text => text.trim().length > 0) ?? ''
  const fields = new Map<string, string>()
  for (const token of line.split(/\s+/)) {
    const separator = token.indexOf('=')
    if (separator <= 0) continue
    fields.set(token.slice(0, separator), token.slice(separator + 1))
  }
  const state = fields.get('state')
  if (state === undefined || !(LAUNCHER_STATES as readonly string[]).includes(state)) {
    return { state: 'unknown' }
  }
  const status: LauncherStatus = { state: state as LauncherRunState }
  const readInteger = (name: string): number | undefined => {
    const raw = fields.get(name)
    if (raw === undefined || !/^-?\d+$/.test(raw)) return undefined
    const value = Number(raw)
    return Number.isSafeInteger(value) ? value : undefined
  }
  const pid = readInteger('pid')
  if (pid !== undefined && pid > 0) status.pid = pid
  const exitCode = readInteger('exit')
  if (exitCode !== undefined) status.exitCode = exitCode
  const bytes = readInteger('bytes')
  if (bytes !== undefined && bytes >= 0) status.bytes = bytes
  if (fields.get('started') === '1') status.started = true
  if (fields.get('started') === '0') status.started = false
  return status
}
