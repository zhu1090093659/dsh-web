
import { existsSync, readFileSync } from 'node:fs'
import { copyFile, readFile, rename, writeFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, normalize, sep } from 'node:path'
import { resolveDshHome } from './dsh-home.ts'

// Published profile facts are foreign input: validate the name, directory and write-target patch path before use.
export interface LaunchedProfile {
  name?: unknown
  dir?: unknown
  patchPath?: unknown
  // The install anchor names the manifest of the DSH process that actually booted.
  installAnchor?: unknown
}

export interface ProfileFacts {
  profileName: string
  profileDir: string
  patchPath: string
  packageJsonPath: string
  desktop?: boolean
}

export function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xFEFF ? text.slice(1) : text
}

export function desktopSelectedProfile(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const explicit = env.DSH_DESKTOP_DEFAULT_PROFILE?.trim()
  if (explicit) return explicit
  const appRoots = [
    env.APPDATA && join(env.APPDATA, 'DSH Desktop'),
    env.XDG_CONFIG_HOME && join(env.XDG_CONFIG_HOME, 'DSH Desktop'),
    env.HOME && join(env.HOME, 'Library', 'Application Support', 'DSH Desktop'),
    env.HOME && join(env.HOME, '.config', 'DSH Desktop'),
  ].filter((value): value is string => typeof value === 'string')
  for (const root of appRoots) {
    try {
      const parsed = JSON.parse(stripBom(readFileSync(join(root, 'profile-selection', 'state.json'), 'utf8'))) as { active?: unknown }
      if (typeof parsed.active === 'string' && parsed.active.trim() !== '') return parsed.active.trim()
    } catch {
    }
  }
  return undefined
}

// The anchor is read-only but still external, so require an absolute traversal-free path.
export function launchedInstallAnchor(launched: LaunchedProfile | undefined): string | undefined {
  const anchor = launched === undefined || typeof launched.installAnchor !== 'string'
    ? ''
    : launched.installAnchor.trim()
  if (anchor === '') return undefined
  if (!isAbsolute(anchor) || anchor.split(/[/\\]/).includes('..')) return undefined
  return anchor
}

export function readManifestVersion(manifestPath: string): string | undefined {
  try {
    const parsed = JSON.parse(stripBom(readFileSync(manifestPath, 'utf8'))) as { version?: unknown }
    return typeof parsed.version === 'string' && parsed.version.trim() !== '' ? parsed.version.trim() : undefined
  } catch {
    return undefined
  }
}

// Packaged Desktop boots without profile flags, so argv is the remaining launcher fact.
export function isPackagedDesktopArgv(argv: readonly string[]): boolean {
  return argv.some(argument => argument.includes(`${sep}dsh-desktop-host${sep}`) || argument.includes('/dsh-desktop-host/'))
}

export function desktopProfileDirFromArgv(argv: readonly string[]): string | undefined {
  if (!isPackagedDesktopArgv(argv)) return undefined
  for (const argument of argv) {
    if (!isAbsolute(argument)) continue
    if (basename(dirname(argument)) !== 'profiles') continue
    const name = basename(argument)
    if (name === '' || name === '.' || name === '..') continue
    return argument
  }
  return undefined
}

export function resolveProfile(
  argv: readonly string[] = process.argv,
  env: NodeJS.ProcessEnv = process.env,
  launched?: LaunchedProfile,
  desktopLauncher: boolean = isPackagedDesktopArgv(argv),
): ProfileFacts {
  const flagIndex = argv.indexOf('--profile')
  if (flagIndex !== -1 && argv[flagIndex + 1] !== undefined && argv[flagIndex + 1] !== '') {
    return factsFor(argv[flagIndex + 1], env, desktopLauncher)
  }
  const published = launchedFacts(launched, desktopLauncher, env)
  if (published !== undefined) return published
  const desktopDir = desktopProfileDirFromArgv(argv)
  if (desktopDir !== undefined) {
    const argvFacts = launchedFacts({ name: basename(desktopDir), dir: desktopDir }, desktopLauncher, env)
    if (argvFacts !== undefined) return argvFacts
  }
  if (env.DSH_PROFILE !== undefined && env.DSH_PROFILE.trim() !== '') {
    const name = env.DSH_PROFILE.trim()
    const desktop = desktopLauncher || (argv.length <= 1 && desktopSelectedProfile(env) === name)
    return factsFor(name, env, desktop)
  }
  if (argv.includes('web')) return factsFor('web', env, desktopLauncher)
  const selected = desktopSelectedProfile(env)
  if (selected !== undefined) return factsFor(selected, env, true)
  throw new Error('plugin-manager: cannot determine the boot profile; pass --profile <name> or set DSH_PROFILE')
}

// Published profile facts still require validation before they become lookup and write roots.
function launchedFacts(
  launched: LaunchedProfile | undefined,
  desktopLauncher: boolean,
  env: NodeJS.ProcessEnv,
): ProfileFacts | undefined {
  if (launched === undefined) return undefined
  const name = typeof launched.name === 'string' ? launched.name.trim() : ''
  const dir = typeof launched.dir === 'string' ? launched.dir.trim() : ''
  if (name === '' && dir === '') return undefined
  if (name !== '') assertSafeProfileName(name)
  const profileRoot = join(resolveDshHome(env), 'profiles')
  const profileDir = dir !== '' ? dir : join(profileRoot, name)
  // Inspect raw segments because normalization would hide a `..` escape.
  if (!isAbsolute(profileDir) || profileDir.split(/[/\\]/).includes('..')) {
    throw new Error(`plugin-manager: published profile directory is not a safe absolute path ${JSON.stringify(launched.dir ?? '')}`)
  }
  // The published name drives CLI writes while the directory drives file access, so they must name one profile.
  const baseSegments = profileDir.split(/[/\\]/).filter(Boolean)
  const dirBase = baseSegments[baseSegments.length - 1] ?? basename(profileDir)
  if (name !== '' && name !== dirBase) {
    throw new Error(`plugin-manager: published profile name and directory disagree ${JSON.stringify(name)} vs ${JSON.stringify(profileDir)}`)
  }
  const isPosixLiteral = profileDir.includes('/') && !profileDir.includes('\\')
  const ownPatchPath = isPosixLiteral ? `${profileDir}/cordis.patch.yml` : join(profileDir, 'cordis.patch.yml')
  const publishedPatchPath = typeof launched.patchPath === 'string' ? launched.patchPath.trim() : ''
  // The patch path is a write target; accept only this profile's own patch file.
  if (publishedPatchPath !== '' && publishedPatchPath !== ownPatchPath && normalize(publishedPatchPath) !== normalize(ownPatchPath)) {
    throw new Error(`plugin-manager: published patch path is not the launched profile's own patch file ${JSON.stringify(launched.patchPath)}`)
  }
  return {
    profileName: name !== '' ? name : dirBase,
    profileDir,
    patchPath: ownPatchPath,
    packageJsonPath: isPosixLiteral ? `${profileDir}/package.json` : join(profileDir, 'package.json'),
    // Desktop is a launcher fact, never an inference from the profile name.
    desktop: desktopLauncher,
  }
}

function factsFor(name: string, env: NodeJS.ProcessEnv, desktop: boolean): ProfileFacts {
  const trimmed = name.trim()
  assertSafeProfileName(trimmed)
  const profileDir = join(resolveDshHome(env), 'profiles', trimmed)
  return {
    profileName: trimmed,
    profileDir,
    patchPath: join(profileDir, 'cordis.patch.yml'),
    packageJsonPath: join(profileDir, 'package.json'),
    desktop,
  }
}

// A profile name must be exactly one directory segment; `.` would normalize to the profiles root.
function assertSafeProfileName(name: string): void {
  if (name === '' || name === '.' || name === '..' || name.includes('/') || name.includes('\\')) {
    throw new Error(`plugin-manager: invalid profile name ${JSON.stringify(name)}`)
  }
}

export interface ProfileManifest {
  bundles: string[]
  dependencies: Record<string, string>
}

export async function readProfileManifest(packageJsonPath: string): Promise<ProfileManifest> {
  const text = await readFile(packageJsonPath, 'utf8')
  const parsed = JSON.parse(stripBom(text)) as {
    dsh?: { profile?: { bundles?: unknown } }
    dependencies?: unknown
  }
  const bundles = Array.isArray(parsed.dsh?.profile?.bundles)
    ? parsed.dsh.profile.bundles.filter((item): item is string => typeof item === 'string')
    : []
  const rawDeps = parsed.dependencies
  const dependencies: Record<string, string> = {}
  if (typeof rawDeps === 'object' && rawDeps !== null) {
    for (const [name, spec] of Object.entries(rawDeps)) {
      if (typeof spec === 'string') dependencies[name] = spec
    }
  }
  return { bundles, dependencies }
}

// Back up once, then write a temporary file and rename it over the target.
export async function stripProfileBundles(packageJsonPath: string, names: readonly string[]): Promise<void> {
  const text = await readFile(packageJsonPath, 'utf8')
  const parsed = JSON.parse(stripBom(text)) as { dsh?: { profile?: { bundles?: unknown } } }
  const profile = parsed.dsh?.profile
  if (profile === undefined || !Array.isArray(profile.bundles)) return
  profile.bundles = profile.bundles.filter(entry => !(typeof entry === 'string' && names.includes(entry)))
  await copyFile(packageJsonPath, `${packageJsonPath}.bak-plugin-manager`).catch(() => {})
  await writeFile(`${packageJsonPath}.tmp`, `${JSON.stringify(parsed, null, 2)}\n`, { mode: 0o600 })
  await rename(`${packageJsonPath}.tmp`, packageJsonPath)
}

// Preserve the bundle's layer position because it controls patch inheritance.
export async function reorderProfileBundle(packageJsonPath: string, name: string, index: number): Promise<void> {
  const text = await readFile(packageJsonPath, 'utf8')
  const parsed = JSON.parse(stripBom(text)) as { dsh?: { profile?: { bundles?: unknown } } }
  const profile = parsed.dsh?.profile
  if (profile === undefined || !Array.isArray(profile.bundles)) return
  const bundles = profile.bundles.filter((entry): entry is string => typeof entry === 'string')
  const current = bundles.indexOf(name)
  if (current >= 0) bundles.splice(current, 1)
  const target = Math.max(0, Math.min(index, bundles.length))
  bundles.splice(target, 0, name)
  profile.bundles = bundles
  await copyFile(packageJsonPath, `${packageJsonPath}.bak-plugin-manager`).catch(() => {})
  await writeFile(`${packageJsonPath}.tmp`, `${JSON.stringify(parsed, null, 2)}
`, { mode: 0o600 })
  await rename(`${packageJsonPath}.tmp`, packageJsonPath)
}

export async function readPatchText(patchPath: string): Promise<string> {
  try {
    const text = await readFile(patchPath, 'utf8')
    return stripBom(text)
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException | null)?.code === 'ENOENT') return '[]\n'
    throw error
  }
}

export function profileExists(profileDir: string): boolean {
  return existsSync(join(profileDir, 'package.json'))
}