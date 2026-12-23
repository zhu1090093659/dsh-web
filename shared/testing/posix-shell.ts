import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, delimiter, dirname, join } from 'node:path'

export interface PosixShellInfo {
  readonly shell: string
  readonly usrBin?: string
  readonly binDir?: string
}

export interface PosixShRunOptions {
  readonly cwd?: string
  readonly env?: NodeJS.ProcessEnv
  readonly args?: readonly string[]
  readonly input?: string | Buffer
  readonly timeoutMs?: number
  readonly maxBuffer?: number
}

export interface PosixShRunResult {
  readonly status: number | null
  readonly signal: NodeJS.Signals | null
  readonly stdout: Buffer
  readonly stderr: Buffer
  readonly error?: Error
}

function candidateShells(env: NodeJS.ProcessEnv): string[] {
  const out: string[] = []
  const pushSh = (dir: string | undefined): void => {
    if (dir !== undefined && dir !== '') out.push(join(dir, 'sh.exe'))
  }
  if (env.DSH_TEST_POSIX_SH !== undefined && env.DSH_TEST_POSIX_SH !== '') out.push(env.DSH_TEST_POSIX_SH)
  const pathValue = env.PATH ?? env.Path ?? ''
  for (const entry of pathValue.split(delimiter)) {
    if (entry.trim() === '') continue
    if (existsSync(join(entry, 'git.exe'))) pushSh(join(entry, '..', '..', 'usr', 'bin'))
    if (existsSync(join(entry, 'sh.exe')) && basename(entry).toLowerCase() === 'bin') pushSh(entry)
  }
  for (const root of [env.ProgramFiles, env['ProgramFiles(x86)'], env.LOCALAPPDATA !== undefined ? join(env.LOCALAPPDATA, 'Programs') : undefined]) {
    if (root === undefined || root === '') continue
    pushSh(join(root, 'Git', 'usr', 'bin'))
    pushSh(join(root, 'Git', 'bin'))
  }
  out.push('C:\\Program Files\\Git\\usr\\bin\\sh.exe', 'C:\\Program Files\\Git\\bin\\sh.exe', 'C:\\Program Files (x86)\\Git\\usr\\bin\\sh.exe')
  return out
}

export function resolvePosixShell(env: NodeJS.ProcessEnv = process.env): PosixShellInfo | undefined {
  if (process.platform !== 'win32') return existsSync('/bin/sh') ? { shell: '/bin/sh' } : { shell: 'sh' }
  for (const candidate of candidateShells(env)) {
    if (!existsSync(candidate)) continue
    const shDir = dirname(candidate)
    const parentDir = dirname(shDir)
    const isUsrBin = basename(shDir).toLowerCase() === 'bin' && basename(parentDir).toLowerCase() === 'usr'
    const usrBin = isUsrBin ? shDir : join(parentDir, 'usr', 'bin')
    const binDir = isUsrBin ? join(dirname(parentDir), 'bin') : shDir
    if (!existsSync(usrBin)) continue
    return { shell: candidate, usrBin, binDir: existsSync(binDir) ? binDir : undefined }
  }
  return undefined
}

const defaultInfo = resolvePosixShell()

export const posixShellAvailable: boolean = defaultInfo !== undefined

export function posixShellPath(): string {
  const info = defaultInfo ?? resolvePosixShell()
  if (info === undefined) throw new Error('POSIX shell is unavailable on this host; skip with posixShellAvailable')
  return info.shell
}

export function posixPathForShell(path: string): string {
  return process.platform === 'win32' ? path.replace(/\\/g, '/') : path
}

function splitPathEntries(env: NodeJS.ProcessEnv): string[] {
  const entries: string[] = []
  for (const [key, value] of Object.entries(env)) {
    if (key.toLowerCase() !== 'path') continue
    for (const entry of String(value ?? '').split(';')) entries.push(entry)
  }
  return entries
}

export function posixShellEnv(env?: NodeJS.ProcessEnv, base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const merged: NodeJS.ProcessEnv = { ...base, ...env }
  if (process.platform !== 'win32') return merged
  const info = defaultInfo ?? resolvePosixShell()
  if (info === undefined) return merged
  const cleanMerged: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(merged)) {
    if (key.toLowerCase() !== 'path') cleanMerged[key] = value
  }
  const hasExplicitPath = env !== undefined && Object.keys(env).some(key => key.toLowerCase() === 'path')
  const explicitPath = hasExplicitPath && env !== undefined ? splitPathEntries(env) : []
  const ambientPath = splitPathEntries(base)
  const toolDirs = [info.usrBin, info.binDir, dirname(process.execPath)].filter((entry): entry is string => entry !== undefined && entry !== '')
  const ordered = hasExplicitPath ? [...explicitPath, ...toolDirs, ...ambientPath] : [...toolDirs, ...ambientPath]
  const allEntries: string[] = []
  const outSeen = new Set<string>()
  for (const rawEntry of ordered) {
    const entry = rawEntry.trim().replace(/^"|"$/g, '')
    const lower = entry.toLowerCase()
    if (entry === '' || outSeen.has(lower)) continue
    outSeen.add(lower)
    allEntries.push(entry)
  }
  cleanMerged.PATH = allEntries.join(';')
  if (cleanMerged.HOME !== undefined) cleanMerged.HOME = cleanMerged.HOME.replace(/\\/g, '/')
  if (cleanMerged.MSYS === undefined || cleanMerged.MSYS === '') cleanMerged.MSYS = 'disable_pcon'
  return cleanMerged
}

function writeTempScript(script: string): { file: string; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-test-posix-sh-'))
  const file = join(dir, 'script.sh')
  writeFileSync(file, script, { encoding: 'utf8', mode: 0o700 })
  return { file, dir }
}

function removeTempScript(file: string, dir: string): void {
  try { unlinkSync(file) } catch { /* Already removed. */ }
  try { rmdirSync(dir) } catch { /* Still in use; OS temp cleanup owns it. */ }
}

export function runPosixSh(script: string, options: PosixShRunOptions = {}): PosixShRunResult {
  const shell = posixShellPath()
  const env = posixShellEnv(options.env)
  const timeout = options.timeoutMs ?? 15_000
  const maxBuffer = options.maxBuffer ?? 16 * 1024 * 1024
  const normalized = script
  const needsFile = (options.args !== undefined && options.args.length > 0) || options.input !== undefined || process.platform === 'win32' && Buffer.byteLength(normalized, 'utf8') > 6000
  if (needsFile) {
    const { file, dir } = writeTempScript(normalized)
    try {
      const res = spawnSync(shell, [posixPathForShell(file), ...(options.args ?? [])], {
        cwd: options.cwd,
        env,
        input: options.input,
        timeout,
        maxBuffer,
        windowsHide: true,
      })
      return { status: res.status, signal: res.signal, stdout: res.stdout ?? Buffer.alloc(0), stderr: res.stderr ?? Buffer.alloc(0), ...(res.error !== undefined ? { error: res.error } : {}) }
    } finally {
      removeTempScript(file, dir)
    }
  }
  const res = spawnSync(shell, process.platform === 'win32' ? ['-s'] : ['-c', normalized], {
    cwd: options.cwd,
    env,
    input: normalized,
    timeout,
    maxBuffer,
    windowsHide: true,
  })
  return { status: res.status, signal: res.signal, stdout: res.stdout ?? Buffer.alloc(0), stderr: res.stderr ?? Buffer.alloc(0), ...(res.error !== undefined ? { error: res.error } : {}) }
}

export function spawnPosixSh(script: string, options: { cwd?: string; env?: NodeJS.ProcessEnv; args?: readonly string[] } = {}): ChildProcessWithoutNullStreams {
  const shell = posixShellPath()
  const { file, dir } = writeTempScript(script)
  const child = spawn(shell, [posixPathForShell(file), ...(options.args ?? [])], {
    cwd: options.cwd,
    env: posixShellEnv(options.env),
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  })
  const cleanup = (): void => { removeTempScript(file, dir) }
  child.once('close', cleanup)
  child.once('error', cleanup)
  return child
}

// Refuses self, stale and foreign PIDs: only signals a live process whose command line carries the unique test marker.
export function killVerifiedTestProcess(pid: number, commandLineMarker: string): { killed: boolean } {
  if (!Number.isSafeInteger(pid) || pid <= 1 || pid === process.pid || commandLineMarker.trim().length < 4) return { killed: false }
  if (process.platform === 'win32') {
    const psExe = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    const quoted = "'" + commandLineMarker.replace(/'/g, "''") + "'"
    const script = [
      `$p = Get-CimInstance Win32_Process -Filter "ProcessId = ${pid}" -ErrorAction SilentlyContinue`,
      `$want = ${quoted}.Replace('\\', '/')`,
      `$cmd = $(if ($null -ne $p -and $p.CommandLine) { $p.CommandLine.Replace('\\', '/') } else { '' })`,
      'if ($cmd.Contains($want)) { exit 0 }',
      'exit 1',
    ].join('\n')
    const check = spawnSync(psExe, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], {
      timeout: 15_000,
      windowsHide: true,
      stdio: 'ignore',
    })
    if (check.status !== 0) return { killed: false }
    const killed = spawnSync('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { timeout: 10_000, windowsHide: true, stdio: 'ignore' })
    return { killed: killed.status === 0 }
  }
  try {
    const cmdline = readFileSyncText(`/proc/${pid}/cmdline`)
    if (!cmdline.includes(commandLineMarker)) return { killed: false }
    process.kill(pid, 'SIGKILL')
    return { killed: true }
  } catch {
    return { killed: false }
  }
}

function readFileSyncText(path: string): string {
  return readFileSync(path, 'utf8')
}
