import { homedir } from 'node:os'
import { join } from 'node:path'

export const AGENTS_HOME_DIRECTORY = 'dsh-agents'

export function resolveDshHome(env: NodeJS.ProcessEnv = process.env, home: string = homedir()): string {
  const raw = env.DSH_HOME
  if (raw !== undefined && raw.trim() !== '') {
    const expanded = raw.trim().startsWith('~') ? join(home, raw.trim().slice(2)) : raw.trim()
    return expanded.startsWith('/') || /^[A-Za-z]:[\\/]/.test(expanded) ? expanded : join(process.cwd(), expanded)
  }
  return join(home, '.dsh')
}

export function agentsHomeDirectory(env: NodeJS.ProcessEnv = process.env, home: string = homedir()): string {
  return join(resolveDshHome(env, home), AGENTS_HOME_DIRECTORY)
}
