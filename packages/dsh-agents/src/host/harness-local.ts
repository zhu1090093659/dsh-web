import { spawn } from 'node:child_process'
import type { HarnessProfile } from '../protocol.ts'
import type { HarnessAdapter, HarnessInvocation } from './harness-adapter.ts'
import { resolveHarnessCommand } from './harness-command.ts'
import {
  HARNESS_DIAGNOSTIC_MAX_BYTES,
  HARNESS_PROBE_TIMEOUT_MS,
  HARNESS_STDERR_MAX_BYTES,
  HARNESS_STDOUT_MAX_BYTES,
  HarnessTailBuffer,
  boundHarnessText,
  firstNonEmptyLine,
  harnessEnvironment,
  interpretHarnessOutcome,
  resolveHarnessCwd,
  type HarnessProbeOutcome,
  type HarnessRunHandle,
  type HarnessRunInput,
  type HarnessRunOutcome,
  type HarnessRunner,
} from './harness-runner.ts'

const KILL_GRACE_MS = 5_000

/** Runs one CLI harness on this machine without a shell. */
export class LocalHarnessRunner implements HarnessRunner {
  async start(profile: HarnessProfile, adapter: HarnessAdapter, input: HarnessRunInput): Promise<HarnessRunHandle> {
    const cwd = resolveHarnessCwd(profile.cwd, input.cwd)
    const invocation = adapter.invocation(profile, { prompt: input.prompt, cwd })
    if (invocation.argv.length === 0 || invocation.argv[0].trim() === '') throw new Error('the harness adapter returned no command')
    return await spawnHarness(profile, adapter, invocation, cwd, input.signal)
  }

  async probe(profile: HarnessProfile, adapter: HarnessAdapter, signal?: AbortSignal): Promise<HarnessProbeOutcome> {
    const command = profile.command?.trim() || adapter.defaultCommand
    const argv = [command, ...(adapter.versionArgs ?? ['--version'])]
    return await probeLocal(profile, argv, signal)
  }
}

function spawnHarness(
  profile: HarnessProfile,
  adapter: HarnessAdapter,
  invocation: HarnessInvocation,
  cwd: string,
  signal: AbortSignal | undefined,
): Promise<HarnessRunHandle> {
  return new Promise((resolveHandle, rejectHandle) => {
    if (signal?.aborted) {
      rejectHandle(new Error('the harness run was cancelled before it started'))
      return
    }
    let child
    try {
      const env = harnessEnvironment(profile)
      const target = resolveHarnessCommand(invocation.argv, env)
      child = spawn(target.command, target.args, {
        cwd,
        env,
        stdio: ['pipe', 'pipe', 'pipe'],
        detached: process.platform !== 'win32',
        windowsHide: true,
      })
    } catch (error) {
      rejectHandle(error)
      return
    }
    let started = false
    let settled = false
    let cancelled = false
    let timedOut = false
    const stdout = new HarnessTailBuffer(HARNESS_STDOUT_MAX_BYTES)
    const stderr = new HarnessTailBuffer(HARNESS_STDERR_MAX_BYTES)
    let killTimer: NodeJS.Timeout | undefined
    let timeoutTimer: NodeJS.Timeout | undefined
    let resolveOutcome!: (outcome: HarnessRunOutcome) => void
    const result = new Promise<HarnessRunOutcome>((resolve) => { resolveOutcome = resolve })
    let resolveClosed!: () => void
    const closed = new Promise<void>((resolve) => { resolveClosed = resolve })

    const terminate = (): void => {
      if (settled) return
      try {
        if (process.platform !== 'win32' && child.pid !== undefined) process.kill(-child.pid, 'SIGTERM')
        else child.kill('SIGTERM')
      } catch {
        try { child.kill('SIGTERM') } catch { /* The process may already be gone. */ }
      }
      if (killTimer === undefined) {
        killTimer = setTimeout(() => {
          try {
            if (process.platform !== 'win32' && child.pid !== undefined) process.kill(-child.pid, 'SIGKILL')
            else child.kill('SIGKILL')
          } catch { /* The process may already be gone. */ }
        }, KILL_GRACE_MS)
        killTimer.unref?.()
      }
    }

    const onAbort = (): void => {
      cancelled = true
      terminate()
    }

    const finish = (code: number | null, spawnFailure?: string): void => {
      if (settled) return
      settled = true
      if (timeoutTimer !== undefined) clearTimeout(timeoutTimer)
      if (killTimer !== undefined) clearTimeout(killTimer)
      signal?.removeEventListener('abort', onAbort)
      const stdoutText = stdout.text()
      const stderrText = stderr.text()
      let outcome: HarnessRunOutcome
      if (timedOut) {
        outcome = { ok: false, text: '', error: 'the harness run timed out after ' + String(profile.timeoutMs) + ' ms' }
      } else if (cancelled) {
        outcome = { ok: false, aborted: true, text: '', error: 'the harness run was cancelled' }
      } else if (spawnFailure !== undefined) {
        outcome = { ok: false, text: stdoutText, error: boundHarnessText(spawnFailure, HARNESS_DIAGNOSTIC_MAX_BYTES) }
      } else {
        outcome = interpretHarnessOutcome(adapter, { stdout: stdoutText, stderr: stderrText, exitCode: code })
      }
      resolveOutcome(outcome)
      resolveClosed()
    }

    child.on('error', (error) => {
      if (!started) {
        started = true
        settled = true
        resolveClosed()
        rejectHandle(error)
        return
      }
      finish(null, 'the harness process failed: ' + error.message)
    })

    child.on('spawn', () => {
      started = true
      resolveHandle({
        result,
        cancel: async (): Promise<void> => {
          cancelled = true
          terminate()
          await closed
        },
      })
    })

    child.stdout?.on('data', (chunk: Buffer) => { stdout.append(chunk) })
    child.stderr?.on('data', (chunk: Buffer) => { stderr.append(chunk) })
    child.stdin?.on('error', () => { /* A harness that exits early closes the pipe. */ })
    child.on('close', (code) => { finish(code) })
    if (signal !== undefined) signal.addEventListener('abort', onAbort, { once: true })
    if (profile.timeoutMs !== undefined) {
      timeoutTimer = setTimeout(() => {
        timedOut = true
        terminate()
      }, profile.timeoutMs)
      timeoutTimer.unref?.()
    }
    if (invocation.stdin === undefined) child.stdin?.end()
    else child.stdin?.end(invocation.stdin)
  })
}

function probeLocal(profile: HarnessProfile, argv: readonly string[], signal?: AbortSignal): Promise<HarnessProbeOutcome> {
  return new Promise((resolve) => {
    let settled = false
    const done = (outcome: HarnessProbeOutcome): void => {
      if (settled) return
      settled = true
      resolve(outcome)
    }
    if (signal?.aborted) {
      done({ ok: false, error: 'the probe was cancelled' })
      return
    }
    let child
    try {
      const env = harnessEnvironment(profile)
      const target = resolveHarnessCommand(argv, env)
      child = spawn(target.command, target.args, {
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      })
    } catch (error) {
      done({ ok: false, error: boundHarnessText(error instanceof Error ? error.message : String(error), HARNESS_DIAGNOSTIC_MAX_BYTES) })
      return
    }
    const stdoutBuffer = new HarnessTailBuffer(64 * 1024)
    const stderrBuffer = new HarnessTailBuffer(64 * 1024)
    const onAbort = (): void => { try { child.kill('SIGKILL') } catch { /* Already gone. */ } ; done({ ok: false, error: 'the probe was cancelled' }) }
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL') } catch { /* Already gone. */ }
      done({ ok: false, error: 'the version probe timed out' })
    }, HARNESS_PROBE_TIMEOUT_MS)
    timer.unref?.()
    if (signal !== undefined) signal.addEventListener('abort', onAbort, { once: true })
    const cleanup = (): void => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
    }
    child.stdout?.on('data', (chunk: Buffer) => { stdoutBuffer.append(chunk) })
    child.stderr?.on('data', (chunk: Buffer) => { stderrBuffer.append(chunk) })
    child.on('error', (error) => {
      cleanup()
      done({ ok: false, error: boundHarnessText('the harness command could not start: ' + error.message, HARNESS_DIAGNOSTIC_MAX_BYTES) })
    })
    child.on('close', (code) => {
      cleanup()
      const stdout = stdoutBuffer.text()
      const stderr = stderrBuffer.text()
      if (code === 0) {
        done({ ok: true, version: boundHarnessText(firstNonEmptyLine(stdout) ?? firstNonEmptyLine(stderr) ?? '', 200) })
      } else {
        const detail = firstNonEmptyLine(stderr) ?? firstNonEmptyLine(stdout) ?? ('the version probe exited with code ' + String(code))
        done({ ok: false, error: boundHarnessText(detail, HARNESS_DIAGNOSTIC_MAX_BYTES) })
      }
    })
  })
}
