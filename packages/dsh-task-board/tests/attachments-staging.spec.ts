import { describe, expect, it } from 'vitest'
import type { TaskAttachment } from '../src/core/attachment.ts'
import {
  STAGING_TTL_MS,
  normalizeStagedIds,
  planStagingClaim,
  pruneStagingTickets,
} from '../src/core/attachment-staging.ts'
import { AttachmentStagingRegistry } from '../src/host/attachment-staging.ts'
import { createPrng } from '../../../shared/testing/pbt.ts'

function makeAttachment(id: string, bytes = 100): TaskAttachment {
  return {
    kind: 'file',
    attachmentId: id,
    name: id + '.txt',
    bytes,
    mediaType: 'text/plain',
    sha256: 'b'.repeat(64),
  }
}

describe('attachment staging and claim rules', () => {
  it('user uploads to staging before any card exists and claims tickets atomically into one card', () => {
    // Given staged uploads in the registry with no card involved yet
    let clock = 10_000
    let seq = 0
    const registry = new AttachmentStagingRegistry({ now: () => clock, createId: () => 'stage-' + String(++seq) })
    const a = registry.stage(makeAttachment('obj-a'))
    const b = registry.stage(makeAttachment('obj-b'))
    expect(registry.size()).toBe(2)
    // When card t1 plans and commits its claim
    const plan = registry.planClaim({ taskId: 't1', attach: [b.stagedId, a.stagedId], baseAttachments: [] })
    if (!plan.ok) throw new Error(plan.error)
    registry.markClaimed('t1', plan.claimedIds)
    // Then tickets belong to t1 and idempotent re-claim by t1 works while another card is refused
    expect(plan.attachments.map(item => item.attachmentId)).toEqual(['obj-b', 'obj-a'])
    const again = registry.planClaim({ taskId: 't1', attach: [a.stagedId], baseAttachments: plan.attachments })
    expect(again.ok).toBe(true)
    const other = registry.planClaim({ taskId: 't2', attach: [a.stagedId], baseAttachments: [] })
    expect(other.ok).toBe(false)
    if (other.ok) throw new Error('expected refusal')
    expect(other.reason).toBe('already-claimed')
    clock += 1
  })

  it('user sees a claim with an unknown or duplicate id fail the whole request without partial attachment changes', () => {
    // Given one valid staged ticket and an existing base attachment
    const registry = new AttachmentStagingRegistry({ now: () => 1_000, createId: () => 'good-id' })
    registry.stage(makeAttachment('obj-good'))
    const base = [makeAttachment('obj-base')]
    // When claiming a mix of valid and unknown ids, or a duplicate id
    const mixed = registry.planClaim({ taskId: 't1', attach: ['good-id', 'missing-id'], baseAttachments: base })
    const duplicate = registry.planClaim({ taskId: 't1', attach: ['good-id', 'good-id'], baseAttachments: base })
    const traversal = registry.planClaim({ taskId: 't1', attach: ['../escape'], baseAttachments: base })
    // Then every bad request is refused and no ticket is claimed
    expect(mixed.ok).toBe(false)
    expect(duplicate.ok).toBe(false)
    expect(traversal.ok).toBe(false)
    if (!mixed.ok) expect(mixed.reason).toBe('not-found')
    expect(registry.size()).toBe(1)
  })

  it('operator unclaimed staging uploads expire after one day and claimed ones do not expire as unclaimed', () => {
    // Given an unclaimed upload and a claimed upload at the same instant
    const tickets = [
      { stagedId: 's1', attachment: makeAttachment('o1'), stagedAt: 0 },
      { stagedId: 's2', attachment: makeAttachment('o2'), stagedAt: 0, claimedBy: 'card-1' },
    ]
    // When pruning at exactly TTL
    const kept = pruneStagingTickets(tickets, STAGING_TTL_MS)
    // Then only the unclaimed ticket was dropped
    expect(kept.map(ticket => ticket.stagedId)).toEqual(['s2'])
  })

  it('user deduplicates identical content uploaded twice into one card row and keeps count limits', () => {
    // Given two staging tickets that point to the same content-addressed storage id
    const registry = new AttachmentStagingRegistry({ now: () => 1, createId: (() => { let n = 0; return () => 'st-' + String(++n) })() })
    const first = registry.stage(makeAttachment('same-hash'))
    const second = registry.stage(makeAttachment('same-hash'))
    // When claiming both onto one card
    const plan = registry.planClaim({ taskId: 'card-x', attach: [first.stagedId, second.stagedId], baseAttachments: [] })
    // Then both tickets are claimed once and the card holds one attachment row
    expect(plan.ok).toBe(true)
    if (plan.ok) {
      expect(plan.attachments).toHaveLength(1)
      expect(plan.claimedIds).toHaveLength(2)
    }
  })

  it('operator staging claim enforces byte and count budgets under random batches', () => {
    const prng = createPrng(0xabcdef)
    // Given random batches of attachments up to 12 items
    // When claiming each batch at once
    for (let run = 0; run < 200; run += 1) {
      const count = prng.int(1, 12)
      const items = Array.from({ length: count }, (_, i) => ({
        stagedId: 'id' + String(i),
        attachment: makeAttachment('obj' + String(i), 1024),
        stagedAt: 0,
      }))
      const plan = planStagingClaim({
        tickets: items,
        attach: items.map(item => item.stagedId),
        taskId: 't',
        baseAttachments: [],
        now: 10,
      })
      expect(plan.ok).toBe(count <= 8)
      if (plan.ok) expect(plan.attachments.length).toBeLessThanOrEqual(8)
    }
    // Then normalizeStagedIds rejects non-arrays and oversized lists
    expect(normalizeStagedIds('not-array')).toBeUndefined()
    expect(normalizeStagedIds(Array.from({ length: 9 }, (_, i) => 'k' + String(i)))).toBeUndefined()
  })
})
