import { accessSync, constants, existsSync, readFileSync, statSync } from 'node:fs'
import { dirname, extname, join, resolve } from 'node:path'

export interface HarnessCommand {
  command: string
  args: string[]
}

function environmentValue(env: NodeJS.ProcessEnv, wanted: string): string | undefined {
  const key = Object.keys(env).find(candidate => candidate.toLowerCase() === wanted.toLowerCase())
  return key === undefined ? undefined : env[key]
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile()
  } catch {
    return false
  }
}

function isExecutableFile(path: string, platform: NodeJS.Platform): boolean {
  if (!isFile(path)) return false
  if (platform === 'win32') return true
  try {
    accessSync(path, constants.X_OK)
    return true
  } catch {
    return false
  }
}

function windowsCommandPath(command: string, env: NodeJS.ProcessEnv, searchDirectories?: readonly string[]): string | undefined {
  const extensions = (environmentValue(env, 'PATHEXT') ?? '.COM;.EXE;.BAT;.CMD').split(';').map(ext => ext.trim()).filter(ext => ext !== '')
  const explicitExtension = extname(command)
  const directories = /[\\/]/.test(command)
    ? ['']
    : searchDirectories ?? (environmentValue(env, 'PATH') ?? '').split(';').map(dir => dir.trim().replace(/^"|"$/g, '')).filter(dir => dir !== '')
  for (const directory of directories) {
    const base = directory === '' ? command : join(directory, command)
    const candidates = explicitExtension === '' ? extensions.map(ext => base + ext) : [base]
    for (const candidate of candidates) {
      if (isFile(candidate)) return candidate
    }
  }
  return undefined
}

function userCommandDirectories(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string[] {
  const profile = environmentValue(env, platform === 'win32' ? 'USERPROFILE' : 'HOME') ?? environmentValue(env, 'HOME')
  const directories = new Set<string>()
  if (profile !== undefined && profile !== '') {
    for (const relative of platform === 'win32'
      ? [['.local', 'bin'], ['.gemini', 'bin'], ['.kimi', 'bin'], ['.kimi-code', 'bin'], ['.claude', 'local'], ['.claude', 'bin'], ['.bun', 'bin'], ['.cargo', 'bin'], ['scoop', 'shims']]
      : [['.local', 'bin'], ['.gemini', 'bin'], ['.kimi', 'bin'], ['.kimi-code', 'bin'], ['.claude', 'local'], ['.claude', 'bin'], ['.bun', 'bin'], ['.cargo', 'bin'], ['.npm-global', 'bin']]) {
      directories.add(join(profile, ...relative))
    }
  }
  if (platform === 'win32') {
    const roaming = environmentValue(env, 'APPDATA') ?? (profile === undefined || profile === '' ? undefined : join(profile, 'AppData', 'Roaming'))
    const local = environmentValue(env, 'LOCALAPPDATA') ?? (profile === undefined || profile === '' ? undefined : join(profile, 'AppData', 'Local'))
    if (roaming !== undefined && roaming !== '') directories.add(join(roaming, 'npm'))
    if (local !== undefined && local !== '') {
      directories.add(join(local, 'pnpm', 'bin'))
      directories.add(join(local, 'Microsoft', 'WinGet', 'Links'))
    }
  }
  return [...directories]
}

/** Locate a command on PATH or in user-level tool directories that installers do not add to PATH. */
export function findHarnessCommand(command: string, env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string | undefined {
  const trimmed = command.trim()
  if (trimmed === '') return undefined
  const userDirectories = userCommandDirectories(env, platform)
  if (platform === 'win32') return windowsCommandPath(trimmed, env) ?? windowsCommandPath(trimmed, env, userDirectories)
  if (trimmed.includes('/')) return isExecutableFile(trimmed, platform) ? trimmed : undefined
  const directories = [...(environmentValue(env, 'PATH') ?? '').split(':').filter(dir => dir !== ''), ...userDirectories]
  for (const directory of directories) {
    const candidate = join(directory, trimmed)
    if (isExecutableFile(candidate, platform)) return candidate
  }
  return undefined
}

function npmShimTarget(shim: string): string | undefined {
  let source: string
  try {
    source = readFileSync(shim, 'utf8')
  } catch {
    return undefined
  }
  for (const match of source.matchAll(/"(?:%dp0%|%~dp0)\\?([^"]+)"/gi)) {
    const relative = match[1]
    if (relative === undefined) continue
    const target = resolve(dirname(shim), relative.replace(/\\/g, '/'))
    if (['.js', '.cjs', '.mjs'].includes(extname(target).toLowerCase()) && existsSync(target)) return target
  }
  return undefined
}

/** Resolve npm's Windows .cmd shims to their Node entrypoint so local harnesses can launch without a command shell. */
export function resolveHarnessCommand(argv: readonly string[], env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): HarnessCommand {
  const command = argv[0] ?? ''
  const args = [...argv.slice(1)]
  if (platform !== 'win32') return { command, args }
  const resolved = windowsCommandPath(command, env)
  if (resolved === undefined || !['.cmd', '.bat'].includes(extname(resolved).toLowerCase())) return { command, args }
  const target = npmShimTarget(resolved)
  return target === undefined ? { command, args } : { command: process.execPath, args: [target, ...args] }
}

