/** Resolves DSH_HOME and DSH_AGENTS_HOME from non-blank environment overrides, then platform home fallbacks matching @deepseek-ai/dsh-home-paths. */

import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { isAbsolute as posixIsAbsolute, join as posixJoin } from 'node:path/posix'

export function expandHome(path: string, home: string = homedir()): string {
  const isPosix = home.startsWith('/')
  const j = isPosix ? posixJoin : join
  if (path === '~') return home
  if (path.startsWith('~/') || path.startsWith('~\\')) return j(home, path.slice(2))
  return path
}

function resolveUserRoot(
  envValue: string | undefined,
  defaultDirName: string,
  home: string,
): string {
  const isPosix = home.startsWith('/')
  const j = isPosix ? posixJoin : join
  const isAbs = isPosix ? posixIsAbsolute : isAbsolute
  if (envValue !== undefined && envValue.trim() !== '') {
    const expanded = expandHome(envValue.trim(), home)
    return isAbs(expanded) ? expanded : j(process.cwd(), expanded)
  }
  return j(home, defaultDirName)
}

export function resolveDshHome(env: NodeJS.ProcessEnv = process.env, home: string = homedir()): string {
  return resolveUserRoot(env.DSH_HOME, '.dsh', home)
}

export function dshHome(): string {
  return resolveDshHome()
}

/** Resolves $DSH_AGENTS_HOME, defaulting to <home>/.agents. */
export function resolveAgentsHome(env: NodeJS.ProcessEnv = process.env, home: string = homedir()): string {
  return resolveUserRoot(env.DSH_AGENTS_HOME, '.agents', home)
}

export function agentsHome(): string {
  return resolveAgentsHome()
}