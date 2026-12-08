/**
 * Codex is documented-shape only and has not been verified against a real binary.
 * `codex exec --json` emits thread, turn and item events; resume uses `codex exec resume <id>`.
 * `--skip-git-repo-check` permits runs outside a git repository.
 */
import { shellJoin } from '../shell.ts'
import { readJsonLines, readString, type SshAgentCommand, type SshAgentOutput, type SshAgentRunInput } from './types.ts'

export const CODEX_PROGRAM = 'codex'

export function codexAgentCommand(input: SshAgentRunInput): SshAgentCommand {
  const argv = [
    CODEX_PROGRAM,
    'exec',
    '--json',
    '--sandbox',
    'danger-full-access',
    '--skip-git-repo-check',
  ]
  if (input.resumeSessionId !== undefined) argv.push('resume', input.resumeSessionId)
  return { command: shellJoin(argv), stdinFile: input.promptFile }
}

export function readCodexOutput(output: string): SshAgentOutput {
  const result: SshAgentOutput = {}
  let lastMessage: string | undefined
  for (const event of readJsonLines(output)) {
    const type = readString(event, 'type')
    if (type === 'thread.started') {
      result.sessionId = readString(event, 'thread_id')
      continue
    }
    if (type === 'item.completed') {
      const item = event.item
      if (readString(item, 'type') === 'agent_message') {
        const text = readString(item, 'text')
        if (text !== undefined) lastMessage = text
      }
      continue
    }
    if (type === 'turn.completed' && lastMessage !== undefined) {
      result.outcome = { ok: true, text: lastMessage }
      continue
    }
    if (type === 'turn.failed' || type === 'error') {
      const message = readString(event, 'message') ?? readString(event.error, 'message')
      result.outcome = { ok: false, error: message ?? 'the run reported a failure' }
    }
  }
  if (result.outcome === undefined) {
    result.outcome = lastMessage === undefined
      ? { ok: false, error: 'the Codex event stream ended without an agent message' }
      : { ok: true, text: lastMessage }
  }
  return result
}
