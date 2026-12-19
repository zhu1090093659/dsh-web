import type {
  HarnessAdapter,
  HarnessInvocation,
  HarnessInvocationInput,
  HarnessOutput,
  HarnessOutputInput,
  HarnessProfile,
  HarnessProtocolDescriptor,
} from './contract.ts'

export const id = 'kimi-code'

export const label = 'Kimi Code'

export const description = 'Runs the Kimi Code CLI with stream-json output and reads the final assistant message.'

export const defaultCommand = 'kimi'

export const docsUrl = 'https://www.kimi.com/code/docs/kimi-code-cli/reference/kimi-command.html'

export const versionArgs: readonly string[] = ['--version']

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined
}

function commandOf(profile: HarnessProfile): string {
  const configured = profile.command?.trim()
  return configured === undefined || configured === '' ? defaultCommand : configured
}

function modelOf(profile: HarnessProfile): string | undefined {
  const model = profile.model?.trim()
  return model === undefined || model === '' ? undefined : model
}

function hasNoToolCalls(value: unknown): boolean {
  return value === undefined || value === null || (Array.isArray(value) && value.length === 0)
}

function parseEvents(stdout: string): Record<string, unknown>[] {
  const events: Record<string, unknown>[] = []
  for (const line of stdout.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (trimmed === '') continue
    try {
      const parsed: unknown = JSON.parse(trimmed)
      if (isRecord(parsed)) events.push(parsed)
    } catch {
      // A non-JSON line is not an event; keep reading the stream.
    }
  }
  return events
}

export function invocation(profile: HarnessProfile, input: HarnessInvocationInput): HarnessInvocation {
  const argv = [commandOf(profile), '--prompt=' + input.prompt, '--output-format', 'stream-json']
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
  let sessionId: string | undefined
  let preferred: string | undefined
  let fallback: string | undefined
  for (const event of parseEvents(input.stdout)) {
    if (event.type === 'session.resume_hint') {
      const candidate = nonEmptyString(event.session_id)
      if (candidate !== undefined) sessionId = candidate
    }
    if (event.role === 'assistant' && typeof event.content === 'string') {
      fallback = event.content
      if (event.content !== '' && hasNoToolCalls(event.tool_calls)) preferred = event.content
    }
  }
  const text = preferred ?? fallback
  if (text === undefined) return { ok: false, text: '', error: 'the Kimi Code event stream ended without an assistant message' }
  return { ok: true, text, ...(sessionId === undefined ? {} : { sessionId }) }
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
