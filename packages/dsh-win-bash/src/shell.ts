/**
 * Pipes preserve shell state and exact streams without PTY echo or escape noise.
 * A dead or wedged shell fails the current call and is replaced only on the next call, so state loss stays visible.
 */

import { randomUUID } from 'node:crypto'
import { mkdirSync, readdirSync, type Dirent } from 'node:fs'
import { rm } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import type { SubprocessHandle, SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import { HANDSHAKE_COMMAND, HANDSHAKE_POLL_MS, HANDSHAKE_TIMEOUT_MS, parseHandshakeOutput } from './handshake.ts'
import { buildFrame, markerFor, parseFrame, type FrameMarker, type FrameOutcome } from './protocol.ts'
import { createStrictJob, type ManagedJob, type ManagedJobFactory } from './win32-job.ts'

export const DEFAULT_MAX_STDOUT_BYTES = 128 * 1024

export const DEFAULT_MAX_STDERR_BYTES = 32 * 1024

export const DEFAULT_SPILL_BYTES = 8 * 1024 * 1024

export const GRACE_MS = 5000

export const FRAME_WATCH_BYTES = 4 * 1024 * 1024

export const SHELL_STDERR_CAPTURE_BYTES = 256 * 1024

const POLL_INTERVAL_MS = 15

export const TIMEOUT_EXIT_CODE = 124

/** Names include the owning pid and randomness so startup can distinguish orphans from live shell directories. */
export const SHELL_TEMP_PREFIX = 'dsh-win-bash-'

const TEMP_REMOVE_RETRIES = 3

const TEMP_REMOVE_RETRY_DELAY_MS = 100

/** Every foreground and background shell uses the verified absolute bash path; PATH is never consulted. */
export function shellArgv(runtime: { bash: string }): string[] {
  return [runtime.bash, '--norc', '--noprofile', '-s']
}

export function shellEnvironment(
  runtime: { bin: string },
  temp: string,
  base: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  return {
    // MSYS derives HOME through the active ANSI code page and corrupts non-ASCII profiles.
    HOME: base.HOME ?? homedir(),
    // Put the vendored userland first so inherited host tools cannot shadow it.
    PATH: runtime.bin + (process.platform === 'win32' ? ';' : ':') + (base.PATH ?? ''),
    // Pin all MSYS temp variables to the shell's private directory.
    TMPDIR: temp,
    TMP: temp,
    TEMP: temp,
    // Match the payload's MSYS2 personality for profile.d/msystem.
    MSYSTEM: 'MSYS',
    // No terminal is attached; suppress color and column padding.
    TERM: 'dumb',
  }
}

export function shellTempDir(base: string = tmpdir()): string {
  const temp = join(base, SHELL_TEMP_PREFIX + process.pid.toString() + '-' + randomUUID().slice(0, 8))
  mkdirSync(temp, { recursive: true })
  return temp
}

/** Retry briefly because Windows may release a just-exited child's handles after rm reports EBUSY or EPERM. */
async function deleteShellTempDir(temp: string): Promise<void> {
  await rm(temp, {
    recursive: true,
    force: true,
    maxRetries: TEMP_REMOVE_RETRIES,
    retryDelay: TEMP_REMOVE_RETRY_DELAY_MS,
  })
}

/** Teardown must not throw; the pid-tagged leftover is reclaimed by the next orphan sweep. */
export async function removeShellTempDir(temp: string): Promise<void> {
  try {
    await deleteShellTempDir(temp)
  } catch {
  }
}

export interface ShellTempSweep {
  readonly removed: string[]
  readonly kept: string[]
  readonly failed: string[]
}

export interface ShellTempSweepOptions {
  readonly root?: string
  readonly isAlive?: (pid: number) => boolean
  readonly remove?: (dir: string) => Promise<void>
}

/** Signal 0 checks existence; EPERM still proves the pid belongs to a live process. */
function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

function shellTempOwner(name: string): number | undefined {
  const match = new RegExp('^' + SHELL_TEMP_PREFIX + '(\\d+)-[0-9a-f]{8}$').exec(name)
  if (match === null) return undefined
  const pid = Number.parseInt(match[1] ?? '', 10)
  return Number.isSafeInteger(pid) && pid > 0 ? pid : undefined
}

/** An unreadable root has nothing provable to reclaim and must not fail startup. */
function tempRootEntries(root: string): Dirent[] {
  try {
    return readdirSync(root, { withFileTypes: true })
  } catch {
    return []
  }
}

/**
 * Reclaim only pid-tagged directories whose owner is gone; keep live or foreign owners.
 * A local delete failure is reported and must not abort the remaining sweep.
 */
export async function sweepOrphanShellTempDirs(options: ShellTempSweepOptions = {}): Promise<ShellTempSweep> {
  const root = options.root ?? tmpdir()
  const isAlive = options.isAlive ?? processAlive
  const remove = options.remove ?? deleteShellTempDir
  const removed: string[] = []
  const kept: string[] = []
  const failed: string[] = []
  for (const entry of tempRootEntries(root)) {
    if (!entry.isDirectory()) continue
    const pid = shellTempOwner(entry.name)
    if (pid === undefined) continue
    if (pid === process.pid || isAlive(pid)) {
      kept.push(entry.name)
      continue
    }
    try {
      await remove(join(root, entry.name))
      removed.push(entry.name)
    } catch {
      failed.push(entry.name)
    }
  }
  return { removed, kept, failed }
}

export interface ShellResult {
  readonly stdout: string
  readonly stderr: string
  readonly exitCode: number
  readonly stdoutTruncated: boolean
  readonly stderrTruncated: boolean
  readonly stdoutLostHead: boolean
  readonly stderrLostHead: boolean
  readonly stdoutSpillPath?: string
  readonly stderrSpillPath?: string
  readonly frameOverflow: boolean
}

/** Every failure points to pwsh so the model does not retry a shell that cannot recover. */
export const NATIVE_FALLBACK_HINT = ' Use the host pwsh tool instead: it is the native shell for this platform'
  + ' and remains available whenever win_bash cannot serve a call.'

export class ShellUnavailableError extends Error {
  readonly code: string

  constructor(code: string, message: string) {
    super(message)
    this.name = 'ShellUnavailableError'
    this.code = code
  }
}

export interface ShellRegistryOptions {
  readonly idleTimeoutMs?: number
  /** Builds the per-shell nested Job that blocks MSYS breakaway; injectable for tests. */
  readonly createJob?: ManagedJobFactory
}

interface LiveShell {
  readonly handle: SubprocessHandle
  readonly job: ManagedJob
  /** Recorded because only teardown knows when the directory became garbage. */
  readonly temp: string
  exited: boolean
  /** An explicit `exit N` ends the shell, and that status is still the command result. */
  exitCode: number | null
  /** Collected readers are non-consuming, so each stream resumes at its own whole-stream offset. */
  cursor: ShellCursor
}

interface IdleShell {
  readonly shell: LiveShell
  readonly timer: NodeJS.Timeout
}

interface ShellCursor {
  stdout: number
  stderr: number
}

export interface RunBudget {
  readonly stdoutBytes: number
  readonly stderrBytes: number
  readonly timeoutMs: number
  readonly signal?: AbortSignal | undefined
}

class StreamTail {
  private buffer = ''
  private offset = 0
  private bytes = 0
  private overflowed = false
  private spilled = false
  private spill: string | undefined

  constructor(private readonly label: 'stdout' | 'stderr', from = 0) {
    this.offset = from
  }

  text(): string {
    return this.buffer
  }

  lost(): boolean {
    return this.overflowed
  }

  wasCut(): boolean {
    return this.spilled
  }

  spillPath(): string | undefined {
    return this.spill
  }

  visible(budget: number): { text: string, truncated: boolean } {
    const result = tailBytes(this.buffer, budget)
    if (result.truncated) this.spilled = true
    return result
  }

  markCut(): void {
    this.spilled = true
  }

  consumed(): number {
    return this.offset
  }

  drain(handle: SubprocessHandle, watchBytes: number): { appended: boolean; prevLen: number; trimmed: boolean } {
    const reader = this.label === 'stdout' ? handle.collected.stdout : handle.collected.stderr
    if (reader === undefined) return { appended: false, prevLen: this.buffer.length, trimmed: false }
    const read = reader.readFrom(this.offset)
    this.offset = read.nextOffset
    if (read.lossy) this.overflowed = true
    if (read.spillPath !== undefined) this.spill = read.spillPath
    if (read.text === '') return { appended: false, prevLen: this.buffer.length, trimmed: false }
    const prevLen = this.buffer.length
    this.buffer += read.text
    this.bytes += byteLength(read.text)
    let trimmed = false
    while (this.bytes > watchBytes && this.buffer.length > 0) {
      this.overflowed = true
      trimmed = true
      let cut = Math.ceil(this.buffer.length / 4)
      if (cut < this.buffer.length) {
        const hi = this.buffer.charCodeAt(cut - 1)
        const lo = this.buffer.charCodeAt(cut)
        if (hi >= 0xd800 && hi <= 0xdbff && lo >= 0xdc00 && lo <= 0xdfff) cut += 1
      }
      this.bytes -= byteLength(this.buffer.slice(0, cut))
      this.buffer = this.buffer.slice(cut)
    }
    return { appended: true, prevLen, trimmed }
  }
}

function byteLength(text: string): number {
  return Buffer.byteLength(text, 'utf8')
}

export function tailBytes(text: string, budget: number): { text: string, truncated: boolean } {
  if (byteLength(text) <= budget) return { text, truncated: false }
  // Byte cuts can split UTF-8; drop the resulting replacement character.
  const bytes = Buffer.from(text, 'utf8')
  const tail = bytes.subarray(bytes.length - budget).toString('utf8')
  return { text: tail.startsWith('\uFFFD') ? tail.slice(1) : tail, truncated: true }
}

/** Agent objects key shells so their own disposal hooks release the process. */
export class ShellRegistry {
  private readonly shells = new Map<object, LiveShell>()
  private readonly idleShells = new Map<object, IdleShell>()
  private readonly restartNotices = new WeakMap<object, string>()
  private readonly queues = new WeakMap<object, Promise<void>>()
  private readonly running = new WeakMap<object, number>()
  private readonly idleTimeoutMs: number
  private readonly createJob: ManagedJobFactory

  constructor(
    private readonly subprocess: SubprocessRuntime,
    private readonly now: () => number = () => Date.now(),
    options: ShellRegistryOptions = {},
  ) {
    this.idleTimeoutMs = options.idleTimeoutMs ?? 0
    this.createJob = options.createJob ?? createStrictJob
  }

  get size(): number {
    return this.shells.size
  }

  has(owner: object): boolean {
    const shell = this.shells.get(owner)
    return shell !== undefined && !shell.exited
  }

  stateOf(owner: object): 'none' | 'idle' | 'busy' {
    if (!this.has(owner)) return 'none'
    return (this.running.get(owner) ?? 0) > 0 ? 'busy' : 'idle'
  }

  async run(
    owner: object,
    runtime: { bash: string, bin: string },
    cwd: string,
    command: string,
    budget: RunBudget,
  ): Promise<ShellResult> {
    this.clearIdle(owner)
    this.running.set(owner, (this.running.get(owner) ?? 0) + 1)
    const previous = this.queues.get(owner) ?? Promise.resolve()
    const current = previous.then(() => this.runSerialized(owner, runtime, cwd, command, budget))
    const noticed = current.then(
      result => this.announceRestart(owner, result),
      (error: unknown) => { throw this.announceRestartError(owner, error) },
    )
    const settled = noticed.then(() => undefined, () => undefined)
    this.queues.set(owner, settled)
    try {
      return await noticed
    } finally {
      const remaining = (this.running.get(owner) ?? 1) - 1
      if (remaining <= 0) {
        this.running.delete(owner)
        this.armIdle(owner)
      }
      else this.running.set(owner, remaining)
    }
  }

  private async runSerialized(
    owner: object,
    runtime: { bash: string, bin: string },
    cwd: string,
    command: string,
    budget: RunBudget,
  ): Promise<ShellResult> {
    const shell = await this.ensure(owner, runtime, cwd, budget.signal)
    const marker = markerFor(randomUUID())
    const stdout = new StreamTail('stdout', shell.cursor.stdout)
    const stderr = new StreamTail('stderr', shell.cursor.stderr)
    shell.handle.stdin?.write(buildFrame(command, marker))
    const deadline = this.now() + budget.timeoutMs
    let sawBegin = false
    let sawEnd = false
    // Advance both offsets on every return so the next call cannot reparse this frame.
    const resume = (): void => {
      shell.cursor.stdout = stdout.consumed()
      shell.cursor.stderr = stderr.consumed()
    }

    for (;;) {
      if (budget.signal?.aborted === true) {
        resume()
        await this.dispose(owner, 'the tool call was aborted')
        throw new ShellUnavailableError(
          'aborted',
          'The win_bash call was aborted and its persistent shell was stopped. The next call starts a fresh shell, '
          + 'so shell state changed before this call was aborted is gone.',
        )
      }
      const frame = readFrame(shell, stdout, stderr, marker, sawBegin, sawEnd)
      // Preserve end-marker recognition after the watch window drops the begin marker, and across split exit-code lines.
      sawEnd = frame.sawEnd
      if (!sawBegin && frame.appended) {
        const beginStart = frame.trimmed ? 0 : Math.max(0, frame.prevLen - marker.begin.length)
        sawBegin = frame.text.indexOf(marker.begin, beginStart) !== -1
      }
      if (frame.outcome !== undefined) {
        const result = complete(frame.outcome, stdout, stderr, budget)
        resume()
        return result
      }
      if (shell.exited) {
        /**
         * An unframed drained stream means the command ended the shell; its process status is the command status.
         * Without a process status, report teardown instead of inventing an exit code.
         */
        resume()
        this.shells.delete(owner)
        // A self-exited process skips dispose, so reclaim its temp directory here.
        await removeShellTempDir(shell.temp)
        const partial = tailBytes(recoverPartial(frame.text, marker), budget.stdoutBytes)
        if (shell.exitCode === null) {
          throw new ShellUnavailableError(
            'shell-exited',
            'The persistent bash shell exited without reporting a status, so this command did not complete. '
            + 'The next win_bash call starts a fresh shell in the session workspace with a new current directory and environment.',
          )
        }
        const visibleErr = stderr.visible(budget.stderrBytes)
        const note = '[the command ended the persistent bash process; the next win_bash call starts a fresh shell]'
        return {
          stdout: partial.text,
          stderr: visibleErr.text === '' ? note : visibleErr.text + '\n' + note,
          exitCode: shell.exitCode,
          stdoutTruncated: partial.truncated,
          stderrTruncated: visibleErr.truncated,
          stdoutLostHead: stdout.lost() || partial.truncated,
          stderrLostHead: stderr.lost() || visibleErr.truncated,
          frameOverflow: stdout.lost(),
          ...(stdout.wasCut() && stdout.spillPath() !== undefined ? { stdoutSpillPath: stdout.spillPath() } : {}),
          ...(stderr.wasCut() && stderr.spillPath() !== undefined ? { stderrSpillPath: stderr.spillPath() } : {}),
        }
      }
      if (this.now() > deadline) {
        await this.dispose(owner, 'the command exceeded its time budget')
        const visibleErr = stderr.visible(budget.stderrBytes)
        const note = '[timed out after ' + budget.timeoutMs.toString()
          + 'ms; the persistent shell was stopped, so the next win_bash call starts a fresh shell]'
        const partial = tailBytes(recoverPartial(frame.text, marker), budget.stdoutBytes)
        if (partial.truncated) stdout.markCut()
        resume()
        return {
          stdout: partial.text,
          stderr: visibleErr.text === '' ? note : visibleErr.text + '\n' + note,
          exitCode: TIMEOUT_EXIT_CODE,
          stdoutTruncated: partial.truncated,
          stderrTruncated: visibleErr.truncated,
          stdoutLostHead: stdout.lost() || partial.truncated,
          stderrLostHead: stderr.lost() || visibleErr.truncated,
          frameOverflow: stdout.lost(),
          ...(stdout.wasCut() && stdout.spillPath() !== undefined ? { stdoutSpillPath: stdout.spillPath() } : {}),
          ...(stderr.wasCut() && stderr.spillPath() !== undefined ? { stderrSpillPath: stderr.spillPath() } : {}),
        }
      }
      await new Promise<void>(resolve => { setTimeout(resolve, POLL_INTERVAL_MS) })
    }
  }

  private async ensure(
    owner: object,
    runtime: { bash: string, bin: string },
    cwd: string,
    signal?: AbortSignal,
  ): Promise<LiveShell> {
    const existing = this.shells.get(owner)
    if (existing !== undefined && !existing.exited) return existing
    if (existing !== undefined) this.shells.delete(owner)
    const temp = shellTempDir()
    let job: ManagedJob
    try {
      job = this.createJob()
    } catch (error) {
      throw containmentFailure(error)
    }
    let handle: SubprocessHandle
    try {
      handle = this.subprocess.spawn({
        argv: shellArgv(runtime),
        cwd,
        stdio: {
          stdin: 'pipe',
          stdout: { maxBytes: FRAME_WATCH_BYTES, spill: { maxBytes: DEFAULT_SPILL_BYTES } },
          stderr: { maxBytes: SHELL_STDERR_CAPTURE_BYTES, spill: { maxBytes: DEFAULT_SPILL_BYTES } },
        },
        graceMs: GRACE_MS,
        env: shellEnvironment(runtime, temp),
      })
    } catch (error) {
      closeJob(job)
      throw error
    }
    const shell: LiveShell = { handle, job, temp, exited: false, cursor: { stdout: 0, stderr: 0 }, exitCode: null }
    const markExited = (outcome: { exitCode: number | null }): void => {
      shell.exitCode = outcome.exitCode
      shell.exited = true
      closeJob(shell.job)
    }
    void handle.done.then(markExited, () => {
      shell.exited = true
      closeJob(shell.job)
    })
    this.shells.set(owner, shell)
    try {
      await this.handshake(shell, signal)
    } catch (error) {
      if (this.shells.get(owner) === shell) this.shells.delete(owner)
      await terminate(shell, 'startup handshake failed')
      throw error
    }
    return shell
  }

  /** Fail clearly before the first model command if the payload cannot answer. */
  private async handshake(shell: LiveShell, signal?: AbortSignal): Promise<void> {
    const marker = markerFor(randomUUID())
    const stdout = new StreamTail('stdout', shell.cursor.stdout)
    shell.handle.stdin?.write(buildFrame(HANDSHAKE_COMMAND, marker))
    const deadline = this.now() + HANDSHAKE_TIMEOUT_MS
    for (;;) {
      if (shell.exited) {
        throw new ShellUnavailableError(
          'shell-exited',
          'The vendored bash exited during startup, so win_bash cannot run commands in this session.' + NATIVE_FALLBACK_HINT,
        )
      }
      if (signal?.aborted === true) {
        throw new ShellUnavailableError('aborted', 'The win_bash call was aborted while the persistent shell was starting.')
      }
      const drained = stdout.drain(shell.handle, 256 * 1024)
      const outcome = drained.appended ? parseFrame(stdout.text(), marker, true) : undefined
      if (outcome !== undefined) {
        const facts = parseHandshakeOutput(outcome.stdout)
        if (outcome.exitCode !== 0 || facts === undefined) {
          throw new ShellUnavailableError(
            'handshake-failed',
            'The vendored bash did not report a version and Windows PID (exit ' + outcome.exitCode.toString() + ').'
            + NATIVE_FALLBACK_HINT,
          )
        }
        try {
          // The handshake forks nothing; assign before the first model command can start a native child.
          shell.job.assign(facts.winpid)
        } catch (error) {
          throw containmentFailure(error)
        }
        // Consume the handshake frame so the first command resumes after it.
        shell.cursor.stdout = stdout.consumed()
        return
      }
      if (this.now() > deadline) {
        throw new ShellUnavailableError(
          'handshake-timeout',
          'The vendored bash did not answer its startup handshake in time.' + NATIVE_FALLBACK_HINT,
        )
      }
      await new Promise<void>(resolve => { setTimeout(resolve, HANDSHAKE_POLL_MS) })
    }
  }

  private armIdle(owner: object): void {
    if (this.idleTimeoutMs <= 0 || (this.running.get(owner) ?? 0) > 0) return
    const shell = this.shells.get(owner)
    if (shell === undefined || shell.exited) return
    this.clearIdle(owner)
    const pending: IdleShell = {
      shell,
      timer: setTimeout(() => { this.expireIdle(owner, pending) }, this.idleTimeoutMs),
    }
    pending.timer.unref?.()
    this.idleShells.set(owner, pending)
  }

  private expireIdle(owner: object, pending: IdleShell): void {
    // A cleared timer may already be queued; record identity rejects that stale callback after a renewed interval.
    if (this.idleShells.get(owner) !== pending) return
    this.idleShells.delete(owner)
    if (this.shells.get(owner) !== pending.shell || pending.shell.exited || (this.running.get(owner) ?? 0) > 0) return
    this.restartNotices.set(owner,
      '[the previous persistent bash shell was stopped after ' + this.idleTimeoutMs.toString() + ' ms of inactivity;'
      + ' a replacement shell starts with fresh state, so the previous current directory, exported variables, functions and shell history are gone]')
    void this.dispose(owner, 'the persistent shell exceeded its idle timeout')
  }

  private clearIdle(owner: object): void {
    const pending = this.idleShells.get(owner)
    if (pending === undefined) return
    this.idleShells.delete(owner)
    clearTimeout(pending.timer)
  }

  private takeRestartNotice(owner: object): string | undefined {
    const notice = this.restartNotices.get(owner)
    if (notice !== undefined) this.restartNotices.delete(owner)
    return notice
  }

  private announceRestart(owner: object, result: ShellResult): ShellResult {
    const notice = this.takeRestartNotice(owner)
    if (notice === undefined) return result
    return { ...result, stderr: notice + (result.stderr === '' ? '' : '\n' + result.stderr) }
  }

  private announceRestartError(owner: object, error: unknown): unknown {
    const notice = this.takeRestartNotice(owner)
    if (notice === undefined) return error
    if (error instanceof Error) {
      error.message += '\n' + notice
      return error
    }
    return new Error(String(error) + '\n' + notice)
  }

  /** Terminate the managed range so descendants cannot survive the shell. */
  async dispose(owner: object, reason: string): Promise<void> {
    this.clearIdle(owner)
    const shell = this.shells.get(owner)
    if (shell === undefined) return
    this.shells.delete(owner)
    await terminate(shell, reason)
  }

  async disposeAll(reason: string): Promise<void> {
    for (const pending of this.idleShells.values()) clearTimeout(pending.timer)
    this.idleShells.clear()
    const shells = [...this.shells.values()]
    this.shells.clear()
    await Promise.allSettled(shells.map(shell => terminate(shell, reason)))
  }
}

interface FrameRead {
  readonly outcome: FrameOutcome | undefined
  readonly text: string
  readonly appended: boolean
  readonly prevLen: number
  readonly trimmed: boolean
  readonly sawEnd: boolean
}

/** Drain and parse together so a completed frame cannot remain for the next call to consume. */
function readFrame(
  shell: LiveShell,
  stdout: StreamTail,
  stderr: StreamTail,
  marker: FrameMarker,
  sawBegin: boolean,
  prevSawEnd: boolean,
): FrameRead {
  const drained = stdout.drain(shell.handle, FRAME_WATCH_BYTES)
  stderr.drain(shell.handle, FRAME_WATCH_BYTES)
  const text = stdout.text()
  let sawEnd = prevSawEnd
  let outcome: FrameOutcome | undefined
  if (drained.appended) {
    if (drained.trimmed) {
      sawEnd = text.includes(marker.end)
    } else if (!sawEnd) {
      const endStart = Math.max(0, drained.prevLen - marker.end.length)
      sawEnd = text.indexOf(marker.end, endStart) !== -1
    }
    if (sawEnd) {
      outcome = parseFrame(text, marker, sawBegin)
    }
  }
  return {
    outcome,
    text,
    appended: drained.appended,
    prevLen: drained.prevLen,
    trimmed: drained.trimmed,
    sawEnd,
  }
}

/** Use parsed stdout; the accumulator also contains markers and earlier stream bytes. */
function complete(outcome: FrameOutcome, stdout: StreamTail, stderr: StreamTail, budget: RunBudget): ShellResult {
  const visibleOut = tailBytes(outcome.stdout, budget.stdoutBytes)
  if (visibleOut.truncated) stdout.markCut()
  const visibleErr = stderr.visible(budget.stderrBytes)
  const outDropped = outcome.lostPrefix || stdout.lost() || visibleOut.truncated
  return {
    stdout: visibleOut.text,
    stderr: visibleErr.text,
    exitCode: outcome.exitCode,
    stdoutTruncated: outDropped,
    stderrTruncated: visibleErr.truncated,
    stdoutLostHead: outDropped,
    stderrLostHead: stderr.lost() || visibleErr.truncated,
    frameOverflow: stdout.lost(),
    ...(stdout.wasCut() && stdout.spillPath() !== undefined ? { stdoutSpillPath: stdout.spillPath() } : {}),
    ...(stderr.wasCut() && stderr.spillPath() !== undefined ? { stderrSpillPath: stderr.spillPath() } : {}),
  }
}

function recoverPartial(text: string, marker: FrameMarker): string {
  const begin = text.lastIndexOf(marker.begin)
  return begin < 0 ? text : text.slice(begin + marker.begin.length).replace(/^\n/, '')
}

/** A shell without the nested Job cannot promise descendant cleanup, so startup fails toward pwsh. */
function containmentFailure(error: unknown): ShellUnavailableError {
  const detail = error instanceof Error ? error.message : String(error)
  return new ShellUnavailableError(
    'job-containment-failed',
    'win_bash could not place bash in a child Job Object, so descendants could outlive the shell (' + detail + ').'
    + NATIVE_FALLBACK_HINT,
  )
}

function closeJob(job: ManagedJob): void {
  try {
    job.close()
  } catch {
  }
}

/** Delete the temp directory only after the managed range is gone. */
async function terminate(shell: LiveShell, reason: string): Promise<void> {
  void reason
  try {
    shell.handle.terminate()
  } catch {
  }
  closeJob(shell.job)
  try {
    await shell.handle.waitForExit()
  } catch {
  }
  await removeShellTempDir(shell.temp)
}
