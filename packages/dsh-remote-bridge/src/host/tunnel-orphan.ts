// Reap only a recorded child whose pid, command line and dead owner still match; never signal by pattern or name.

import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { dshHome } from './dsh-home.ts'

export interface TunnelChildProcess {
  pid?: number
  spawnargs?: readonly string[]
}

export interface TunnelChildRecord {
  pid: number
  command: string
  ownerPid: number
  recordedAt: string
}

export type TunnelOrphanVerdict =
  | 'none'
  | 'stale'
  | 'owned'
  | 'reaped'

export interface TunnelOrphanSeams {
  alive?: (pid: number) => boolean
  command?: (pid: number) => Promise<string | undefined>
  signal?: (pid: number, signal: NodeJS.Signals) => void
  wait?: (ms: number) => Promise<void>
  graceMs?: number
}

export interface TunnelChildGuard {
  reap(): Promise<TunnelOrphanVerdict>
  record(child: TunnelChildProcess | undefined): boolean
  clear(): void
}

export const DEFAULT_ORPHAN_GRACE_MS = 3_000

const ORPHAN_POLL_STEP_MS = 100

export function tunnelChildRecordFile(home: string = dshHome()): string {
  return join(home, 'remote-web-ui-tunnel-child.json')
}

export function readTunnelChildRecord(file: string): TunnelChildRecord | undefined {
  try {
    if (!existsSync(file)) return undefined
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as Partial<TunnelChildRecord>
    if (typeof parsed.pid !== 'number' || !Number.isInteger(parsed.pid) || parsed.pid <= 0) return undefined
    if (typeof parsed.command !== 'string' || parsed.command === '') return undefined
    // Refuse to signal when the record cannot prove its owner is gone.
    if (typeof parsed.ownerPid !== 'number' || !Number.isInteger(parsed.ownerPid) || parsed.ownerPid <= 0) return undefined
    return {
      pid: parsed.pid,
      command: parsed.command,
      ownerPid: parsed.ownerPid,
      recordedAt: typeof parsed.recordedAt === 'string' ? parsed.recordedAt : '',
    }
  } catch {
    return undefined
  }
}

export function recordTunnelChild(file: string, record: TunnelChildRecord): void {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, JSON.stringify(record, null, 2) + '\n', { mode: 0o600 })
}

export function clearTunnelChildRecord(file: string): void {
  rmSync(file, { force: true })
}

export function processAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

export async function processCommandLine(pid: number): Promise<string | undefined> {
  if (process.platform === 'linux') {
    try {
      return parseProcCommandLine(readFileSync(`/proc/${String(pid)}/cmdline`, 'utf8'))
    } catch {
      return undefined
    }
  }
  return await psCommandLine(pid)
}








export function parseProcCommandLine(raw: string): string | undefined {
  const argv = raw.split('\0').filter(part => part !== '')
  return argv.length === 0 ? undefined : argv.join(' ')
}


function psCommandLine(pid: number): Promise<string | undefined> {
  return new Promise((resolvePromise) => {
    execFile('ps', ['-ww', '-p', String(pid), '-o', 'command='], { maxBuffer: 1 << 20 }, (error, stdout) => {
      if (error !== null) {
        resolvePromise(undefined)
        return
      }
      const line = stdout.replace(/\s+$/, '')
      resolvePromise(line === '' ? undefined : line)
    })
  })
}


function nodeSignal(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(pid, signal)
  } catch {

  }
}


function nodeWait(ms: number): Promise<void> {
  return new Promise((resolvePromise) => { setTimeout(resolvePromise, ms) })
}






async function waitForGone(
  pid: number,
  alive: (pid: number) => boolean,
  wait: (ms: number) => Promise<void>,
  graceMs: number,
): Promise<boolean> {
  if (graceMs <= 0) return !alive(pid)
  const step = Math.min(ORPHAN_POLL_STEP_MS, graceMs)
  for (let elapsed = 0; elapsed < graceMs; elapsed += step) {
    if (!alive(pid)) return true
    await wait(step)
  }
  return !alive(pid)
}









export async function reapRecordedTunnelChild(
  file: string,
  seams: TunnelOrphanSeams = {},
): Promise<TunnelOrphanVerdict> {
  const record = readTunnelChildRecord(file)
  if (record === undefined) {
    clearTunnelChildRecord(file)
    return 'none'
  }
  const alive = seams.alive ?? processAlive
  const command = seams.command ?? processCommandLine
  if (!alive(record.pid) || (await command(record.pid)) !== record.command) {



    clearTunnelChildRecord(file)
    return 'stale'
  }
  if (record.ownerPid === process.pid || alive(record.ownerPid)) return 'owned'
  const signal = seams.signal ?? nodeSignal
  const wait = seams.wait ?? nodeWait
  const graceMs = seams.graceMs ?? DEFAULT_ORPHAN_GRACE_MS
  signal(record.pid, 'SIGTERM')
  if (!(await waitForGone(record.pid, alive, wait, graceMs))) signal(record.pid, 'SIGKILL')
  clearTunnelChildRecord(file)
  return 'reaped'
}


export interface TunnelChildGuardOptions extends TunnelOrphanSeams {

  file?: string
}







export function createTunnelChildGuard(options: TunnelChildGuardOptions = {}): TunnelChildGuard {
  const file = (): string => options.file ?? tunnelChildRecordFile()
  return {
    async reap(): Promise<TunnelOrphanVerdict> {
      return await reapRecordedTunnelChild(file(), options)
    },
    record(child: TunnelChildProcess | undefined): boolean {
      const pid = child?.pid
      const argv = child?.spawnargs


      if (pid === undefined || argv === undefined || argv.length === 0) return false
      try {
        recordTunnelChild(file(), {
          pid,
          command: argv.join(' '),
          ownerPid: process.pid,
          recordedAt: new Date().toISOString(),
        })
        return true
      } catch (error) {
        // An unwritable DSH home must not fail a tunnel that is already running.

        console.warn(`remote-bridge: could not record the tunnel child (${error instanceof Error ? error.message : String(error)})`)
        return false
      }
    },
    clear(): void {
      try {
        clearTunnelChildRecord(file())
      } catch {

      }
    },
  }
}
