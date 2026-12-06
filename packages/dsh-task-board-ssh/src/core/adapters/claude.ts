/**
 * Claude Code 2.1.319 emits NDJSON for `--print --output-format stream-json --verbose`;
 * the session id appears on `system/init` and `result`, and the summary is `result.result`.
 */
import { shellJoin } from '../shell.ts'
import { readJsonLines, readString, type SshAgentCommand, type SshAgentOutput, type SshAgentRunInput } from './types.ts'

export const CLAUDE_PROGRAM = 'claude'

export function claudeAgentCommand(input: SshAgentRunInput): SshAgentCommand {
  const argv = [
    CLAUDE_PROGRAM,
    '-p',
    '--output-format',
    'stream-json',
    '--verbose',
    '--dangerously-skip-permissions',
  ]
  if (input.resumeSessionId !== undefined) argv.push('--resume', input.resumeSessionId)
  return { command: shellJoin(argv), stdinFile: input.promptFile }
}

export function readClaudeOutput(output: string): SshAgentOutput {
  const result: SshAgentOutput = {}
  for (const event of readJsonLines(output)) {
    const type = readString(event, 'type')
    if (type === 'system' && readString(event, 'subtype') === 'init' && result.sessionId === undefined) {
      result.sessionId = readString(event, 'session_id')
      continue
    }
    if (type === 'result') {
      const sessionId = readString(event, 'session_id')
      if (sessionId !== undefined) result.sessionId = sessionId
      const text = readString(event, 'result') ?? ''
      const isError = event.is_error === true
      result.outcome = isError
        ? { ok: false, error: text.length > 0 ? text : `the run ended with subtype "${readString(event, 'subtype') ?? 'error'}"` }
        : { ok: true, text }
    }
  }
  if (result.outcome === undefined) {
    result.outcome = { ok: false, error: 'the Claude Code stream ended without a result event' }
  }
  return result
}
