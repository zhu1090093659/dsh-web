/**
 * Custom templates replace `{prompt_file}`, `{cwd}` and `{session}` with shell-quoted
 * words; unknown output is never parsed for a session id or summary.
 */
import { shellQuote } from '../shell.ts'
import type { SshAgentCommand, SshAgentRunInput, SshCustomTemplates } from './types.ts'

export const CUSTOM_PLACEHOLDERS = ['prompt_file', 'cwd', 'session'] as const

export type CustomPlaceholder = (typeof CUSTOM_PLACEHOLDERS)[number]

const PLACEHOLDER_RE = /\{([a-z_]+)\}/g

export function validateCustomTemplate(template: string): string | undefined {
  if (template.trim().length === 0) return 'the template must not be empty'
  if (template.length > 2_048) return 'the template must be at most 2048 characters'
  if (template.includes('\u0000')) return 'the template must not contain a NUL byte'
  for (const match of template.matchAll(PLACEHOLDER_RE)) {
    const name = match[1]
    if (!(CUSTOM_PLACEHOLDERS as readonly string[]).includes(name)) {
      return `unknown placeholder {${name}} (accepted: ${CUSTOM_PLACEHOLDERS.map(p => `{${p}}`).join(', ')})`
    }
  }
  if (!template.includes('{prompt_file}')) return 'the start template must reference {prompt_file}'
  return undefined
}

function substitute(template: string, values: Record<CustomPlaceholder, string>): string {
  return template.replace(PLACEHOLDER_RE, (_match, name: string) => shellQuote(values[name as CustomPlaceholder] ?? ''))
}

/**
 * A resume without a resume template starts fresh with the earlier summary.
 */
export function customAgentCommand(input: SshAgentRunInput, templates: SshCustomTemplates): SshAgentCommand {
  const startProblem = validateCustomTemplate(templates.command)
  if (startProblem !== undefined) throw new RangeError(`custom agent start template: ${startProblem}`)
  const resumeTemplate = input.resumeSessionId !== undefined ? templates.resumeCommand : undefined
  if (resumeTemplate !== undefined) {
    const resumeProblem = validateCustomTemplate(resumeTemplate)
    if (resumeProblem !== undefined) throw new RangeError(`custom agent resume template: ${resumeProblem}`)
  }
  const template = input.resumeSessionId !== undefined && resumeTemplate !== undefined ? resumeTemplate : templates.command
  return {
    command: substitute(template, {
      prompt_file: input.promptFile,
      cwd: input.cwd,
      session: input.resumeSessionId ?? '',
    }),
  }
}

export function customResumeSupported(templates: SshCustomTemplates): boolean {
  return templates.resumeCommand !== undefined && templates.resumeCommand.trim().length > 0
}
