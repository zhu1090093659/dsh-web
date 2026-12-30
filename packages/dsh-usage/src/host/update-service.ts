import { spawn } from 'node:child_process'
import { accessSync, constants, existsSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { delimiter, dirname, isAbsolute, basename, join } from 'node:path'
import { resolveDshHome } from '../dsh-home.ts'
import { compareReleaseVersions, isDshRangeSatisfied, isNewerRelease, isReleaseVersion, type UsagePrefetchState, type UsageUpdateView } from '../core/update.ts'
import { USAGE_UPDATE_CACHE_MS, fetchRegistryLatest, installedFamilyVersion, readHostDshVersion, type RegistryLatestInfo } from './update.ts'

export const FAMILY_UPDATE_PACKAGES = ['@linxin666/dsh-web-all', '@linxin666/dsh-usage'] as const
export type FamilyUpdatePackage = (typeof FAMILY_UPDATE_PACKAGES)[number]
export const USAGE_UPDATE_NEGATIVE_CACHE_MS = 2 * 60 * 1000

export interface ServiceContextLike {
  get(name: string): unknown
}

export interface PluginVersionIncompatibleLike {
  runtimeVersion?: unknown
  requirements?: Record<string, unknown>
}

export interface PluginVersionEntryLike {
  version?: unknown
  tags?: unknown
  prerelease?: unknown
  bundle?: unknown
  incompatible?: PluginVersionIncompatibleLike | null
}

export interface PluginVersionListLike {
  status?: unknown
  problem?: unknown
  reason?: unknown
  registry?: unknown
  versions?: unknown
  omitted?: unknown
  installed?: unknown
}

export interface NativePluginManagerLike {
  listBundles?: (options: { names: string[] }) => unknown
  listVersions?: (name: string, options?: { registry?: string | null }) => unknown
  updateBundle?: (name: string, version: string, options?: { registry?: string | null; requestId?: string }) => unknown
  setBundleEnabled?: (name: string, enabled: boolean) => unknown
  pnpmCommand?: unknown
  profile?: { packageManager?: { command?: unknown; args?: unknown; env?: unknown } }
}

export function getService<T>(ctx: ServiceContextLike | undefined, name: string): T | undefined {
  if (ctx === undefined || typeof ctx.get !== 'function') return undefined
  try {
    return (ctx.get(name) as T | undefined) ?? undefined
  } catch {
    return undefined
  }
}

export function getNativePluginManager(ctx: ServiceContextLike | undefined): NativePluginManagerLike | undefined {
  const manager = getService<NativePluginManagerLike | null>(ctx, 'pluginManager')
  return manager !== undefined && manager !== null && typeof manager === 'object' ? manager : undefined
}

export function isFamilyUpdatePackage(value: unknown): value is FamilyUpdatePackage {
  return typeof value === 'string' && (FAMILY_UPDATE_PACKAGES as readonly string[]).includes(value)
}

export function isDirectRegistrySpec(spec: string): boolean {
  const value = spec.trim()
  if (value === '' || /[\s\\]/.test(value)) return false
  if (/^(?:link:|file:|git|github:|git\+|http|npm:|workspace:|catalog:|\.|\/|~)/i.test(value)) return false
  return !value.includes('..')
}

export function isSafeProfileName(name: unknown): name is string {
  return typeof name === 'string' && /^[A-Za-z0-9._-]+$/.test(name) && name !== '.' && name !== '..'
}

export function isSafeProfileDir(dir: unknown): dir is string {
  return typeof dir === 'string' && dir.trim() !== '' && isAbsolute(dir) && !dir.split(/[/\\]/).includes('..')
}

export function resolveProfileLocation(
  ctx: ServiceContextLike | undefined,
  options: { argv?: readonly string[]; env?: NodeJS.ProcessEnv } = {},
): { dir: string; name: string } | undefined {
  const argv = options.argv ?? process.argv
  const env = options.env ?? process.env
  const profileContext = getService<{ dir?: unknown; name?: unknown } | null>(ctx, 'profileContext')
  if (profileContext !== undefined && profileContext !== null && typeof profileContext === 'object') {
    if (profileContext.dir !== undefined) {
      if (!isSafeProfileDir(profileContext.dir)) return undefined
      return { dir: profileContext.dir, name: basename(profileContext.dir) }
    }
    if (isSafeProfileName(profileContext.name)) {
      return { dir: join(resolveDshHome(env), 'profiles', profileContext.name), name: profileContext.name }
    }
  }
  const flagIndex = argv.indexOf('--profile')
  if (flagIndex !== -1 && isSafeProfileName(argv[flagIndex + 1])) {
    const name = argv[flagIndex + 1]!
    return { dir: join(resolveDshHome(env), 'profiles', name), name }
  }
  if (isSafeProfileName(env.DSH_PROFILE)) {
    return { dir: join(resolveDshHome(env), 'profiles', env.DSH_PROFILE), name: env.DSH_PROFILE }
  }
  if (argv.includes('web')) {
    return { dir: join(resolveDshHome(env), 'profiles', 'web'), name: 'web' }
  }
  return undefined
}

export interface ProfileManifestView {
  dependencies: Record<string, string>
  bundles: string[]
}

export function readProfileManifestSafe(profileDir: string | undefined): ProfileManifestView {
  if (profileDir === undefined || !isSafeProfileDir(profileDir)) return { dependencies: {}, bundles: [] }
  try {
    const parsed = JSON.parse(readFileSync(join(profileDir, 'package.json'), 'utf8').replace(/^\uFEFF/, '')) as {
      dependencies?: unknown
      dsh?: { profile?: { bundles?: unknown } }
    }
    const dependencies: Record<string, string> = {}
    if (parsed.dependencies !== null && typeof parsed.dependencies === 'object' && !Array.isArray(parsed.dependencies)) {
      for (const [key, value] of Object.entries(parsed.dependencies as Record<string, unknown>)) {
        if (typeof value === 'string') dependencies[key] = value
      }
    }
    const bundles = Array.isArray(parsed.dsh?.profile?.bundles)
      ? parsed.dsh.profile.bundles.filter((item): item is string => typeof item === 'string')
      : []
    return { dependencies, bundles }
  } catch {
    return { dependencies: {}, bundles: [] }
  }
}

export function carrierFromBundles(bundles: unknown): string | null | undefined {
  if (!Array.isArray(bundles)) return undefined
  for (const pkg of FAMILY_UPDATE_PACKAGES) {
    for (const item of bundles) {
      if (item === null || typeof item !== 'object') continue
      const record = item as { name?: unknown; installed?: unknown; update?: unknown }
      if (record.name === pkg && record.installed === true && record.update === 'registry') return pkg
    }
  }
  return null
}

export function carrierFromProfileDependencies(profileDir: string | undefined): string | null {
  const { dependencies } = readProfileManifestSafe(profileDir)
  for (const pkg of FAMILY_UPDATE_PACKAGES) {
    const spec = dependencies[pkg]
    if (typeof spec === 'string' && isDirectRegistrySpec(spec)) return pkg
  }
  return null
}

export async function resolveCarrierPackage(
  manager: NativePluginManagerLike | undefined,
  profileDir: string | undefined,
): Promise<string | null> {
  if (manager !== undefined && typeof manager.listBundles === 'function') {
    try {
      const bundles = await manager.listBundles({ names: [...FAMILY_UPDATE_PACKAGES] })
      const carrier = carrierFromBundles(bundles)
      if (carrier !== undefined) return carrier
    } catch {
    }
  }
  return carrierFromProfileDependencies(profileDir)
}

export function installedVersionOnDisk(profileDir: string | undefined, packageName: string): string | undefined {
  if (profileDir === undefined || !isSafeProfileDir(profileDir) || !isFamilyUpdatePackage(packageName)) return undefined
  try {
    const manifestPath = join(profileDir, 'node_modules', ...packageName.split('/'), 'package.json')
    const parsed = JSON.parse(readFileSync(manifestPath, 'utf8')) as { version?: unknown }
    return typeof parsed.version === 'string' && isReleaseVersion(parsed.version) ? parsed.version : undefined
  } catch {
    return undefined
  }
}

export interface CommandRunResult {
  code: number | null
  stdout: string
  stderr: string
  timedOut?: boolean
  aborted?: boolean
}

export type CommandRunner = (
  command: string,
  args: readonly string[],
  options: {
    cwd: string
    timeoutMs: number
    maxOutputBytes: number
    env?: NodeJS.ProcessEnv
    signal?: AbortSignal
  },
) => Promise<CommandRunResult>

export interface PnpmInvocation {
  command: string
  argsPrefix: string[]
  env: NodeJS.ProcessEnv
}

const DEFAULT_TIMEOUT_MS = 180_000
const STORE_PATH_TIMEOUT_MS = 30_000
const DEFAULT_COOLDOWN_MS = 10 * 60 * 1000
const DEFAULT_MAX_OUTPUT_BYTES = 64 * 1024

function killProcessTree(child: ReturnType<typeof spawn>): void {
  try {
    if (process.platform !== 'win32' && child.pid !== undefined) process.kill(-child.pid, 'SIGKILL')
  } catch {
  }
  try {
    child.kill('SIGKILL')
  } catch {
  }
}

export const runCommandProcess: CommandRunner = (command, args, options) => {
  return new Promise<CommandRunResult>((resolve) => {
    const env = options.env ?? process.env
    let child: ReturnType<typeof spawn>
    try {
      child = spawn(command, [...args], {
        cwd: options.cwd,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
        shell: false,
        detached: process.platform !== 'win32',
      })
    } catch (error) {
      resolve({ code: null, stdout: '', stderr: error instanceof Error ? error.message : String(error) })
      return
    }
    let stdout = ''
    let stderr = ''
    let timedOut = false
    let aborted = false
    let settled = false
    const maxBytes = options.maxOutputBytes
    const onData = (target: 'out' | 'err', chunk: Buffer): void => {
      if (target === 'out' && stdout.length < maxBytes) stdout += chunk.toString('utf8').slice(0, Math.max(0, maxBytes - stdout.length))
      if (target === 'err' && stderr.length < maxBytes) stderr += chunk.toString('utf8').slice(0, Math.max(0, maxBytes - stderr.length))
    }
    child.stdout?.on('data', (chunk: Buffer) => onData('out', chunk))
    child.stderr?.on('data', (chunk: Buffer) => onData('err', chunk))
    const finish = (code: number | null): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      options.signal?.removeEventListener('abort', onAbort)
      resolve({ code, stdout, stderr, ...(timedOut ? { timedOut: true } : {}), ...(aborted ? { aborted: true } : {}) })
    }
    const onAbort = (): void => {
      aborted = true
      killProcessTree(child)
    }
    const timer = setTimeout(() => {
      timedOut = true
      killProcessTree(child)
    }, options.timeoutMs)
    timer.unref?.()
    options.signal?.addEventListener('abort', onAbort, { once: true })
    if (options.signal?.aborted) onAbort()
    child.on('error', (error: Error) => {
      if (stderr.length < maxBytes) stderr += error.message
    })
    child.on('close', (code: number | null) => finish(code))
  })
}

function isSafeCommandHint(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '' && !/[\0\r\n]/.test(value) && !value.includes('..') && !/[;&|`$]/.test(value)
}

function pathDirectories(env: NodeJS.ProcessEnv): string[] {
  const dirs = (env.PATH ?? '').split(delimiter).filter(entry => entry !== '')
  const execDir = dirname(process.execPath)
  if (!dirs.includes(execDir)) dirs.unshift(execDir)
  return dirs
}

function findExecutableFile(base: string): string | undefined {
  try {
    if (!statSync(base).isFile()) return undefined
    if (process.platform !== 'win32') accessSync(base, constants.X_OK)
    return base
  } catch {
    return undefined
  }
}

function resolveInPath(command: string, env: NodeJS.ProcessEnv): string | undefined {
  if (isAbsolute(command) || command.includes('/') || command.includes('\\')) {
    return findExecutableFile(command)
  }
  const names = process.platform === 'win32' && !/\.exe$/i.test(command)
    ? [`${command}.cmd`, `${command}.exe`, `${command}.CMD`, command]
    : [command]
  for (const dir of pathDirectories(env)) {
    for (const name of names) {
      const candidate = findExecutableFile(join(dir, name))
      if (candidate !== undefined) return candidate
    }
  }
  return undefined
}

function invocationForRealPath(realPath: string, env: NodeJS.ProcessEnv, extraArgs: string[] = []): PnpmInvocation | undefined {
  const lower = realPath.toLowerCase()
  const childEnv: NodeJS.ProcessEnv = { ...env, PATH: `${dirname(process.execPath)}${delimiter}${env.PATH ?? ''}` }
  if (lower.endsWith('.js') || lower.endsWith('.cjs') || lower.endsWith('.mjs')) {
    return { command: process.execPath, argsPrefix: [realPath, ...extraArgs], env: { ...childEnv, ELECTRON_RUN_AS_NODE: '1' } }
  }
  if (lower.endsWith('.cmd') || lower.endsWith('.bat')) {
    const dir = dirname(realPath)
    const siblings = [
      join(dir, 'pnpm.cjs'),
      join(dir, 'pnpm.mjs'),
      join(dir, 'node_modules', 'pnpm', 'bin', 'pnpm.cjs'),
      join(dir, 'node_modules', 'pnpm', 'dist', 'pnpm.cjs'),
      join(dir, '..', 'bin', 'pnpm.cjs'),
      join(dir, '..', 'dist', 'pnpm.cjs'),
      join(dir, '..', 'node_modules', 'pnpm', 'bin', 'pnpm.cjs'),
      join(dir, '..', 'lib', 'node_modules', 'pnpm', 'bin', 'pnpm.cjs'),
    ]
    for (const script of siblings) {
      const found = findExecutableFile(script)
      if (found !== undefined) {
        return { command: process.execPath, argsPrefix: [found, ...extraArgs], env: { ...childEnv, ELECTRON_RUN_AS_NODE: '1' } }
      }
    }
    return undefined
  }
  return { command: realPath, argsPrefix: extraArgs, env: childEnv }
}

function invocationFromPackageManager(value: unknown): PnpmInvocation | undefined {
  if (value === null || typeof value !== 'object') return undefined
  const pm = value as { command?: unknown; args?: unknown; env?: unknown }
  if (!isSafeCommandHint(pm.command)) return undefined
  const command = pm.command!
  const args = Array.isArray(pm.args) && pm.args.every(arg => typeof arg === 'string' && !arg.includes('\0')) ? pm.args as string[] : []
  const baseEnv = pm.env !== null && typeof pm.env === 'object' ? { ...process.env, ...(pm.env as Record<string, string>) } : { ...process.env }
  const lower = command.toLowerCase()
  if (lower.endsWith('.js') || lower.endsWith('.cjs') || lower.endsWith('.mjs')) {
    return { command: process.execPath, argsPrefix: [command, ...args], env: { ...baseEnv, ELECTRON_RUN_AS_NODE: '1' } }
  }
  if (lower.endsWith('.cmd') || lower.endsWith('.bat')) {
    return invocationForRealPath(command, baseEnv, args)
  }
  return { command, argsPrefix: args, env: baseEnv }
}

export function resolvePnpmInvocation(hintCommand?: unknown, env: NodeJS.ProcessEnv = process.env): PnpmInvocation {
  const fromManager = invocationFromPackageManager(hintCommand)
  if (fromManager !== undefined) return fromManager
  const candidates = isSafeCommandHint(hintCommand) ? [hintCommand, 'pnpm'] : ['pnpm']
  for (const candidate of candidates) {
    const resolved = resolveInPath(candidate, env)
    if (resolved === undefined) continue
    let realPath = resolved
    try {
      realPath = realpathSync(resolved)
    } catch {
    }
    const invocation = invocationForRealPath(realPath, env)
    if (invocation !== undefined) return invocation
  }
  return { command: 'pnpm', argsPrefix: [], env: { ...env } }
}

interface PrefetchRecord {
  state: UsagePrefetchState
  error?: string
  failedAt?: number
}

export interface PrefetchStatus {
  prefetch: UsagePrefetchState
  prefetchError?: string
}

export interface UsagePrefetcherOptions {
  runCommand?: CommandRunner
  resolveInvocation?: () => PnpmInvocation
  now?: () => number
  timeoutMs?: number
  cooldownMs?: number
  maxOutputBytes?: number
  getPnpmHint?: () => unknown
}

export class UsagePrefetcher {
  private readonly runCommand: CommandRunner
  private readonly now: () => number
  private readonly timeoutMs: number
  private readonly cooldownMs: number
  private readonly maxOutputBytes: number
  private readonly options: UsagePrefetcherOptions
  private readonly records = new Map<string, PrefetchRecord>()
  private readonly controllers = new Set<AbortController>()
  private disposed = false

  constructor(options: UsagePrefetcherOptions = {}) {
    this.options = options
    this.runCommand = options.runCommand ?? runCommandProcess
    this.now = options.now ?? Date.now
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
    this.cooldownMs = options.cooldownMs ?? DEFAULT_COOLDOWN_MS
    this.maxOutputBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES
  }

  ensure(target: string | null, targetVersion: string | null, profileDir: string | undefined): PrefetchStatus {
    if (this.disposed || target === null || targetVersion === null) return { prefetch: 'idle' }
    if (!isFamilyUpdatePackage(target) || !isReleaseVersion(targetVersion)) return { prefetch: 'idle' }
    const key = `${profileDir ?? ''}|${target}|${targetVersion}`
    const existing = this.records.get(key)
    if (existing !== undefined) {
      if (existing.state === 'ready') return { prefetch: 'ready' }
      if (existing.state === 'downloading') return { prefetch: 'downloading' }
      if (existing.state === 'failed' && existing.failedAt !== undefined && this.now() - existing.failedAt < this.cooldownMs) {
        return { prefetch: 'failed', ...(existing.error !== undefined ? { prefetchError: existing.error } : {}) }
      }
    }
    if (profileDir === undefined || !isSafeProfileDir(profileDir) || !existsSync(profileDir)) {
      return { prefetch: 'idle' }
    }
    this.records.set(key, { state: 'downloading' })
    const controller = new AbortController()
    this.controllers.add(controller)
    const run = this.runPrefetch(key, target, targetVersion, profileDir, controller.signal)
      .catch((error: unknown) => {
        if (controller.signal.aborted || this.disposed) return
        this.records.set(key, {
          state: 'failed',
          error: error instanceof Error ? error.message : String(error),
          failedAt: this.now(),
        })
      })
      .finally(() => {
        this.controllers.delete(controller)
      })
    void run
    return { prefetch: 'downloading' }
  }

  dispose(): void {
    this.disposed = true
    for (const controller of this.controllers) controller.abort()
    this.controllers.clear()
  }

  private async runPrefetch(
    key: string,
    target: string,
    targetVersion: string,
    profileDir: string,
    signal: AbortSignal,
  ): Promise<void> {
    const hint = this.options.getPnpmHint?.()
    const invocation = this.options.resolveInvocation?.() ?? resolvePnpmInvocation(hint)
    const invoke = (args: readonly string[], timeoutMs: number): Promise<CommandRunResult> => this.runCommand(
      invocation.command,
      [...invocation.argsPrefix, ...args],
      { cwd: profileDir, timeoutMs, maxOutputBytes: this.maxOutputBytes, env: invocation.env, signal },
    )
    const storeResult = await invoke(['store', 'path'], Math.min(this.timeoutMs, STORE_PATH_TIMEOUT_MS))
    if (signal.aborted || this.disposed || storeResult.aborted) {
      this.records.delete(key)
      return
    }
    const stdoutLines = storeResult.stdout.split(/\r?\n/).map(line => line.trim())
    let storeDir = ''
    for (let index = stdoutLines.length - 1; index >= 0; index -= 1) {
      if (stdoutLines[index] !== '') { storeDir = stdoutLines[index]!; break }
    }
    if (storeResult.code !== 0 || !isAbsolute(storeDir)) {
      throw new Error('pnpm store path failed')
    }
    const addResult = await invoke(['store', 'add', '--store-dir', storeDir, '--config.ignore-scripts=true', `${target}@${targetVersion}`], this.timeoutMs)
    if (signal.aborted || this.disposed || addResult.aborted) {
      this.records.delete(key)
      return
    }
    if (addResult.code === 0 && !addResult.timedOut) {
      this.records.set(key, { state: 'ready' })
      return
    }
    const detail = (addResult.stderr.trim() || addResult.stdout.trim()).slice(-400)
    this.records.set(key, {
      state: 'failed',
      error: addResult.timedOut ? 'prefetch timed out' : detail !== '' ? detail : `pnpm store add exited with ${String(addResult.code)}`,
      failedAt: this.now(),
    })
  }
}

export interface CompatiblePlan {
  target: string | null
  latest: string | null
  npmLatest: string | null
  requiresDsh?: string
  registry?: string | null
  hostVersionHint?: string
}

interface CachedPlan {
  at: number
  plan: CompatiblePlan
}

interface InternalPlanResult {
  plan: CompatiblePlan
  cacheable: boolean
}

export interface UsageUpdateCoordinatorOptions {
  ctx?: ServiceContextLike
  getManager?: () => NativePluginManagerLike | undefined
  prefetcher?: UsagePrefetcher
  fetchImpl?: typeof fetch
  now?: () => number
  cacheMs?: number
  negativeCacheMs?: number
  current?: string | (() => string)
  hostVersion?: string | (() => string | undefined)
  profileDir?: string
  resolveProfileDir?: () => string | undefined
  fetchLatest?: (packageName: string) => Promise<RegistryLatestInfo | undefined>
}

function isVersionEntry(value: unknown): value is PluginVersionEntryLike & { version: string } {
  if (value === null || typeof value !== 'object') return false
  const version = (value as PluginVersionEntryLike).version
  return typeof version === 'string' && isReleaseVersion(version)
}

function isPrereleaseEntry(entry: PluginVersionEntryLike & { version: string }): boolean {
  return typeof entry.prerelease === 'boolean' ? entry.prerelease : entry.version.includes('-')
}

function pickCompatibleVersion(
  versions: ReadonlyArray<PluginVersionEntryLike & { version: string }>,
  current: string,
  allowPrerelease: boolean,
): (PluginVersionEntryLike & { version: string }) | undefined {
  return versions.find(entry => {
    if (!isNewerRelease(current, entry.version)) return false
    if (entry.bundle !== true) return false
    if (entry.incompatible !== undefined && entry.incompatible !== null) return false
    if (!allowPrerelease && isPrereleaseEntry(entry)) return false
    return true
  })
}

function requirementText(entry: PluginVersionEntryLike | undefined): string | undefined {
  const requirements = entry?.incompatible?.requirements
  if (requirements === undefined || requirements === null || typeof requirements !== 'object') return undefined
  const enginesDsh = requirements['engines.dsh']
  if (typeof enginesDsh === 'string' && enginesDsh.trim() !== '') return enginesDsh.trim()
  const peerDsh = requirements['@deepseek-ai/dsh']
  if (typeof peerDsh === 'string' && peerDsh.trim() !== '') return peerDsh.trim()
  const parts = Object.entries(requirements)
    .filter((pair): pair is [string, string] => typeof pair[1] === 'string' && pair[1].trim() !== '')
    .map(([key, value]) => `${key} ${value}`)
  return parts.length > 0 ? parts.join(', ') : undefined
}

export class UsageUpdateCoordinator {
  private readonly ctx: ServiceContextLike | undefined
  private readonly getManager: () => NativePluginManagerLike | undefined
  private readonly prefetcher: UsagePrefetcher
  private readonly ownsPrefetcher: boolean
  private readonly fetchImpl: typeof fetch
  private readonly now: () => number
  private readonly cacheMs: number
  private readonly negativeCacheMs: number
  private readonly options: UsageUpdateCoordinatorOptions
  private cached: CachedPlan | undefined
  private pending: Promise<InternalPlanResult> | undefined

  constructor(options: UsageUpdateCoordinatorOptions = {}) {
    this.options = options
    this.ctx = options.ctx
    this.getManager = options.getManager ?? (() => getNativePluginManager(this.ctx))
    this.ownsPrefetcher = options.prefetcher === undefined
    this.prefetcher = options.prefetcher ?? new UsagePrefetcher({ getPnpmHint: () => this.pnpmHint() })
    this.fetchImpl = options.fetchImpl ?? fetch
    this.now = options.now ?? Date.now
    this.cacheMs = options.cacheMs ?? USAGE_UPDATE_CACHE_MS
    this.negativeCacheMs = options.negativeCacheMs ?? USAGE_UPDATE_NEGATIVE_CACHE_MS
  }

  private pnpmHint(): unknown {
    const manager = this.getManager()
    return manager?.profile?.packageManager ?? manager?.pnpmCommand
  }

  private currentVersion(): string {
    const source = this.options.current
    if (typeof source === 'string') return source
    if (typeof source === 'function') return source()
    try {
      return installedFamilyVersion()
    } catch {
      return ''
    }
  }

  private hostVersion(): string | undefined {
    const source = this.options.hostVersion
    if (typeof source === 'string') return source
    if (typeof source === 'function') return source()
    const profileContext = getService<{ runtimeVersion?: unknown } | null>(this.ctx, 'profileContext')
    if (profileContext !== null && profileContext !== undefined && typeof profileContext.runtimeVersion === 'string' && isReleaseVersion(profileContext.runtimeVersion)) {
      return profileContext.runtimeVersion
    }
    return readHostDshVersion()
  }

  private profileDir(): string | undefined {
    if (typeof this.options.resolveProfileDir === 'function') return this.options.resolveProfileDir()
    if (this.options.profileDir !== undefined) return this.options.profileDir
    return resolveProfileLocation(this.ctx)?.dir
  }

  dispose(): void {
    if (this.ownsPrefetcher) this.prefetcher.dispose()
  }

  private async loadPlan(current: string, profileDir: string | undefined): Promise<InternalPlanResult> {
    const manager = this.getManager()
    const carrier = await resolveCarrierPackage(manager, profileDir)
    const hostVersion = this.hostVersion()
    if (carrier === null) {
      return { plan: { target: null, latest: null, npmLatest: null }, cacheable: false }
    }
    if (manager !== undefined && typeof manager.listVersions === 'function') {
      let listing: PluginVersionListLike | undefined
      try {
        listing = await manager.listVersions(carrier) as PluginVersionListLike | undefined
      } catch {
        return { plan: { target: carrier, latest: null, npmLatest: null }, cacheable: false }
      }
      if (listing === null || typeof listing !== 'object' || listing.status !== 'listed') {
        const problem = listing?.problem
        if (problem === 'not-updatable') {
          return { plan: { target: null, latest: null, npmLatest: null }, cacheable: false }
        }
        return { plan: { target: carrier, latest: null, npmLatest: null }, cacheable: false }
      }
      const rawVersions = Array.isArray(listing.versions) ? listing.versions.filter(isVersionEntry) : []
      const versions = [...rawVersions].sort((a, b) => compareReleaseVersions(b.version, a.version) ?? 0)
      const allowPrerelease = current.includes('-')
      const chosen = pickCompatibleVersion(versions, current, allowPrerelease)
        ?? (allowPrerelease && typeof listing.omitted === 'number' && listing.omitted > 0
          ? pickCompatibleVersion(versions, current, true)
          : undefined)
      const latest = chosen?.version ?? null
      const tagged = versions.find(entry => Array.isArray(entry.tags) && entry.tags.includes('latest'))
      let npmLatest: string | null = null
      if (tagged !== undefined) npmLatest = tagged.version
      else if (versions.length === 0) npmLatest = current
      else {
        const fetched = await this.fetchLatest(carrier)
        npmLatest = fetched?.version ?? versions[0]!.version
      }
      const npmEntry = npmLatest !== null ? versions.find(entry => entry.version === npmLatest) : undefined
      const requiresDsh = requirementText(npmEntry)
      const registry = typeof listing.registry === 'string' || listing.registry === null ? listing.registry : undefined
      const runtimeFromIncompatible = typeof npmEntry?.incompatible?.runtimeVersion === 'string'
        ? npmEntry.incompatible.runtimeVersion
        : undefined
      return {
        plan: {
          target: carrier,
          latest,
          npmLatest,
          ...(requiresDsh !== undefined ? { requiresDsh } : {}),
          ...(registry !== undefined ? { registry } : {}),
          ...(hostVersion === undefined && runtimeFromIncompatible !== undefined && isReleaseVersion(runtimeFromIncompatible)
            ? { hostVersionHint: runtimeFromIncompatible }
            : {}),
        },
        cacheable: true,
      }
    }
    const fetched = await this.fetchLatest(carrier)
    if (fetched === undefined) {
      return { plan: { target: carrier, latest: null, npmLatest: null }, cacheable: false }
    }
    const compatibleWithHost = fetched.requiresDsh === undefined || (hostVersion !== undefined && isDshRangeSatisfied(hostVersion, fetched.requiresDsh))
    const latest = compatibleWithHost && isNewerRelease(current, fetched.version) ? fetched.version : null
    const showRequires = fetched.requiresDsh !== undefined && compareReleaseVersions(fetched.version, latest ?? current)! > 0
    return {
      plan: {
        target: carrier,
        latest,
        npmLatest: fetched.version,
        ...(showRequires ? { requiresDsh: fetched.requiresDsh! } : {}),
      },
      cacheable: true,
    }
  }

  private fetchLatest(packageName: string): Promise<RegistryLatestInfo | undefined> {
    if (this.options.fetchLatest !== undefined) return this.options.fetchLatest(packageName)
    return fetchRegistryLatest(packageName, this.fetchImpl)
  }

  private async internalPlan(current: string, profileDir: string | undefined): Promise<InternalPlanResult> {
    if (this.cached !== undefined) {
      const ttl = this.cached.plan.latest === null ? this.negativeCacheMs : this.cacheMs
      if (this.now() - this.cached.at < ttl) return { plan: this.cached.plan, cacheable: true }
    }
    if (this.pending !== undefined) return this.pending
    this.pending = this.loadPlan(current, profileDir)
      .then((result) => {
        if (result.cacheable) this.cached = { at: this.now(), plan: result.plan }
        return result
      })
      .finally(() => {
        this.pending = undefined
      })
    return this.pending
  }

  async getView(): Promise<UsageUpdateView> {
    const current = this.currentVersion()
    const profileDir = this.profileDir()
    const { plan } = await this.internalPlan(current, profileDir)
    const latest = plan.target !== null && plan.latest !== null && isReleaseVersion(current) && isNewerRelease(current, plan.latest)
      ? plan.latest
      : null
    const hostVersion = this.hostVersion() ?? plan.hostVersionHint
    let prefetch: PrefetchStatus = { prefetch: 'idle' }
    if (plan.target !== null && latest !== null) {
      prefetch = this.prefetcher.ensure(plan.target, latest, profileDir)
    }
    const compareBase = latest ?? (isReleaseVersion(current) ? current : null)
    const showRequires = plan.requiresDsh !== undefined && plan.npmLatest !== null && compareBase !== null
      && compareReleaseVersions(compareBase, plan.npmLatest) !== undefined
      && compareReleaseVersions(plan.npmLatest, compareBase)! > 0
    return {
      current,
      latest,
      targetVersion: latest,
      target: plan.target,
      npmLatest: plan.npmLatest,
      ...(showRequires ? { requiresDsh: plan.requiresDsh } : {}),
      ...(hostVersion !== undefined ? { hostVersion } : {}),
      prefetch: prefetch.prefetch,
      ...(prefetch.prefetchError !== undefined ? { prefetchError: prefetch.prefetchError } : {}),
    }
  }

  async resolveApplyTarget(): Promise<{ target: string | null; targetVersion: string | null; registry?: string | null }> {
    const current = this.currentVersion()
    const profileDir = this.profileDir()
    const { plan } = await this.internalPlan(current, profileDir)
    const targetVersion = plan.target !== null && plan.latest !== null && isFamilyUpdatePackage(plan.target) && isNewerRelease(current, plan.latest)
      ? plan.latest
      : null
    return {
      target: plan.target,
      targetVersion,
      ...(plan.registry !== undefined ? { registry: plan.registry } : {}),
    }
  }
}
