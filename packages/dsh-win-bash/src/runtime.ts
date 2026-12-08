import { createHash, randomUUID } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { resolveDshHome } from './dsh-home.ts'
import {
  existingAncestors, readMandatoryLabel,
  type IntegrityLabel, type LabelReader,
} from './integrity.ts'

export const RUNTIME_DIR = 'runtime/win32-x64'

export const CHECKSUM_FILE = 'checksums.sha256'

export const RUNTIME_PLATFORM = 'win32'

export const RUNTIME_ARCH = 'x64'

/** The cache stays outside the package because Windows cannot rename a directory while its executable runs. */
export const CACHE_DIR_PARTS = ['win-bash', 'runtime'] as const

/** Used when the preferred data tree carries an inheritable Low integrity label. */
export const ISOLATED_CACHE_DIR_PARTS = ['dsh-win-bash', 'runtime'] as const

/** Lets an operator move the fallback below a verified Medium-integrity parent. */
export const RUNTIME_ROOT_ENV = 'DSH_WIN_BASH_RUNTIME_HOME'

/** Staging names include key, pid, and randomness so partial copies cannot look published. */
export const CACHE_STAGING_PREFIX = '.staging-'

export const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

export function runtimeRoot(packageRoot: string = PACKAGE_ROOT): string {
  return join(packageRoot, RUNTIME_DIR)
}

export function bashIn(root: string): string {
  return join(root, 'usr', 'bin', 'bash.exe')
}

export function shIn(root: string): string {
  return join(root, 'usr', 'bin', 'sh.exe')
}

export function binIn(root: string): string {
  return join(root, 'usr', 'bin')
}

export function bashPath(packageRoot: string = PACKAGE_ROOT): string {
  return bashIn(runtimeRoot(packageRoot))
}

export function shPath(packageRoot: string = PACKAGE_ROOT): string {
  return shIn(runtimeRoot(packageRoot))
}

export function binDir(packageRoot: string = PACKAGE_ROOT): string {
  return binIn(runtimeRoot(packageRoot))
}

/** Follow DSH_HOME so isolated hosts and tests never share payload caches. */
export function cacheRoot(env: NodeJS.ProcessEnv = process.env): string {
  return join(resolveDshHome(env), ...CACHE_DIR_PARTS)
}

/**
 * Keep the fallback outside DSH_HOME, whose inheritable Low label would produce a Low-integrity bash.
 * Derive its final segment from DSH_HOME to preserve host isolation.
 */
export function isolatedCacheRoot(env: NodeJS.ProcessEnv = process.env): string {
  const override = env[RUNTIME_ROOT_ENV]?.trim()
  if (override !== undefined && override !== '') return resolve(override)
  const base = env.LOCALAPPDATA
    ?? (process.platform === 'win32'
      ? join(homedir(), 'AppData', 'Local')
      : (env.XDG_CACHE_HOME ?? join(homedir(), '.cache')))
  return join(base, ...ISOLATED_CACHE_DIR_PARTS, sha256(resolveDshHome(env)).slice(0, 12))
}

export interface ChecksumEntry {
  readonly path: string
  readonly sha256: string
}

/** Keep the manifest valid sha256sum input while allowing blank lines and comments. */
export function parseChecksums(text: string): ChecksumEntry[] {
  const entries: ChecksumEntry[] = []
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    if (line === '' || line.startsWith('#')) continue
    const match = /^([0-9a-f]{64})\s+(\S.*)$/.exec(line)
    if (match === null) throw new Error('malformed checksum line: ' + line)
    entries.push({ sha256: match[1], path: match[2] })
  }
  return entries
}

export interface ChecksumMismatch {
  readonly path: string
  readonly expected: string
  readonly actual: string
}

export interface ChecksumReport {
  readonly verified: number
  readonly mismatches: readonly ChecksumMismatch[]
}

export function sha256(bytes: Buffer | string): string {
  return createHash('sha256').update(bytes).digest('hex')
}

/** Hash file identities, not formatting or row order, so the cache key tracks payload bytes. */
export function payloadKey(entries: readonly ChecksumEntry[]): string {
  return sha256(entries.map(entry => entry.path + ' ' + entry.sha256).sort().join('\n')).slice(0, 16)
}

export function verifyPayload(packageRoot: string = PACKAGE_ROOT): ChecksumReport {
  return verifyPayloadRoot(runtimeRoot(packageRoot))
}

export function verifyPayloadRoot(root: string): ChecksumReport {
  const manifest = parseChecksums(readFileSync(join(root, CHECKSUM_FILE), 'utf8'))
  const mismatches: ChecksumMismatch[] = []
  let verified = 0
  for (const entry of manifest) {
    const file = join(root, ...entry.path.split('/'))
    let actual: string
    try {
      // Treat a directory at a manifest path as a mismatch instead of throwing during mount.
      if (!statSync(file).isFile()) throw new Error('not a regular file')
      actual = sha256(readFileSync(file))
    } catch {
      actual = 'missing'
    }
    if (actual === entry.sha256) verified += 1
    else mismatches.push({ path: entry.path, expected: entry.sha256, actual })
  }
  return { verified, mismatches }
}

export interface RuntimeRejection {
  readonly code:
    | 'unsupported-platform'
    | 'unsupported-arch'
    | 'missing-binary'
    | 'checksum-mismatch'
    | 'manifest-unreadable'
    | 'unsafe-integrity'
  readonly message: string
}

export interface RuntimeReady {
  readonly bash: string
  readonly bin: string
  readonly payloadRoot: string
  readonly source: 'cache' | 'package'
}

export interface HostPlatform {
  readonly platform: string
  readonly arch: string
}

function rejectHost(host: HostPlatform): RuntimeRejection | undefined {
  if (host.platform !== RUNTIME_PLATFORM) {
    return {
      code: 'unsupported-platform',
      message:
        'win_bash requires Windows: the vendored payload is a Git for Windows MinGit build for '
        + RUNTIME_PLATFORM
        + ' and there is no PATH fallback.',
    }
  }
  if (host.arch !== RUNTIME_ARCH) {
    return {
      code: 'unsupported-arch',
      message: 'win_bash currently ships only the ' + RUNTIME_ARCH + ' payload; this host is ' + host.arch + '.',
    }
  }
  return undefined
}

function readyFrom(root: string, source: RuntimeReady['source']): RuntimeReady {
  return { bash: bashIn(root), bin: binIn(root), payloadRoot: root, source }
}

/**
 * Check platform, architecture, presence, then integrity; no step resolves bash through PATH.
 * This returns the packaged tree; callers that spawn must use prepareRuntime.
 */
export function resolveRuntime(
  host: HostPlatform,
  packageRoot: string = PACKAGE_ROOT,
): RuntimeReady | RuntimeRejection {
  const refused = rejectHost(host)
  if (refused !== undefined) return refused
  const bash = bashPath(packageRoot)
  try {
    if (!statSync(bash).isFile()) throw new Error('not a file')
  } catch {
    return {
      code: 'missing-binary',
      message: 'the vendored payload is incomplete: ' + bash + ' is missing.',
    }
  }
  let report: ChecksumReport
  try {
    report = verifyPayload(packageRoot)
  } catch (error) {
    return {
      code: 'manifest-unreadable',
      message:
        'the payload checksum manifest could not be read: '
        + (error instanceof Error ? error.message : String(error)),
    }
  }
  if (report.mismatches.length > 0) {
    const first = report.mismatches[0]
    return {
      code: 'checksum-mismatch',
      message:
        'the vendored payload failed its SHA256 manifest: '
        + report.mismatches.length.toString()
        + ' file(s) differ, first '
        + first.path
        + ' (expected '
        + first.expected.slice(0, 12)
        + ', found '
        + first.actual.slice(0, 12)
        + '). Reinstall the package; win_bash will not run an unverified payload.',
    }
  }
  return readyFrom(runtimeRoot(packageRoot), 'package')
}

export type CopyTree = (source: string, target: string) => void

export interface PrepareRuntimeOptions {
  readonly host?: HostPlatform
  readonly packageRoot?: string
  readonly cacheRoot?: string
  readonly isolatedCacheRoot?: string
  readonly env?: NodeJS.ProcessEnv
  readonly readLabel?: LabelReader
  readonly warn?: (message: string) => void
  readonly copy?: CopyTree
}

function copyTree(source: string, target: string): void {
  cpSync(source, target, { recursive: true, force: true, preserveTimestamps: true })
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function removeStaging(staging: string): void {
  try {
    rmSync(staging, { recursive: true, force: true })
  } catch {
  }
}

/**
 * Recompute the key from the candidate's own manifest before trusting its bytes.
 * This proves bytes only; cacheSafe must also prove the security descriptor.
 */
function cacheReady(root: string, key: string): boolean {
  try {
    if (payloadKey(parseChecksums(readFileSync(join(root, CHECKSUM_FILE), 'utf8'))) !== key) return false
    if (!statSync(bashIn(root)).isFile()) return false
    const report = verifyPayloadRoot(root)
    return report.verified > 0 && report.mismatches.length === 0
  } catch {
    return false
  }
}

/**
 * Inspect the executable and every existing ancestor; unknown is not safe.
 * A Low ancestor can propagate its label to existing children after publication.
 */
function cacheSafe(root: string, readLabel: LabelReader): IntegrityLabel {
  const verdicts = existingAncestors(root).map(target => readLabel(target))
  const bash = bashIn(root)
  if (existsSync(bash)) verdicts.push(readLabel(bash))
  if (verdicts.includes('low-or-untrusted')) return 'low-or-untrusted'
  if (verdicts.includes('unknown')) return 'unknown'
  return 'medium-or-higher'
}

/** Build beside the target and rename into place so the published name only names a complete tree; a same-key rename race is harmless. */
function publishPayload(source: string, target: string, key: string, copy: CopyTree): void {
  mkdirSync(dirname(target), { recursive: true })
  // A failed candidate is removed before rename; Windows may refuse while a live shell still holds it.
  if (existsSync(target)) rmSync(target, { recursive: true, force: true })
  const staging = join(
    dirname(target),
    CACHE_STAGING_PREFIX + key + '-' + process.pid.toString() + '-' + randomUUID().slice(0, 8),
  )
  try {
    copy(source, staging)
    renameSync(staging, target)
  } catch (error) {
    removeStaging(staging)
    if (cacheReady(target, key)) return
    throw error
  }
}

/** Low integrity is a security rejection; other failures preserve the packaged-tree fallback. */
interface CacheDiagnosis {
  readonly message: string
  readonly low: boolean
}

/**
 * Require byte and integrity proof before reuse, publication, and execution.
 * Try the DSH cache, then an isolated root; fall back to the verified packaged tree only when no Low label was observed.
 * Refuse unsafe-integrity when the packaged image is also unverified, and always refuse a manifest mismatch.
 */
export function prepareRuntime(options: PrepareRuntimeOptions = {}): RuntimeReady | RuntimeRejection {
  const host = options.host ?? { platform: process.platform, arch: process.arch }
  const refused = rejectHost(host)
  if (refused !== undefined) return refused
  const packageRoot = options.packageRoot ?? PACKAGE_ROOT
  const source = runtimeRoot(packageRoot)
  const warn = options.warn ?? ((): void => {})
  // One mount reads each ancestor repeatedly; memoize because icacls spawns a process per query.
  const rawLabel = options.readLabel ?? readMandatoryLabel
  const labels = new Map<string, IntegrityLabel>()
  const readLabel: LabelReader = (target: string): IntegrityLabel => {
    const hit = labels.get(target)
    if (hit !== undefined) return hit
    const verdict = rawLabel(target)
    labels.set(target, verdict)
    return verdict
  }
  const copy = options.copy ?? copyTree

  // An explicit primary root owns the candidate set; only default roots add the isolated fallback.
  const roots = [options.cacheRoot ?? cacheRoot(options.env)]
  const isolated = options.isolatedCacheRoot
    ?? (options.cacheRoot === undefined ? isolatedCacheRoot(options.env) : undefined)
  if (isolated !== undefined && !roots.includes(isolated)) roots.push(isolated)

  let key: string
  try {
    key = payloadKey(parseChecksums(readFileSync(join(source, CHECKSUM_FILE), 'utf8')))
  } catch (error) {
    return {
      code: 'manifest-unreadable',
      message: 'the payload checksum manifest could not be read: ' + describe(error),
    }
  }

  const diagnoses: CacheDiagnosis[] = []
  let shipped: RuntimeReady | RuntimeRejection | undefined
  const verifiedPackage = (): RuntimeReady | RuntimeRejection => {
    shipped ??= resolveRuntime(host, packageRoot)
    return shipped
  }

  for (const cacheDir of roots) {
    const published = join(cacheDir, key)

    // Never reuse or publish below a Low-labelled tree.
    const before = cacheSafe(published, readLabel)
    if (before === 'low-or-untrusted') {
      diagnoses.push({
        low: true,
        message: 'the cache root ' + cacheDir + ' carries a Low or Untrusted mandatory integrity label',
      })
      continue
    }
    if (before === 'unknown') {
      diagnoses.push({
        low: false,
        message: 'the mandatory integrity label of ' + cacheDir + ' could not be read',
      })
      continue
    }

    if (cacheReady(published, key)) return readyFrom(published, 'cache')

    const packaged = verifiedPackage()
    if ('code' in packaged) return packaged
    try {
      publishPayload(source, published, key, copy)
    } catch (error) {
      diagnoses.push({
        low: false,
        message: 'the verified payload could not be published to ' + published + ' (' + describe(error) + ')',
      })
      continue
    }
    if (!cacheReady(published, key)) {
      diagnoses.push({
        low: false,
        message: 'the payload copy at ' + published + ' did not verify against the shipped manifest',
      })
      continue
    }

    // Invalidate memoized labels for newly created paths under published so the inherited label is freshly read.
    for (const cached of [...labels.keys()]) {
      if (cached === published || cached.startsWith(published + '\\') || cached.startsWith(published + '/')) {
        labels.delete(cached)
      }
    }
    labels.delete(bashIn(published))

    // The freshly inherited image label is decisive; never return a tree that turned Low.
    const after = cacheSafe(published, readLabel)
    if (after !== 'medium-or-higher') {
      diagnoses.push({
        low: after === 'low-or-untrusted',
        message: after === 'low-or-untrusted'
          ? 'the newly published bash.exe at ' + bashIn(published) + ' inherited a Low or Untrusted mandatory integrity label'
          : 'the mandatory integrity label of the newly published bash.exe at ' + bashIn(published) + ' could not be read',
      })
      continue
    }
    return readyFrom(published, 'cache')
  }

  const packaged = verifiedPackage()
  if ('code' in packaged) return packaged
  const reasons = diagnoses.map(entry => entry.message).join('; ')
  const sawLow = diagnoses.some(entry => entry.low)
  const packagedLabel = readLabel(bashPath(packageRoot))
  if (sawLow && packagedLabel !== 'medium-or-higher') {
    return {
      code: 'unsafe-integrity',
      message: 'every runtime cache root is unsafe to spawn from and the packaged payload is not proven clean: '
        + reasons + '. A Low-labelled bash.exe would start a Low-integrity process on this Medium host, which '
        + 'cannot write an ordinary workspace or temp directory, so win_bash refuses to mount instead of '
        + 'silently running a broken shell. Use the host pwsh tool, or point ' + RUNTIME_ROOT_ENV
        + ' at a directory you have verified has no Low Mandatory Level label. Do not lower the '
        + 'workspace integrity level or change the global sandbox policy to work around this.',
    }
  }
  warn(reasons + ', so this host runs the shell from ' + source + '; while it runs, updating or '
    + 'uninstalling this package can fail with ERR_PNPM_EPERM')
  return packaged
}
