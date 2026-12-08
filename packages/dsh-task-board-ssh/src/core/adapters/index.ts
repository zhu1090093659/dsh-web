import { claudeAgentCommand, readClaudeOutput } from './claude.ts'
import { codexAgentCommand, readCodexOutput } from './codex.ts'
import { customAgentCommand } from './custom.ts'
import { dshAgentCommand, readDshOutput } from './dsh.ts'
import type { SshAgentCommand, SshAgentOutput, SshAgentRunInput, SshCustomTemplates } from './types.ts'

export * from './types.ts'
export { DSH_FULL_ACCESS_PRESET, DSH_PROGRAM, dshAgentCommand, readDshOutput } from './dsh.ts'
export { CLAUDE_PROGRAM, claudeAgentCommand, readClaudeOutput } from './claude.ts'
export { CODEX_PROGRAM, codexAgentCommand, readCodexOutput } from './codex.ts'
export {
  CUSTOM_PLACEHOLDERS,
  customAgentCommand,
  customResumeSupported,
  validateCustomTemplate,
} from './custom.ts'

/**
 * Built-in adapters read prompts from stdin; custom templates choose their own prompt source.
 */
export function buildAgentCommandLine(input: SshAgentRunInput, templates?: SshCustomTemplates): SshAgentCommand {
  switch (input.agent) {
    case 'dsh':
      return dshAgentCommand(input)
    case 'claude':
      return claudeAgentCommand(input)
    case 'codex':
      return codexAgentCommand(input)
    case 'custom':
      if (templates === undefined) throw new RangeError('a custom agent needs a command template')
      return customAgentCommand(input, templates)
    default: {
      const unexpected: never = input.agent
      throw new RangeError(`unknown agent kind: ${String(unexpected)}`)
    }
  }
}

export function readAgentOutput(input: SshAgentRunInput, output: string): SshAgentOutput {
  switch (input.agent) {
    case 'dsh':
      return readDshOutput(output)
    case 'claude':
      return readClaudeOutput(output)
    case 'codex':
      return readCodexOutput(output)
    default:
      return {}
  }
}
