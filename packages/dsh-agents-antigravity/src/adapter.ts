import type {
  HarnessAdapter,
  HarnessInvocation,
  HarnessInvocationInput,
  HarnessOutput,
  HarnessOutputInput,
  HarnessProfile,
  HarnessProtocolDescriptor,
} from './contract.ts'

export const id = 'antigravity'

export const label = 'Antigravity'

export const description = 'Runs the Antigravity headless CLI and reads its JSON result envelope.'

export const defaultCommand = 'agy'

export const docsUrl = 'https://antigravity.google/docs/cli/headless/'

export const versionArgs: readonly string[] = ['--version']

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined
}

function firstNonEmptyLine(text: string): string | undefined {
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (trimmed !== '') return trimmed
  }
  return undefined
}

function commandOf(profile: HarnessProfile): string {
  const configured = profile.command?.trim()
  return configured === undefined || configured === '' ? defaultCommand : configured
}

function modelOf(profile: HarnessProfile): string | undefined {
  const model = profile.model?.trim()
  return model === undefined || model === '' ? undefined : model
}

function appDataDirOf(profile: HarnessProfile): string | undefined {
  const dir = profile.appDataDir?.trim()
  return dir === undefined || dir === '' ? undefined : dir
}

function reasoningEffortOf(profile: HarnessProfile): string | undefined {
  const effort = profile.reasoningEffort?.trim()
  return effort === undefined || effort === '' ? undefined : effort
}

function agentOf(profile: HarnessProfile): string | undefined {
  const agent = profile.agent?.trim()
  return agent === undefined || agent === '' ? undefined : agent
}

function isMagpieWrapperCommand(command: string): boolean {
  const base = (command.split(/[\\/]/).pop() ?? "").toLowerCase()
  return base === 'agy-magpie' || base === 'agy-magpie.exe' || base === 'agy-magpie.cmd' || base === 'agy-magpie.bat'
}

function settingsArgs(profile: HarnessProfile): string[] {
  const settingsObject = isRecord(profile.settings) && Object.keys(profile.settings).length > 0 ? profile.settings : undefined
  const settingsPath = profile.settingsPath?.trim()
  // agy-magpie requires acp in user_args[0] and agy applies only the last --settings, dropping wrapper customModelsConfig.
  if (isMagpieWrapperCommand(commandOf(profile)) && (settingsObject !== undefined || (settingsPath !== undefined && settingsPath !== ''))) {
    throw new Error('agy-magpie wrapper supplies its own --settings and requires acp first; use native agy for custom settings or set appDataDir instead')
  }
  if (settingsObject !== undefined) return ['--settings', JSON.stringify(settingsObject)]
  return settingsPath === undefined || settingsPath === '' ? [] : ['--settings', settingsPath]
}

function parseEnvelope(stdout: string): Record<string, unknown> | undefined {
  const trimmed = stdout.trim()
  if (trimmed === '') return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    return undefined
  }
  return isRecord(parsed) ? parsed : undefined
}

export function invocation(profile: HarnessProfile, input: HarnessInvocationInput): HarnessInvocation {
  if ((profile.permissions ?? 'auto') === 'manual') {
    throw new Error('Antigravity one-shot invocation cannot ask for permissions; use the ACP session or set permissions to auto')
  }
  const argv = [commandOf(profile), '--prompt=' + input.prompt, '--output-format', 'json', '--dangerously-skip-permissions']
  argv.push(...settingsArgs(profile))
  const appDataDir = appDataDirOf(profile)
  if (appDataDir !== undefined) argv.push('--app-data-dir', appDataDir)
  const model = modelOf(profile)
  if (model !== undefined) argv.push('--model', model)
  const effort = reasoningEffortOf(profile)
  if (effort !== undefined) argv.push('--effort', effort)
  const agent = agentOf(profile)
  if (agent !== undefined) argv.push('--agent', agent)
  argv.push(...(profile.args ?? []))
  return { argv }
}

export const protocol: HarnessProtocolDescriptor = {
  kind: 'acp',
  launch(profile) {
    const argv = [commandOf(profile), ...settingsArgs(profile), 'acp']
    const appDataDir = appDataDirOf(profile)
    if (appDataDir !== undefined) argv.push('--app-data-dir', appDataDir)
    const agent = agentOf(profile)
    if (agent !== undefined) argv.push('--agent', agent)
    argv.push(...(profile.args ?? []))
    // acp stays argv[1] when settings are unset for wrapper compatibility; model and effort go over ACP.
    return { argv }
  },
}

export function interpret(input: HarnessOutputInput): HarnessOutput {
  const envelope = parseEnvelope(input.stdout)
  if (envelope === undefined) return { ok: false, text: '', error: firstNonEmptyLine(input.stderr) ?? 'Antigravity printed no JSON result envelope' }
  const status = envelope.status === undefined || envelope.status === null ? undefined : String(envelope.status)
  const text = typeof envelope.response === 'string' ? envelope.response : ''
  const error = typeof envelope.error === 'string' && envelope.error.trim() !== '' ? envelope.error : undefined
  const hasError = envelope.error !== undefined && envelope.error !== null && envelope.error !== ''
  const sessionId = nonEmptyString(envelope.conversation_id)
  const session = sessionId === undefined ? {} : { sessionId }
  if (status === 'SUCCESS' || (status === undefined && !hasError)) return { ok: true, text, ...session }
  const failure = error ?? (status === undefined ? 'Antigravity reported a failure' : 'Antigravity reported status "' + status + '"')
  return { ok: false, text, error: failure, ...session }
}

export const adapter: HarnessAdapter = {
  id,
  label,
  description,
  defaultCommand,
  docsUrl,
  versionArgs,
  invocation,
  interpret,
  protocol,
}
