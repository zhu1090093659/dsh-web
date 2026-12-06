import type { SshAgentKind } from '../target.ts'

export interface SshAgentRunInput {
  agent: SshAgentKind
  promptFile: string
  cwd: string
  resumeSessionId?: string
}

export interface SshAgentCommand {
  command: string
  stdinFile?: string
}

/**
 * `ok: false` carries the agent failure text verbatim for the card.
 */
export type SshAgentOutcome = { ok: true; text: string } | { ok: false; error: string }

export interface SshAgentOutput {
  sessionId?: string
  outcome?: SshAgentOutcome
}

export interface SshCustomTemplates {
  /**
   * Start template; `{prompt_file}` is required.
   */
  command: string
  /**
   * Resume template; omission degrades a follow-up to a fresh run.
   */
  resumeCommand?: string
}

export type JsonLine = Record<string, unknown>

/**
 * Parse NDJSON objects, skipping progress text and a truncated final line.
 */
export function readJsonLines(output: string): JsonLine[] {
  const events: JsonLine[] = []
  for (const line of output.split('\n')) {
    const text = line.trim()
    if (text.length === 0 || !text.startsWith('{')) continue
    try {
      const parsed: unknown = JSON.parse(text)
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) events.push(parsed as JsonLine)
    } catch {
    }
  }
  return events
}

export function readString(value: unknown, key: string): string | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const field = (value as Record<string, unknown>)[key]
  return typeof field === 'string' ? field : undefined
}
