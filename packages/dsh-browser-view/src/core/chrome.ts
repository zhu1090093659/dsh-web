/**
 * Every launch owns a throwaway profile and OS-assigned port; never attach to
 * the user's running browser or reuse its profile.
 */

import { spawn } from 'node:child_process'
import type { ChildProcess, SpawnOptions } from 'node:child_process'
import { existsSync } from 'node:fs'
import type { Dirent } from 'node:fs'
import { mkdtemp, lstat, readdir, rmdir, unlink } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CdpClient } from './cdp.ts'
import { DEFAULT_VIEWPORT } from './protocol.ts'

export const CHROME_PATH_ENV = 'CHROME_PATH'

export const CHROME_STARTUP_TIMEOUT_MS = 20_000

export const CHROME_EXIT_TIMEOUT_MS = 5_000

export const CHROME_INSTALL_CANDIDATES = [
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
] as const

const POSIX_CHROME_CANDIDATES = [
  '/usr/bin/google-chrome',
  '/usr/bin/google-chrome-stable',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
] as const

export interface ChromeDiscovery {
  env?: NodeJS.ProcessEnv
  isFile?: (path: string) => boolean
}

export function chromePathCandidates(env: NodeJS.ProcessEnv = process.env): string[] {
  const override = env[CHROME_PATH_ENV]
  const candidates: string[] = []
  if (override !== undefined && override.trim() !== '') candidates.push(override.trim())
  candidates.push(...CHROME_INSTALL_CANDIDATES)
  if (process.platform !== 'win32') candidates.push(...POSIX_CHROME_CANDIDATES)
  return candidates
}

export function resolveChromePath(discovery: ChromeDiscovery = {}): string | undefined {
  const isFile = discovery.isFile ?? existsSync
  for (const candidate of chromePathCandidates(discovery.env ?? process.env)) {
    if (isFile(candidate)) return candidate
  }
  return undefined
}

const COMPAT_LAYER_ENV_KEY = '__COMPAT_LAYER'
const AUTO_APPLIED_COMPAT_LAYER_PREFIX = 'DETECTORS'

/**
 * The Program Compatibility Assistant attaches Detectors* layers to the host.
 * Inheriting them makes Edge relaunch itself, orphaning the launcher process;
 * keep every layer the user chose and remove only those automatic tokens.
 */
export function chromeLaunchEnv(
  source: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...source }
  if (platform !== 'win32') return env
  for (const key of Object.keys(env)) {
    const value = env[key]
    if (value === undefined || key.toUpperCase() !== COMPAT_LAYER_ENV_KEY) continue
    const kept = value
      .split(/\s+/)
      .filter(layer => layer !== '' && !layer.toUpperCase().startsWith(AUTO_APPLIED_COMPAT_LAYER_PREFIX))
    if (kept.length === 0) {
      delete env[key]
    } else {
      env[key] = kept.join(' ')
    }
  }
  return env
}

/**
 * The listener closes before Chrome starts, so another process can claim the
 * port; Chrome's failed endpoint must surface as a bounded launch error.
 */
export async function pickFreePort(): Promise<number> {
  return await new Promise<number>((resolve, reject) => {
    const probe = createServer()
    probe.unref()
    probe.on('error', reject)
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address()
      if (address === null || typeof address === 'string') {
        probe.close()
        reject(new Error('could not determine the assigned port'))
        return
      }
      const { port } = address
      probe.close(() => { resolve(port) })
    })
  })
}

export interface LaunchChromeOptions {
  chromePath?: string
  headless?: boolean
  viewport?: { width: number; height: number }
  startupTimeoutMs?: number
  extraArgs?: readonly string[]
  discovery?: ChromeDiscovery
  probe?: BrowserProbeOptions
  env?: NodeJS.ProcessEnv
  platform?: NodeJS.Platform
  spawnProcess?: (command: string, args: readonly string[], options: SpawnOptions) => ChildProcess
}

export function chromeLaunchArgs(options: {
  port: number
  userDataDir: string
  headless: boolean
  viewport: { width: number; height: number }
  extraArgs?: readonly string[]
}): string[] {
  const args = [
    options.headless ? '--headless=new' : '--window-position=0,0',
    `--remote-debugging-port=${options.port}`,
    `--user-data-dir=${options.userDataDir}`,
    `--window-size=${options.viewport.width},${options.viewport.height}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    '--disable-extensions',
    '--disable-sync',
    '--disable-component-update',
    '--disable-default-apps',
    '--hide-scrollbars',
    '--mute-audio',
    'about:blank',
  ]
  if (options.extraArgs !== undefined) args.push(...options.extraArgs)
  return args
}

export interface ChromeHandle {
  chromePath: string
  port: number
  webSocketDebuggerUrl: string
  userDataDir: string
  pid: number | undefined
}

export interface ChromeDisposeResult {
  readonly stopped: boolean
  readonly profileRemoved: boolean
}

export interface BrowserDisposalHooks {
  terminate(): Promise<void>
  probeAlive(): Promise<boolean>
  removeProfile(): Promise<void>
}

/**
 * Remove the profile only after the browser is confirmed gone; deleting live
 * storage would corrupt a surviving process and misreport clean shutdown.
 */
export async function settleBrowserDispose(hooks: BrowserDisposalHooks): Promise<ChromeDisposeResult> {
  await hooks.terminate()
  if (await hooks.probeAlive()) {
    return { stopped: false, profileRemoved: false }
  }
  await hooks.removeProfile()
  return { stopped: true, profileRemoved: true }
}

export const CHROME_PROBE_TIMEOUT_MS = 750

export interface BrowserProbeOptions {
  isAlive?: (pid: number) => boolean
  fetchEndpoint?: (port: number, timeoutMs: number) => Promise<boolean>
  timeoutMs?: number
}

/** Signal 0 checks process existence without sending a signal. */
function defaultIsProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

async function defaultDevToolsProbe(port: number, timeoutMs: number): Promise<boolean> {
  const controller = new AbortController()
  const timer = setTimeout(() => { controller.abort() }, timeoutMs)
  try {
    const response = await fetch(`http://127.0.0.1:${port}/json/version`, {
      headers: { host: `127.0.0.1:${port}` },
      signal: controller.signal,
    })
    return response.ok
  } catch {
    return false
  } finally {
    clearTimeout(timer)
  }
}

async function discoverDevToolsEndpoint(port: number, timeoutMs: number): Promise<string | undefined> {
  const controller = new AbortController()
  const timer = setTimeout(() => { controller.abort() }, Math.max(1, timeoutMs))
  try {
    const response = await fetch(`http://127.0.0.1:${port}/json/version`, {
      headers: { host: `127.0.0.1:${port}` },
      signal: controller.signal,
    })
    if (!response.ok) return undefined
    const body = (await response.json()) as { webSocketDebuggerUrl?: unknown }
    return typeof body.webSocketDebuggerUrl === 'string' && body.webSocketDebuggerUrl !== ''
      ? body.webSocketDebuggerUrl
      : undefined
  } catch {
    return undefined
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Check process and endpoint because either alone can be wrong: a launcher pid
 * may exit while Chrome lives, and the port may close during shutdown.
 */
export async function probeBrowserAlive(
  info: Pick<ChromeHandle, 'port' | 'pid'>,
  options: BrowserProbeOptions = {},
): Promise<boolean> {
  const isAlive = options.isAlive ?? defaultIsProcessAlive
  if (info.pid !== undefined && isAlive(info.pid)) return true
  const query = options.fetchEndpoint ?? defaultDevToolsProbe
  try {
    return await query(info.port, options.timeoutMs ?? CHROME_PROBE_TIMEOUT_MS)
  } catch {
    return false
  }
}

export class ChromeProcess {
  private readonly child: ChildProcess
  private readonly handle: ChromeHandle
  private readonly probeOptions: BrowserProbeOptions
  private disposed = false
  private disposeResult: ChromeDisposeResult | undefined

  private constructor(child: ChildProcess, handle: ChromeHandle, probeOptions: BrowserProbeOptions) {
    this.child = child
    this.handle = handle
    this.probeOptions = probeOptions
  }

  static async launch(options: LaunchChromeOptions = {}): Promise<ChromeProcess> {
    const viewport = options.viewport ?? { width: DEFAULT_VIEWPORT.width, height: DEFAULT_VIEWPORT.height }
    const chromePath = options.chromePath ?? resolveChromePath(options.discovery)
    if (chromePath === undefined) {
      const candidates = chromePathCandidates(options.discovery?.env ?? process.env)
      throw new Error(
        `No Chrome binary found. Set ${CHROME_PATH_ENV} to the executable, or install Chrome. Probed: ${candidates.join(', ')}`,
      )
    }
    const port = await pickFreePort()
    const userDataDir = await mkdtemp(join(tmpdir(), 'dsh-browser-view-'))
    const args = chromeLaunchArgs({
      port,
      userDataDir,
      headless: options.headless ?? true,
      viewport,
      extraArgs: options.extraArgs,
    })
    let child: ChildProcess
    try {
      const spawnProcess = options.spawnProcess ?? spawn
      child = spawnProcess(chromePath, args, {
        stdio: 'ignore',
        windowsHide: true,
        env: chromeLaunchEnv(options.env ?? process.env, options.platform ?? process.platform),
      })
    } catch (error) {
      await removeTempProfile(userDataDir)
      throw new Error(`Could not start ${chromePath}: ${error instanceof Error ? error.message : String(error)}`, { cause: error })
    }
    const process_ = new ChromeProcess(
      child,
      { chromePath, port, userDataDir, webSocketDebuggerUrl: '', pid: child.pid },
      options.probe ?? {},
    )
    try {
      const endpoint = await waitForDevToolsEndpoint({
        port,
        child,
        timeoutMs: options.startupTimeoutMs ?? CHROME_STARTUP_TIMEOUT_MS,
      })
      process_.handle.webSocketDebuggerUrl = endpoint
      return process_
    } catch (error) {
      await process_.dispose()
      throw error
    }
  }

  get info(): Readonly<ChromeHandle> {
    return this.handle
  }

  get isDisposed(): boolean {
    return this.disposed
  }

  /**
   * Mark attached transports closed on child exit so they do not wait for idle
   * WebSocket teardown.
   */
  onExit(listener: () => void): () => void {
    if (this.child.exitCode !== null || this.child.signalCode !== null) {
      return this.reportChildExit(listener)
    }
    let cancel = (): void => undefined
    const onExit = (): void => { cancel = this.reportChildExit(listener) }
    this.child.once('exit', onExit)
    return () => {
      this.child.off('exit', onExit)
      cancel()
    }
  }

  /**
   * Exit code 0 is also how a Windows compatibility-layer launcher hands off to
   * the real browser. Consult the endpoint before treating the socket as dead.
   */
  private reportChildExit(listener: () => void): () => void {
    if (this.child.exitCode !== 0 || this.child.signalCode !== null) {
      listener()
      return () => undefined
    }
    let active = true
    const notifyIfGone = (alive: boolean): void => {
      if (active && !alive) listener()
    }
    void probeBrowserAlive(this.handle, this.probeOptions).then(notifyIfGone, () => { notifyIfGone(false) })
    return () => { active = false }
  }

  get lastDispose(): ChromeDisposeResult | undefined {
    return this.disposeResult
  }

  async dispose(): Promise<ChromeDisposeResult> {
    if (this.disposeResult !== undefined) return this.disposeResult
    this.disposed = true
    this.disposeResult = await settleBrowserDispose({
      terminate: () => terminate(this.child, this.handle),
      probeAlive: async () => await probeBrowserAlive(this.handle, this.probeOptions),
      removeProfile: async () => { await removeTempProfile(this.handle.userDataDir) },
    })
    return this.disposeResult
  }
}

export interface DevToolsEndpointWaitOptions {
  port: number
  child: Pick<ChildProcess, 'exitCode' | 'signalCode'>
  timeoutMs: number
  retryDelayMs?: number
}

export async function waitForDevToolsEndpoint(options: DevToolsEndpointWaitOptions): Promise<string> {
  const deadline = Date.now() + options.timeoutMs
  const retryDelayMs = options.retryDelayMs ?? 100
  let lastError = 'no response'
  let launcherExited = false
  while (Date.now() < deadline) {
    const exitCode = options.child.exitCode
    const signalCode = options.child.signalCode
    if (signalCode !== null) {
      throw new Error(
        `Chrome exited before its DevTools endpoint came up (signal ${signalCode})${describeExitHint(options.port)}`,
      )
    }
    if (exitCode !== null && exitCode !== 0) {
      throw new Error(
        `Chrome exited before its DevTools endpoint came up (exit code ${exitCode})${describeExitHint(options.port)}`,
      )
    }
    launcherExited ||= exitCode === 0
    try {
      const response = await fetch(`http://127.0.0.1:${options.port}/json/version`, { headers: { host: `127.0.0.1:${options.port}` } })
      if (response.ok) {
        const body = (await response.json()) as { webSocketDebuggerUrl?: unknown }
        if (typeof body.webSocketDebuggerUrl === 'string' && body.webSocketDebuggerUrl !== '') {
          return body.webSocketDebuggerUrl
        }
        lastError = 'the DevTools endpoint reported no webSocketDebuggerUrl'
      } else {
        lastError = `HTTP ${response.status} from /json/version`
      }
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error)
    }
    await new Promise<void>(resolve => { setTimeout(resolve, retryDelayMs) })
  }
  throw new Error(
    `Chrome did not open its DevTools endpoint on 127.0.0.1:${options.port} within ${options.timeoutMs} ms (${lastError})${launcherExited ? '. The launcher exited with code 0.' : ''}`,
  )
}

function describeExitHint(port: number): string {
  return `. The profile directory may be locked, or another process holds port ${port}.`
}

async function closeRelaunchedBrowser(webSocketDebuggerUrl: string, port: number): Promise<void> {
  let client: CdpClient | undefined
  try {
    client = await CdpClient.connect(webSocketDebuggerUrl, {
      handshakeTimeoutMs: CHROME_EXIT_TIMEOUT_MS,
      commandTimeoutMs: CHROME_EXIT_TIMEOUT_MS,
    })
    await client.send('Browser.close')
  } catch {
    // The browser can close its socket before acknowledging the command.
  } finally {
    client?.close()
  }
  const deadline = Date.now() + CHROME_EXIT_TIMEOUT_MS
  while (Date.now() < deadline) {
    const remaining = Math.max(1, deadline - Date.now())
    if (!(await defaultDevToolsProbe(port, Math.min(CHROME_PROBE_TIMEOUT_MS, remaining)))) return
    await new Promise<void>(resolve => { setTimeout(resolve, 50) })
  }
}

/**
 * On Windows child.kill() stops only the launcher; taskkill /T /F must end the
 * Chrome process tree so subprocesses do not keep the temporary profile locked.
 */
async function terminate(child: ChildProcess, handle?: ChromeHandle): Promise<void> {
  if (child.exitCode === 0 && handle !== undefined) {
    let endpoint = handle.webSocketDebuggerUrl
    if (endpoint === '') {
      const deadline = Date.now() + CHROME_EXIT_TIMEOUT_MS
      while (endpoint === '' && Date.now() < deadline) {
        const remaining = Math.max(1, deadline - Date.now())
        endpoint = await discoverDevToolsEndpoint(handle.port, Math.min(CHROME_PROBE_TIMEOUT_MS, remaining)) ?? ''
        if (endpoint === '') await new Promise<void>(resolve => { setTimeout(resolve, 100) })
      }
    }
    if (endpoint !== '') await closeRelaunchedBrowser(endpoint, handle.port)
    return
  }
  if (child.exitCode !== null || child.signalCode !== null) return
  const exited = new Promise<void>((resolve) => {
    child.once('exit', () => resolve())
    child.once('error', () => resolve())
  })
  if (process.platform === 'win32' && child.pid !== undefined) {
    await killProcessTreeWin32(child.pid)
  }
  if (child.exitCode !== null || child.signalCode !== null) {
    await exited
    return
  }
  try {
    child.kill()
  } catch {
    return
  }
  const escalated = await Promise.race([
    exited.then(() => 'exited' as const),
    new Promise<'timeout'>(resolve => { setTimeout(() => resolve('timeout'), CHROME_EXIT_TIMEOUT_MS) }),
  ])
  if (escalated === 'exited') return
  try {
    child.kill('SIGKILL')
  } catch {
    return
  }
  await Promise.race([
    exited,
    new Promise<void>(resolve => { setTimeout(resolve, CHROME_EXIT_TIMEOUT_MS) }),
  ])
}

async function killProcessTreeWin32(pid: number): Promise<void> {
  await new Promise<void>((resolve) => {
    let settled = false
    const finish = (): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve()
    }
    const timer = setTimeout(finish, CHROME_EXIT_TIMEOUT_MS)
    const unref = (timer as unknown as { unref?: () => void }).unref
    if (typeof unref === 'function') unref.call(timer)
    try {
      const killer = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      })
      killer.once('close', finish)
      killer.once('error', finish)
    } catch {
      finish()
    }
  })
}

/**
 * Never recurse through a junction or symlink: unlink the link itself, then
 * remove regular files and directories bottom-up. Cleanup failures stay
 * non-fatal because a leftover temp file is safer than a failed dispose.
 */
export async function removeTempProfile(
  dir: string,
  retryDelaysMs: readonly number[] = [50, 150, 350],
): Promise<void> {
  // Only ever clean a directory this module created under the OS temp dir.
  const root = tmpdir()
  if (!dir.startsWith(root) || dir === root) return
  for (let attempt = 0; attempt <= retryDelaysMs.length; attempt++) {
    await emptyDirectory(dir)
    try {
      await rmdir(dir)
      return
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code
      if (code === 'ENOENT') return
      const delay = retryDelaysMs[attempt]
      if (delay === undefined) return
      await new Promise<void>(resolve => { setTimeout(resolve, delay) })
    }
  }
}

async function emptyDirectory(dir: string): Promise<void> {
  let entries: Dirent[]
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries) {
    const path = join(dir, entry.name)
    if (entry.isSymbolicLink()) {
      // Remove a link itself; its target is outside the owned tree.
      await unlink(path).catch(() => undefined)
      continue
    }
    if (entry.isDirectory()) {
      // Windows junctions report as directories, so re-check the entry before descending.
      const stats = await lstat(path).catch(() => undefined)
      if (stats === undefined) continue
      if (stats.isSymbolicLink()) {
        await unlink(path).catch(() => undefined)
        continue
      }
      await emptyDirectory(path)
      await rmdir(path).catch(() => undefined)
      continue
    }
    await unlink(path).catch(() => undefined)
  }
}
