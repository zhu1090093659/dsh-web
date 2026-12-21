import { describe, expect, it } from 'vitest'
import { forAll, type Arbitrary, type Prng } from '../../../shared/testing/pbt.ts'
import { parseSessionJsonl, sliceSessionPage } from '../src/remote-projects/session-parser.ts'

const TRIGGER_KINDS = ['agent-message', 'team-message', 'subagent-settled', 'goal', 'schedule', 'webhook', 'tool-jobs', 'cordis-host-runner']
const OTHER_KINDS = ['runtime-context', 'agent-instructions', 'context', 'user', 'custom-kind']
const STR_POOL: unknown[] = [undefined, '', ' ', 'Lbl', 'Alice', '\u4e2d\u6587', 'id-1', 0, 42, null, true, false]

function nonEmptyRef(v: unknown): string | undefined {
  return typeof v === 'string' && v.length > 0 ? v : undefined
}

interface SourceInput {
  kind: string
  fields: Record<string, unknown>
}

const sourceArb: Arbitrary<SourceInput> = {
  generate(rng: Prng, size: number): SourceInput {
    const kind = rng.bool(0.7) ? rng.pick(TRIGGER_KINDS) : rng.pick(OTHER_KINDS)
    const keys = ['form', 'name', 'summary', 'senderSessionId', 'senderId', 'senderName', 'label', 'stopReason', 'provider']
    const fields: Record<string, unknown> = {}
    for (const k of keys) {
      if (rng.bool(0.65)) fields[k] = rng.pick(STR_POOL)
    }
    if (rng.bool(0.4)) {
      const n = rng.int(1, 4)
      const changes: Array<Record<string, unknown>> = []
      for (let i = 0; i < n; i += 1) {
        const p = rng.pick(['a.ts', '', '.agents/x', 'src/b.ts'])
        changes.push(rng.bool(0.8) ? { path: p, action: rng.pick(STR_POOL) } : { action: rng.pick(STR_POOL) })
      }
      fields.changes = changes
    }
    if (rng.bool(0.3)) fields.baseline = true
    void size
    return { kind, fields }
  },
  shrink(value: SourceInput): Iterable<SourceInput> {
    const out: SourceInput[] = []
    const keys = Object.keys(value.fields)
    if (keys.length > 0) out.push({ kind: value.kind, fields: {} })
    for (const k of keys) {
      const next: Record<string, unknown> = { ...value.fields }
      delete next[k]
      out.push({ kind: value.kind, fields: next })
      if (next[k] !== '') {
        const withEmpty: Record<string, unknown> = { ...value.fields, [k]: '' }
        out.push({ kind: value.kind, fields: withEmpty })
      }
    }
    return out
  },
}

function jsonlFor(source: SourceInput, seq: number, text: string): string {
  return JSON.stringify({
    type: 'user/message',
    seq,
    time: 1700000000000 + seq,
    data: { source: { kind: source.kind, ...source.fields }, content: [{ type: 'text', text }] },
  })
}

describe('session parser trigger context projection properties', () => {
  it('operator projecting trigger sources with empty or non-string fields keeps only non-empty canonical context fields and label fallback', () => {
    // Given random source kinds and optional fields mixing empty strings, undefined, labels and non-strings
    // When parsing JSONL and inspecting projected context objects
    // Then context keys follow the nonEmptyString and first-non-empty sender fallback rules exactly
    const report = forAll(sourceArb, (input) => {
      const parsed = parseSessionJsonl(jsonlFor(input, 3, 'body text'), {})
      expect(parsed.items).toHaveLength(1)
      const item = parsed.items[0]!
      const inTrigger = TRIGGER_KINDS.includes(input.kind)
      expect(item.kind).toBe(inTrigger ? 'trigger' : input.kind === 'user' ? 'user' : 'context')
      if (input.kind === 'user') {
        expect(item.context).toBeUndefined()
        return
      }
      const ctx = item.context
      if (ctx === undefined) throw new Error('expected context on non-user source')
      const f = input.fields
      const expected: Record<string, unknown> = { kind: input.kind }
      const form = nonEmptyRef(f.form)
      if (form !== undefined) expected.form = form
      if (f.baseline === true) expected.baseline = true
      if (Array.isArray(f.changes)) {
        const changes: Array<Record<string, unknown>> = []
        for (const raw of f.changes) {
          if (typeof raw !== 'object' || raw === null) continue
          const rec = raw as Record<string, unknown>
          const p = nonEmptyRef(rec.path)
          if (p === undefined) continue
          const a = nonEmptyRef(rec.action)
          changes.push(a !== undefined ? { path: p, action: a } : { path: p })
        }
        if (changes.length > 0) expected.changes = changes
      }
      const name = nonEmptyRef(f.name)
      if (name !== undefined) expected.name = name
      const summary = nonEmptyRef(f.summary)
      if (summary !== undefined) expected.summary = summary
      const sid = nonEmptyRef(f.senderSessionId) ?? nonEmptyRef(f.senderId)
      if (sid !== undefined) expected.senderSessionId = sid
      const sname = nonEmptyRef(f.senderName) ?? nonEmptyRef(f.label)
      if (sname !== undefined) expected.senderName = sname
      const stop = nonEmptyRef(f.stopReason)
      if (stop !== undefined) expected.stopReason = stop
      const provider = nonEmptyRef(f.provider)
      if (provider !== undefined) expected.provider = provider
      expect(ctx).toStrictEqual(expected)
      expect('senderName' in ctx).toBe(sname !== undefined)
      if ('senderName' in ctx) expect(ctx.senderName !== '').toBe(true)
    }, { seed: 0x599e6509, runs: 600 })
    expect(report.passed).toBe(600)
  })

  it('operator resolving senderName and senderSessionId falls back to non-empty label or senderId when primary value is empty', () => {
    // Given explicit senderName empty plus non-empty label and senderSessionId empty plus non-empty senderId
    const text = jsonlFor({
      kind: 'team-message',
      fields: { senderName: '', label: 'Lbl', senderSessionId: '', senderId: 'session-owner-9', form: '' },
    }, 7, 'x')
    // When parsed by Host parseSessionJsonl
    const parsed = parseSessionJsonl(text, {})
    const ctx = parsed.items[0]?.context
    // Then senderName recovers label, senderSessionId recovers senderId, and empty form is omitted
    expect(ctx).toStrictEqual({ kind: 'team-message', senderSessionId: 'session-owner-9', senderName: 'Lbl' })
  })

  it('operator slicing parsed pages over random limit and cursor bounds returns contiguous windows of full items', () => {
    // Given deterministic logs with random context edge cases and arbitrary slice windows
    const pageArb: Arbitrary<{ lines: string[]; limit: number; before?: number; after?: number }> = {
      generate(rng: Prng): { lines: string[]; limit: number; before?: number; after?: number } {
        const n = rng.int(5, 80)
        const lines: string[] = []
        for (let i = 0; i < n; i += 1) {
          const src = sourceArb.generate(rng, 10)
          lines.push(jsonlFor(src, i * 2 + 1, 'item-' + String(i)))
        }
        const before = rng.bool(0.4) ? rng.int(0, n * 2 + 10) : undefined
        const after = before === undefined && rng.bool(0.4) ? rng.int(0, n * 2 + 10) : undefined
        return { lines, limit: rng.int(1, 25), ...(before !== undefined ? { before } : {}), ...(after !== undefined ? { after } : {}) }
      },
      shrink(v) {
        if (v.lines.length <= 8) return []
        return [{ ...v, lines: v.lines.slice(0, Math.ceil(v.lines.length / 2)) }]
      },
    }
    // When sliceSessionPage is called with arbitrary window options
    // Then resulting items are a contiguous subsequence of the full parsed items in original order
    const report = forAll(pageArb, (input) => {
      const full = parseSessionJsonl(input.lines.join('\n'), {})
      const page = sliceSessionPage(full, {
        alias: 'h',
        sessionId: 's1',
        limit: input.limit,
        transport: { mode: 'remote-projected', compressed: false, wireBytes: 0, durationMs: 0 },
        ...(input.before !== undefined ? { beforeSeq: input.before } : {}),
        ...(input.after !== undefined ? { afterSeq: input.after } : {}),
      })
      expect(page.items.length).toBeLessThanOrEqual(input.limit)
      const fullSeqs = full.items.map(i => i.seq)
      const pageSeqs = page.items.map(i => i.seq)
      for (let i = 1; i < pageSeqs.length; i += 1) {
        expect(pageSeqs[i]! > pageSeqs[i - 1]!).toBe(true)
      }
      if (pageSeqs.length === 0) return
      const firstIdx = fullSeqs.indexOf(pageSeqs[0]!)
      expect(firstIdx >= 0).toBe(true)
      if (firstIdx >= 0) expect(fullSeqs.slice(firstIdx, firstIdx + pageSeqs.length)).toEqual(pageSeqs)
    }, { seed: 0x51ce7e01, runs: 300 })
    expect(report.passed).toBe(300)
  })
})
