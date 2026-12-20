import type {
  HarnessAdapter,
  HarnessInvocation,
  HarnessInvocationInput,
  HarnessOutput,
  HarnessOutputInput,
  HarnessProfile,
  HarnessProtocolDescriptor,
} from './contract.ts'

export const id = 'claude-code'

export const label = 'Claude Code'

export const description = 'Runs Claude Code in headless print mode and reads its JSON result envelope.'

export const defaultCommand = 'claude'

export const docsUrl = 'https://code.claude.com/docs/en/headless'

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

function reasoningEffortOf(profile: HarnessProfile): string | undefined {
  const effort = profile.reasoningEffort?.trim()
  return effort === undefined || effort === '' ? undefined : effort
}

function agentOf(profile: HarnessProfile): string | undefined {
  const agent = profile.agent?.trim()
  return agent === undefined || agent === '' ? undefined : agent
}

function settingsArgs(profile: HarnessProfile): string[] {
  if (isRecord(profile.settings)) return ['--settings', JSON.stringify(profile.settings)]
  const settingsPath = profile.settingsPath?.trim()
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
  if (!isRecord(parsed) || parsed.type !== 'result') return undefined
  return parsed
}

function noEnvelope(stderr: string): HarnessOutput {
  return { ok: false, text: '', error: firstNonEmptyLine(stderr) ?? 'Claude Code printed no JSON result envelope' }
}

function subtypeError(subtype: unknown): string {
  const name = nonEmptyString(subtype)
  return name === undefined ? 'Claude Code reported an error' : 'Claude Code reported subtype "' + name + '"'
}

export function invocation(profile: HarnessProfile, input: HarnessInvocationInput): HarnessInvocation {
  if ((profile.permissions ?? 'auto') === 'manual') {
    throw new Error('Claude Code one-shot invocation cannot ask for permissions; use the persistent stream-json session or set permissions to auto')
  }
  const argv = [commandOf(profile), '-p', '--output-format', 'json', '--dangerously-skip-permissions']
  const model = modelOf(profile)
  if (model !== undefined) argv.push('--model', model)
  const effort = reasoningEffortOf(profile)
  if (effort !== undefined) argv.push('--effort', effort)
  const agent = agentOf(profile)
  if (agent !== undefined) argv.push('--agent', agent)
  argv.push(...settingsArgs(profile))
  argv.push(...(profile.args ?? []))
  return { argv, stdin: input.prompt }
}

export const protocol: HarnessProtocolDescriptor = {
  kind: 'claude-stream-json',
  launch(profile) {
    const argv = [commandOf(profile), '-p', '--output-format', 'stream-json', '--verbose', '--input-format', 'stream-json', '--include-partial-messages']
    if ((profile.permissions ?? 'auto') === 'manual') argv.push('--permission-prompt-tool=stdio', '--permission-mode', 'default')
    else argv.push('--dangerously-skip-permissions')
    const model = modelOf(profile)
    if (model !== undefined) argv.push('--model', model)
    const effort = reasoningEffortOf(profile)
    if (effort !== undefined) argv.push('--effort', effort)
    const agent = agentOf(profile)
    if (agent !== undefined) argv.push('--agent', agent)
    argv.push(...settingsArgs(profile))
    argv.push(...(profile.args ?? []))
    return { argv }
  },
}

export function interpret(input: HarnessOutputInput): HarnessOutput {
  const envelope = parseEnvelope(input.stdout)
  if (envelope === undefined) return noEnvelope(input.stderr)
  const text = typeof envelope.result === 'string' ? envelope.result : ''
  const sessionId = nonEmptyString(envelope.session_id)
  const session = sessionId === undefined ? {} : { sessionId }
  if (envelope.is_error === true) {
    const error = text === '' ? subtypeError(envelope.subtype) : text
    return { ok: false, text, error, ...session }
  }
  return { ok: true, text, ...session }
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
