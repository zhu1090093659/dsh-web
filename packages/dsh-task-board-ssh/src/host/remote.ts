/**
 * This module is the only host-half caller of dshSsh. It caches each host's resolved
 * state directory, joins replayed starts in flight, and raises bounded stderr on
 * remote failures.
 */
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DshSshService } from '../core/contract.ts'
import type { SshAgentCommand } from '../core/adapters/types.ts'
import {
  agentScript,
  buildLauncherCommand,
  buildLauncherInstallCommand,
  buildRunFileCommands,
  buildStatusAndTailCommand,
  parseLauncherStatus,
  parseStatusAndTailOutput,
  runDirectory,
  runFilePath,
  stateDirForHome,
  type LauncherStatus,
} from '../core/launcher.ts'
import { shellEnsureDir, shellRemoveDir, shellWriteFile } from '../core/shell.ts'

export const DEFAULT_COMMAND_TIMEOUT_MS = 30_000

/**
 * Prompts above this shell-quoted size are uploaded instead of inlined, staying below
 * Linux's 128 KiB MAX_ARG_STRLEN limit.
 */
const INLINE_PROMPT_COMMAND_LIMIT_BYTES = 32 * 1024

/**
 * Maximum remote error text in characters.
 */
const ERROR_TEXT_MAX = 400

export interface SshRemoteRef {
  alias: string
  stateDir: string
  runId: string
}

export interface SshRemoteRunFiles {
  prompt: string
  command: SshAgentCommand
  cwd: string
  spec: unknown
}

export class SshRemoteError extends Error {
  readonly alias: string
  readonly what: string

  constructor(alias: string, what: string, message: string) {
    super(`remote ${what} on ${alias} failed: ${message}`)
    this.name = 'SshRemoteError'
    this.alias = alias
    this.what = what
  }
}

export interface SshTailPage {
  text: string
  bytes: number
}

export interface SshStatusAndTail {
  status: LauncherStatus
  page: SshTailPage
}

export interface SshRemoteOptions {
  timeoutMs?: number
}

/**
 * Bounds remote text before it reaches a card, log line or summary.
 */
function bounded(text: string): string {
  const trimmed = text.trim()
  return trimmed.length <= ERROR_TEXT_MAX ? trimmed : trimmed.slice(0, ERROR_TEXT_MAX) + '...'
}

export class SshRemote {
  private readonly ssh: DshSshService
  private readonly timeoutMs: number
  private readonly stateDirs = new Map<string, string>()
  private readonly starting = new Map<string, Promise<LauncherStatus>>()
  private readonly installing = new Map<string, Promise<void>>()

  constructor(ssh: DshSshService, options: SshRemoteOptions = {}) {
    this.ssh = ssh
    this.timeoutMs = options.timeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS
  }

  cachedStateDir(alias: string): string | undefined {
    return this.stateDirs.get(alias)
  }

  forget(alias?: string): void {
    if (alias === undefined) {
      this.stateDirs.clear()
      this.installing.clear()
    } else {
      this.stateDirs.delete(alias)
      for (const key of this.installing.keys()) {
        if (key.startsWith(alias + '/')) this.installing.delete(key)
      }
    }
  }

  async stateDir(alias: string): Promise<string> {
    const cached = this.stateDirs.get(alias)
    if (cached !== undefined) return cached
    const result = await this.ssh.exec(alias, 'printf %s "$HOME"', { timeoutMs: this.timeoutMs })
    const home = result.success ? result.stdout.trim() : ''
    if (home === '' || !home.startsWith('/')) {
      throw new SshRemoteError(alias, 'home lookup', result.error ?? (result.stderr.trim() || 'the host reported no home directory'))
    }
    const stateDir = stateDirForHome(home)
    this.stateDirs.set(alias, stateDir)
    return stateDir
  }

  async installLauncher(ref: { alias: string; stateDir: string }): Promise<void> {
    const key = ref.alias + '/' + ref.stateDir
    const inflight = this.installing.get(key)
    if (inflight !== undefined) return await inflight
    const task = (async (): Promise<void> => {
      try {
        await this.run(ref.alias, buildLauncherInstallCommand(ref.stateDir), 'launcher install')
      } finally {
        this.installing.delete(key)
      }
    })()
    this.installing.set(key, task)
    return await task
  }

  async writeRunFiles(ref: SshRemoteRef, files: SshRemoteRunFiles): Promise<void> {
    const commands = buildRunFileCommands({
      stateDir: ref.stateDir,
      runId: ref.runId,
      prompt: files.prompt,
      command: files.command,
      cwd: files.cwd,
      spec: files.spec,
    })
    const combined = commands.join(' && ')
    if (new TextEncoder().encode(combined).length <= INLINE_PROMPT_COMMAND_LIMIT_BYTES) {
      await this.run(ref.alias, combined, 'run file write')
      return
    }
    const directory = runDirectory(ref.stateDir, ref.runId)
    const metadataCommands = [
      shellEnsureDir(directory),
      shellWriteFile(runFilePath(ref.stateDir, ref.runId, 'cmd.sh'), agentScript(files.command)),
      shellWriteFile(runFilePath(ref.stateDir, ref.runId, 'cwd'), files.cwd),
      shellWriteFile(runFilePath(ref.stateDir, ref.runId, 'spec.json'), JSON.stringify(files.spec)),
    ]
    await this.run(ref.alias, metadataCommands.join(' && '), 'run file write')
    const scratch = await mkdtemp(join(tmpdir(), 'dsh-task-board-ssh-prompt-'))
    try {
      const localPrompt = join(scratch, 'prompt.txt')
      await writeFile(localPrompt, files.prompt, 'utf8')
      await this.ssh.upload(ref.alias, localPrompt, runFilePath(ref.stateDir, ref.runId, 'prompt.txt'))
    } catch (error) {
      throw new SshRemoteError(ref.alias, 'prompt upload', error instanceof Error ? error.message : String(error))
    } finally {
      await rm(scratch, { recursive: true, force: true })
    }
  }

  async start(ref: SshRemoteRef): Promise<LauncherStatus> {
    const key = ref.alias + '/' + ref.runId
    const inflight = this.starting.get(key)
    if (inflight !== undefined) return await inflight
    const started = (async (): Promise<LauncherStatus> => {
      try {
        const result = await this.run(ref.alias, buildLauncherCommand({
          stateDir: ref.stateDir,
          verb: 'start',
          runId: ref.runId,
        }), 'start')
        return parseLauncherStatus(result.stdout)
      } finally {
        this.starting.delete(key)
      }
    })()
    this.starting.set(key, started)
    return await started
  }

  async status(ref: SshRemoteRef): Promise<LauncherStatus> {
    const result = await this.run(ref.alias, buildLauncherCommand({
      stateDir: ref.stateDir,
      verb: 'status',
      runId: ref.runId,
    }), 'status')
    return parseLauncherStatus(result.stdout)
  }

  /**
   * The byte limit prevents a read from exceeding dsh-ssh's 2 MiB output cap.
   */
  async tail(ref: SshRemoteRef, offset: number, limit?: number): Promise<SshTailPage> {
    const result = await this.run(ref.alias, buildLauncherCommand({
      stateDir: ref.stateDir,
      verb: 'tail',
      runId: ref.runId,
      offset,
      ...(limit === undefined ? {} : { limit }),
    }), 'tail')
    const text = result.stdout
    return { text, bytes: offset + new TextEncoder().encode(text).length }
  }

  async statusAndTail(ref: SshRemoteRef, offset: number, limit?: number): Promise<SshStatusAndTail> {
    const result = await this.run(ref.alias, buildStatusAndTailCommand({
      stateDir: ref.stateDir,
      runId: ref.runId,
      offset,
      ...(limit === undefined ? {} : { limit }),
    }), 'status')
    const parsed = parseStatusAndTailOutput(result.stdout, offset)
    if (parsed !== undefined) return { status: parsed.status, page: { text: parsed.text, bytes: parsed.bytes } }
    const status = await this.status(ref)
    const page = await this.tail(ref, offset, limit)
    return { status, page }
  }

  /**
   * The stderr tail diagnoses failures when stdout has no structured agent event.
   */
  async stderr(ref: SshRemoteRef, limit = 4096): Promise<string> {
    try {
      const result = await this.run(ref.alias, buildLauncherCommand({
        stateDir: ref.stateDir,
        verb: 'stderr',
        runId: ref.runId,
        limit,
      }), 'stderr')
      return result.stdout.trim()
    } catch {
      return ''
    }
  }

  async cancel(ref: SshRemoteRef): Promise<LauncherStatus> {
    const result = await this.run(ref.alias, buildLauncherCommand({
      stateDir: ref.stateDir,
      verb: 'cancel',
      runId: ref.runId,
    }), 'cancel', 15_000)
    return parseLauncherStatus(result.stdout)
  }

  async removeRun(ref: SshRemoteRef): Promise<void> {
    await this.run(ref.alias, shellRemoveDir(runDirectory(ref.stateDir, ref.runId)), 'run directory removal')
  }

  /**
   * Diagnostic commands return raw results so the caller decides what failure means.
   */
  async probe(alias: string, command: string, timeoutMs = this.timeoutMs): Promise<{ success: boolean; stdout: string; stderr: string; error?: string; timedOut: boolean }> {
    try {
      const result = await this.ssh.exec(alias, command, { timeoutMs })
      return {
        success: result.success,
        stdout: result.stdout,
        stderr: result.stderr,
        timedOut: result.timedOut,
        ...(result.error === undefined ? {} : { error: result.error }),
      }
    } catch (error) {
      return { success: false, stdout: '', stderr: '', timedOut: false, error: error instanceof Error ? error.message : String(error) }
    }
  }

  private async run(alias: string, command: string, what: string, timeoutMs = this.timeoutMs): Promise<{ stdout: string }> {
    const result = await this.ssh.exec(alias, command, { timeoutMs })
    if (result.success) return { stdout: result.stdout }
    const detail = result.error ?? result.stderr.trim()
    const reason = detail !== ''
      ? bounded(detail)
      : result.timedOut
        ? `it did not finish within ${String(timeoutMs)} ms`
        : `the command exited with code ${String(result.exitCode ?? 'none')}`
    throw new SshRemoteError(alias, what, reason)
  }
}
