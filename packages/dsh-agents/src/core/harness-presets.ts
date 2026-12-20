import type { HarnessOptionItem, HarnessOptionSet, HarnessProfileDraft } from '../protocol.ts'

export const STANDARD_EFFORT_LEVELS: readonly string[] = ['low', 'medium', 'high', 'xhigh', 'max']

/** Returns declared levels for the chosen model, or the probe-wide levels when the model does not declare its own. */
export function harnessEffortsFor(options: HarnessOptionSet | undefined, model: string): readonly string[] {
  const trimmed = model.trim()
  if (trimmed !== '' && options !== undefined) {
    const item = [...options.models, ...(options.magpieModels ?? [])].find(entry => entry.value === trimmed)
    if (item?.efforts !== undefined) return item.efforts
  }
  if (options !== undefined && options.efforts.length > 0) return options.efforts
  return STANDARD_EFFORT_LEVELS
}

export function harnessEffortDisabled(options: HarnessOptionSet | undefined, model: string): boolean {
  const trimmed = model.trim()
  if (trimmed === '' || options === undefined) return false
  const item = [...options.models, ...(options.magpieModels ?? [])].find(entry => entry.value === trimmed)
  return Array.isArray(item?.efforts) && item.efforts.length === 0
}

export function defaultMagpieModel(models: readonly HarnessOptionItem[] | undefined): string | undefined {
  if (models === undefined) return undefined
  const preferred = models.find(item => item.efforts !== undefined && item.efforts.length > 0 && !/image/i.test(item.value))
    ?? models.find(item => !/image/i.test(item.value))
  return preferred?.value
}

export function buildMagpieClaudeSettings(baseUrl?: string): Record<string, unknown> {
  const origin = (baseUrl !== undefined && baseUrl.trim() !== '' ? baseUrl.trim() : 'http://127.0.0.1:3425').replace(/\/+$/, '')
  return {
    env: {
      ANTHROPIC_BASE_URL: origin,
      ANTHROPIC_AUTH_TOKEN: 'magpie',
    },
  }
}

export function wrapperCommand(commands: readonly string[] | undefined, needle = 'magpie'): string | undefined {
  if (commands === undefined) return undefined
  const target = needle.toLowerCase()
  return commands.find(command => command.toLowerCase().includes(target))
}

export function harnessDraftFromProfile(profile: {
  name: string
  adapter: string
  enabled?: boolean
  command?: string
  model?: string
  reasoningEffort?: string
  cliProfile?: string
  settingsPath?: string
  settings?: Record<string, unknown>
  appDataDir?: string
  agent?: string
  sessionMode?: string
  authMethod?: string
  args?: readonly string[]
  env?: Record<string, string>
  cwd?: string
  transport?: 'local' | 'ssh'
  sshHost?: string
  permissions?: 'auto' | 'manual'
}): HarnessProfileDraft {
  return {
    name: profile.name,
    adapter: profile.adapter,
    enabled: profile.enabled ?? true,
    ...(profile.command === undefined ? {} : { command: profile.command }),
    ...(profile.model === undefined ? {} : { model: profile.model }),
    ...(profile.reasoningEffort === undefined ? {} : { reasoningEffort: profile.reasoningEffort }),
    ...(profile.cliProfile === undefined ? {} : { cliProfile: profile.cliProfile }),
    ...(profile.settingsPath === undefined ? {} : { settingsPath: profile.settingsPath }),
    ...(profile.settings === undefined ? {} : { settings: profile.settings }),
    ...(profile.appDataDir === undefined ? {} : { appDataDir: profile.appDataDir }),
    ...(profile.agent === undefined ? {} : { agent: profile.agent }),
    ...(profile.sessionMode === undefined ? {} : { sessionMode: profile.sessionMode }),
    ...(profile.authMethod === undefined ? {} : { authMethod: profile.authMethod }),
    ...(profile.args === undefined ? {} : { args: [...profile.args] }),
    ...(profile.env === undefined ? {} : { env: { ...profile.env } }),
    ...(profile.cwd === undefined ? {} : { cwd: profile.cwd }),
    transport: profile.transport ?? 'local',
    ...(profile.sshHost === undefined ? {} : { sshHost: profile.sshHost }),
    ...(profile.permissions === undefined ? {} : { permissions: profile.permissions }),
  }
}
