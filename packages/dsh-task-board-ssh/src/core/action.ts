/**
 * Action envelopes cross the board's same-origin channel as untrusted input, so
 * parsing returns path-specific failures instead of throwing into the dispatcher.
 */
import { TASK_BOARD_MESSAGE_MAX_LENGTH } from './contract.ts'
import { parseSshTarget, type SshTarget, type SshValidationIssue, type SshValidationResult } from './target.ts'

export const SSH_EXTENSION_ID = 'ssh'

export const SSH_ACTION_NAMES = ['run', 'cancel', 'follow-up', 'rework', 'set-target', 'refresh'] as const

export type SshActionName = (typeof SSH_ACTION_NAMES)[number]

export interface SshRunActionRequest {
  action: 'run'
  taskId: string
}

export interface SshCancelActionRequest {
  action: 'cancel'
  taskId: string
}

export interface SshFollowUpActionRequest {
  action: 'follow-up'
  taskId: string
  text: string
}

export interface SshReworkActionRequest {
  action: 'rework'
  taskId: string
  instructions: string
}

export interface SshSetTargetActionRequest {
  action: 'set-target'
  taskId: string
  target: SshTarget
}

export interface SshRefreshActionRequest {
  action: 'refresh'
  taskId?: string
  runId?: string
  /**
   * Replay offset in bytes; omission starts at zero.
   */
  offset?: number
}

export type SshActionRequest =
  | SshRunActionRequest
  | SshCancelActionRequest
  | SshFollowUpActionRequest
  | SshReworkActionRequest
  | SshSetTargetActionRequest
  | SshRefreshActionRequest

export interface SshActionReplyOk {
  ok: true
  taskId?: string
  runId?: string
  message?: string
}

export interface SshActionReplyFailure {
  ok: false
  error: string
  issues?: readonly SshValidationIssue[]
}

/**
 * Action replies are values, never throws, so the browser always receives a result.
 */
export type SshActionReply = SshActionReplyOk | SshActionReplyFailure

/**
 * Maximum task or run id length in characters.
 */
const ID_MAX_LENGTH = 128

class ActionIssues {
  readonly errors: SshValidationIssue[] = []
  add(path: string, message: string): void {
    this.errors.push({ path, message })
  }
}

/**
 * Accept only plain objects without an exotic prototype.
 */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function pathOf(parent: string, key: string | number): string {
  return parent === '' ? String(key) : `${parent}.${String(key)}`
}

function readId(value: unknown, path: string, issues: ActionIssues, required: boolean): string | undefined {
  if (value === undefined) {
    if (required) issues.add(path, 'is required')
    return undefined
  }
  if (typeof value !== 'string') {
    issues.add(path, 'must be a string')
    return undefined
  }
  const text = value.trim()
  if (text.length === 0) {
    issues.add(path, 'must not be empty')
    return undefined
  }
  if (text.length > ID_MAX_LENGTH) {
    issues.add(path, `must be at most ${ID_MAX_LENGTH} characters`)
    return undefined
  }
  if (/\s/.test(text)) {
    issues.add(path, 'must not contain whitespace')
    return undefined
  }
  return text
}

function readMessage(value: unknown, path: string, issues: ActionIssues): string | undefined {
  if (typeof value !== 'string') {
    issues.add(path, 'must be a string')
    return undefined
  }
  if (value.trim().length === 0) {
    issues.add(path, 'must not be empty')
    return undefined
  }
  if (value.length > TASK_BOARD_MESSAGE_MAX_LENGTH) {
    issues.add(path, `must be at most ${TASK_BOARD_MESSAGE_MAX_LENGTH} characters`)
    return undefined
  }
  return value
}

/**
 * Unknown payload keys are refused so misspelled fields cannot be ignored.
 */
function rejectUnknownPayloadKeys(payload: Record<string, unknown>, allowed: readonly string[], issues: ActionIssues): void {
  for (const key of Object.keys(payload)) {
    if (!allowed.includes(key)) issues.add(pathOf('payload', key), `unknown field (accepted: ${allowed.join(', ')})`)
  }
}

export function parseSshActionRequest(value: unknown): SshValidationResult<SshActionRequest> {
  const issues = new ActionIssues()
  if (!isPlainObject(value)) return { ok: false, errors: [{ path: '', message: 'must be an object' }] }
  for (const key of Object.keys(value)) {
    if (!['extensionId', 'action', 'taskId', 'payload'].includes(key)) {
      issues.add(key, `unknown field (accepted: extensionId, action, taskId, payload)`)
    }
  }
  if (value.extensionId !== SSH_EXTENSION_ID) {
    issues.add('extensionId', `must be "${SSH_EXTENSION_ID}"`)
  }
  const action = typeof value.action === 'string' && (SSH_ACTION_NAMES as readonly string[]).includes(value.action)
    ? (value.action as SshActionName)
    : undefined
  if (action === undefined) {
    issues.add('action', `must be one of: ${SSH_ACTION_NAMES.join(', ')}`)
    return { ok: false, errors: issues.errors }
  }
  const payload = value.payload === undefined ? {} : value.payload
  if (!isPlainObject(payload)) {
    issues.add('payload', 'must be an object')
    return { ok: false, errors: issues.errors }
  }
  const taskId = readId(value.taskId, 'taskId', issues, action !== 'refresh')

  switch (action) {
    case 'run':
    case 'cancel': {
      rejectUnknownPayloadKeys(payload, [], issues)
      if (issues.errors.length > 0) return { ok: false, errors: issues.errors }
      return { ok: true, value: { action, taskId: taskId as string } }
    }
    case 'follow-up': {
      rejectUnknownPayloadKeys(payload, ['text'], issues)
      const text = readMessage(payload.text, 'payload.text', issues)
      if (issues.errors.length > 0) return { ok: false, errors: issues.errors }
      return { ok: true, value: { action, taskId: taskId as string, text: text as string } }
    }
    case 'rework': {
      rejectUnknownPayloadKeys(payload, ['instructions'], issues)
      const instructions = readMessage(payload.instructions, 'payload.instructions', issues)
      if (issues.errors.length > 0) return { ok: false, errors: issues.errors }
      return { ok: true, value: { action, taskId: taskId as string, instructions: instructions as string } }
    }
    case 'set-target': {
      rejectUnknownPayloadKeys(payload, ['target'], issues)
      const parsed = parseSshTarget(payload.target)
      if (!parsed.ok) {
        for (const issue of parsed.errors) {
          issues.add(issue.path === '' ? 'payload.target' : pathOf('payload.target', issue.path), issue.message)
        }
      }
      if (issues.errors.length > 0) return { ok: false, errors: issues.errors }
      if (!parsed.ok) return { ok: false, errors: issues.errors }
      return { ok: true, value: { action, taskId: taskId as string, target: parsed.value } }
    }
    default: {
      rejectUnknownPayloadKeys(payload, ['runId', 'offset'], issues)
      const runId = readId(payload.runId, 'payload.runId', issues, false)
      let offset: number | undefined
      if (payload.offset !== undefined) {
        if (typeof payload.offset !== 'number' || !Number.isInteger(payload.offset) || payload.offset < 0) {
          issues.add('payload.offset', 'must be a non-negative integer')
        } else {
          offset = payload.offset
        }
      }
      if (issues.errors.length > 0) return { ok: false, errors: issues.errors }
      const refresh: SshRefreshActionRequest = { action: 'refresh' }
      if (taskId !== undefined) refresh.taskId = taskId
      if (runId !== undefined) refresh.runId = runId
      if (offset !== undefined) refresh.offset = offset
      return { ok: true, value: refresh }
    }
  }
}
