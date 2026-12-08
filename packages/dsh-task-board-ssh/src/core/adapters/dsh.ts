/**
 * `dsh headless --json` emits NDJSON run events; `--session-id` resumes a persisted
 * session, and `--permission-mode` selects a preset.
 */
import { shellJoin } from '../shell.ts'
import { readJsonLines, readString, type SshAgentCommand, type SshAgentOutput, type SshAgentRunInput } from './types.ts'

/**
 * Unattended runs use the unrestricted preset with approvals disabled.
 */
export const DSH_FULL_ACCESS_PRESET = 'danger-full-access'

export const DSH_PROGRAM = 'dsh'

export function dshAgentCommand(input: SshAgentRunInput): SshAgentCommand {
  const argv = [
    DSH_PROGRAM,
    'headless',
    '--json',
    '--permission-mode',
    DSH_FULL_ACCESS_PRESET,
  ]
  if (input.resumeSessionId !== undefined) argv.push('--session-id', input.resumeSessionId)
  // A trailing `-` reads stdin, avoiding the argument-size ceiling for large prompts.
  argv.push('-')
  return { command: shellJoin(argv), stdinFile: input.promptFile }
}

export function readDshOutput(output: string): SshAgentOutput {
  const result: SshAgentOutput = {}
  for (const event of readJsonLines(output)) {
    const type = readString(event, 'type')
    if (type === 'session' && result.sessionId === undefined) {
      result.sessionId = readString(event, 'sessionId')
      continue
    }
    if (type === 'final') {
      const sessionId = readString(event, 'sessionId')
      if (sessionId !== undefined) result.sessionId = sessionId
      const reason = event.reason
      const kind = readString(reason, 'kind')
      if (kind === 'completed') {
        result.outcome = { ok: true, text: readString(event, 'text') ?? '' }
      } else {
        const message = readString(reason, 'error') ?? readString(reason, 'message')
        const error = typeof reason === 'object' && reason !== null
          ? readString((reason as Record<string, unknown>).error, 'message')
          : undefined
        result.outcome = { ok: false, error: error ?? message ?? 'the run ended without a completed turn' }
      }
      continue
    }
    if (type === 'error' && result.outcome === undefined) {
      result.outcome = { ok: false, error: readString(event, 'message') ?? 'the run reported a failure' }
    }
  }
  if (result.outcome === undefined) {
    result.outcome = { ok: false, error: 'the dsh event stream ended without a final event' }
  }
  return result
}
