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
  const model = modelOf(profile)
  if (model !== undefined) argv.push('--model', model)
  argv.push(...(profile.args ?? []))
  return { argv }
}

export const protocol: HarnessProtocolDescriptor = {
  kind: 'acp',
  launch(profile) {
    return { argv: [commandOf(profile), 'acp', ...(profile.args ?? [])] }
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
