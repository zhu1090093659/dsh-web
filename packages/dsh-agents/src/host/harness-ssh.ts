import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AgentsError } from '../core/errors.ts'
import type { HarnessProfile } from '../protocol.ts'
import type { HarnessAdapter } from './harness-adapter.ts'
import { assertSshLaunchCommand, harnessShellJoin, harnessShellQuote } from './harness-shell.ts'
import {
  HARNESS_DIAGNOSTIC_MAX_BYTES,
  HARNESS_POLL_INTERVAL_MS,
  HARNESS_PROBE_TIMEOUT_MS,
  HARNESS_STDERR_MAX_BYTES,
  HARNESS_STDOUT_MAX_BYTES,
  HARNESS_START_TIMEOUT_MS,
  boundHarnessText,
  firstNonEmptyLine,
  interpretHarnessOutcome,
  type HarnessProbeOutcome,
  type HarnessRunHandle,
  type HarnessRunInput,
  type HarnessRunOutcome,
  type HarnessRunner,
} from './harness-runner.ts'

const REMOTE_RUNS_RELATIVE = '/.dsh/dsh-agents/harness-runs'

// /proc/<pid>/stat field 22 (starttime) and field 5 (pgrp) are words 20 and 3 after the last ') '.
const PID_START_FUNC = [
  'p_start() {',
  '  s=$(cat "/proc/$1/stat" 2>/dev/null) || s=',
  '  if [ -n "$s" ]; then',
  '    r=${s##*) }',
  '    set -f',
  '    set -- $r',
  '    printf %s "${20-}"',
  '  else',
  '    LC_ALL=C ps -o lstart= -p "$1" 2>/dev/null',
  '  fi',
  '  return 0',
  '}',
].join('\n')

const PID_PGID_FUNC = [
  'p_pgid() {',
  '  s=$(cat "/proc/$1/stat" 2>/dev/null) || s=',
  '  if [ -n "$s" ]; then',
  '    r=${s##*) }',
  '    set -f',
  '    set -- $r',
  '    printf %s "${3-}"',
  '  else',
  '    g=$(LC_ALL=C ps -o pgid= -p "$1" 2>/dev/null) || g=',
  '    set -f',
  '    set -- $g',
  '    printf %s "${1-}"',
  '  fi',
  '  return 0',
  '}',
].join('\n')

/** One raw log slice; base64 keeps each transport answer under dsh-ssh's 2 MiB cap. */
const LOG_CHUNK_RAW_BYTES = 1_000_000

// Combined base64 peaks at ~1.34 MB, staying under both 1.5 MiB budget and dsh-ssh's 2 MiB cap.
const FAST_STDOUT_RAW_BYTES = 800_000
const FAST_STDERR_RAW_BYTES = 200_000
const LOG_FETCH_MAGIC = 'DSH_SSH_LOG_V1'
const LOG_SPLIT_A = '__DSH_SSH_LOG_SPLIT_A__'
const LOG_SPLIT_B = '__DSH_SSH_LOG_SPLIT_B__'
const LOG_CLEANED = 'DSH_SSH_LOG_CLEANED'

const KILL_GRACE_MS = 5_000

const CANCEL_DEADLINE_MS = 10_000

const MAX_POLL_FAILURES = 3

export interface HarnessSshExecOptions {
  timeoutMs?: number
  signal?: AbortSignal
}

export interface HarnessSshExecResult {
  success: boolean
  exitCode: number | null
  timedOut: boolean
  stdout: string
  stderr: string
  error?: string
}

export interface HarnessSshHostLike {
  alias: string
}

/** One long-lived remote exec channel as the dsh-ssh service exposes it. */
export interface HarnessSshExecChannel {
  write(data: string | Buffer): boolean
  end(): void
  close(): void
  readonly closed: boolean
  onData(listener: (chunk: Buffer) => void): void
  onStderr(listener: (chunk: Buffer) => void): void
  onError(listener: (error: Error) => void): void
  onClose(listener: (code: number | null) => void): void
}

/** The dsh-ssh service face restated structurally; the package never imports dsh-ssh. */
export interface HarnessSshFace {
  hosts: {
    list(): HarnessSshHostLike[]
    find(alias: string): HarnessSshHostLike | undefined
  }
  exec(alias: string, command: string, options?: HarnessSshExecOptions): Promise<HarnessSshExecResult>
  upload(alias: string, localPath: string, remotePath: string): Promise<unknown>
  /** Optional so an older dsh-ssh build still works for one-shot runs; persistent sessions require it. */
  openChannel?(alias: string, command: string, options?: { signal?: AbortSignal }): Promise<HarnessSshExecChannel>
}

export interface SshHarnessRunnerOptions {
  ssh: () => HarnessSshFace | undefined
  pollIntervalMs?: number
}

function delay(ms: number): Promise<void> {
  return new Promise(resolve => {
    const timer = setTimeout(resolve, ms)
    timer.unref?.()
  })
}

function detailOf(result: HarnessSshExecResult): string {
  return firstNonEmptyLine(result.stderr) ?? result.error ?? ('the remote command exited with code ' + String(result.exitCode))
}

function remoteCwd(profileCwd: string | undefined, remoteHome: string): string {
  const trimmed = profileCwd?.trim() ?? ''
  if (trimmed === '') return remoteHome
  if (trimmed.startsWith('/')) return trimmed
  return remoteHome.replace(/\/+$/, '') + '/' + trimmed
}

function parseExitCode(raw: string | undefined): number | null {
  const trimmed = (raw ?? '').trim()
  if (!/^-?\d+$/.test(trimmed)) return null
  const value = Number(trimmed)
  return Number.isSafeInteger(value) ? value : null
}

function fastLogCommand(stdoutPath: string, stderrPath: string, directory: string, withCleanup: boolean): string {
  const outQ = harnessShellQuote(stdoutPath)
  const errQ = harnessShellQuote(stderrPath)
  const lines = [
    'tail -c ' + String(FAST_STDOUT_RAW_BYTES) + ' ' + outQ + ' 2>/dev/null | base64',
    'printf \'\\n' + LOG_SPLIT_A + '\\n\'',
    'tail -c ' + String(FAST_STDERR_RAW_BYTES) + ' ' + errQ + ' 2>/dev/null | base64',
    'printf \'\\n' + LOG_SPLIT_B + '\\n\'',
    'printf \'' + LOG_FETCH_MAGIC + '\\n\'',
    'os=$(wc -c 2>/dev/null < ' + outQ + ' || printf 0)',
    'es=$(wc -c 2>/dev/null < ' + errQ + ' || printf 0)',
    'set -f; set -- $os; os=${1:-0}; set -- $es; es=${1:-0}',
    'printf \'%s\\n\' "$os"',
    'printf \'%s\\n\' "$es"',
  ]
  if (withCleanup) {
    lines.push(
      'if [ "$os" -le ' + String(FAST_STDOUT_RAW_BYTES) + ' ] 2>/dev/null && [ "$es" -le ' + String(FAST_STDERR_RAW_BYTES) + ' ] 2>/dev/null; then if rm -rf '
        + harnessShellQuote(directory) + '; then printf \'' + LOG_CLEANED + '\\n\'; fi; fi',
    )
  }
  return lines.join('\n')
}

function decodeFastSection(lines: readonly string[], size: number): string | undefined {
  const b64 = lines.join('').replace(/\s+/g, '')
  if (b64 !== '' && (!/^[A-Za-z0-9+/]+={0,2}$/.test(b64) || b64.length % 4 !== 0)) return undefined
  const buf = Buffer.from(b64, 'base64')
  if (buf.length !== size || buf.toString('base64') !== b64) return undefined
  return buf.toString('utf8')
}

function parseFastLogReply(stdout: string): { outText?: string; errText?: string; outSize: number; errSize: number; cleaned: boolean } | undefined {
  const lines = stdout.split('\n')
  const idxA = lines.indexOf(LOG_SPLIT_A)
  if (idxA < 0) return undefined
  const idxB = lines.indexOf(LOG_SPLIT_B, idxA + 1)
  if (idxB <= idxA) return undefined
  if ((lines[idxB + 1] ?? '') !== LOG_FETCH_MAGIC) return undefined
  const outSizeRaw = (lines[idxB + 2] ?? '').trim()
  const errSizeRaw = (lines[idxB + 3] ?? '').trim()
  if (!/^\d+$/.test(outSizeRaw) || !/^\d+$/.test(errSizeRaw)) return undefined
  const outSize = Number(outSizeRaw)
  const errSize = Number(errSizeRaw)
  if (!Number.isSafeInteger(outSize) || !Number.isSafeInteger(errSize)) return undefined
  const trailer = lines.slice(idxB + 4).map(line => line.trim()).filter(line => line !== '')
  const cleaned = trailer.length === 1 && trailer[0] === LOG_CLEANED
  if (trailer.length > (cleaned ? 1 : 0)) return undefined
  if (cleaned && (outSize > FAST_STDOUT_RAW_BYTES || errSize > FAST_STDERR_RAW_BYTES)) return undefined
  const outText = outSize <= FAST_STDOUT_RAW_BYTES ? decodeFastSection(lines.slice(0, idxA), outSize) : undefined
  if (outSize <= FAST_STDOUT_RAW_BYTES && outText === undefined) return undefined
  const errText = errSize <= FAST_STDERR_RAW_BYTES ? decodeFastSection(lines.slice(idxA + 1, idxB), errSize) : undefined
  if (errSize <= FAST_STDERR_RAW_BYTES && errText === undefined) return undefined
  return { ...(outText === undefined ? {} : { outText }), ...(errText === undefined ? {} : { errText }), outSize, errSize, cleaned }
}

function remoteExit(state: HarnessSshExecResult): { state: 'exited' | 'lost' | 'running' | 'failed'; exitCode?: number | null; detail?: string } {
  const lines = state.stdout.split(/\r?\n/)
  const first = (lines[0] ?? '').trim()
  if (first === 'state=exited') return { state: 'exited', exitCode: parseExitCode(lines[1]) }
  if (first === 'state=running') return { state: 'running' }
  if (first === 'state=lost') return { state: 'lost' }
  return { state: 'failed', detail: state.error ?? (first === '' ? 'the dsh-ssh status answer was empty' : 'the dsh-ssh status answer was not readable') }
}

/** Runs one CLI harness on a dsh-ssh host; the launcher outlives this process. */
export class SshHarnessRunner implements HarnessRunner {
  private readonly ssh: () => HarnessSshFace | undefined
  private readonly pollIntervalMs: number

  constructor(options: SshHarnessRunnerOptions) {
    this.ssh = options.ssh
    this.pollIntervalMs = options.pollIntervalMs ?? HARNESS_POLL_INTERVAL_MS
  }

  async start(profile: HarnessProfile, adapter: HarnessAdapter, input: HarnessRunInput): Promise<HarnessRunHandle> {
    const face = this.ssh()
    if (face === undefined) throw new AgentsError('harness-ssh-unavailable', 'the dsh-ssh service is not available, so an ssh harness cannot run')
    if (typeof face.upload !== 'function') throw new AgentsError('harness-ssh-unavailable', 'the dsh-ssh service offers no file upload, so an ssh harness cannot run')
    const alias = profile.sshHost
    if (alias === undefined || alias.trim() === '') throw new AgentsError('harness-ssh-host-unknown', 'this harness profile names no dsh-ssh host alias')
    if (face.hosts.find(alias) === undefined) throw new AgentsError('harness-ssh-host-unknown', 'the dsh-ssh host registry has no host called "' + alias + '"')
    if (input.signal?.aborted) throw new Error('the harness run was cancelled before it started')
    const homeResult = await face.exec(alias, 'printf %s "$HOME"', { timeoutMs: 10_000 })
    const remoteHome = homeResult.stdout.trim()
    if (!homeResult.success || homeResult.exitCode !== 0 || remoteHome === '' || remoteHome.includes('\n') || !remoteHome.startsWith('/')) {
      throw new Error('the ssh harness could not resolve the remote home directory: ' + detailOf(homeResult))
    }
    const runId = randomUUID()
    const directory = remoteHome.replace(/\/+$/, '') + REMOTE_RUNS_RELATIVE + '/' + runId
    const runCwd = remoteCwd(profile.cwd, remoteHome)
    const invocation = adapter.invocation(profile, { prompt: input.prompt, cwd: runCwd })
    assertSshLaunchCommand(profile.env, invocation.argv)
    const directoryQuoted = harnessShellQuote(directory)
    const stdoutPath = directory + '/stdout.log'
    const stderrPath = directory + '/stderr.log'
    const promptPath = directory + '/prompt.txt'
    const commandLines: string[] = ['cd ' + harnessShellQuote(runCwd) + ' || exit 125']
    for (const [key, value] of Object.entries(profile.env ?? {})) {
      commandLines.push('export ' + key + '=' + harnessShellQuote(value))
    }
    const stdinRedirect = invocation.stdin === undefined ? ' < /dev/null' : ' < ' + harnessShellQuote(promptPath)
    commandLines.push('exec ' + harnessShellJoin(invocation.argv) + stdinRedirect + ' > ' + harnessShellQuote(stdoutPath) + ' 2> ' + harnessShellQuote(stderrPath))
    const cmdScript = commandLines.join('\n') + '\n'
    const wrapperScript = 'umask 077\nsh cmd.sh\ncode=$?\nprintf \'%s\\n\' "$code" > exit.tmp\nmv exit.tmp exit\n'
    try {
      const directoryCreated = await face.exec(alias, 'umask 077 && mkdir -p ' + directoryQuoted + ' && chmod 700 ' + directoryQuoted, { timeoutMs: HARNESS_START_TIMEOUT_MS })
      if (!directoryCreated.success || directoryCreated.exitCode !== 0) throw new Error('the remote run directory could not be created: ' + detailOf(directoryCreated))
      const scratch = mkdtempSync(join(tmpdir(), 'dsh-agents-harness-'))
      try {
        const files: Array<[string, string]> = [['cmd.sh', cmdScript], ['wrapper.sh', wrapperScript]]
        if (invocation.stdin !== undefined) files.push(['prompt.txt', invocation.stdin])
        for (const [name, content] of files) {
          const localPath = join(scratch, name)
          writeFileSync(localPath, content, { encoding: 'utf8', mode: 0o600 })
          await face.upload(alias, localPath, directory + '/' + name)
        }
      } finally {
        rmSync(scratch, { recursive: true, force: true })
      }
    } catch (error) {
      await this.cleanup(face, alias, directory)
      throw new Error('the ssh harness files could not be prepared: ' + (error instanceof Error ? error.message : String(error)), { cause: error })
    }
    const launch = [
      'cd ' + directoryQuoted + ' || exit 1',
      PID_START_FUNC,
      'if command -v setsid >/dev/null 2>&1; then setsid nohup sh wrapper.sh </dev/null >/dev/null 2>&1 & else nohup sh wrapper.sh </dev/null >/dev/null 2>&1 & fi',
      'p_val=$!',
      'echo "$p_val" > pid',
      's_val=$(p_start "$p_val")',
      '(umask 077 && printf \'%s\\n\' "$s_val" > pid.start)',
      'cat pid',
    ].join('\n')
    let started: HarnessSshExecResult
    try {
      started = await face.exec(alias, launch, { timeoutMs: HARNESS_START_TIMEOUT_MS })
    } catch (error) {
      await this.cleanup(face, alias, directory)
      throw new Error('the ssh harness could not start: ' + (error instanceof Error ? error.message : String(error)), { cause: error })
    }
    const pidText = started.stdout.trim().split(/\r?\n/).pop()?.trim() ?? ''
    const pidNumber = Number(pidText)
    if (!started.success || started.exitCode !== 0 || !/^\d+$/.test(pidText) || !Number.isSafeInteger(pidNumber) || pidNumber <= 0) {
      const detail = detailOf(started)
      await this.cleanup(face, alias, directory)
      throw new Error('the ssh harness could not start: ' + detail)
    }
    const pid = pidText
    const exitPathQuoted = harnessShellQuote(directory + '/exit')
    const pidPathQuoted = harnessShellQuote(directory + '/pid')
    const pidStartPathQuoted = harnessShellQuote(directory + '/pid.start')
    const precheckCommand = [
      PID_START_FUNC,
      PID_PGID_FUNC,
      'p=' + harnessShellQuote(pid),
      'case $p in',
      '  \'\'|*[!0-9]*|0) printf \'skip\\n\' ;;',
      '  *)',
      '    if [ -f ' + pidStartPathQuoted + ' ]; then',
      '      expected=$(cat ' + pidStartPathQuoted + ' 2>/dev/null) || expected=',
      '      if kill -0 "$p" 2>/dev/null; then',
      '        current=$(p_start "$p")',
      '        if [ -n "$current" ] && [ "x$current" = "x$expected" ]; then',
      '          g=$(p_pgid "$p")',
      '          if [ -n "$g" ] && [ "x$g" = "x$p" ]; then printf \'group\\n\'; else printf \'pid\\n\'; fi',
      '        else',
      '          printf \'skip\\n\'',
      '        fi',
      '      else',
      '        printf \'skip\\n\'',
      '      fi',
      '    else',
      '      g=$(p_pgid "$p")',
      '      if [ -n "$g" ] && [ "x$g" = "x$p" ]; then printf \'group\\n\'; else printf \'pid\\n\'; fi',
      '    fi',
      '    ;;',
      'esac',
    ].join('\n')
    let settled = false
    let settling = false
    let cancelled = false
    let timedOut = false
    let forceDeadline: NodeJS.Timeout | undefined
    let timeoutTimer: NodeJS.Timeout | undefined
    let killTimer: NodeJS.Timeout | undefined
    let resolveOutcome!: (outcome: HarnessRunOutcome) => void
    const result = new Promise<HarnessRunOutcome>((resolve) => { resolveOutcome = resolve })
    let resolveClosed!: () => void
    const closed = new Promise<void>((resolve) => { resolveClosed = resolve })

    const killRemote = async (signal: 'TERM' | 'KILL'): Promise<boolean> => {
      try {
        const checked = await face.exec(alias, precheckCommand, { timeoutMs: 10_000 })
        if (!checked.success || checked.exitCode !== 0) return false
        const verdict = checked.stdout.trim()
        if (verdict === 'skip') return true
        let command: string
        if (verdict === 'pid') {
          command = 'kill -' + signal + ' ' + pid + ' 2>/dev/null || true'
        } else if (verdict === 'group' || verdict === '') {
          command = 'kill -' + signal + ' -' + pid + ' 2>/dev/null || kill -' + signal + ' ' + pid + ' 2>/dev/null || true'
        } else {
          return false
        }
        const killed = await face.exec(alias, command, { timeoutMs: 10_000 })
        return killed.success
      } catch {
        return false
      }
    }

    const fetchLog = async (path: string, maxBytes: number): Promise<{ text: string; error?: string }> => {
      const quoted = harnessShellQuote(path)
      try {
        const sizeResult = await face.exec(alias, 'wc -c < ' + quoted + ' 2>/dev/null || printf 0', { timeoutMs: 15_000 })
        if (!sizeResult.success || sizeResult.exitCode !== 0) return { text: '', error: detailOf(sizeResult) }
        const sizeText = sizeResult.stdout.trim()
        if (!/^\d+$/.test(sizeText)) return { text: '', error: 'the remote log size was unreadable' }
        const size = Number(sizeText)
        if (!Number.isSafeInteger(size)) return { text: '', error: 'the remote log size was unreadable' }
        const chunks: Buffer[] = []
        let offset = Math.max(0, size - maxBytes)
        while (offset < size) {
          const length = Math.min(LOG_CHUNK_RAW_BYTES, size - offset)
          const chunk = await face.exec(alias, 'tail -c +' + String(offset + 1) + ' ' + quoted + ' | head -c ' + String(length) + ' | base64', { timeoutMs: 30_000 })
          if (!chunk.success || chunk.exitCode !== 0) {
            return { text: Buffer.concat(chunks).toString('utf8'), error: detailOf(chunk) }
          }
          chunks.push(Buffer.from(chunk.stdout.replace(/\s+/g, ''), 'base64'))
          offset += length
        }
        return { text: Buffer.concat(chunks).toString('utf8') }
      } catch (error) {
        return { text: '', error: error instanceof Error ? error.message : String(error) }
      }
    }

    const finish = async (exitCode: number | null, lost = false, options: { error?: string; skipCleanup?: boolean } = {}): Promise<void> => {
      if (settled || settling) return
      settling = true
      if (timeoutTimer !== undefined) clearTimeout(timeoutTimer)
      if (killTimer !== undefined) clearTimeout(killTimer)
      if (forceDeadline !== undefined) clearTimeout(forceDeadline)
      input.signal?.removeEventListener('abort', onAbort)
      let stdout = ''
      let stderr = ''
      let logError: string | undefined
      let fastCleaned = false
      if (!lost) {
        let fast: ReturnType<typeof parseFastLogReply>
        try {
          const reply = await face.exec(alias, fastLogCommand(stdoutPath, stderrPath, directory, options.skipCleanup !== true), { timeoutMs: 30_000 })
          fast = reply.success && reply.exitCode === 0 ? parseFastLogReply(reply.stdout) : undefined
        } catch {
          fast = undefined
        }
        const out = fast?.outText !== undefined
          ? { text: fast.outText }
          : await fetchLog(stdoutPath, HARNESS_STDOUT_MAX_BYTES)
        const err = fast?.errText !== undefined
          ? { text: fast.errText }
          : await fetchLog(stderrPath, HARNESS_STDERR_MAX_BYTES)
        fastCleaned = fast?.cleaned === true
        stdout = out.text
        if (out.error !== undefined) logError = 'the ssh stdout log could not be read: ' + out.error
        stderr = err.text
        if (logError === undefined && err.error !== undefined) logError = 'the ssh stderr log could not be read: ' + err.error
      }
      let outcome: HarnessRunOutcome
      if (timedOut) {
        outcome = { ok: false, text: '', error: 'the harness run timed out after ' + String(profile.timeoutMs) + ' ms' }
      } else if (cancelled) {
        outcome = { ok: false, aborted: true, text: '', error: 'the harness run was cancelled' }
      } else if (options.error !== undefined) {
        outcome = { ok: false, text: stdout, error: boundHarnessText(options.error, HARNESS_DIAGNOSTIC_MAX_BYTES) }
      } else if (lost || exitCode === null) {
        outcome = { ok: false, text: stdout, error: 'the remote harness process disappeared without an exit record' }
      } else if (logError !== undefined) {
        outcome = { ok: false, text: stdout, error: boundHarnessText(logError, HARNESS_DIAGNOSTIC_MAX_BYTES) }
      } else {
        outcome = interpretHarnessOutcome(adapter, { stdout, stderr, exitCode })
      }
      settled = true
      settling = false
      resolveOutcome(outcome)
      resolveClosed()
      if (options.skipCleanup !== true && !fastCleaned) await this.cleanup(face, alias, directory)
    }

    const abortRun = (kind: 'cancel' | 'timeout'): void => {
      if (settled || settling) return
      if (kind === 'cancel') cancelled = true
      else timedOut = true
      void killRemote('TERM').then((killed) => {
        if (settled || settling || killTimer !== undefined || !killed) return
        killTimer = setTimeout(() => {
          if (settled || settling) return
          void killRemote('KILL')
        }, KILL_GRACE_MS)
        killTimer.unref?.()
      })
      if (forceDeadline === undefined) {
        forceDeadline = setTimeout(() => {
          void finish(null, true, { skipCleanup: true })
        }, CANCEL_DEADLINE_MS)
        forceDeadline.unref?.()
      }
    }
    const onAbort = (): void => { abortRun('cancel') }
    if (input.signal !== undefined) {
      input.signal.addEventListener('abort', onAbort, { once: true })
      if (input.signal.aborted) onAbort()
    }
    if (profile.timeoutMs !== undefined) {
      timeoutTimer = setTimeout(() => { abortRun('timeout') }, profile.timeoutMs)
      timeoutTimer.unref?.()
    }

    const statusCommand = [
      PID_START_FUNC,
      'if [ -f ' + exitPathQuoted + ' ]; then',
      "  printf 'state=exited\\n'",
      '  cat ' + exitPathQuoted,
      'else',
      '  p=$(cat ' + pidPathQuoted + ' 2>/dev/null) || p=',
      '  alive=0',
      '  if [ -n "$p" ] && kill -0 "$p" 2>/dev/null; then alive=1; fi',
      '  matched=0',
      '  if [ "$alive" = 1 ]; then',
      '    if [ -f ' + pidStartPathQuoted + ' ]; then',
      '      expected=$(cat ' + pidStartPathQuoted + ' 2>/dev/null) || expected=',
      '      current=$(p_start "$p")',
      '      if [ -n "$current" ] && [ "x$current" = "x$expected" ]; then matched=1; fi',
      '    else',
      '      matched=1',
      '    fi',
      '  fi',
      '  if [ "$matched" = 1 ]; then',
      "    printf 'state=running\\n'",
      '  elif [ -f ' + exitPathQuoted + ' ]; then',
      "    printf 'state=exited\\n'",
      '    cat ' + exitPathQuoted,
      '  else',
      "    printf 'state=lost\\n'",
      '  fi',
      'fi',
    ].join('\n')

    const loop = async (): Promise<void> => {
      let failures = 0
      let lastDetail = ''
      for (;;) {
        if (settled || settling) return
        await delay(this.pollIntervalMs)
        if (settled || settling) return
        let poll: HarnessSshExecResult
        try {
          poll = await face.exec(alias, statusCommand, { timeoutMs: 15_000 })
        } catch (error) {
          failures += 1
          lastDetail = error instanceof Error ? error.message : String(error)
          if (failures >= MAX_POLL_FAILURES) {
            const killed = await killRemote('TERM')
            await finish(null, true, { error: 'the dsh-ssh status poll failed: ' + lastDetail, skipCleanup: !killed })
            return
          }
          continue
        }
        if (!poll.success || poll.exitCode !== 0) {
          failures += 1
          lastDetail = detailOf(poll)
          if (failures >= MAX_POLL_FAILURES) {
            const killed = await killRemote('TERM')
            await finish(null, true, { error: 'the dsh-ssh status poll failed: ' + lastDetail, skipCleanup: !killed })
            return
          }
          continue
        }
        failures = 0
        const status = remoteExit(poll)
        if (status.state === 'running') continue
        if (status.state === 'exited') { await finish(status.exitCode ?? null); return }
        if (status.state === 'lost') { await finish(null, true); return }
        const killed = await killRemote('TERM')
        await finish(null, true, { error: status.detail ?? 'the dsh-ssh status answer was not readable', skipCleanup: !killed })
        return
      }
    }
    void loop().catch((error: unknown) => {
      void finish(null, true, { error: 'the ssh harness poll loop failed: ' + (error instanceof Error ? error.message : String(error)) })
    })
    return {
      result,
      cancel: async (): Promise<void> => {
        abortRun('cancel')
        await closed
      },
    }
  }

  async probe(profile: HarnessProfile, adapter: HarnessAdapter, signal?: AbortSignal): Promise<HarnessProbeOutcome> {
    const face = this.ssh()
    if (face === undefined) return { ok: false, error: 'the dsh-ssh service is not available, so an ssh harness cannot be probed' }
    const alias = profile.sshHost
    if (alias === undefined || alias.trim() === '' || face.hosts.find(alias) === undefined) {
      return { ok: false, error: 'the dsh-ssh host registry has no host called "' + String(alias) + '"' }
    }
    const command = profile.command?.trim() || adapter.defaultCommand
    let result: HarnessSshExecResult
    try {
      const line = harnessShellJoin([command, ...(adapter.versionArgs ?? ['--version'])])
      result = await face.exec(alias, line, { timeoutMs: HARNESS_PROBE_TIMEOUT_MS, ...(signal === undefined ? {} : { signal }) })
    } catch (error) {
      return { ok: false, error: boundHarnessText(error instanceof Error ? error.message : String(error), HARNESS_DIAGNOSTIC_MAX_BYTES) }
    }
    if (result.timedOut) return { ok: false, error: 'the version probe timed out' }
    if (result.success && result.exitCode === 0) {
      return { ok: true, version: boundHarnessText(firstNonEmptyLine(result.stdout) ?? firstNonEmptyLine(result.stderr) ?? '', 200) }
    }
    const detail = firstNonEmptyLine(result.stderr) ?? result.error ?? ('the version probe exited with code ' + String(result.exitCode))
    return { ok: false, error: boundHarnessText(detail, HARNESS_DIAGNOSTIC_MAX_BYTES) }
  }

  private async cleanup(face: HarnessSshFace, alias: string, directory: string): Promise<void> {
    try {
      await face.exec(alias, 'rm -rf ' + harnessShellQuote(directory), { timeoutMs: 10_000 })
    } catch { /* Cleanup is best-effort; the run outcome is already decided. */ }
  }
}
