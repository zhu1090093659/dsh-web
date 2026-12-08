// The CLI is the profile writer except on application-owned profiles, which use the official in-process manager.

import { spawn, type ChildProcess } from 'node:child_process'
import { closeSync, existsSync, openSync, readSync, realpathSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { dirname, join, posix, win32 } from 'node:path'
import { isMap, isSeq, parseAllDocuments } from 'yaml'
import type { InstalledPluginItem } from '../core/protocol.ts'
import type { ControlChange } from '../core/conflict.ts'
import { diffLayer, overlappingIds, significantChanges, type LayerChange, type LayerSnapshot } from '../core/patch-diff.ts'
import { declaresBundle, duplicateMountBundles } from './bundle-guard.ts'
import { readProfileManifest, reorderProfileBundle, stripProfileBundles, type ProfileFacts } from './profile.ts'
import { collectGroupEntryIds, declaredRowIds, insertRowsOf, isGroupEntry, parsePatch, bareRowEnabled, bareRowId, pruneOrphanRowOverrides, repairStaleRowNames, writePatchAtomic, type PrunedOverrides, type RepairedRowNames } from './rows.ts'
import { buildPluginRow, claimedEntryIdsOf } from './state.ts'
import { createOutputCapture, type OutputCapture } from './console-output.ts'

const ADD_TIMEOUT_MS = 6 * 60_000
const REMOVE_TIMEOUT_MS = 2 * 60_000
const DETECT_CHANNELS_TIMEOUT_MS = 30_000
const MAX_OUTPUT_BYTES = 32_000
const MAX_DUMP_CONFIG_BYTES = 512_000
const MAX_FINISHED_JOBS = 100

// The official CLI forwards to pnpm through cmd.exe on Windows, so shell metacharacters and leading option dashes must not reach its arguments.
const UNSAFE_SPEC_CHARS = /[&|<>"'`%!\n\r\0]/

export function unsafeSpecReason(spec: string): string | undefined {
  if (spec.trimStart().startsWith('-')) {
    return 'plugin-manager: spec 不能以 - 开头（防止命令行选项注入），已拒绝'
  }
  return UNSAFE_SPEC_CHARS.test(spec)
    ? 'plugin-manager: spec 含有危险的 shell 元字符或控制字符，已拒绝'
    : undefined
}

// Match pnpm's bracketed ignored-build diagnostic through the end of its line.
const IGNORED_BUILDS_PATTERN = /\[ERR_PNPM_IGNORED_BUILDS\][ \t]*Ignored build scripts:[^\n\r]*/

// pnpm prints this non-zero exit after writing the profile; only the profile can prove whether the run landed.
export function reportsIgnoredBuilds(output: string): boolean {
  return IGNORED_BUILDS_PATTERN.test(output)
}

export interface GatewayUpdateOutcome {
  id: string
  targetVersion?: string
  phase: 'pending' | 'running' | 'done' | 'error'
  landed?: string
  error?: string
  restartRequired?: boolean
}

export type GatewayUpdateEntry =
  | { kind: 'apply', id: string, version: string }
  | { kind: 'migrate', id: string, targetId: string, targetVersion: string, targetSpec: string }
  | { kind: 'refused', id: string, error: string }

export interface GatewayJob {
  id: string
  action: 'install' | 'update' | 'update-all' | 'migrate' | 'remove'
  spec: string
  targetId?: string
  targetVersion?: string
  sourceId?: string
  targetSpec?: string
  phase: 'running' | 'done' | 'error'
  plugin?: InstalledPluginItem
  conflicts?: ControlChange[]
  // Notices record duplicate bundle entries stripped after the CLI re-added an existing patch-row mount.
  notices?: ControlChange[]
  // A restart-required job is still done: the version landed, but this process has not loaded it.
  restartRequired?: string[]
  results?: GatewayUpdateOutcome[]
  current?: string
  // Warnings preserve pnpm's tolerated non-zero exit after the profile confirms the change landed.
  warnings?: string[]
  error?: string
}

// Resource roots come from Electron or the host entry path; candidates must still exist before use.
function desktopResourceRoots(
  hostEntryPath: string | undefined,
  resourcesPath: string | undefined,
  pathApi: typeof win32,
): string[] {
  const roots: string[] = []
  if (resourcesPath !== undefined && resourcesPath !== '') roots.push(resourcesPath)
  if (hostEntryPath !== undefined && hostEntryPath !== '') {
    let current = pathApi.dirname(hostEntryPath)
    for (let depth = 0; depth < 12; depth += 1) {
      const parent = pathApi.dirname(current)
      if (parent === current) break
      current = parent
      // macOS spells the directory Resources; a false positive only adds a candidate that must exist.
      if (pathApi.basename(current).toLowerCase() === 'resources') {
        roots.push(current)
        break
      }
    }
  }
  return roots
}

function processResourcesPath(): string | undefined {
  const value = (process as unknown as { resourcesPath?: unknown }).resourcesPath
  return typeof value === 'string' && value !== '' ? value : undefined
}

export function findDshBinary(
  env: NodeJS.ProcessEnv = process.env,
  platform: string = process.platform,
  exists: (path: string) => boolean = existsSync,
  hostEntryPath: string | undefined = process.argv[1],
  resourcesPath: string | undefined = processResourcesPath(),
): string | null {
  const candidates: string[] = []
  const separator = platform === 'win32' ? ';' : ':'
  const pathApi = platform === 'win32' ? win32 : posix
  for (const dir of (env.PATH ?? '').split(separator)) {
    if (dir === '') continue
    if (platform === 'win32') {
      candidates.push(`${dir}\\dsh.cmd`, `${dir}\\dsh.exe`)
    } else {
      candidates.push(`${dir}/dsh`)
    }
  }
  // A wrapper or npx launch may omit node_modules/.bin from PATH, so probe ancestors of the host entry.
  if (hostEntryPath !== undefined && hostEntryPath !== '') {
    let current = pathApi.dirname(hostEntryPath)
    for (let depth = 0; depth < 10; depth += 1) {
      const binDir = pathApi.join(current, 'node_modules', '.bin')
      if (platform === 'win32') candidates.push(pathApi.join(binDir, 'dsh.cmd'), pathApi.join(binDir, 'dsh.exe'))
      else candidates.push(pathApi.join(binDir, 'dsh'))
      const parent = pathApi.dirname(current)
      if (parent === current) break
      current = parent
    }
  }
  if (platform === 'darwin') {
    candidates.push('/opt/homebrew/bin/dsh', '/usr/local/bin/dsh')
  }
  // Desktop and package layouts keep the CLI beside their own files; stripped .bin shims leave lib/bin.js launchable.
  if (hostEntryPath !== undefined && hostEntryPath !== '') {
    const entryDir = pathApi.dirname(hostEntryPath)
    const packageRoot = pathApi.dirname(entryDir)
    candidates.push(pathApi.join(packageRoot, 'lib', 'bin.js'))
  }
  // Packaged Desktop keeps its CLI in a sibling resource tree that is absent from the host PATH.
  for (const root of desktopResourceRoots(hostEntryPath, resourcesPath, pathApi)) {
    const cliBin = pathApi.join(root, 'runtime', 'cli', 'bin')
    if (platform === 'win32') {
      candidates.push(pathApi.join(cliBin, 'dsh.cmd'), pathApi.join(cliBin, 'dsh.exe'))
    } else {
      candidates.push(pathApi.join(cliBin, 'dsh'))
    }
  }
  for (const candidate of candidates) {
    if (exists(candidate)) return candidate
  }
  return null
}

const HOST_PROBE_DEPTH = 16

function realpathOf(path: string): string | undefined {
  try {
    return realpathSync(path)
  } catch {
    return undefined
  }
}

// Official bundles may be mounted from the DSH installation rather than a profile copy, so resolve through the CLI entry.
export function hostBundleDir(
  binary: string | null,
  name: string,
  exists: (path: string) => boolean = existsSync,
  resolveReal: (path: string) => string | undefined = realpathOf,
): string | undefined {
  if (binary === null || binary === '') return undefined
  const segments = name.split('/')
  let current = dirname(resolveReal(binary) ?? binary)
  for (let depth = 0; depth < HOST_PROBE_DEPTH; depth += 1) {
    for (const modules of [join(current, 'node_modules'), join(current, 'lib', 'node_modules')]) {
      const dir = join(modules, ...segments)
      if (exists(join(dir, 'package.json'))) return dir
    }
    const parent = dirname(current)
    if (parent === current) break
    current = parent
  }
  return undefined
}

// Decode once because Windows console bytes may straddle reads and use an OEM code page.
function capture(chunk: Buffer, buffer: OutputCapture): void {
  buffer.push(chunk)
}

const SHEBANG_PROBE_BYTES = 256

export function readFileHead(path: string): string | undefined {
  let fd: number | undefined
  try {
    fd = openSync(path, 'r')
    const buffer = Buffer.alloc(SHEBANG_PROBE_BYTES)
    const read = readSync(fd, buffer, 0, SHEBANG_PROBE_BYTES, 0)
    return buffer.subarray(0, read).toString('utf8')
  } catch {
    return undefined
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      } catch {
      }
    }
  }
}

// A Node shebang resolves node through PATH, which a GUI-launched host may not provide.
export function isNodeScript(path: string, readHead: (path: string) => string | undefined = readFileHead): boolean {
  if (/\.(?:c|m)?js$/i.test(path)) return true
  const head = readHead(path)
  if (head === undefined) return false
  const firstLine = head.split('\n', 1)[0] ?? ''
  return /^#!.*\bnode\b/.test(firstLine)
}

// Run Node scripts through a concrete interpreter and avoid cmd.exe parsing for paths with spaces.
export function dshSpawnCommand(
  binary: string,
  platform: string = process.platform,
  localNodeExists: (path: string) => boolean = existsSync,
  binJsExists: (path: string) => boolean = existsSync,
  readHead: (path: string) => string | undefined = readFileHead,
): { command: string; argsPrefix: string[] } {
  if (platform !== 'win32') {
    if (!isNodeScript(binary, readHead)) return { command: binary, argsPrefix: [] }
    const sibling = posix.join(posix.dirname(binary), 'node')
    return { command: localNodeExists(sibling) ? sibling : process.execPath, argsPrefix: [binary] }
  }
  // Parse Windows candidates with win32 semantics even when the probing host is POSIX.
  const dir = win32.dirname(binary)
  const localNode = win32.join(dir, 'node.exe')
  // The packaged host runs under its bundled Node, so process.execPath can execute bin.js.
  if (win32.basename(binary).toLowerCase() === 'bin.js') {
    return { command: process.execPath, argsPrefix: [binary] }
  }
  // Probe both npm-global and npx layouts for the package behind a Windows shim.
  const binJsCandidates = [
    win32.join(dir, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js'),
    win32.join(dir, '..', '@deepseek-ai', 'dsh', 'lib', 'bin.js'),
  ]
  const binJs = binJsCandidates.find((candidate) => binJsExists(candidate))
  if (binJs === undefined) return { command: binary, argsPrefix: [] }
  return { command: localNodeExists(localNode) ? localNode : process.execPath, argsPrefix: [binJs] }
}

const WINDOWS_ROOT_FALLBACK = 'C:\\Windows'

// Windows environment variable names are case-insensitive, and launchers may use different spellings.
function envValue(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const wanted = name.toUpperCase()
  for (const [key, value] of Object.entries(env)) {
    if (typeof value !== 'string' || value.trim() === '') continue
    if (key.toUpperCase() === wanted) return value
  }
  return undefined
}

// Resolve cmd.exe from the environment because a GUI host PATH may omit system directories.
export function windowsCmdPath(env: NodeJS.ProcessEnv = process.env): string {
  const comSpec = envValue(env, 'ComSpec')
  if (comSpec !== undefined) return comSpec
  const root = envValue(env, 'SystemRoot') ?? envValue(env, 'windir') ?? WINDOWS_ROOT_FALLBACK
  return win32.join(root, 'System32', 'cmd.exe')
}

// Reject shell metacharacters before building the trusted .cmd shim command line.
export function windowsCmdShimArgs(binary: string, args: readonly string[]): string[] {
  const unsafe = /[&|<>"'`%!\n\r\0]/
  if (/["%\n\r\0]/.test(binary) || args.some(arg => unsafe.test(arg))) {
    throw new Error('plugin-manager: unsafe Windows command argument')
  }
  const commandLine = `""${binary}" ${args.map(arg => `"${arg}"`).join(' ')}"`
  return ['/d', '/s', '/c', commandLine]
}

// Collapse PATH case variants so the child keeps the system directories.
export function withPrependedPath(
  env: NodeJS.ProcessEnv,
  dir: string,
  platform: string = process.platform,
): NodeJS.ProcessEnv {
  const separator = platform === 'win32' ? ';' : ':'
  const pathKeys = Object.keys(env).filter(key => key.toUpperCase() === 'PATH')
  const current = pathKeys.map(key => env[key]).find(value => value !== undefined && value !== '') ?? ''
  const next: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(env)) {
    if (key.toUpperCase() !== 'PATH') next[key] = value
  }
  next.PATH = current === '' ? dir : `${dir}${separator}${current}`
  return next
}

// A failed spawn may emit error without close, so callers need a synthetic exit code.
export const SPAWN_FAILURE_EXIT_CODE = -1

const SPAWN_FAILURE = new WeakMap<ChildProcess, string>()

function isSpawnFailure(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false
  const syscall = (error as { syscall?: unknown }).syscall
  return typeof syscall === 'string' && syscall.startsWith('spawn')
}

function spawnFailureText(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  return 'plugin-manager: 无法启动子进程（' + message + '）'
}

// An unhandled ChildProcess error crashes the host; record it and synthesize close when no process started.
export function guardSpawnFailure(child: ChildProcess): ChildProcess {
  let closed = false
  child.on('close', () => { closed = true })
  child.on('error', (error: unknown) => {
    if (!isSpawnFailure(error)) return
    SPAWN_FAILURE.set(child, spawnFailureText(error))
    if (closed) return
    closed = true
    child.emit('close', SPAWN_FAILURE_EXIT_CODE, null)
  })
  return child
}

export interface ChildExit {
  code: number | null
  spawnError?: string
}

export async function awaitChildExit(child: ChildProcess): Promise<ChildExit> {
  return new Promise<ChildExit>(resolve => {
    let settled = false
    const finish = (code: number | null): void => {
      if (settled) return
      settled = true
      const spawnError = SPAWN_FAILURE.get(child)
      resolve(spawnError === undefined ? { code } : { code, spawnError })
    }
    child.on('close', (code: number | null) => { finish(code) })
    child.on('error', () => { finish(SPAWN_FAILURE_EXIT_CODE) })
  })
}

export async function awaitCliExit(
  child: ChildProcess,
  output: OutputCapture,
  timeoutMs?: number,
): Promise<number | null> {
  const timer = timeoutMs === undefined ? undefined : setTimeout(() => { child.kill() }, timeoutMs)
  try {
    const exit = await awaitChildExit(child)
    if (exit.spawnError !== undefined) capture(Buffer.from(exit.spawnError + '\n'), output)
    return exit.code
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

// Put the CLI directory first on the child PATH so its node, pnpm and npx resolve beside it.
export function spawnDsh(binary: string, args: string[], env: NodeJS.ProcessEnv) {
  const { command, argsPrefix } = dshSpawnCommand(binary)
  const pathApi = process.platform === 'win32' ? win32 : posix
  const childEnv = withPrependedPath(env, pathApi.dirname(binary))
  if (process.platform === 'win32' && command.toLowerCase().endsWith('.cmd')) {
    return guardSpawnFailure(spawn(windowsCmdPath(env), windowsCmdShimArgs(command, args), {
      env: childEnv,
      windowsVerbatimArguments: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    }))
  }
  return guardSpawnFailure(spawn(command, [...argsPrefix, ...args], {
    env: command === process.execPath ? { ...childEnv, ELECTRON_RUN_AS_NODE: '1' } : childEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
  }))
}

// Require a real id row; a substring probe false-positives on unrelated entries.
const OFFICIAL_INSTALLER_PATTERN = /^\s*-?\s*id:\s*['"]?plugin-(?:installer|control)['"]?\s*$/m

export function composedEntryIdsOf(dump: string): Set<string> | undefined {
  const ids = new Set<string>()
  for (const rawLine of dump.split('\n')) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
    const match = /^-[ \t]+id:[ \t]*(.+?)[ \t]*$/.exec(line)
    if (match === null) continue
    const value = match[1]
    const unquoted = /^'(.*)'$/.exec(value)?.[1] ?? /^"(.*)"$/.exec(value)?.[1] ?? value
    if (unquoted !== '') ids.add(unquoted)
  }
  collectDumpGroupChildIds(dump, ids)
  return ids.size === 0 ? undefined : ids
}

function collectDumpGroupChildIds(dump: string, ids: Set<string>): void {
  let documents
  try {
    documents = parseAllDocuments(dump, { prettyErrors: false })
  } catch {
    return
  }
  for (const document of documents) {
    if (document.errors.length > 0) continue
    const root = document.contents
    if (!isSeq(root)) continue
    for (const entry of root.items) {
      if (!isMap(entry) || !isGroupEntry(entry)) continue
      collectGroupEntryIds(entry.get('config', true), ids)
    }
  }
}

// Detect official channels from the composed boot dump because runtime registration is not visible to the browser.
export async function detectOfficialChannels(
  binary: string,
  profileName: string,
  env: NodeJS.ProcessEnv = process.env,
  spawnImpl: typeof spawnDsh = spawnDsh,
): Promise<boolean> {
  const output = createOutputCapture(MAX_DUMP_CONFIG_BYTES)
  const child = spawnImpl(binary, ['--profile', profileName, '--dump-config'], env)
  child.stdout?.on('data', (chunk: Buffer) => { capture(chunk, output) })
  child.stderr?.on('data', (chunk: Buffer) => { capture(chunk, output) })
  const code = await awaitCliExit(child, output, DETECT_CHANNELS_TIMEOUT_MS)
  if (code !== 0) return false
  return OFFICIAL_INSTALLER_PATTERN.test(output.read())
}

// The official in-process manager is an optional host service observed by contract, not imported.
export interface NativePluginManager {
  installBundle(spec: string, options?: { enabled?: boolean; requestId?: string }): Promise<unknown>
  updateBundle?(name: string, version: string, options?: { requestId?: string }): Promise<unknown>
  removeBundle(name: string): Promise<unknown>
  setBundleEnabled?(name: string, enabled: boolean): Promise<unknown>
}

// The official manager folds failures into resolved verdicts, so callers must inspect application and error.
export interface NativeManagerOutcome {
  application?: string
  changed?: boolean
  error?: {
    code?: string
    diagnostic?: string
    incompatible?: readonly { name?: string; version?: string; runtimeVersion?: string }[]
  }
}

export function nativeManagerFailure(outcome: unknown): string | undefined {
  if (typeof outcome !== 'object' || outcome === null) return undefined
  const verdict = outcome as NativeManagerOutcome
  if (verdict.application === 'cancelled') return '本次操作已取消（profile 未改动）'
  if (verdict.application !== 'failed') return undefined
  const failure = verdict.error
  const diagnostic = typeof failure?.diagnostic === 'string' ? failure.diagnostic.trim() : ''
  if (diagnostic !== '') return diagnostic
  const incompatible = failure?.incompatible
  if (Array.isArray(incompatible) && incompatible.length > 0) {
    return incompatible
      .map(item => `${item.name ?? '未知包'}@${item.version ?? '未知版本'} 与 dsh ${item.runtimeVersion ?? '当前版本'} 不兼容`)
      .join('；')
  }
  const code = failure?.code
  return typeof code === 'string' && code !== '' ? `官方插件管理器拒绝执行（${code}）` : '官方插件管理器报告失败'
}

export function nativeManagerRefusalCode(outcome: unknown): string | undefined {
  if (typeof outcome !== 'object' || outcome === null) return undefined
  const verdict = outcome as NativeManagerOutcome
  if (verdict.application !== 'failed') return undefined
  const code = verdict.error?.code
  return typeof code === 'string' && code !== '' ? code : undefined
}

// restart-required means the profile moved while this process still serves the old state.
export function nativeManagerRestartRequired(outcome: unknown): boolean {
  if (typeof outcome !== 'object' || outcome === null) return false
  const verdict = outcome as NativeManagerOutcome
  return verdict.application === 'restart-required'
}

export interface NativeUpdateOutcome {
  from?: string
  to?: string
  step?: 'check' | 'remove' | 'install'
  result?: unknown
  restore?: unknown
}

const NATIVE_UPDATE_STEP_LABELS: Record<string, string> = {
  check: '检查新版本时被拒',
  remove: '移除已安装版本时被拒',
  install: '安装新版本时失败',
}

export function nativeUpdateFailure(outcome: unknown): string | undefined {
  if (typeof outcome !== 'object' || outcome === null) return undefined
  const value = outcome as NativeUpdateOutcome
  const failure = nativeManagerFailure(value.result)
  if (failure === undefined) return undefined
  const label = NATIVE_UPDATE_STEP_LABELS[value.step ?? ''] ?? '更新未完成'
  return `${label}（${failure}）`
}

export function nativeUpdateRefusalCode(outcome: unknown): string | undefined {
  if (typeof outcome !== 'object' || outcome === null) return undefined
  return nativeManagerRefusalCode((outcome as NativeUpdateOutcome).result)
}

export function nativeUpdateRestartRequired(outcome: unknown): boolean {
  if (typeof outcome !== 'object' || outcome === null) return false
  return nativeManagerRestartRequired((outcome as NativeUpdateOutcome).result)
}

export function nativeUpdateRestoreNote(outcome: unknown): string {
  if (typeof outcome !== 'object' || outcome === null) return ''
  const value = outcome as NativeUpdateOutcome
  if (value.restore === undefined) return ''
  const from = typeof value.from === 'string' && value.from !== '' ? value.from : '更新前的版本'
  const failure = nativeManagerFailure(value.restore)
  return failure === undefined
    ? `；已装回 ${from}`
    : `；装回 ${from} 也失败：${failure}，请手动重新安装`
}

interface CapturedState {
  layer: LayerSnapshot
  bundles: string[]
  patchText: string
  dependencies: string[]
}

// A tolerated exit carries pnpm's diagnostic while the profile decides whether the change landed.
interface TolerableExit {
  code: number | null
  output: string
}

export class CliGateway {
  private readonly jobs = new Map<string, GatewayJob>()
  private readonly finishedOrder: string[] = []
  private counter = 0
  // One mutation queue prevents interleaved before/after captures.
  private queue: Promise<void> = Promise.resolve()

  constructor(
    private readonly facts: ProfileFacts,
    private readonly env: NodeJS.ProcessEnv = process.env,
    private readonly deps: {
      spawnImpl?: typeof spawnDsh
      findBinary?: (env: NodeJS.ProcessEnv) => string | null
      nativeManager?: () => NativePluginManager | undefined
      writePatch?: typeof writePatchAtomic
    } = {},
  ) {}

  // Recover the queue tail after every task so one failed write cannot block later mutations.
  withMutationLock<T>(task: () => Promise<T>): Promise<T> {
    const result = this.queue.then(task)
    this.queue = result.then(() => undefined, () => undefined)
    return result
  }

  private enqueue(task: () => Promise<void>): void {
    void this.withMutationLock(task).catch(() => {})
  }

  private retainFinished(jobId: string): void {
    this.finishedOrder.push(jobId)
    while (this.finishedOrder.length > MAX_FINISHED_JOBS) {
      const evicted = this.finishedOrder.shift()
      if (evicted !== undefined) this.jobs.delete(evicted)
    }
  }

  private binary(): string | null {
    return this.deps.findBinary !== undefined ? this.deps.findBinary(this.env) : findDshBinary(this.env)
  }

  // Application-owned profiles use the official manager because the CLI refuses to write them.
  private nativeManager(): NativePluginManager | undefined {
    if (this.facts.desktop !== true) return undefined
    return this.deps.nativeManager?.()
  }

  // Route guards must not demand a CLI when the official manager owns the write.
  usesNativeWriter(): boolean {
    return this.nativeManager() !== undefined
  }

  private async runCli(
    binary: string,
    args: string[],
    timeoutMs: number,
    maxOutputBytes: number = MAX_OUTPUT_BYTES,
  ): Promise<{ code: number | null; output: string; trimmed: boolean }> {
    const output = createOutputCapture(maxOutputBytes)
    const child = this.spawnCli(binary, args)
    child.stdout?.on('data', (chunk: Buffer) => { capture(chunk, output) })
    child.stderr?.on('data', (chunk: Buffer) => { capture(chunk, output) })
    const code = await awaitCliExit(child, output, timeoutMs)
    return { code, output: output.read().trim(), trimmed: output.trimmed() }
  }

  private restoreSpec(name: string, spec: string): string {
    if (/^(?:link:|file:|git:|git\+|github:|https?:\/\/|npm:)/.test(spec)) return spec
    if (spec === '') return name
    return `${name}@${spec}`
  }

  private async runMigration(job: GatewayJob): Promise<void> {
    const binary = this.binary()
    if (binary === null) {
      job.phase = 'error'
      job.error = 'plugin-manager: dsh CLI not found on PATH'
      return
    }
    const sourceId = job.sourceId
    const targetId = job.targetId
    const targetVersion = job.targetVersion
    const targetSpec = job.targetSpec
    if (sourceId === undefined || targetId === undefined || targetVersion === undefined || targetSpec === undefined) {
      job.phase = 'error'
      job.error = 'plugin-manager: migration job is missing source/target identity'
      return
    }
    const before = await this.capture()
    if (!before.dependencies.includes(sourceId)) {
      job.phase = 'error'
      job.error = `plugin-manager: legacy aggregate ${sourceId} is not installed`
      return
    }
    const beforeManifest = await readProfileManifest(this.facts.packageJsonPath)
    const oldSpec = beforeManifest.dependencies[sourceId] ?? ''
    const oldIndex = before.bundles.indexOf(sourceId)
    const targetPreviouslyInstalled = before.dependencies.includes(targetId)

    const remove = await this.runCli(
      binary,
      ['plugin', '--profile', this.facts.profileName, 'remove', sourceId],
      REMOVE_TIMEOUT_MS,
    )
    if (remove.code !== 0) {
      job.phase = 'error'
      job.error = remove.output === ''
        ? `plugin-manager: dsh plugin remove ${sourceId} failed with code ${String(remove.code)}`
        : remove.output
      return
    }
    let after = await this.capture()
    if (after.dependencies.includes(sourceId)) {
      job.phase = 'error'
      job.error = `plugin-manager: dsh plugin remove 报告成功，但 ${sourceId} 仍在 profile 中`
      return
    }
    const targetIsLocal = /^(?:link:|file:)/.test(targetSpec)
    const shouldAddTarget = targetPreviouslyInstalled
      ? !targetIsLocal
      : !after.dependencies.includes(targetId)
    // Migration shares the install path's tolerated pnpm exit, so the profile remains the landing authority.
    let tolerated: TolerableExit | undefined
    if (shouldAddTarget) {
      const add = await this.runCli(
        binary,
        ['plugin', '--profile', this.facts.profileName, 'add', targetSpec],
        ADD_TIMEOUT_MS,
      )
      if (add.code !== 0 && reportsIgnoredBuilds(add.output)) tolerated = { code: add.code, output: add.output }
      if (add.code !== 0 && tolerated === undefined) {
        if (await this.rollbackMigration(job, sourceId, targetId, oldSpec, oldIndex, targetPreviouslyInstalled)) {
          job.error = `plugin-manager: 迁移安装 ${targetSpec} 失败${add.output === '' ? '' : `：\n${add.output}`}`
        }
        return
      }
      after = await this.capture()
    }
    if (!after.dependencies.includes(targetId)) {
      const rolledBack = await this.rollbackMigration(job, sourceId, targetId, oldSpec, oldIndex, targetPreviouslyInstalled)
      if (rolledBack) {
        job.error = tolerated === undefined
          ? `plugin-manager: dsh plugin add 报告成功，但 ${targetId} 未出现在 profile 中`
          : `plugin-manager: 迁移安装 ${targetSpec} 失败${tolerated.output === '' ? '' : `：\n${tolerated.output}`}`
      }
      return
    }
    // The migration install can write a bundle package without selecting it, which mounts nothing.
    if (shouldAddTarget && await this.bundleSelectionMissing(
      targetId,
      after.bundles,
      !targetPreviouslyInstalled || before.bundles.includes(targetId),
    )) {
      if (await this.rollbackMigration(job, sourceId, targetId, oldSpec, oldIndex, targetPreviouslyInstalled)) {
        job.error = this.halfMountError(targetId, '迁移安装只写入了依赖，', tolerated)
      }
      return
    }
    const stripped = await this.stripDuplicateMounts(job, before, after)
    if (stripped === undefined) {
      await this.rollbackMigration(job, sourceId, targetId, oldSpec, oldIndex, targetPreviouslyInstalled)
      return
    }
    if (stripped.length > 0) {
      job.notices = stripped.map(name => ({ id: name, name, from: 'enabled', to: 'uninstalled' }))
      after = await this.capture()
    }
    if (oldIndex >= 0) await reorderProfileBundle(this.facts.packageJsonPath, targetId, oldIndex)
    after = await this.capture()

    const verify = await this.runCli(
      binary,
      ['--profile', this.facts.profileName, '--dump-config'],
      90_000,
      MAX_DUMP_CONFIG_BYTES,
    )
    if (verify.code !== 0) {
      if (await this.rollbackMigration(job, sourceId, targetId, oldSpec, oldIndex, targetPreviouslyInstalled)) {
        job.error = `plugin-manager: 迁移后的启动预检失败${verify.output === '' ? '' : `：\n${verify.output}`}`
      }
      return
    }
    // Retired aggregate rows leave user overrides orphaned after migration; skip pruning on truncated dumps.
    if (!verify.trimmed && await this.pruneOrphanOverrides(job, verify.output) === undefined) return
    const manifest = await readProfileManifest(this.facts.packageJsonPath)
    const updated = await buildPluginRow(
      this.facts,
      targetId,
      manifest.dependencies[targetId] ?? targetSpec,
      after.layer.rows,
    )
    // Local links carry checkout versions, so only registry migrations require the exact target version.
    if (!/^(?:link:|file:)/.test(targetSpec) && updated.version !== targetVersion) {
      if (await this.rollbackMigration(job, sourceId, targetId, oldSpec, oldIndex, targetPreviouslyInstalled)) {
        job.error = `plugin-manager: 迁移后 ${targetId} 版本为 ${updated.version}，预期 ${targetVersion}`
      }
      return
    }
    job.plugin = updated
    job.conflicts = significantChanges(diffLayer(before.layer, after.layer)).map(change => ({
      id: change.id,
      name: change.id,
      from: change.from,
      to: change.to,
    }))
    if (tolerated !== undefined) this.recordToleratedExit(job, tolerated)
    job.phase = 'done'
  }

  private async rollbackMigration(
    job: GatewayJob,
    sourceId: string,
    targetId: string,
    oldSpec: string,
    oldIndex: number,
    targetPreviouslyInstalled: boolean,
  ): Promise<boolean> {
    const binary = this.binary()
    if (binary === null) {
      job.phase = 'error'
      job.error = 'plugin-manager: 迁移失败且无法回滚：dsh CLI not found on PATH'
      return false
    }
    const current = await this.capture()
    const restoreOld = this.restoreSpec(sourceId, oldSpec)
    if (!targetPreviouslyInstalled && current.dependencies.includes(targetId)) {
      const removed = await this.runCli(binary, ['plugin', '--profile', this.facts.profileName, 'remove', targetId], REMOVE_TIMEOUT_MS)
      if (removed.code !== 0) {
        job.phase = 'error'
        job.error = this.incompleteRollback(
          targetId,
          restoreOld,
          `dsh plugin remove ${targetId} 失败（退出码 ${String(removed.code)}）${removed.output === '' ? '' : `：\n${removed.output}`}`,
        )
        return false
      }
    }
    // Re-adding the legacy package would recreate two aggregates with the same row ids.
    if (targetPreviouslyInstalled) {
      job.phase = 'error'
      job.error = 'plugin-manager: 聚合包迁移失败，已保留当前聚合包并移除旧包'
      return true
    }
    const restored = await this.runCli(
      binary,
      ['plugin', '--profile', this.facts.profileName, 'add', restoreOld],
      ADD_TIMEOUT_MS,
    )
    if (restored.code !== 0) {
      job.phase = 'error'
      job.error = `plugin-manager: 迁移失败且回滚到 ${restoreOld} 失败${restored.output === '' ? '' : `：\n${restored.output}`}`
      return false
    }
    if (oldIndex >= 0) {
      await reorderProfileBundle(this.facts.packageJsonPath, sourceId, oldIndex).catch(() => undefined)
    }
    job.phase = 'error'
    job.error = 'plugin-manager: 聚合包迁移失败，已回滚到旧包'
    return true
  }

  // A failed rollback leaves only the current aggregate, which is safer than restoring duplicate row ids.
  private incompleteRollback(targetId: string, restoreOld: string, reason: string): string {
    return [
      `plugin-manager: 迁移失败且回滚未完成：需手工 remove ${targetId}`,
      `请执行：dsh plugin --profile ${this.facts.profileName} remove ${targetId}`,
      `如需恢复旧包，再执行：dsh plugin --profile ${this.facts.profileName} add ${restoreOld}`,
      `原因：${reason}`,
    ].join('\n')
  }

  private spawnCli(binary: string, args: string[]) {
    return (this.deps.spawnImpl ?? spawnDsh)(binary, args, this.env)
  }

  install(spec: string): { jobId: string } {
    const job: GatewayJob = { id: `job-${++this.counter}`, action: 'install', spec, phase: 'running' }
    this.jobs.set(job.id, job)
    const unsafe = unsafeSpecReason(spec)
    if (unsafe !== undefined) {
      job.phase = 'error'
      job.error = unsafe
      this.retainFinished(job.id)
      return { jobId: job.id }
    }
    const native = this.nativeManager()
    if (native !== undefined) {
      this.enqueueNativeInstall(job, native)
      return { jobId: job.id }
    }
    this.enqueue(() => this.run(job, ['plugin', '--profile', this.facts.profileName, 'add', spec], ADD_TIMEOUT_MS))
    return { jobId: job.id }
  }

  update(id: string, version: string): { jobId: string } {
    const job = this.newUpdateJob(id, version)
    this.jobs.set(job.id, job)
    const unsafe = unsafeSpecReason(job.spec)
    if (unsafe !== undefined) {
      job.phase = 'error'
      job.error = unsafe
      this.retainFinished(job.id)
      return { jobId: job.id }
    }
    this.enqueue(() => this.settleUpdateJob(job))
    return { jobId: job.id }
  }

  private newUpdateJob(id: string, version: string): GatewayJob {
    return {
      id: `job-${++this.counter}`,
      action: 'update',
      spec: `${id}@${version}`,
      targetId: id,
      targetVersion: version,
      phase: 'running',
    }
  }

  // Batch is a serial sequence over the single-plugin writer; one refused row must not end the run.
  updateAll(entries: readonly GatewayUpdateEntry[]): { jobId: string } {
    const job: GatewayJob = {
      id: `job-${++this.counter}`,
      action: 'update-all',
      spec: '',
      phase: 'running',
      results: entries.map(entry => {
        if (entry.kind === 'refused') return { id: entry.id, phase: 'error', error: entry.error }
        const unsafe = entry.kind === 'migrate'
          ? unsafeSpecReason(entry.id) ?? unsafeSpecReason(entry.targetId) ?? unsafeSpecReason(entry.targetSpec)
          : unsafeSpecReason(`${entry.id}@${entry.version}`)
        if (unsafe !== undefined) return { id: entry.id, phase: 'error', error: unsafe }
        const targetVersion = entry.kind === 'migrate' ? entry.targetVersion : entry.version
        return { id: entry.id, targetVersion, phase: 'pending' }
      }),
    }
    this.jobs.set(job.id, job)
    this.enqueue(async () => {
      const native = this.nativeManager()
      const results = job.results ?? []
      for (const [index, entry] of entries.entries()) {
        const row = results[index]
        if (row === undefined || row.phase === 'error' || entry.kind === 'refused') continue
        job.current = entry.id
        row.phase = 'running'
        const child = entry.kind === 'migrate'
          ? this.newMigrationJob(entry.id, entry.targetId, entry.targetVersion, entry.targetSpec)
          : this.newUpdateJob(entry.id, entry.version)
        this.jobs.set(child.id, child)
        if (entry.kind === 'migrate') await this.settleMigrationJob(child)
        else await this.settleUpdateJob(child, native)
        if (child.phase === 'done') {
          row.phase = 'done'
          row.landed = child.plugin?.version ?? (entry.kind === 'migrate' ? entry.targetVersion : entry.version)
          if (child.restartRequired !== undefined && child.restartRequired.length > 0) row.restartRequired = true
        } else {
          row.phase = 'error'
          row.error = child.error ?? 'plugin-manager: 更新失败'
        }
      }
      job.current = undefined
      job.phase = 'done'
      this.retainFinished(job.id)
    })
    return { jobId: job.id }
  }

  private async settleUpdateJob(job: GatewayJob, native: NativePluginManager | undefined = this.nativeManager()): Promise<void> {
    try {
      if (native !== undefined) {
        await this.runNativeUpdate(job, native)
      } else {
        await this.runInner(job, ['plugin', '--profile', this.facts.profileName, 'add', job.spec], ADD_TIMEOUT_MS)
      }
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      job.phase = 'error'
      job.error = native !== undefined
        ? `plugin-manager: 官方插件管理器更新失败：${reason}`
        : `plugin-manager: unexpected gateway failure: ${reason}`
    }
    this.retainFinished(job.id)
  }

  private enqueueNativeInstall(job: GatewayJob, native: NativePluginManager): void {
    this.enqueue(async () => {
      try {
        await this.runNativeInstall(job, native)
      } catch (error) {
        job.phase = 'error'
        job.error = `plugin-manager: 官方插件管理器安装失败：${error instanceof Error ? error.message : String(error)}`
      }
      this.retainFinished(job.id)
    })
  }

  // Native install resolves successfully even on refusal, so inspect the verdict and verify the profile changed.
  private async runNativeInstall(job: GatewayJob, native: NativePluginManager): Promise<void> {
    const before = await this.capture()
    const verdict = await native.installBundle(job.spec, { enabled: true, requestId: job.id })
    const refusal = nativeManagerFailure(verdict)
    if (refusal !== undefined) {
      job.phase = 'error'
      job.error = `plugin-manager: 官方插件管理器安装失败：${refusal}`
      return
    }
    const after = await this.capture()
    const name = this.newDependency(before, after)
    if (name === undefined) {
      job.phase = 'error'
      job.error = 'plugin-manager: 官方插件管理器报告成功，但 profile 未新增任何依赖（安装未生效）'
      return
    }
    const manifest = await readProfileManifest(this.facts.packageJsonPath)
    job.plugin = await buildPluginRow(this.facts, name, manifest.dependencies[name] ?? job.spec, after.layer.rows)
    job.conflicts = significantChanges(diffLayer(before.layer, after.layer)).map(change => ({
      id: change.id,
      name: change.id,
      from: change.from,
      to: change.to,
    }))
    job.phase = 'done'
  }

  // Native update owns replacement and rollback; this path only restores bundle order and retries one bundle-in-use refusal.
  private async runNativeUpdate(job: GatewayJob, native: NativePluginManager): Promise<void> {
    const targetId = job.targetId
    const targetVersion = job.targetVersion
    if (targetId === undefined || targetVersion === undefined) {
      job.phase = 'error'
      job.error = 'plugin-manager: update job is missing the target id or version'
      return
    }
    const updateBundle = native.updateBundle?.bind(native)
    if (updateBundle === undefined) {
      job.phase = 'error'
      job.error = `plugin-manager: 官方插件管理器没有提供 updateBundle（需要 DSH >= 0.2.2-rc.1），无法在该 profile 上更新 ${targetId}`
      return
    }
    const before = await this.capture()
    const carried = await readProfileManifest(this.facts.packageJsonPath)
    const previousSpec = carried.dependencies[targetId]
    // Capture the layer index before the official removal drops the bundle.
    const index = await this.bundleIndexOf(targetId)
    const attempt = await this.applyNativeUpdate(updateBundle, targetId, targetVersion, job.id)
    const refusal = nativeUpdateFailure(attempt.outcome)
    if (refusal !== undefined) {
      // A refused removal can deselect the bundle on disk; restore it before reporting failure.
      if (await this.bundleSelectionLost(targetId)) await this.restoreBundleSelection(native, targetId)
      job.phase = 'error'
      job.error = `plugin-manager: 官方插件管理器更新失败：${refusal}${attempt.remedy}${nativeUpdateRestoreNote(attempt.outcome)}`
      return
    }
    const after = await this.capture()
    if (!after.dependencies.includes(targetId)) {
      job.phase = 'error'
      job.error = 'plugin-manager: 官方插件管理器报告成功，但目标插件未保留在 profile 中（更新未生效）'
      return
    }
    const manifest = await readProfileManifest(this.facts.packageJsonPath)
    const updated = await buildPluginRow(this.facts, targetId, manifest.dependencies[targetId] ?? job.spec, after.layer.rows)
    if (updated.version !== targetVersion) {
      job.phase = 'error'
      job.error = `plugin-manager: 官方插件管理器报告成功，但 ${targetId} 仍为 ${updated.version}，预期 ${targetVersion}（更新未生效）`
      return
    }
    // restart-required is a landed update awaiting restart, never a failure.
    if (nativeUpdateRestartRequired(attempt.outcome)) job.restartRequired = [targetId]
    if (previousSpec !== undefined) await this.restoreBundleIndex(targetId, previousSpec, index)
    // Prune orphan overrides only when composition succeeds; otherwise leave the patch untouched.
    if (await this.pruneOrphanOverrides(job) === undefined) return
    job.plugin = updated
    job.conflicts = significantChanges(diffLayer(before.layer, after.layer)).map(change => ({
      id: change.id,
      name: change.id,
      from: change.from,
      to: change.to,
    }))
    job.phase = 'done'
  }

  // The official guard checks after reload, so retry bundle-in-use exactly once and never loop.
  private async applyNativeUpdate(
    updateBundle: NonNullable<NativePluginManager['updateBundle']>,
    targetId: string,
    targetVersion: string,
    requestId: string,
  ): Promise<{ outcome: unknown, remedy: string }> {
    const first = await updateBundle(targetId, targetVersion, { requestId })
    if (nativeUpdateRefusalCode(first) !== 'bundle-in-use') return { outcome: first, remedy: '' }
    const second = await updateBundle(targetId, targetVersion, { requestId })
    if (nativeUpdateRefusalCode(second) !== 'bundle-in-use') return { outcome: second, remedy: '' }
    return {
      outcome: second,
      remedy: '；该插件仍由当前 DSH 进程加载，重启 DSH 后再执行本次更新即可',
    }
  }

  private async bundleIndexOf(name: string): Promise<number | undefined> {
    try {
      const manifest = await readProfileManifest(this.facts.packageJsonPath)
      const index = manifest.bundles.indexOf(name)
      return index < 0 ? undefined : index
    } catch {
      return undefined
    }
  }

  // Bundle order controls patch inheritance; restore the replaced bundle's original layer index.
  private async restoreBundleIndex(name: string, spec: string, index: number | undefined): Promise<void> {
    if (index === undefined) return
    try {
      const manifest = await readProfileManifest(this.facts.packageJsonPath)
      if (!Object.hasOwn(manifest.dependencies, name)) return
      if (manifest.bundles.indexOf(name) === index) return
      await reorderProfileBundle(this.facts.packageJsonPath, name, index)
    } catch (error) {
      // The update landed, so an uncorrectable layer order is a warning rather than a failed update.
      console.warn(`[plugin-manager] 未能恢复 ${name} 的 bundle 顺序（${spec}）：${error instanceof Error ? error.message : String(error)}`)
    }
  }

  private async bundleSelectionLost(name: string): Promise<boolean> {
    try {
      const manifest = await readProfileManifest(this.facts.packageJsonPath)
      return Object.hasOwn(manifest.dependencies, name) && !manifest.bundles.includes(name)
    } catch {
      return false
    }
  }

  private async restoreBundleSelection(native: NativePluginManager, name: string): Promise<void> {
    if (native.setBundleEnabled === undefined) return
    try {
      await native.setBundleEnabled(name, true)
    } catch (error) {
      console.warn(`[plugin-manager] 未能恢复 ${name} 的 bundle 启用状态：${error instanceof Error ? error.message : String(error)}`)
    }
  }

  migrate(sourceId: string, targetId: string, targetVersion: string, targetSpec: string): { jobId: string } {
    const job = this.newMigrationJob(sourceId, targetId, targetVersion, targetSpec)
    this.jobs.set(job.id, job)
    const unsafe = unsafeSpecReason(sourceId) ?? unsafeSpecReason(targetId) ?? unsafeSpecReason(targetSpec)
    if (unsafe !== undefined) {
      job.phase = 'error'
      job.error = unsafe
      this.retainFinished(job.id)
      return { jobId: job.id }
    }
    this.enqueue(() => this.settleMigrationJob(job))
    return { jobId: job.id }
  }

  private newMigrationJob(sourceId: string, targetId: string, targetVersion: string, targetSpec: string): GatewayJob {
    return {
      id: `job-${++this.counter}`,
      action: 'migrate',
      spec: targetSpec,
      sourceId,
      targetId,
      targetVersion,
      targetSpec,
      phase: 'running',
    }
  }

  private async settleMigrationJob(job: GatewayJob): Promise<void> {
    try {
      await this.runMigration(job)
    } catch (error) {
      if (job.phase !== 'error') {
        job.phase = 'error'
        job.error = `plugin-manager: unexpected migration failure: ${error instanceof Error ? error.message : String(error)}`
      }
    }
    this.retainFinished(job.id)
  }

  remove(id: string): { jobId: string } {
    const job: GatewayJob = { id: `job-${++this.counter}`, action: 'remove', spec: id, phase: 'running' }
    this.jobs.set(job.id, job)
    const unsafe = unsafeSpecReason(id)
    if (unsafe !== undefined) {
      job.phase = 'error'
      job.error = unsafe
      this.retainFinished(job.id)
      return { jobId: job.id }
    }
    const native = this.nativeManager()
    if (native !== undefined) {
      this.enqueueNativeRemove(job, native)
      return { jobId: job.id }
    }
    this.enqueue(() => this.run(job, ['plugin', '--profile', this.facts.profileName, 'remove', id], REMOVE_TIMEOUT_MS))
    return { jobId: job.id }
  }

  private enqueueNativeRemove(job: GatewayJob, native: NativePluginManager): void {
    this.enqueue(async () => {
      try {
        await this.runNativeRemove(job, native)
      } catch (error) {
        job.phase = 'error'
        job.error = `plugin-manager: 官方插件管理器卸载失败：${error instanceof Error ? error.message : String(error)}`
      }
      this.retainFinished(job.id)
    })
  }

  // Native removal resolves on refusal, so inspect the verdict and verify the dependency disappeared.
  private async runNativeRemove(job: GatewayJob, native: NativePluginManager): Promise<void> {
    const before = await this.capture()
    const verdict = await native.removeBundle(job.spec)
    const refusal = nativeManagerFailure(verdict)
    if (refusal !== undefined) {
      job.phase = 'error'
      job.error = `plugin-manager: 官方插件管理器卸载失败：${refusal}`
      return
    }
    const after = await this.capture()
    const name = before.dependencies.find(candidate => !after.dependencies.includes(candidate))
    if (name === undefined) {
      job.phase = 'error'
      job.error = 'plugin-manager: 官方插件管理器报告成功，但依赖仍在 profile 中（卸载未生效）'
      return
    }
    job.plugin = await this.rowFor('remove', job.spec, before, after)
    job.conflicts = significantChanges(diffLayer(before.layer, after.layer)).map(change => ({
      id: change.id,
      name: change.id,
      from: change.from,
      to: change.to,
    }))
    job.phase = 'done'
  }

  status(jobId: string): GatewayJob | undefined {
    const job = this.jobs.get(jobId)
    if (job === undefined) return undefined
    return {
      ...job,
      conflicts: job.conflicts === undefined ? undefined : [...job.conflicts],
      notices: job.notices === undefined ? undefined : [...job.notices],
      restartRequired: job.restartRequired === undefined ? undefined : [...job.restartRequired],
      warnings: job.warnings === undefined ? undefined : [...job.warnings],
      results: job.results === undefined ? undefined : job.results.map(row => ({ ...row })),
    }
  }

  // A newest failed update at the current version must remain retryable instead of becoming already-latest.
  lastUpdateFailed(id: string, version: string): boolean {
    for (let index = this.finishedOrder.length - 1; index >= 0; index -= 1) {
      const jobId = this.finishedOrder[index]
      if (jobId === undefined) continue
      const job = this.jobs.get(jobId)
      if (job === undefined || job.action !== 'update' || job.targetId !== id) continue
      return job.phase === 'error' && job.targetVersion === version
    }
    return false
  }

  private async capture(): Promise<CapturedState> {
    const rows = new Map<string, boolean>()
    let patchText = '[]\n'
    try {
      patchText = await readFile(this.facts.patchPath, 'utf8')
    } catch {
      patchText = '[]\n'
    }
    try {
      const { root } = parsePatch(patchText, this.facts.patchPath)
      for (const item of root.items) {
        const id = bareRowId(item)
        if (id !== undefined) rows.set(id, bareRowEnabled(item))
      }
    } catch {
      // A broken before-state patch must not block a mutation; the CLI owns the write error.
    }
    let bundles: string[] = []
    let dependencies: string[] = []
    try {
      const manifest = await readProfileManifest(this.facts.packageJsonPath)
      bundles = manifest.bundles
      dependencies = Object.keys(manifest.dependencies)
    } catch {
      bundles = []
      dependencies = []
    }
    return { layer: { rows, bundles }, bundles, patchText, dependencies }
  }

  private async rowFor(action: 'install' | 'remove', spec: string, before: CapturedState, after: CapturedState): Promise<InstalledPluginItem | undefined> {
    let targetName: string | undefined
    if (action === 'install') {
      targetName = after.dependencies.find(name => !before.dependencies.includes(name))
    } else {
      targetName = before.dependencies.find(name => !after.dependencies.includes(name)) ?? spec
    }
    if (targetName === undefined) return undefined
    const specValue = await readProfileManifest(this.facts.packageJsonPath)
      .then(manifest => manifest.dependencies[targetName as string] ?? spec)
      .catch(() => spec)
    return buildPluginRow(this.facts, targetName, specValue, after.layer.rows)
  }

  private async run(job: GatewayJob, args: string[], timeoutMs: number): Promise<void> {
    try {
      await this.runInner(job, args, timeoutMs)
    } catch (error) {
      job.phase = 'error'
      job.error = `plugin-manager: unexpected gateway failure: ${error instanceof Error ? error.message : String(error)}`
    }
    this.retainFinished(job.id)
  }

  private async runInner(job: GatewayJob, args: string[], timeoutMs: number): Promise<void> {
    const binary = this.binary()
    if (binary === null) {
      job.phase = 'error'
      job.error = 'plugin-manager: dsh CLI not found on PATH'
      return
    }
    const before = await this.capture()
    const output = createOutputCapture(MAX_OUTPUT_BYTES)
    const child = this.spawnCli(binary, args)
    child.stdout?.on('data', (chunk: Buffer) => { capture(chunk, output) })
    child.stderr?.on('data', (chunk: Buffer) => { capture(chunk, output) })
    const code = await awaitCliExit(child, output, timeoutMs)
    const tail = output.read().trim()
    // pnpm's ignored-build exit arrives after the profile write, so landing is decided from the profile.
    const tolerated: TolerableExit | undefined =
      code !== 0 && reportsIgnoredBuilds(tail) ? { code, output: tail } : undefined
    if (code !== 0 && tolerated === undefined) {
      job.phase = 'error'
      job.error = tail === '' ? `plugin-manager: dsh plugin ${job.action} exited with code ${String(code)}` : tail
      return
    }
    let after = await this.capture()
    // Capture CLI selection before duplicate correction so the correction is not mistaken for landing evidence.
    const reconciledBundles = after.bundles
    // CLI reconciliation can re-add an existing patch-row mount; strip those new entries before validation.
    const stripped = await this.stripDuplicateMounts(job, before, after)
    if (stripped === undefined) return
    if (stripped.length > 0) {
      job.notices = stripped.map(name => ({ id: name, name, from: 'enabled', to: 'uninstalled' }))
      after = await this.capture()
    }
    const conflicts = significantChanges(diffLayer(before.layer, after.layer))
    if (job.action === 'install') {
      const name = this.newDependency(before, after)
      if (name === undefined) {
        // Neither a zero nor a tolerated exit proves an install landed.
        job.phase = 'error'
        job.error = tolerated?.output ?? 'plugin-manager: dsh plugin add 报告成功，但 profile 未新增任何依赖（安装未生效）'
        return
      }
      // A dependency without bundle selection is a half mount even when the pnpm exit is tolerated.
      if (await this.bundleSelectionMissing(name, reconciledBundles)) {
        job.phase = 'error'
        job.error = this.halfMountError(name, 'dsh plugin add 只写入了依赖，', tolerated)
        return
      }
      // A duplicate entry id is boot-blocking; roll back the new package instead of disabling shared rows.
      const duplicate = await this.detectDuplicateClaims(before, after)
      if (duplicate !== undefined) {
        await this.rollbackInstall(job, name, `与现有插件的入口 id 冲突（${duplicate.ids.join(', ')}）`, conflicts)
        return
      }
      // Composition cannot detect an unresolvable insert package, so check it statically before boot.
      const missing = await this.unresolvableInsertNames(name)
      if (missing.length > 0) {
        await this.rollbackInstall(job, name, `入口引用了不可解析的包（${missing.join(', ')}）`, conflicts)
        return
      }
      await this.verifyBoot(job, before, after, conflicts)
      if (job.phase === 'error') return
    } else if (job.action === 'update') {
      const targetId = job.targetId
      const targetVersion = job.targetVersion
      if (targetId === undefined || targetVersion === undefined || !after.dependencies.includes(targetId)) {
        job.phase = 'error'
        job.error = tolerated?.output ?? 'plugin-manager: dsh plugin add 报告成功，但目标插件未保留在 profile 中（更新未生效）'
        return
      }
      const manifest = await readProfileManifest(this.facts.packageJsonPath)
      const updated = await buildPluginRow(this.facts, targetId, manifest.dependencies[targetId] ?? job.spec, after.layer.rows)
      if (updated.version !== targetVersion) {
        job.phase = 'error'
        job.error = tolerated?.output ?? `plugin-manager: dsh plugin add 报告成功，但 ${targetId} 仍为 ${updated.version}，预期 ${targetVersion}（更新未生效）`
        return
      }
      // A patch-row-mounted replacement was never selected, so its missing selection is not a loss.
      if (await this.bundleSelectionMissing(targetId, reconciledBundles, before.bundles.includes(targetId))) {
        job.phase = 'error'
        job.error = this.halfMountError(targetId, 'dsh plugin add 更新了版本，但 ', tolerated)
        return
      }
      job.plugin = updated
      const boot = await this.verifyBoot(job, before, after, conflicts)
      if (job.phase === 'error') return
      // The composed target profile decides which override ids still exist after an update; skip truncated dumps.
      if (boot !== undefined && !boot.trimmed && await this.pruneOrphanOverrides(job, boot.dump) === undefined) return
    } else {
      // A removal is done only when the dependency disappeared from the profile.
      const removed = before.dependencies.find(candidate => !after.dependencies.includes(candidate))
      if (removed === undefined) {
        job.phase = 'error'
        job.error = tolerated?.output ?? 'plugin-manager: dsh plugin remove 报告成功，但依赖仍在 profile 中（卸载未生效）'
        return
      }
    }
    job.conflicts = conflicts.map(change => ({
      id: change.id,
      name: change.id,
      from: change.from,
      to: change.to,
    }))
    if (job.action === 'install' || job.action === 'remove') {
      job.plugin = await this.rowFor(job.action, job.spec, before, after)
    }
    if (tolerated !== undefined) this.recordToleratedExit(job, tolerated)
    job.phase = 'done'
  }

  // Keep pnpm's tolerated diagnostic on a done job so the accepted non-zero exit remains observable.
  private recordToleratedExit(job: GatewayJob, tolerated: TolerableExit): void {
    job.warnings = [...(job.warnings ?? []), tolerated.output]
    console.warn(
      `[plugin-manager] 退出码 ${String(tolerated.code)} 已按完成处理：profile 变更已落地，pnpm 只是跳过了构建脚本（可用 pnpm approve-builds 复核）：\n${tolerated.output}`,
    )
  }

  // Strip only bundle entries newly added for packages the before-state already mounted through patch rows.
  private async stripDuplicateMounts(job: GatewayJob, before: CapturedState, after: CapturedState): Promise<string[] | undefined> {
    try {
      const strip = await duplicateMountBundles(
        this.facts,
        { patchText: before.patchText, dependencies: before.dependencies, rowEnabled: before.layer.rows },
        before.layer.bundles,
        after.layer.bundles,
      )
      if (strip.length === 0) return []
      await stripProfileBundles(this.facts.packageJsonPath, strip)
      return strip
    } catch (error) {
      job.phase = 'error'
      job.error = `plugin-manager: 重复挂载保护写回失败：${error instanceof Error ? error.message : String(error)}（profile 的 dsh.profile.bundles 可能仍处于重复挂载状态，下次启动前请手动检查 ${this.facts.packageJsonPath}）`
      return undefined
    }
  }

  // --dump-config is read-only and binds no port, so it is safe as a boot preflight on every runtime.
  private async compositionOf(): Promise<string | undefined> {
    const binary = this.binary()
    if (binary === null) return undefined
    try {
      const output = createOutputCapture(MAX_DUMP_CONFIG_BYTES)
      const child = this.spawnCli(binary, ['--profile', this.facts.profileName, '--dump-config'])
      child.stdout?.on('data', (chunk: Buffer) => { capture(chunk, output) })
      child.stderr?.on('data', (chunk: Buffer) => { capture(chunk, output) })
      const code = await awaitCliExit(child, output, 90_000)
      return code === 0 && !output.trimmed() ? output.read() : undefined
    } catch {
      return undefined
    }
  }

  // Keep overrides for ids declared by the composition or any still-listed bundle layer.
  private async liveOverrideIds(composed: ReadonlySet<string>): Promise<Set<string> | undefined> {
    const live = new Set(composed)
    let manifest
    try {
      manifest = await readProfileManifest(this.facts.packageJsonPath)
    } catch {
      return undefined
    }
    const binary = this.binary()
    for (const name of manifest.bundles) {
      const dir = await this.bundleLayerDir(name, manifest.dependencies, binary)
      if (dir === undefined) return undefined
      let text: string
      try {
        text = await readFile(join(dir, 'cordis.patch.yml'), 'utf8')
      } catch (error) {
        // A plain plugin declares no rows; any other read failure leaves its declarations unknown.
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
        return undefined
      }
      try {
        for (const id of declaredRowIds(text, join(dir, 'cordis.patch.yml'))) live.add(id)
      } catch {
        return undefined
      }
    }
    return live
  }

  private async bundleLayerDir(name: string, dependencies: Record<string, string>, binary: string | null): Promise<string | undefined> {
    const dir = join(this.facts.profileDir, 'node_modules', ...name.split('/'))
    try {
      await readFile(join(dir, 'package.json'), 'utf8')
      return dir
    } catch {
      // An absent profile copy may be installation-provided or the package being replaced; dependencies distinguish them.
    }
    if (Object.hasOwn(dependencies, name)) return undefined
    return hostBundleDir(binary, name)
  }

  // Live row names come from the installed bundle patches the loader composes.
  private async liveEntryNames(): Promise<Map<string, string> | undefined> {
    const names = new Map<string, string>()
    let manifest
    try {
      manifest = await readProfileManifest(this.facts.packageJsonPath)
    } catch {
      return undefined
    }
    for (const name of manifest.bundles) {
      const dir = join(this.facts.profileDir, 'node_modules', ...name.split('/'))
      let text: string
      try {
        text = await readFile(join(dir, 'cordis.patch.yml'), 'utf8')
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
        return undefined
      }
      for (const row of insertRowsOf(text)) {
        if (row.id === undefined || row.name === undefined) continue
        names.set(row.id, row.name)
      }
    }
    return names
  }

  // Include semantics skip rows whose name differs from the inserted entry, so renamed packages leave dead overrides.
  async repairProfileRowNames(): Promise<Array<{ id: string; from: string; to: string }>> {
    return await this.withMutationLock(() => this.repairProfileRowNamesLocked())
  }

  private async repairProfileRowNamesLocked(): Promise<Array<{ id: string; from: string; to: string }>> {
    const names = await this.liveEntryNames()
    if (names === undefined || names.size === 0) return []
    let text: string
    try {
      text = await readFile(this.facts.patchPath, 'utf8')
    } catch {
      return []
    }
    let repaired: RepairedRowNames
    try {
      repaired = repairStaleRowNames(text, this.facts.patchPath, names)
    } catch {
      // The CLI owns patch parse errors; this gateway must not repair an unreadable file.
      return []
    }
    if (repaired.repaired.length === 0) return []
    await (this.deps.writePatch ?? writePatchAtomic)(this.facts.patchPath, repaired.text)
    return repaired.repaired
  }

  // Drop only this package's overrides for ids absent from the composed target and every bundle layer.
  private async pruneOrphanOverrides(job: GatewayJob, dumpText?: string): Promise<string[] | undefined> {
    // Repair renamed rows before pruning so a live row is not mistaken for an orphan.
    try {
      const repaired = await this.repairProfileRowNamesLocked()
      if (repaired.length > 0) {
        console.warn('[plugin-manager] 已修复 profile 中失效的行名：' + repaired.map(row => `${row.id}（${row.from} → ${row.to}）`).join('、'))
      }
    } catch (error) {
      console.warn('[plugin-manager] profile 行名修复失败：' + (error instanceof Error ? error.message : String(error)))
    }
    const dump = dumpText ?? await this.compositionOf()
    if (dump === undefined) return []
    const composed = composedEntryIdsOf(dump)
    if (composed === undefined) return []
    const live = await this.liveOverrideIds(composed)
    if (live === undefined) return []
    let text: string
    try {
      text = await readFile(this.facts.patchPath, 'utf8')
    } catch {
      return []
    }
    let pruned: PrunedOverrides
    try {
      pruned = pruneOrphanRowOverrides(text, this.facts.patchPath, live)
    } catch {
      return []
    }
    if (pruned.pruned.length === 0) return []
    try {
      await (this.deps.writePatch ?? writePatchAtomic)(this.facts.patchPath, pruned.text)
      return pruned.pruned
    } catch (error) {
      job.phase = 'error'
      job.error = `plugin-manager: 失效行覆盖清理写回失败：${error instanceof Error ? error.message : String(error)}（备份在 ${this.facts.patchPath}.bak-plugin-manager，下次启动前请手动检查 ${this.facts.patchPath}）`
      return undefined
    }
  }

  // A conflicting new dependency is rolled back through the official remove path so its bundle selection is dropped too.
  private async rollbackInstall(job: GatewayJob, name: string, reason: string, conflicts: LayerChange[]): Promise<void> {
    let rolledBack = false
    let tail = ''
    const binary = this.binary()
    if (binary !== null) {
      const output = createOutputCapture(MAX_OUTPUT_BYTES)
      const child = this.spawnCli(binary, ['plugin', '--profile', this.facts.profileName, 'remove', name])
      child.stdout?.on('data', (chunk: Buffer) => { capture(chunk, output) })
      child.stderr?.on('data', (chunk: Buffer) => { capture(chunk, output) })
      const code = await awaitCliExit(child, output, REMOVE_TIMEOUT_MS)
      rolledBack = code === 0
      tail = output.read().trim()
    }
    job.phase = 'error'
    job.error = rolledBack
      ? `plugin-manager: ${reason}，已自动回滚 ${name}`
      : `plugin-manager: ${reason}；自动回滚失败，请手动执行 dsh plugin --profile ${this.facts.profileName} remove ${name}${tail === '' ? '' : `：\n${tail}`}`
    conflicts.push({ id: name, from: 'enabled', to: 'uninstalled' })
    job.conflicts = conflicts.map(change => ({ id: change.id, name: change.id, from: change.from, to: change.to }))
  }

  // Static resolution cannot prove import-time success, but it catches insert names absent from every reachable node_modules.
  private async unresolvableInsertNames(name: string): Promise<string[]> {
    const moduleDir = join(this.facts.profileDir, 'node_modules', ...name.split('/'))
    let text: string
    try {
      text = await readFile(join(moduleDir, 'cordis.patch.yml'), 'utf8')
    } catch {
      return []
    }
    const missing: string[] = []
    for (const row of insertRowsOf(text)) {
      const target = row.name
      if (target === undefined || target === '') continue
      if (target === name) continue
      if (target.startsWith('@deepseek-ai/')) continue
      if (existsSync(join(this.facts.profileDir, 'node_modules', ...target.split('/')))) continue
      if (existsSync(join(moduleDir, 'node_modules', ...target.split('/')))) continue
      missing.push(target)
    }
    return missing
  }

  private newDependency(before: CapturedState, after: CapturedState): string | undefined {
    return after.dependencies.find(name => !before.dependencies.includes(name))
  }

  // A bundle-declaring dependency is mounted only through dsh.profile.bundles; missing selection is a half mount.
  private async bundleSelectionMissing(
    name: string,
    bundles: readonly string[],
    required = true,
  ): Promise<boolean> {
    if (!required || bundles.includes(name)) return false
    return declaresBundle(this.facts, name)
  }

  // Re-running add cannot reconcile an existing dependency, so repair requires approval, remove and add.
  private halfMountError(name: string, lead: string, tolerated: TolerableExit | undefined): string {
    const reason = `${lead}${name} 未进入 dsh.profile.bundles（半挂载：该组合不会挂载它）。请先在 ${join(this.facts.profileDir, 'pnpm-workspace.yaml')} 的 allowBuilds 里把要批准的包键写成 \`<包名>: true\` 的映射形式（写成列表会被 pnpm 改写成占位条目），再 dsh plugin --profile ${this.facts.profileName} remove ${name} 后重新 add`
    return tolerated === undefined
      ? `plugin-manager: ${reason}`
      : `plugin-manager: ${reason}：\n${tolerated.output}`
  }

  private claimedEntriesOf(name: string): Promise<string[]> {
    return claimedEntryIdsOf(this.facts, name)
  }

  private async detectDuplicateClaims(before: CapturedState, after: CapturedState): Promise<{ name: string; ids: string[] } | undefined> {
    const name = this.newDependency(before, after)
    if (name === undefined) return undefined
    const claimed = await this.claimedEntriesOf(name)
    const taken = new Set<string>(after.layer.rows.keys())
    for (const dep of after.dependencies) {
      if (dep === name) continue
      for (const id of await this.claimedEntriesOf(dep)) taken.add(id)
    }
    const overlap = overlappingIds(claimed, taken)
    if (overlap.length === 0) return undefined
    return { name, ids: overlap }
  }

  // Boot preflight composes without binding a port; implicate the new plugin before rolling it back.
  private async verifyBoot(
    job: GatewayJob,
    before: CapturedState,
    after: CapturedState,
    conflicts: LayerChange[],
  ): Promise<{ dump: string; trimmed: boolean } | undefined> {
    const binary = this.binary()
    if (binary === null) return undefined
    const name = this.newDependency(before, after)
    const verifyOutput = createOutputCapture(MAX_DUMP_CONFIG_BYTES)
    const child = this.spawnCli(binary, ['--profile', this.facts.profileName, '--dump-config'])
    child.stdout?.on('data', (chunk: Buffer) => { capture(chunk, verifyOutput) })
    child.stderr?.on('data', (chunk: Buffer) => { capture(chunk, verifyOutput) })
    const code = await awaitCliExit(child, verifyOutput, 90_000)
    const dump = verifyOutput.read()
    if (code === 0) return { dump, trimmed: verifyOutput.trimmed() }
    const tail = dump.trim()
    if (name === undefined) {
      job.phase = 'error'
      job.error = tail === '' ? 'plugin-manager: boot preflight failed' : tail
      return undefined
    }
    const claimed = await this.claimedEntriesOf(name)
    const implicated = tail.includes(name) || claimed.some(id => tail.includes(id))
    if (implicated) {
      // Roll back the new owner instead of disabling shared rows, which cannot cover every failure shape.
      await this.rollbackInstall(job, name, `启动预检失败${tail === '' ? '' : `：\n${tail}`}`, conflicts)
    } else {
      job.phase = 'error'
      job.error = tail === ''
        ? 'plugin-manager: 启动预检失败（与本次安装无关）'
        : `plugin-manager: 启动预检失败（与本次安装无关）：\n${tail}`
    }
    return undefined
  }
}
