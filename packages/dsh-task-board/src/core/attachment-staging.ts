import { TASK_ATTACHMENT_LIMIT, TASK_ATTACHMENT_MAX_BYTES, TASK_ATTACHMENT_TOTAL_MAX_BYTES, type TaskAttachment } from './attachment.ts'

export const STAGING_TTL_MS = 24 * 60 * 60 * 1000

export interface StagedAttachmentTicket {
  stagedId: string
  attachment: TaskAttachment
  stagedAt: number
  claimedBy?: string
}

const STAGED_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/

export function isValidStagedId(value: unknown): value is string {
  return typeof value === 'string' && STAGED_ID_PATTERN.test(value)
}

export function normalizeStagedIds(value: unknown): string[] | undefined {
  if (!Array.isArray(value) || value.length > TASK_ATTACHMENT_LIMIT) return undefined
  const ids: string[] = []
  const seen = new Set<string>()
  for (const entry of value) {
    if (!isValidStagedId(entry) || seen.has(entry)) return undefined
    seen.add(entry)
    ids.push(entry)
  }
  return ids
}

export function isTicketExpired(ticket: StagedAttachmentTicket, now: number, ttlMs: number = STAGING_TTL_MS): boolean {
  return ticket.claimedBy === undefined && now - ticket.stagedAt >= ttlMs
}

export function pruneStagingTickets(
  tickets: Iterable<StagedAttachmentTicket>,
  now: number,
  ttlMs: number = STAGING_TTL_MS,
): StagedAttachmentTicket[] {
  return [...tickets].filter(ticket => !isTicketExpired(ticket, now, ttlMs))
}

export type StagingClaimFailureCode = 'invalid-request' | 'too-large'

export type StagingClaimPlan =
  | { ok: true; attachments: TaskAttachment[]; claimedIds: string[] }
  | { ok: false; code: StagingClaimFailureCode; reason: 'invalid' | 'not-found' | 'already-claimed' | 'limit'; error: string }

export function planStagingClaim(input: {
  tickets: readonly StagedAttachmentTicket[]
  attach: readonly string[]
  taskId: string
  baseAttachments: readonly TaskAttachment[]
  now: number
  ttlMs?: number
  maxCount?: number
  maxBytes?: number
  maxTotalBytes?: number
}): StagingClaimPlan {
  const ttlMs = input.ttlMs ?? STAGING_TTL_MS
  const maxCount = input.maxCount ?? TASK_ATTACHMENT_LIMIT
  const maxBytes = input.maxBytes ?? TASK_ATTACHMENT_MAX_BYTES
  const maxTotalBytes = input.maxTotalBytes ?? TASK_ATTACHMENT_TOTAL_MAX_BYTES
  const ids = normalizeStagedIds(input.attach)
  if (ids === undefined) {
    return { ok: false, code: 'invalid-request', reason: 'invalid', error: 'attach must be a list of at most eight distinct staged upload ids' }
  }
  const byId = new Map(input.tickets.map(ticket => [ticket.stagedId, ticket]))
  const tickets: StagedAttachmentTicket[] = []
  for (const id of ids) {
    const ticket = byId.get(id)
    if (ticket === undefined || isTicketExpired(ticket, input.now, ttlMs)) {
      return { ok: false, code: 'invalid-request', reason: 'not-found', error: `staged upload ${id} was not found or has expired; upload it again` }
    }
    if (ticket.claimedBy !== undefined && ticket.claimedBy !== input.taskId) {
      return { ok: false, code: 'invalid-request', reason: 'already-claimed', error: `staged upload ${id} is already claimed by another card` }
    }
    tickets.push(ticket)
  }
  const attachments: TaskAttachment[] = []
  const seenObjects = new Set<string>()
  for (const item of [...input.baseAttachments, ...tickets.map(ticket => ticket.attachment)]) {
    if (seenObjects.has(item.attachmentId)) continue
    seenObjects.add(item.attachmentId)
    attachments.push(item)
  }
  if (attachments.length > maxCount) {
    return { ok: false, code: 'too-large', reason: 'limit', error: `a card holds at most ${String(maxCount)} attachments` }
  }
  let total = 0
  for (const item of attachments) {
    if (item.bytes > maxBytes) {
      return { ok: false, code: 'too-large', reason: 'limit', error: `attachment ${item.name} exceeds the per-attachment byte limit` }
    }
    total += item.bytes
  }
  if (total > maxTotalBytes) {
    return { ok: false, code: 'too-large', reason: 'limit', error: `attachments exceed the ${String(maxTotalBytes)} byte total limit` }
  }
  return { ok: true, attachments, claimedIds: ids }
}
