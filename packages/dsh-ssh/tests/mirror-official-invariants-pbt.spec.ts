import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { SessionStore } from '@deepseek-ai/dsh-session-store'
import { SessionDataService, ArraySessionData } from '@deepseek-ai/dsh-session-data'
import type { ReadonlySessionData, SessionData, SessionDataCreateOptions, SessionDataReadOptions, SessionDataWriteOptions } from '@deepseek-ai/dsh-session-data'
import { checkSessionLog, decodeSeqRanges, encodeSeqRanges, SessionLogOffset, SessionSeq } from '@deepseek-ai/dsh-session'
import type { CheckSessionLogResult, SessionEvent, SessionEventInput, SessionHeader, SessionId } from '@deepseek-ai/dsh-session'
import type { Session } from '@deepseek-ai/dsh-session-store'
import { validateSessionLog } from '@deepseek-ai/dsh-session-store'
import { RemoteSessionMirror, decodeMirrorSeqRanges } from '../src/remote-projects/mirror.ts'
import type { RemoteProjectsManager } from '../src/remote-projects/manager.ts'
import { createPrng, forAll, type Arbitrary, type Prng } from '../../../shared/testing/pbt.ts'

interface RawEvent {
  type: string
  seq: number
  time: number
  data: unknown
  surfaceOp?: unknown
  sourceEventSeqs?: unknown
  ignorable?: true
}

interface StoredLog {
  header: SessionHeader
  events: SessionEvent[]
  inheritedEventCount: SessionLogOffset
}

class DurableArrayData extends ArraySessionData {
  private readonly stored: StoredLog

  constructor(log: CheckSessionLogResult, service: SessionDataService, stored: StoredLog) {
    super(log, service)
    this.stored = stored
  }

  override append(events: readonly SessionEvent[]): void {
    super.append(events)
    for (const event of events) this.stored.events.push(event)
  }
}

class OfficialMirrorDataService extends SessionDataService {
  private readonly durable: Map<string, StoredLog>

  constructor(ctx: Context, durable: Map<string, StoredLog>) {
    super(ctx)
    this.durable = durable
  }

  protected override async createData(header: SessionHeader, options: SessionDataCreateOptions): Promise<SessionData> {
    const log = checkSessionLog(header.id, header, options.seed, options.inheritedEventCount, 'snapshot')
    const stored: StoredLog = { header: log.header, events: [...log.events], inheritedEventCount: log.inheritedEventCount }
    this.durable.set(String(header.id), stored)
    return new DurableArrayData(log, this, stored)
  }

  override open(id: SessionId, options: SessionDataWriteOptions): Promise<SessionData>
  override open(id: SessionId, options: SessionDataReadOptions): Promise<ReadonlySessionData>
  override async open(id: SessionId, _options: SessionDataWriteOptions | SessionDataReadOptions): Promise<SessionData> {
    this.assertLive(id)
    const stored = this.durable.get(String(id))
    if (stored === undefined) throw new Error('persisted mirror session not found: ' + String(id))
    const log = checkSessionLog(id, structuredClone(stored.header), stored.events, stored.inheritedEventCount, 'snapshot')
    return new DurableArrayData(log, this, stored)
  }
}

interface RemoteLog {
  header: Record<string, unknown>
  events: RawEvent[]
  visible: number
  version: number
}

class ControlledRemoteManager {
  readonly logs = new Map<string, RemoteLog>()
  private versionCounter = 1
  readonly readOptionsSeen: Array<{ previousFileVersion?: string; afterSeq?: number }> = []

  setLog(alias: string, sessionId: string, header: Record<string, unknown>, events: RawEvent[], visible = events.length): void {
    this.logs.set(`${alias}\0${sessionId}`, { header, events: [...events], visible, version: this.versionCounter++ })
  }

  publish(alias: string, sessionId: string, visible: number, appendEvents?: readonly RawEvent[]): void {
    const log = this.logs.get(`${alias}\0${sessionId}`)!
    if (appendEvents !== undefined) log.events = [...log.events, ...appendEvents]
    log.visible = visible
    log.version = this.versionCounter++
  }

  async readSessionRawMirror(alias: string, sessionId: string, options: { previousFileVersion?: string; afterSeq?: number } = {}) {
    this.readOptionsSeen.push({ ...options })
    const log = this.logs.get(`${alias}\0${sessionId}`)
    if (log === undefined) throw new Error(`remote session not found: ${sessionId}`)
    const fileVersion = `fv-${log.version}`
    if (options.previousFileVersion !== undefined && options.previousFileVersion === fileVersion) {
      return { unchanged: true, fileVersion }
    }
    const afterSeq = options.afterSeq ?? -1
    return {
      unchanged: false,
      fileVersion,
      headerLine: JSON.stringify(log.header),
      eventLines: log.events.filter(event => event.seq <= log.visible - 1 && event.seq > afterSeq).map(event => JSON.stringify(event)),
    }
  }
}

class OfficialHarness {
  readonly durable = new Map<string, StoredLog>()
  readonly contexts: Context[] = []
  readonly mirrors: RemoteSessionMirror[] = []
  readonly tempDirs: string[] = []

  tempDir(): string {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-mirror-pbt-'))
    this.tempDirs.push(dir)
    return dir
  }

  async makeContext(): Promise<Context> {
    const durable = this.durable
    class BoundDataService extends OfficialMirrorDataService {
      constructor(ctx: Context) { super(ctx, durable) }
    }
    const ctx = new Context()
    await ctx.plugin(BoundDataService)
    await ctx.plugin(SessionStore)
    await new Promise<void>(resolve => { setImmediate(resolve) })
    this.contexts.push(ctx)
    return ctx
  }

  makeMirror(manager: ControlledRemoteManager, ctx: Context, registryPath: string): RemoteSessionMirror {
    const mirror = new RemoteSessionMirror({
      manager: manager as unknown as RemoteProjectsManager,
      ctx: {
        get: (name: string) => ctx.get(name),
        emit: () => {},
        logger: { warn: () => {} },
      },
      pollMs: 0,
      registryPath,
    })
    this.mirrors.push(mirror)
    return mirror
  }

  localSession(ctx: Context, localId: string): Session {
    const session = ctx.get('sessions') as SessionStore | undefined
    const found = session?.get(localId as SessionId)
    if (found === undefined) throw new Error(`expected live local session ${localId}`)
    return found as unknown as Session
  }

  async cleanup(): Promise<void> {
    for (const mirror of this.mirrors.splice(0)) {
      try { mirror.dispose() } catch { /* best effort */ }
    }
    for (const ctx of this.contexts.splice(0)) {
      try { await ctx.fiber.dispose() } catch { /* best effort */ }
    }
    for (const dir of this.tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  }
}

function headerFor(id: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { type: 'session', version: 4, id, createdAt: 1_700_000_000_000, cwd: '/tmp/remote-project', isSeeded: false, delegationDepth: 0, ...extra }
}

function encodeRanges(values: readonly number[]): unknown {
  return encodeSeqRanges(values.map(value => SessionSeq(value)))
}

interface LocalEventView {
  seq: number
  type: string
  data: unknown
  surfaceOp?: unknown
  sourceEventSeqs?: unknown
}

function localView(session: Session): LocalEventView[] {
  return session.snapshotEvents().map(event => {
    const rec = event as unknown as Record<string, unknown>
    return {
      seq: event.seq,
      type: event.type,
      data: event.data,
      ...(rec.surfaceOp !== undefined ? { surfaceOp: rec.surfaceOp } : {}),
      ...(rec.sourceEventSeqs !== undefined ? { sourceEventSeqs: rec.sourceEventSeqs } : {}),
    }
  })
}

function expectedLocalView(events: readonly RawEvent[]) {
  const localByRemote = new Map<number, number>()
  const out: Array<{ seq: number; type: string; data: unknown; surfaceOp?: unknown; sourceEventSeqs?: number[] }> = []
  for (const event of events) {
    if (event.ignorable === true) continue
    let surfaceOp = event.surfaceOp
    if (surfaceOp !== undefined && typeof surfaceOp === 'object' && !Array.isArray(surfaceOp) && (surfaceOp as { op?: unknown }).op === 'replace') {
      const op = surfaceOp as { startSeq: number; endSeq: number }
      surfaceOp = { op: 'replace', startSeq: localByRemote.get(op.startSeq), endSeq: localByRemote.get(op.endSeq) }
    }
    let sourceEventSeqs: number[] | undefined
    if (event.sourceEventSeqs !== undefined) {
      const decoded = decodeSeqRanges(event.sourceEventSeqs, event.seq)
      const mapped = decoded.filter(source => localByRemote.has(source)).map(source => localByRemote.get(source)!)
      if (mapped.length > 0) sourceEventSeqs = mapped
    }
    const seq = out.length
    localByRemote.set(event.seq, seq)
    out.push({ seq, type: event.type, data: event.data, ...(surfaceOp !== undefined ? { surfaceOp } : {}), ...(sourceEventSeqs !== undefined ? { sourceEventSeqs } : {}) })
  }
  return out
}

function genEventStream(rng: Prng, count: number): RawEvent[] {
  const events: RawEvent[] = []
  const surface: number[] = []
  let turn = 1
  const extraSources = (seq: number): number[] => {
    const picked = new Set<number>()
    const picks = rng.int(0, Math.min(6, seq))
    for (let i = 0; i < picks; i += 1) {
      const base = rng.int(0, seq - 1)
      const span = rng.int(1, 4)
      for (let s = base; s <= Math.min(seq - 1, base + span); s += 1) {
        if (rng.bool(0.65)) picked.add(s)
      }
    }
    return [...picked].sort((a, b) => a - b)
  }
  for (let seq = 0; seq < count; seq += 1) {
    const canReplace = surface.length > 0
    const roll = rng.int(0, canReplace ? 12 : 9)
    const time = 1_700_000_000_000 + seq
    if (roll <= 2) {
      const type = roll === 0 ? 'plugin:demo/record' : roll === 1 ? 'vendor:future-plugin' : 'plugin:demo/metrics'
      events.push({ type, seq, time, data: { seq }, ignorable: true })
      continue
    }
    if (roll === 3) {
      turn += 1
      events.push({ type: 'turn/start', seq, time, data: { turn } })
      continue
    }
    if (roll === 4) {
      events.push({ type: 'session/title', seq, time, data: { title: `Title ${seq}` } })
      continue
    }
    if (roll === 5 || roll === 6) {
      const data = {
        id: `u-${seq}`,
        role: 'user',
        content: [{ type: 'text', text: `user text ${seq}` }],
        source: { kind: 'user' },
      }
      const extras = seq > 0 && rng.bool(0.6) ? extraSources(seq) : []
      events.push({
        type: 'user/message', seq, time, data, surfaceOp: 'append',
        ...(extras.length > 0 ? { sourceEventSeqs: rng.bool(0.55) ? encodeRanges(extras) : extras } : {}),
      })
      surface.push(seq)
      continue
    }
    if (roll === 7 || roll === 8) {
      events.push({
        type: 'assistant/message', seq, time,
        data: {
          turn,
          step: seq,
          stream: [],
          message: {
            id: `a-${seq}`, role: 'assistant', content: [{ type: 'text', text: `assistant text ${seq}` }],
            source: { kind: 'model', provider: 'deepseek', model: 'deepseek-chat' },
          },
        },
        surfaceOp: 'append',
      })
      surface.push(seq)
      continue
    }
    if (roll === 9) {
      const callId = `call-${seq}`
      events.push({
        type: 'tool/result', seq, time,
        data: { turn, step: seq, message: { id: `tr-${seq}`, role: 'tool', content: [{ type: 'text', text: `tool out ${seq}` }], source: { kind: 'tool', callId }, toolCallId: callId } },
        surfaceOp: 'append',
      })
      surface.push(seq)
      continue
    }
    const startIdx = rng.int(0, surface.length - 1)
    const endIdx = rng.int(startIdx, surface.length - 1)
    const shadowed = surface.slice(startIdx, endIdx + 1)
    const sources = [...new Set([...shadowed, ...extraSources(seq)])].sort((a, b) => a - b)
    events.push({
      type: 'user/message', seq, time,
      data: { id: `ur-${seq}`, role: 'user', content: [{ type: 'text', text: `compact ${seq}` }], source: { kind: 'user' } },
      surfaceOp: { op: 'replace', startSeq: shadowed[0], endSeq: shadowed[shadowed.length - 1] },
    sourceEventSeqs: rng.bool(0.6) ? encodeRanges(sources) : sources,
  })
    surface.splice(startIdx, endIdx - startIdx + 1, seq)
  }
  return events
}

interface SeqRangeInput {
  value: unknown
  maxEntries?: number
}

function shrinkSeqEntry(entry: unknown): unknown[] {
  if (typeof entry === 'number') {
    if (entry === 0) return []
    return [0, Math.trunc(entry / 2)]
  }
  if (Array.isArray(entry)) {
    const out: unknown[] = []
    if (entry.length !== 2) out.push([0, 1], [])
    else {
      const [s, e] = entry as unknown[]
      out.push([s, s])
      if (typeof s === 'number' && s !== 0) out.push([0, e])
      if (typeof e === 'number' && e !== 0) out.push([s, Math.trunc(e / 2)])
    }
    return out
  }
  return []
}

const seqRangeInputArb: Arbitrary<SeqRangeInput> = {
  generate(rng: Prng, size: number): SeqRangeInput {
    const bound = Math.max(6, Math.min(48, Math.floor(size / 2) + 8))
    const sortedUnique = (): number[] => {
      const set = new Set<number>()
      const count = rng.int(0, Math.min(24, bound))
      for (let i = 0; i < count; i += 1) set.add(rng.int(0, bound + 8))
      return [...set].sort((a, b) => a - b)
    }
    let value: unknown
    let maxEntries: number | undefined
    const kind = rng.int(0, 10)
    if (kind <= 2) {
      const flat = sortedUnique()
      value = kind === 0 ? encodeRanges(flat) : flat
    } else if (kind === 3) {
      const items: unknown[] = []
      const n = rng.int(1, 8)
      for (let i = 0; i < n; i += 1) {
        const s = rng.int(0, bound)
        items.push(rng.bool(0.5) ? s : [s, s + rng.int(0, 5)])
      }
      value = rng.bool(0.5) ? items : items.reverse()
    } else if (kind === 4) {
      const candidates: unknown[] = [null, 'abc', 7, {}, true, [null], ['2'], [[1]], [[1, 2, 3]], [[1, '2']], [1.5], [-1], [-0], [Number.MAX_SAFE_INTEGER + 1], [[3, 2]], [[0, 3], [2, 4]], [[5, 6], 2]]
      value = rng.pick(candidates)
    } else if (kind === 5) {
      const flat = sortedUnique()
      value = encodeRanges(flat.length >= 3 ? flat : [0, 1, 2, 4])
      maxEntries = rng.pick([0, 1, 2, 3, 4, 5, 6, (value as unknown[]).length])
    } else if (kind === 6) {
      value = [5, 3, 5, 1]
      maxEntries = rng.pick([undefined, 0, 4, 5])
    } else if (kind === 7) {
      value = [[0, 2], 1, [4, 6]]
      maxEntries = rng.pick([2, 3, 4, 5, 6, 7])
    } else {
      value = sortedUnique().map(v => (rng.bool(0.4) ? [v, v + rng.int(0, 2)] : v))
    }
    if (maxEntries === undefined && kind !== 6) {
      maxEntries = rng.bool(0.45) ? rng.pick([undefined, 0, 1, 3, 8, bound]) : undefined
    }
    return maxEntries === undefined ? { value } : { value, maxEntries }
  },
  *shrink(input: SeqRangeInput): Iterable<SeqRangeInput> {
    if (input.maxEntries !== undefined && input.maxEntries > 0) {
      yield { value: input.value, maxEntries: 0 }
      yield { value: input.value }
    }
    if (!Array.isArray(input.value)) {
      yield { ...input, value: [] }
      return
    }
    const arr = input.value
    if (arr.length > 0) {
      yield { ...input, value: [] }
      const half = Math.floor(arr.length / 2)
      if (half > 0) yield { ...input, value: arr.slice(0, half) }
      for (let i = 0; i < Math.min(arr.length, 12); i += 1) {
        yield { ...input, value: [...arr.slice(0, i), ...arr.slice(i + 1)] }
        for (const shrunk of shrinkSeqEntry(arr[i])) {
          yield { ...input, value: arr.map((item, idx) => (idx === i ? shrunk : item)) }
        }
      }
    }
  },
}

function assertOfficialSessionValid(session: Session): void {
  validateSessionLog(structuredClone(session.header), session.snapshotEvents(), SessionLogOffset(0))
}

describe('remote session mirror official session invariants', () => {
  it('operator decoding seq ranges matches official decodeSeqRanges on valid and malformed inputs', () => {
    // Given a shrinking generator mixing encoded ranges, plain sequences, invalid pairs and maxEntries boundaries
    // When comparing the mirror local decoder with official decodeSeqRanges across 300 runs
    const report = forAll(seqRangeInputArb, (input) => {
      let officialOut: number[] | undefined
      let officialFailed = false
      try { officialOut = input.maxEntries === undefined ? decodeSeqRanges(input.value) : decodeSeqRanges(input.value, input.maxEntries) } catch { officialFailed = true }
      let localOut: number[] | undefined
      let localFailed = false
      try { localOut = input.maxEntries === undefined ? decodeMirrorSeqRanges(input.value) : decodeMirrorSeqRanges(input.value, input.maxEntries) } catch { localFailed = true }
      expect(localFailed).toBe(officialFailed)
      expect(localOut ?? null).toEqual(officialOut ?? null)
    }, { seed: 0x51a9c304, runs: 300, maxShrinks: 120 })
    // Then every generated input decodes identically or throws identically
    expect(report).toEqual({ passed: 300, seed: 0x51a9c304 })
    expect(decodeMirrorSeqRanges(encodeRanges([0, 1, 2, 5]))).toEqual([0, 1, 2, 5])
  })

  it('operator opening and syncing logs with range-encoded sourceEventSeqs and skipped refs succeeds on official Session', async () => {
    // Given a remote log whose compacted sourceEventSeqs ranges span shadowed and skipped ignorable seqs
    const harness = new OfficialHarness()
    const manager = new ControlledRemoteManager()
    const ctx = await harness.makeContext()
    const mirror = harness.makeMirror(manager, ctx, join(harness.tempDir(), 'mirrors.json'))
    try {
      const events: RawEvent[] = [
        { type: 'user/message', seq: 0, time: 10, data: { id: 'm0', role: 'user', content: [{ type: 'text', text: 'zero' }], source: { kind: 'user' } }, surfaceOp: 'append' },
        { type: 'user/message', seq: 1, time: 11, data: { id: 'm1', role: 'user', content: [{ type: 'text', text: 'one' }], source: { kind: 'user' } }, surfaceOp: 'append' },
        { type: 'user/message', seq: 2, time: 12, data: { id: 'm2', role: 'user', content: [{ type: 'text', text: 'two' }], source: { kind: 'user' } }, surfaceOp: 'append' },
        { type: 'user/message', seq: 3, time: 13, data: { id: 'm3', role: 'user', content: [{ type: 'text', text: 'compact' }], source: { kind: 'user' } }, surfaceOp: { op: 'replace', startSeq: 0, endSeq: 2 }, sourceEventSeqs: encodeRanges([0, 1, 2]) },
      ]
      expect(events[3]!.sourceEventSeqs).toEqual([[0, 2]])
      manager.setLog('mac', 'range-session', headerFor('range-session'), events)
      // When the operator opens the mirror and later syncs batches that cite skipped seqs only or alongside shadowed nodes
      const opened = await mirror.openMirror('mac', 'range-session')
      const more: RawEvent[] = [
        { type: 'plugin:demo/trace', seq: 4, time: 14, data: { ignored: true }, ignorable: true },
        { type: 'plugin:demo/trace2', seq: 5, time: 15, data: { ignored: true }, ignorable: true },
        { type: 'user/message', seq: 6, time: 16, data: { id: 'm6', role: 'user', content: [{ type: 'text', text: 'next' }], source: { kind: 'user' } }, surfaceOp: 'append', sourceEventSeqs: encodeRanges([4, 5]) },
        { type: 'user/message', seq: 7, time: 17, data: { id: 'm7', role: 'user', content: [{ type: 'text', text: 're-compact' }], source: { kind: 'user' } }, surfaceOp: { op: 'replace', startSeq: 6, endSeq: 6 }, sourceEventSeqs: [5, 6] },
      ]
      manager.publish('mac', 'range-session', 8, more)
      await mirror.syncNow()
      await mirror.syncNow()
      // Then official Session validation passes, ranges are flat, and skipped-only extra refs are safely omitted
      const session = harness.localSession(ctx, opened.sessionId)
      assertOfficialSessionValid(session)
      expect(session.seq).toBe(6)
      expect(localView(session)).toEqual(expectedLocalView([...events, ...more]))
      expect(session.surface.nodes).toEqual([3, 5])
      expect(mirror.errorFor(opened.sessionId)).toBeUndefined()
    } finally {
      await harness.cleanup()
    }
  })

  it('operator splitting a compacted remote log across seed and sync maps compaction ranges on official Session', async () => {
    // Given a remote log with skipped ignorable records, a summary and a later prune split across two reads
    const harness = new OfficialHarness()
    const manager = new ControlledRemoteManager()
    const ctx = await harness.makeContext()
    const mirror = harness.makeMirror(manager, ctx, join(harness.tempDir(), 'mirrors.json'))
    try {
      const user = (id: string, text: string) => ({ id, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } })
      const events: RawEvent[] = [
        { type: 'user/message', seq: 0, time: 10, data: user('m0', 'zero'), surfaceOp: 'append' },
        { type: 'plugin:demo/skip', seq: 1, time: 11, data: {}, ignorable: true },
        { type: 'user/message', seq: 2, time: 12, data: user('m2', 'two'), surfaceOp: 'append' },
        { type: 'compaction/summary', seq: 3, time: 13, data: { compactionId: 'c1', summary: [{ type: 'text', text: 'sum' }], shadowedRange: { start: 0, end: 2 }, shadowedSeqs: [0, 2], omittedSeqs: [2], shadowedTokenCount: 9, provider: 'p', model: 'm' } },
        { type: 'user/message', seq: 4, time: 14, data: user('checkpoint', 'sum'), surfaceOp: { op: 'replace', startSeq: 0, endSeq: 2 }, sourceEventSeqs: [0, 2] },
        { type: 'tool/result', seq: 5, time: 15, data: { turn: 1, step: 1, message: { id: 'tr-5', role: 'tool', content: [{ type: 'text', text: 'tool out' }], source: { kind: 'tool', callId: 'call-5' }, toolCallId: 'call-5' } }, surfaceOp: 'append' },
        { type: 'plugin:demo/skip', seq: 6, time: 16, data: {}, ignorable: true },
        { type: 'compaction/prune', seq: 7, time: 17, data: { shadowedRange: { start: 5, end: 5 }, shadowedSeqs: [5], shadowedTokenCount: 3 } },
        { type: 'tool/result', seq: 8, time: 18, data: { turn: 1, step: 1, message: { id: 'tr-5', role: 'tool', content: [], source: { kind: 'tool', callId: 'call-5' }, toolCallId: 'call-5' } }, surfaceOp: { op: 'replace', startSeq: 5, endSeq: 5 }, sourceEventSeqs: [5] },
      ]
      manager.setLog('mac', 'compacted-split', headerFor('compacted-split'), events, 4)
      // When the operator opens through the summary and then syncs the replacement and prune
      const opened = await mirror.openMirror('mac', 'compacted-split')
      manager.publish('mac', 'compacted-split', events.length)
      await mirror.syncNow()
      expect(mirror.errorFor(opened.sessionId)).toBeUndefined()
      const session = harness.localSession(ctx, opened.sessionId)
      assertOfficialSessionValid(session)
      const view = localView(session)
      expect(view.map(item => item.type)).toEqual([
        'user/message', 'user/message', 'compaction/summary', 'user/message', 'tool/result', 'compaction/prune', 'tool/result',
      ])
      // Then the official Session holds local-seq compaction ranges adjacent to their replacement ranges
      const summary = view.find(event => event.type === 'compaction/summary')
      expect(summary?.data).toMatchObject({ shadowedRange: { start: 0, end: 1 }, shadowedSeqs: [0, 1], omittedSeqs: [1] })
      const prune = view.find(event => event.type === 'compaction/prune')
      expect(prune?.data).toMatchObject({ shadowedRange: { start: 4, end: 4 }, shadowedSeqs: [4] })
      expect(session.surface.nodes).toEqual([3, 6])
      expect(mirror.errorFor(opened.sessionId)).toBeUndefined()
    } finally {
      await harness.cleanup()
    }
  })

  it('operator opening the same remote id on different devices gets distinct persistent local ids', async () => {
    // Given two aliases hosting different logs that both use remote session id same-id
    const harness = new OfficialHarness()
    const manager = new ControlledRemoteManager()
    const registryPath = join(harness.tempDir(), 'mirrors.json')
    const ctx1 = await harness.makeContext()
    const mirror1 = harness.makeMirror(manager, ctx1, registryPath)
    try {
      const eventsA: RawEvent[] = [
        { type: 'turn/start', seq: 0, time: 10, data: { turn: 1 } },
        { type: 'user/message', seq: 1, time: 11, data: { id: 'a1', role: 'user', content: [{ type: 'text', text: 'A' }], source: { kind: 'user' } }, surfaceOp: 'append' },
      ]
      const eventsB: RawEvent[] = [
        { type: 'session/title', seq: 0, time: 20, data: { title: 'B title' } },
        { type: 'plugin:demo/skip', seq: 1, time: 21, data: {}, ignorable: true },
      ]
      manager.setLog('mac-a', 'same-id', headerFor('same-id'), eventsA)
      manager.setLog('linux-b', 'same-id', headerFor('same-id'), eventsB)
      // When both devices are opened concurrently and repeatedly
      const [openA1, openA2] = await Promise.all([mirror1.openMirror('mac-a', 'same-id'), mirror1.openMirror('mac-a', 'same-id')])
      const openB = await mirror1.openMirror('linux-b', 'same-id')
      // Then local ids are distinct, idempotent per (alias, remoteId), and mirrorTargets keeps the original shape
      expect(openA1.sessionId).toBe(openA2.sessionId)
      expect(openA1.sessionId).not.toBe(openB.sessionId)
      expect(harness.localSession(ctx1, openA1.sessionId).id).toBe(openA1.sessionId)
      expect(harness.localSession(ctx1, openB.sessionId).id).toBe(openB.sessionId)
      expect(mirror1.localIdForRemote('mac-a', 'same-id')).toBe(openA1.sessionId)
      expect(mirror1.localIdForRemote('linux-b', 'same-id')).toBe(openB.sessionId)
      expect(mirror1.targets()).toEqual(expect.arrayContaining([
        { localId: openA1.sessionId, alias: 'mac-a', remoteId: 'same-id' },
        { localId: openB.sessionId, alias: 'linux-b', remoteId: 'same-id' },
      ]))
      // When a fresh mirror instance reopens after a simulated host restart and both logs advance
      mirror1.dispose()
      const ctx2 = await harness.makeContext()
      const mirror2 = harness.makeMirror(manager, ctx2, registryPath)
      manager.publish('mac-a', 'same-id', 3, [{ type: 'session/title', seq: 2, time: 30, data: { title: 'after' } }])
      manager.publish('linux-b', 'same-id', 2)
      const reopenedA = await mirror2.openMirror('mac-a', 'same-id')
      const reopenedB = await mirror2.openMirror('linux-b', 'same-id')
      const localBAfter = harness.localSession(ctx2, reopenedB.sessionId)
      const nonSeedB = localView(localBAfter).filter(item => item.type !== 'session/end-seed')
      // Then each (alias, remoteId) recovers its exact prior localId without duplicating or mixing histories
      expect(reopenedA.sessionId).toBe(openA1.sessionId)
      expect(reopenedB.sessionId).toBe(openB.sessionId)
      expect(nonSeedB.map(item => item.type)).toEqual(['session/title'])
      assertOfficialSessionValid(harness.localSession(ctx2, reopenedA.sessionId))
      expect(localView(harness.localSession(ctx2, reopenedA.sessionId)).map(item => item.type).filter(type => type !== 'session/end-seed')).toEqual(['turn/start', 'user/message', 'session/title'])
      expect(mirror2.sessionIds().filter(id => id === openA1.sessionId)).toHaveLength(1)
    } finally {
      await harness.cleanup()
    }
  })

  it('operator reopening a legacy registry record with localId equal to remoteId reuses its stored mapping', async () => {
    // Given a legacy persisted mirror whose registry localId equals remoteId and whose local log holds a seed prefix
    const harness = new OfficialHarness()
    const manager = new ControlledRemoteManager()
    const registryPath = join(harness.tempDir(), 'mirrors.json')
    const events: RawEvent[] = [
      { type: 'turn/start', seq: 0, time: 10, data: { turn: 1 } },
      { type: 'user/message', seq: 1, time: 11, data: { id: 'l1', role: 'user', content: [{ type: 'text', text: 'one' }], source: { kind: 'user' } }, surfaceOp: 'append' },
      { type: 'plugin:demo/legacy-skip', seq: 2, time: 12, data: {}, ignorable: true },
      { type: 'session/title', seq: 3, time: 13, data: { title: 'legacy tail' } },
    ]
    manager.setLog('mac', 'legacy-sess', headerFor('legacy-sess'), events)
    try {
      const seedCtx = await harness.makeContext()
      const dataService = seedCtx.get('sessionData') as SessionDataService
      const store = seedCtx.get('sessions') as SessionStore
      const data = await dataService.create({ version: 4, id: 'legacy-sess' as SessionId, createdAt: 1_700_000_000_000, cwd: '/tmp/remote-project', isSeeded: false, delegationDepth: 0 }, { seed: [] })
      const s = store.prepare(data, { mode: 'create' })
      store.enter(s)
      store.announce(s)
      s.append([
        ['turn/start', { turn: 1 }],
        ['user/message', { id: 'l1', role: 'user', content: [{ type: 'text', text: 'one' }], source: { kind: 'user' } }, { surfaceOp: 'append' }],
      ] as unknown as SessionEventInput[])
      await seedCtx.fiber.dispose()
      harness.contexts.splice(harness.contexts.indexOf(seedCtx), 1)
      writeFileSync(registryPath, JSON.stringify({
        version: 1,
        sessions: {
          'legacy-sess': {
            localId: 'legacy-sess', alias: 'mac', remoteId: 'legacy-sess', cwd: '/tmp/remote-project',
            remoteEventCount: 2, fileVersion: 'fv-legacy', skippedSeqs: [], depth: 0, segments: [{ start: 0, offset: 0 }],
          },
        },
      }))
      const ctx = await harness.makeContext()
      const mirror = harness.makeMirror(manager, ctx, registryPath)
      // When the operator reopens and syncs past a skipped ignorable event
      const reopened = await mirror.openMirror('mac', 'legacy-sess')
      const extra: RawEvent = { type: 'user/message', seq: 4, time: 14, data: { id: 'l4', role: 'user', content: [{ type: 'text', text: 'after' }], source: { kind: 'user' } }, surfaceOp: 'append', sourceEventSeqs: [1, 2] }
      manager.publish('mac', 'legacy-sess', 5, [extra])
      await mirror.syncNow()
      const session = harness.localSession(ctx, 'legacy-sess')
      // Then the legacy localId is reused without duplicate sessions and new events map through reconstructed offsets
      expect(reopened.sessionId).toBe('legacy-sess')
      expect(mirror.sessionIds()).toEqual(['legacy-sess'])
      expect(mirror.targets()).toEqual([{ localId: 'legacy-sess', alias: 'mac', remoteId: 'legacy-sess' }])
      assertOfficialSessionValid(session)
      expect(localView(session).filter(item => item.type !== 'session/end-seed')).toEqual([
        expectedLocalView(events.slice(0, 2))[0],
        expectedLocalView(events.slice(0, 2))[1],
        { seq: 3, type: 'session/title', data: { title: 'legacy tail' } },
        { seq: 4, type: 'user/message', data: extra.data, surfaceOp: 'append', sourceEventSeqs: [1] },
      ])
      expect(mirror.errorFor('legacy-sess')).toBeUndefined()
    } finally {
      await harness.cleanup()
    }
  })

  it('operator splitting one event stream into seed and random incremental batches reaches the one-shot log', async () => {
    // Given a fixed-seed PRNG and random remote streams cut into random prefix seeds plus incremental slices
    const harness = new OfficialHarness()
    const manager = new ControlledRemoteManager()
    const ctx = await harness.makeContext()
    const mirror = harness.makeMirror(manager, ctx, join(harness.tempDir(), 'mirrors.json'))
    try {
      const rng = createPrng(0x6c04a11d)
      let scenariosChecked = 0
      for (let run = 0; run < 40; run += 1) {
        // Given one canonical stream and a random strictly increasing cut schedule
        const count = rng.int(8, 36)
        const stream = genEventStream(rng, count)
        const cuts = new Set<number>()
        const cutCount = rng.int(1, 5)
        for (let c = 0; c < cutCount; c += 1) cuts.add(rng.int(1, Math.max(1, count - 1)))
        const schedule = [...cuts].filter(value => value < count).sort((a, b) => a - b)
        schedule.push(count)
        const remoteA = `whole-${run}`
        const remoteB = `split-${run}`
        manager.setLog(`dev-whole-${run}`, remoteA, headerFor(remoteA), stream, count)
        // When opening once at full length versus opening a prefix and syncing each scheduled slice
        const whole = await mirror.openMirror(`dev-whole-${run}`, remoteA)
        manager.setLog(`dev-split-${run}`, remoteB, headerFor(remoteB), stream, schedule[0]!)
        const split = await mirror.openMirror(`dev-split-${run}`, remoteB)
        for (const visible of schedule) {
          manager.publish(`dev-split-${run}`, remoteB, visible)
          await mirror.syncNow()
        }
        const wholeSession = harness.localSession(ctx, whole.sessionId)
        const splitSession = harness.localSession(ctx, split.sessionId)
        // Then both paths produce byte-for-byte equal event envelopes, seq cursors, surfaces and derived messages
        expect(localView(splitSession)).toEqual(localView(wholeSession))
        expect(localView(wholeSession)).toEqual(expectedLocalView(stream))
        expect(splitSession.seq).toBe(wholeSession.seq)
        expect(splitSession.surface.nodes).toEqual(wholeSession.surface.nodes)
        expect(splitSession.deriveMessages()).toEqual(wholeSession.deriveMessages())
        assertOfficialSessionValid(splitSession)
        scenariosChecked += 1
      }
      // Then all forty random schedules satisfied path independence
      expect(scenariosChecked).toBe(40)
    } finally {
      await harness.cleanup()
    }
  })

  it('operator mirroring multi-device logs with range-encoded sources, skipped refs and incremental rounds converges', async () => {
    // Given sixty-four deterministic random scenarios each pairing two devices that share the same remote id
    const harness = new OfficialHarness()
    const manager = new ControlledRemoteManager()
    const ctx = await harness.makeContext()
    const mirror = harness.makeMirror(manager, ctx, join(harness.tempDir(), 'mirrors.json'))
    try {
      const rng = createPrng(0x39f27b10)
      const localIds = new Set<string>()
      let scenariosChecked = 0
      for (let run = 0; run < 64; run += 1) {
        // Given two random streams of different lengths under two distinct aliases and identical remote id same-id
        const streamA = genEventStream(rng, rng.int(12, 42))
        const streamB = genEventStream(rng, rng.int(12, 42))
        const aliasA = `dev-a-${run}`
        const aliasB = `dev-b-${run}`
        const initialA = rng.int(0, Math.floor(streamA.length / 2))
        const initialB = rng.int(0, Math.floor(streamB.length / 2))
        manager.setLog(aliasA, 'same-id', headerFor('same-id'), streamA, initialA)
        manager.setLog(aliasB, 'same-id', headerFor('same-id'), streamB, initialB)
        // When opening both mirrors and advancing each through three to five random incremental rounds
        const openA = await mirror.openMirror(aliasA, 'same-id')
        const openB = await mirror.openMirror(aliasB, 'same-id')
        localIds.add(openA.sessionId)
        localIds.add(openB.sessionId)
        const rounds = rng.int(3, 5)
        let visA = initialA
        let visB = initialB
        for (let round = 0; round < rounds; round += 1) {
          const nextA = round === rounds - 1 ? streamA.length : rng.int(visA, streamA.length)
          const nextB = round === rounds - 1 ? streamB.length : rng.int(visB, streamB.length)
          visA = nextA
          visB = nextB
          manager.publish(aliasA, 'same-id', nextA)
          manager.publish(aliasB, 'same-id', nextB)
          await mirror.syncNow()
          expect(localView(harness.localSession(ctx, openA.sessionId))).toEqual(expectedLocalView(streamA.slice(0, nextA)))
          expect(localView(harness.localSession(ctx, openB.sessionId))).toEqual(expectedLocalView(streamB.slice(0, nextB)))
          expect(mirror.errorFor(openA.sessionId)).toBeUndefined()
          expect(mirror.errorFor(openB.sessionId)).toBeUndefined()
        }
        // Then both local official sessions converge to their exact non-ignorable event sequences
        const finalA = harness.localSession(ctx, openA.sessionId)
        const finalB = harness.localSession(ctx, openB.sessionId)
        expect(finalA.seq).toBe(expectedLocalView(streamA).length)
        expect(finalB.seq).toBe(expectedLocalView(streamB).length)
        assertOfficialSessionValid(finalA)
        assertOfficialSessionValid(finalB)
        scenariosChecked += 1
      }
      // Then all 64 scenarios and all 128 distinct local ids stayed unique and converged
      expect(scenariosChecked).toBe(64)
      expect(localIds.size).toBe(128)
    } finally {
      await harness.cleanup()
    }
  })

  it('operator hitting a malformed range-encoded batch leaves cursor and log untouched and recovers next poll', async () => {
    // Given an open mirror at remote seq 2 and a later batch whose second item has an invalid seq range
    const harness = new OfficialHarness()
    const manager = new ControlledRemoteManager()
    const ctx = await harness.makeContext()
    const registryPath = join(harness.tempDir(), 'mirrors.json')
    const mirror = harness.makeMirror(manager, ctx, registryPath)
    try {
      const initial: RawEvent[] = [
        { type: 'turn/start', seq: 0, time: 10, data: { turn: 1 } },
        { type: 'user/message', seq: 1, time: 11, data: { id: 'p1', role: 'user', content: [{ type: 'text', text: 'first' }], source: { kind: 'user' } }, surfaceOp: 'append' },
      ]
      manager.setLog('mac', 'atomic-parse', headerFor('atomic-parse'), initial)
      const opened = await mirror.openMirror('mac', 'atomic-parse')
      const session = harness.localSession(ctx, opened.sessionId)
      const beforeView = localView(session)
      const brokenBatch: RawEvent[] = [
        { type: 'user/message', seq: 2, time: 12, data: { id: 'p2', role: 'user', content: [{ type: 'text', text: 'second' }], source: { kind: 'user' } }, surfaceOp: 'append' },
        { type: 'user/message', seq: 3, time: 13, data: { id: 'p3', role: 'user', content: [{ type: 'text', text: 'bad range' }], source: { kind: 'user' } }, surfaceOp: 'append', sourceEventSeqs: [[8, 2]] },
      ]
      // When polling the broken batch and retrying via the direct sync API
      manager.publish('mac', 'atomic-parse', 4, brokenBatch)
      await mirror.syncNow()
      // Then neither item one nor item two entered the local session and neither memory nor disk cursor advanced
      expect(typeof mirror.errorFor(opened.sessionId)).toBe('string')
      expect(localView(session)).toEqual(beforeView)
      expect(session.seq).toBe(2)
      const persistedAfterFail = JSON.parse(readFileSync(registryPath, 'utf8')) as { sessions: Record<string, { remoteEventCount: number; fileVersion?: string }> }
      expect(persistedAfterFail.sessions[opened.sessionId]!.remoteEventCount).toBe(2)
      expect(persistedAfterFail.sessions[opened.sessionId]!.fileVersion).toBe('fv-1')
      await expect(mirror.syncLocalMirror(opened.sessionId)).rejects.toThrow(/sourceEventSeqs/)
      expect(localView(session)).toEqual(beforeView)
      // When the remote log fixes the bad item in place without changing fileVersion and the next poll runs
      const log = manager.logs.get('mac\0atomic-parse')!
      log.events[3] = { ...brokenBatch[1]!, sourceEventSeqs: [1, 2] }
      await mirror.syncNow()
      const fixedExpected = [...initial, brokenBatch[0]!, log.events[3]!]
      // Then the mirror clears its error and catches up to the exact repaired stream
      expect(mirror.errorFor(opened.sessionId)).toBeUndefined()
      expect(session.seq).toBe(4)
      expect(localView(session)).toEqual(expectedLocalView(fixedExpected))
      assertOfficialSessionValid(session)
      await mirror.syncNow()
      expect(session.seq).toBe(4)
    } finally {
      await harness.cleanup()
    }
  })

  it('operator failing mid-batch at prevalidation or official surface fold commits zero partial events and resumes', async () => {
    // Given an open mirror with one surface node and batches that fail at mapping prevalidation or official prepareBatch
    const harness = new OfficialHarness()
    const manager = new ControlledRemoteManager()
    const ctx = await harness.makeContext()
    const mirror = harness.makeMirror(manager, ctx, join(harness.tempDir(), 'mirrors.json'))
    try {
      const userData = (id: string, text: string) => ({ id, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } })
      const initial: RawEvent[] = [
        { type: 'user/message', seq: 0, time: 10, data: userData('s0', 'zero'), surfaceOp: 'append' },
        { type: 'turn/start', seq: 1, time: 11, data: { turn: 1 } },
      ]
      manager.setLog('mac', 'atomic-pre', headerFor('atomic-pre'), initial)
      const opened = await mirror.openMirror('mac', 'atomic-pre')
      const session = harness.localSession(ctx, opened.sessionId)
      const baseline = localView(session)
      // When batch A fails mapping prevalidation on its third item after an append candidate and an ignorable skip
      const batchA: RawEvent[] = [
        { type: 'user/message', seq: 2, time: 12, data: userData('s2', 'valid first'), surfaceOp: 'append' },
        { type: 'plugin:demo/skip-batch', seq: 3, time: 13, data: {}, ignorable: true },
        { type: 'user/message', seq: 4, time: 14, data: userData('s4', 'replace skipped'), surfaceOp: { op: 'replace', startSeq: 3, endSeq: 3 }, sourceEventSeqs: [3] },
      ]
      manager.publish('mac', 'atomic-pre', 5, batchA)
      await mirror.syncNow()
      // Then local log, skippedSeqs and remote cursor all stay at their pre-batch values
      expect(typeof mirror.errorFor(opened.sessionId)).toBe('string')
      expect(localView(session)).toEqual(baseline)
      expect(session.seq).toBe(2)
      // And after repairing the tail the full batch lands cleanly
      const fixedA: RawEvent[] = [
        batchA[0]!,
        batchA[1]!,
        { type: 'user/message', seq: 4, time: 14, data: userData('s4-ok', 'fixed pre'), surfaceOp: 'append', sourceEventSeqs: [3, 2] },
      ]
      manager.setLog('mac', 'atomic-pre', headerFor('atomic-pre'), [...initial, ...fixedA], 5)
      await mirror.syncNow()
      expect(mirror.errorFor(opened.sessionId)).toBeUndefined()
      expect(localView(session)).toEqual(expectedLocalView([...initial, ...fixedA]))
      const afterA = localView(session)
      // When batch B passes mirror prevalidation but is rejected by official surface replacementRange validation
      const batchB: RawEvent[] = [
        { type: 'user/message', seq: 5, time: 15, data: userData('s5', 'another valid'), surfaceOp: 'append' },
        { type: 'user/message', seq: 6, time: 16, data: userData('s6', 'reversed range'), surfaceOp: { op: 'replace', startSeq: 5, endSeq: 0 }, sourceEventSeqs: [0, 5] },
      ]
      manager.publish('mac', 'atomic-pre', 7, batchB)
      await mirror.syncNow()
      // Then official batch atomicity kept event 5 out of the log and the cursor did not move
      expect(typeof mirror.errorFor(opened.sessionId)).toBe('string')
      expect(localView(session)).toEqual(afterA)
      expect(session.seq).toBe(4)
      const fixedB: RawEvent[] = [
        batchB[0]!,
        { type: 'user/message', seq: 6, time: 16, data: userData('s6-ok', 'valid replace'), surfaceOp: { op: 'replace', startSeq: 0, endSeq: 0 }, sourceEventSeqs: [0] },
      ]
      manager.setLog('mac', 'atomic-pre', headerFor('atomic-pre'), [...initial, ...fixedA, ...fixedB], 7)
      await mirror.syncNow()
      // Then the repaired batch commits atomically and official log validation passes
      expect(mirror.errorFor(opened.sessionId)).toBeUndefined()
      expect(localView(session)).toEqual(expectedLocalView([...initial, ...fixedA, ...fixedB]))
      expect(session.seq).toBe(6)
      assertOfficialSessionValid(session)
    } finally {
      await harness.cleanup()
    }
  })

  it('operator surviving randomized failure positions and transient instance append failures always converges', async () => {
    // Given a fixed-seed PRNG generating batch failure modes, positions and transient append faults
    const harness = new OfficialHarness()
    const manager = new ControlledRemoteManager()
    const ctx = await harness.makeContext()
    const mirror = harness.makeMirror(manager, ctx, join(harness.tempDir(), 'mirrors.json'))
    try {
      const rng = createPrng(0x2d8e5f19)
      for (let run = 0; run < 16; run += 1) {
        // Given a clean base mirror and a fresh batch of three to six candidate events
        const alias = `fail-dev-${run}`
        const remoteId = `fail-sess-${run}`
        const batchLen = rng.int(3, 6)
        const fullStream = genEventStream(rng, 5 + batchLen)
        const baseEvents = fullStream.slice(0, 5)
        const tail = fullStream.slice(5)
        manager.setLog(alias, remoteId, headerFor(remoteId), baseEvents, baseEvents.length)
        const opened = await mirror.openMirror(alias, remoteId)
        const session = harness.localSession(ctx, opened.sessionId)
        const startSeq = session.seq
        const mode = run % 4
        const badIndex = rng.int(1, batchLen - 1)
        const badData = { id: 'bad-msg', role: 'user', content: [{ type: 'text', text: 'bad' }], source: { kind: 'user' } }
        const injected = tail.map((event, index) => {
          if (index !== badIndex || mode === 3) return event
          if (mode === 0) return { type: 'user/message', seq: event.seq, time: event.time, data: badData, surfaceOp: 'append', sourceEventSeqs: [[event.seq + 2, event.seq]] }
          if (mode === 1) return { type: 'user/message', seq: event.seq, time: event.time, data: badData, surfaceOp: 'append', sourceEventSeqs: [] }
          return { type: 'user/message', seq: event.seq, time: event.time, data: badData, surfaceOp: 'not-a-surface-op' }
        })
        let restoreAppend: (() => void) | undefined
        if (mode === 3) {
          const target = session as unknown as { append: (...args: unknown[]) => unknown }
          const protoAppend = target.append
          target.append = (..._args: unknown[]): unknown => { throw new Error('injected transient append fault') }
          restoreAppend = () => { target.append = protoAppend }
        }
        const before = localView(session)
        // When the broken or faulted batch is polled
        manager.setLog(alias, remoteId, headerFor(remoteId), [...baseEvents, ...injected], baseEvents.length + injected.length)
        try {
          await mirror.syncNow()
        } finally {
          restoreAppend?.()
        }
        // Then zero partial events entered and cursor stayed at the pre-batch cut
        expect(localView(session)).toEqual(before)
        expect(session.seq).toBe(startSeq)
        expect(typeof mirror.errorFor(opened.sessionId)).toBe('string')
        // And restoring a valid tail on the very next poll catches the mirror up to remote
        manager.setLog(alias, remoteId, headerFor(remoteId), [...baseEvents, ...tail], baseEvents.length + tail.length)
        await mirror.syncNow()
        expect(mirror.errorFor(opened.sessionId)).toBeUndefined()
        expect(localView(session)).toEqual(expectedLocalView([...baseEvents, ...tail]))
        assertOfficialSessionValid(session)
      }
      // Then all sixteen randomized failure and recovery cycles converged to remote length minus skips
      expect(harness.mirrors).toHaveLength(1)
    } finally {
      await harness.cleanup()
    }
  })
})
