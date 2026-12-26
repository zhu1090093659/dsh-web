import type { AgentsErrorCode } from '../protocol.ts'

export class AgentsError extends Error {
  readonly code: AgentsErrorCode

  constructor(code: AgentsErrorCode, message: string) {
    super(message)
    this.name = 'AgentsError'
    this.code = code
  }
}

export function isAgentsError(value: unknown): value is AgentsError {
  return value instanceof AgentsError
}

/** User-correctable definition conflicts are 409, unavailable environments are 503, and missing definitions are 404. */
const STATUS_BY_CODE: Record<AgentsErrorCode, number> = {
  'invalid-request': 400,
  'body-too-large': 413,
  'json-required': 415,
  'method-not-allowed': 405,
  forbidden: 403,
  'team-not-found': 404,
  'member-not-found': 404,
  'preset-registry-unavailable': 503,
  'preset-unknown': 409,
  'preset-unavailable': 409,
  'workspace-unavailable': 503,
  'workspace-unknown': 409,
  'model-pin-invalid': 409,
  'session-create-failed': 502,
  'session-rename-failed': 502,
  'session-pin-failed': 502,
  'session-prompt-failed': 502,
  'permission-dispatcher-unavailable': 503,
  'ledger-corrupt': 503,
  'ledger-owned': 503,
  'ledger-write-failed': 500,
  'describe-unavailable': 503,
  'describe-failed': 502,
  'harness-not-found': 404,
  'harness-disabled': 409,
  'harness-adapter-unavailable': 503,
  'harness-probe-failed': 502,
  'harness-start-failed': 502,
  'harness-ssh-unavailable': 503,
  'harness-ssh-host-unknown': 409,
  'harness-session-not-found': 404,
  'harness-session-busy': 409,
  'harness-session-closed': 409,
  'harness-session-limit': 503,
  'harness-permission-unknown': 409,
  'ask-stale': 409,
  'ask-version-mismatch': 409,
  'ask-already-answered': 409,
  'ask-not-pending': 409,
  'ask-invalid-answer': 400,
  'ask-unavailable': 503,
  'formation-unavailable': 503,
  'formation-not-found': 404,
  'formation-paused': 409,
  'formation-gate': 409,
  'objective-outside-workspace': 400,
  'internal-error': 500,
}

export function statusForCode(code: AgentsErrorCode): number {
  return STATUS_BY_CODE[code]
}
