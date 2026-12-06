// Restart ownership follows the launcher: Desktop shell, systemd user manager, terminal relaunch, or manual.

import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process'
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { isSystemdUnitName, type RestartMode } from '../core/protocol.ts'
import { dshHome } from './dsh-home.ts'

export type { RestartMode }

export interface RelaunchCommand {
  execPath: string
  argv: string[]
  cwd: string
  env: NodeJS.ProcessEnv
}

export interface RestartPlan {
  mode: RestartMode
  command?: RelaunchCommand
  unit?: string
}

export interface RestartFacts {
  desktop?: boolean
  env: NodeJS.ProcessEnv
  execPath: string
  argv: readonly string[]
  execArgv?: readonly string[]
  cwd: string
  interactive: boolean
  systemd?: SystemdFacts
}

export interface SystemdFacts {
  unit: string
  scope: 'user' | 'system'
}

// cgroup v1 prefixes controllers; v2 and already-stripped paths use the final field.
function cgroupPathOf(line: string): string {
  const cut = line.indexOf(':', line.indexOf(':') + 1)
  return cut === -1 ? line : line.slice(cut + 1)
}

const USER_MANAGER_UNIT_RE = /^user@\d+\.service$/

// Require a service cgroup, INVOCATION_ID and a reachable user manager; refuse user@<uid>.service itself.
export function parseSystemdFacts(
  cgroup: string,
  env: NodeJS.ProcessEnv,
  managerSocket: boolean,
): SystemdFacts | undefined {
  const invocation = env.INVOCATION_ID
  if (invocation === undefined || invocation === '') return undefined
  const path = cgroupPathOf(cgroup.trim())
  const scope = path.startsWith('/user.slice/') ? 'user' : path.startsWith('/system.slice/') ? 'system' : undefined
  if (scope === undefined) return undefined
  // Only the user manager is reachable without privileges, and only while its socket exists.
  if (scope === 'user' && !managerSocket) return undefined
  const unit = path.slice(path.lastIndexOf('/') + 1)
  if (!isSystemdUnitName(unit)) return undefined
  if (USER_MANAGER_UNIT_RE.test(unit)) return undefined
  return { unit, scope }
}

function userManagerSocketExists(env: NodeJS.ProcessEnv): boolean {
  const runtimeDir = env.XDG_RUNTIME_DIR
  if (runtimeDir === undefined || runtimeDir === '') return false
  return existsSync(join(runtimeDir, 'systemd', 'private'))
}

// Every probe failure means not-systemd so restart planning stays manual instead of throwing.
export function readSystemdFacts(
  env: NodeJS.ProcessEnv = process.env,
  cgroupFile: string = '/proc/self/cgroup',
): SystemdFacts | undefined {
  if (process.platform !== 'linux') return undefined
  try {
    // cgroup v1 writes one line per controller, so the first line yielding facts answers.
    const managerSocket = userManagerSocketExists(env)
    for (const line of readFileSync(cgroupFile, 'utf8').split('\n')) {
      if (line.trim() === '') continue
      const facts = parseSystemdFacts(line, env, managerSocket)
      if (facts !== undefined) return facts
    }
    return undefined
  } catch {
    return undefined
  }
}

export const RESTART_EXIT_DELAY_MS = 400

// Exiting is safe only when the Desktop shell explicitly guarantees it will replace the host.
export const SHELL_RESTART_CAPABILITY_ENV = 'DSH_SHELL_RESTARTS_HOST'

export function shellRestartIsSupported(env: NodeJS.ProcessEnv): boolean {
  return env[SHELL_RESTART_CAPABILITY_ENV] === '1'
}

export const RESTART_WAIT_MS = 30_000

// Inspector and debugger arguments rebind fixed ports, so a relaunch must not repeat them.
function isReusableExecArg(argument: string): boolean {
  return !/^--(?:inspect|inspect-brk|inspect-port|debug|debug-brk)(?:=|$)/.test(argument)
}

export function planRestart(facts: RestartFacts): RestartPlan {
  // The Desktop shell owns relaunch; without its guarantee, exiting would leave a dead app.
  if (facts.desktop === true || facts.env.ELECTRON_RUN_AS_NODE === '1') {
    return shellRestartIsSupported(facts.env) ? { mode: 'shell' } : { mode: 'manual' }
  }
  // systemd owns the process tree, and only its unprivileged user manager may restart this unit.
  if (facts.systemd?.scope === 'user') return { mode: 'systemd', unit: facts.systemd.unit }
  // Non-interactive stdio implies a supervisor that owns the process, so relaunching would duplicate it.
  if (!facts.interactive) return { mode: 'manual' }
  // Without argv[0] there is no command line to re-execute.
  const script = facts.argv[0]
  if (script === undefined || script === '') return { mode: 'manual' }
  return {
    mode: 'relaunch',
    command: {
      execPath: facts.execPath,
      argv: [...(facts.execArgv ?? []).filter(isReusableExecArg), script, ...facts.argv.slice(1)],
      cwd: facts.cwd,
      env: facts.env,
    },
  }
}

export function restartLogPath(home: string = dshHome()): string {
  return join(home, 'logs', 'plugin-manager-restart.log')
}

// The helper runs through `node -e`, so keep it dependency-free and single-file.
const RELAUNCH_HELPER = `
const fs = require('node:fs');
const cp = require('node:child_process');
const job = JSON.parse(process.argv[1]);
fs.mkdirSync(job.logDir, { recursive: true });
const log = (line) => { try { fs.appendFileSync(job.logPath, new Date().toISOString() + ' ' + line + '\\n'); } catch {} };
const fd = fs.openSync(job.logPath, 'a');
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const launch = (attempt) => {
  if (attempt > 0) log('relaunch attempt ' + (attempt + 1));
  const child = cp.spawn(job.execPath, job.argv, { cwd: job.cwd, env: process.env, detached: true, stdio: ['ignore', fd, fd] });
  child.unref();
  let code = null;
  let spawnError = null;
  child.on('exit', (value) => { code = value; });
  child.on('error', (err) => { spawnError = err; log('relaunch spawn error: ' + err.message); });
  setTimeout(() => {
    if (code === null && spawnError === null) { log('relaunch started (pid ' + child.pid + ')'); fs.closeSync(fd); return; }
    if (attempt < 4) { log('relaunch failed (' + (spawnError === null ? 'exit ' + code : spawnError.message) + '); retrying'); launch(attempt + 1); return; }
    log('relaunch gave up after ' + (spawnError === null ? 'exit ' + code : spawnError.message));
    fs.closeSync(fd);
  }, 3000);
};
const waitFor = (deadline) => {
  if (!alive(job.parentPid) || Date.now() >= deadline) { setTimeout(() => launch(0), 300); return; }
  setTimeout(() => waitFor(deadline), 200);
};
waitFor(Date.now() + job.waitMs);
`

interface RelaunchJob {
  parentPid: number
  execPath: string
  argv: string[]
  cwd: string
  logDir: string
  logPath: string
  waitMs: number
}

export function startRelaunchHelper(command: RelaunchCommand, logPath: string = restartLogPath()): boolean {
  const job: RelaunchJob = {
    parentPid: process.pid,
    execPath: command.execPath,
    argv: command.argv,
    cwd: command.cwd,
    logDir: dirname(logPath),
    logPath,
    waitMs: RESTART_WAIT_MS,
  }
  try {
    mkdirSync(dirname(logPath), { recursive: true })
    const helper = spawn(command.execPath, ['-e', RELAUNCH_HELPER, JSON.stringify(job)], {
      cwd: command.cwd,
      env: command.env,
      detached: true,
      stdio: 'ignore',
    })
    helper.unref()
    // A post-spawn error event is otherwise uncaught and would take the host down.
    helper.on('error', (error: Error) => {
      appendRestartLog(logPath, `helper spawn error: ${error.message}`)
    })
    return helper.pid !== undefined
  } catch (error) {
    // A missing journal must not fail a restart that can still proceed.
    appendRestartLog(logPath, `helper failed: ${String(error)}`)
    return false
  }
}

function appendRestartLog(logPath: string, line: string): void {
  try {
    appendFileSync(logPath, new Date().toISOString() + ' ' + line + '\n')
  } catch {
  }
}

export interface UnitRestartRuntime {
  spawn?: (executable: string, args: readonly string[], options: SpawnOptions) => ChildProcess
}

const spawnDetached = (executable: string, args: readonly string[], options: SpawnOptions): ChildProcess =>
  spawn(executable, args, options)

function openRestartJournal(logPath: string): number | undefined {
  try {
    mkdirSync(dirname(logPath), { recursive: true })
    return openSync(logPath, 'a')
  } catch {
    return undefined
  }
}

// `--no-block` returns once queued, leaving the stop job to systemd.
export function requestUnitRestart(
  unit: string,
  logPath: string = restartLogPath(),
  runtime: UnitRestartRuntime = {},
): boolean {
  const request = `systemctl --user restart ${unit}`
  // The child inherits this descriptor so its own diagnostics land in the same journal.
  const journal = openRestartJournal(logPath)
  try {
    const spawnUnit = runtime.spawn ?? spawnDetached
    const child = spawnUnit('systemctl', ['--user', 'restart', '--no-block', unit], {
      detached: true,
      // An unopenable journal must not block the restart request.
      stdio: journal === undefined ? 'ignore' : ['ignore', journal, journal],
    })
    // A post-spawn error event is otherwise uncaught and would take the host down.
    child.on('error', (error: Error) => {
      appendRestartLog(logPath, `${request} failed: ${error.message}`)
    })
    // A signal death is expected because systemctl runs inside the unit it restarts.
    child.on('exit', (code: number | null) => {
      if (code === null || code === 0) return
      appendRestartLog(logPath, `${request} exited with code ${code}`)
    })
    child.unref()
    return child.pid !== undefined
  } catch (error) {
    appendRestartLog(logPath, `${request} failed: ${String(error)}`)
    return false
  } finally {
    if (journal !== undefined) {
      try {
        closeSync(journal)
      } catch {
      }
    }
  }
}

export interface RestartRuntime {
  startHelper?: (command: RelaunchCommand) => boolean
  requestUnit?: (unit: string) => void
  exit?: () => void
  schedule?: (run: () => void, delayMs: number) => void
}

export function performRestart(plan: RestartPlan, runtime: RestartRuntime = {}): RestartMode {
  if (plan.mode === 'manual') return 'manual'
  const schedule = runtime.schedule ?? ((run: () => void, delayMs: number) => { setTimeout(run, delayMs) })
  if (plan.mode === 'systemd') {
    // A systemd plan without its unit cannot restart anything.
    const unit = plan.unit
    if (unit === undefined) return 'manual'
    const requestUnit = runtime.requestUnit ?? ((target: string) => { requestUnitRestart(target) })
    // Answer before requesting: systemd starts stopping the unit as soon as the request is queued.
    schedule(() => { requestUnit(unit) }, RESTART_EXIT_DELAY_MS)
    return 'systemd'
  }
  const startHelper = runtime.startHelper ?? ((command: RelaunchCommand) => startRelaunchHelper(command))
  const exit = runtime.exit ?? (() => { process.exit(0) })
  if (plan.mode === 'relaunch') {
    if (plan.command === undefined || !startHelper(plan.command)) return 'manual'
  }
  // The response must reach the browser before this process exits.
  schedule(exit, RESTART_EXIT_DELAY_MS)
  return plan.mode
}
