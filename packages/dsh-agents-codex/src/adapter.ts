import type {
  HarnessAdapter,
  HarnessInvocation,
  HarnessInvocationInput,
  HarnessOutput,
  HarnessOutputInput,
  HarnessProfile,
  HarnessProtocolDescriptor,
} from './contract.ts'

export const id = 'codex'

export const label = 'Codex'

export const description = 'Runs the OpenAI Codex CLI in exec mode and reads its JSONL event stream.'

export const defaultCommand = 'codex'

export const docsUrl = 'https://developers.openai.com/codex/cli/reference'

export const versionArgs: readonly string[] = ['--version']

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined
}

function messageText(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value : undefined
}

function commandOf(profile: HarnessProfile): string {
  const configured = profile.command?.trim()
  return configured === undefined || configured === '' ? defaultCommand : configured
}

function modelOf(profile: HarnessProfile): string | undefined {
  const model = profile.model?.trim()
  return model === undefined || model === '' ? undefined : model
}

function cliProfileOf(profile: HarnessProfile): string | undefined {
  const cliProfile = profile.cliProfile?.trim()
  return cliProfile === undefined || cliProfile === '' ? undefined : cliProfile
}

function reasoningEffortOf(profile: HarnessProfile): string | undefined {
  const effort = profile.reasoningEffort?.trim()
  return effort === undefined || effort === '' ? undefined : effort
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

function eventFailure(event: Record<string, unknown>, type: string): string {
  const direct = messageText(event.message)
  if (direct !== undefined) return direct
  const error = event.error
  if (isRecord(error)) {
    const nested = messageText(error.message)
    if (nested !== undefined) return nested
  }
  return type === 'turn.failed' ? 'the Codex turn failed' : 'Codex reported an error'
}

export function invocation(profile: HarnessProfile, input: HarnessInvocationInput): HarnessInvocation {
  if ((profile.permissions ?? 'auto') === 'manual') {
    throw new Error('Codex one-shot invocation cannot ask for permissions; use the app-server session or set permissions to auto')
  }
  const argv = [commandOf(profile), 'exec', '--json', '--sandbox', 'danger-full-access', '--skip-git-repo-check']
  const cliProfile = cliProfileOf(profile)
  if (cliProfile !== undefined) argv.push('--profile', cliProfile)
  const model = modelOf(profile)
  if (model !== undefined) argv.push('--model', model)
  const effort = reasoningEffortOf(profile)
  if (effort !== undefined) argv.push('--config', 'model_reasoning_effort=' + JSON.stringify(effort))
  argv.push(...(profile.args ?? []))
  argv.push('-')
  return { argv, stdin: input.prompt }
}

export const protocol: HarnessProtocolDescriptor = {
  kind: 'codex-app-server',
  launch(profile) {
    return { argv: [commandOf(profile), 'app-server', ...(profile.args ?? [])] }
  },
}

export function interpret(input: HarnessOutputInput): HarnessOutput {
  let sessionId: string | undefined
  let lastMessage: string | undefined
  let turnFailure: string | undefined
  let lastError: string | undefined
  for (const event of parseEvents(input.stdout)) {
    const type = typeof event.type === 'string' ? event.type : ''
    if (type === 'thread.started') {
      const threadId = nonEmptyString(event.thread_id)
      if (threadId !== undefined) sessionId = threadId
      continue
    }
    if (type === 'item.completed') {
      const item = isRecord(event.item) ? event.item : undefined
      if (item !== undefined && item.type === 'agent_message' && typeof item.text === 'string') {
        lastMessage = item.text
        lastError = undefined
      }
      continue
    }
    if (type === 'turn.failed') {
      turnFailure = eventFailure(event, type)
      continue
    }
    if (type === 'error') lastError = eventFailure(event, type)
  }
  if (turnFailure !== undefined) return { ok: false, text: lastMessage ?? '', error: turnFailure }
  if (lastMessage === undefined) {
    return { ok: false, text: '', error: lastError ?? 'the Codex event stream ended without an agent message' }
  }
  return { ok: true, text: lastMessage, ...(sessionId === undefined ? {} : { sessionId }) }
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
