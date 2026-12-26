import { randomUUID } from 'node:crypto'
import {
  STAGING_TTL_MS,
  planStagingClaim,
  pruneStagingTickets,
  type StagedAttachmentTicket,
  type StagingClaimPlan,
} from '../core/attachment-staging.ts'
import type { TaskAttachment } from '../core/attachment.ts'

export class AttachmentStagingRegistry {
  private readonly tickets = new Map<string, StagedAttachmentTicket>()

  constructor(private readonly options: {
    now?: () => number
    ttlMs?: number
    createId?: () => string
  } = {}) {}

  private now(): number {
    return this.options.now?.() ?? Date.now()
  }

  private ttl(): number {
    return this.options.ttlMs ?? STAGING_TTL_MS
  }

  prune(): number {
    const before = this.tickets.size
    const keep = pruneStagingTickets(this.tickets.values(), this.now(), this.ttl())
    this.tickets.clear()
    for (const ticket of keep) this.tickets.set(ticket.stagedId, ticket)
    return before - this.tickets.size
  }

  stage(attachment: TaskAttachment): StagedAttachmentTicket {
    this.prune()
    const stagedId = this.options.createId?.() ?? randomUUID()
    const ticket: StagedAttachmentTicket = { stagedId, attachment, stagedAt: this.now() }
    this.tickets.set(stagedId, ticket)
    return ticket
  }

  previewAttachments(taskId: string, attach: readonly string[]): TaskAttachment[] {
    const byId = new Map([...this.tickets.values()].map(ticket => [ticket.stagedId, ticket]))
    const out: TaskAttachment[] = []
    const seen = new Set<string>()
    for (const id of attach) {
      const ticket = byId.get(id)
      if (ticket === undefined || ticket.claimedBy !== undefined && ticket.claimedBy !== taskId) continue
      if (seen.has(ticket.attachment.attachmentId)) continue
      seen.add(ticket.attachment.attachmentId)
      out.push(ticket.attachment)
    }
    return out
  }

  planClaim(input: { taskId: string; attach: readonly string[]; baseAttachments: readonly TaskAttachment[] }): StagingClaimPlan {
    this.prune()
    return planStagingClaim({
      tickets: [...this.tickets.values()],
      attach: input.attach,
      taskId: input.taskId,
      baseAttachments: input.baseAttachments,
      now: this.now(),
      ttlMs: this.ttl(),
    })
  }

  markClaimed(taskId: string, stagedIds: readonly string[]): void {
    for (const id of stagedIds) {
      const ticket = this.tickets.get(id)
      if (ticket === undefined) continue
      this.tickets.set(id, { ...ticket, claimedBy: taskId })
    }
  }

  releaseCard(taskId: string): void {
    for (const [id, ticket] of [...this.tickets]) {
      if (ticket.claimedBy === taskId) this.tickets.delete(id)
    }
  }

  size(): number {
    this.prune()
    return this.tickets.size
  }
}
