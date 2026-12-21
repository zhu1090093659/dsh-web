import { describe, expect, it } from 'vitest'
import { forAll, type Prng } from '../../../shared/testing/pbt.ts'
import {
  parseSshLedgerPayload,
  trimSshLedgerPayload,
  SSH_HISTORY_LIMIT,
  SSH_LEDGER_LIMIT_BYTES,
  SSH_LEDGER_VERSION,
  type SshLedgerPayload,
  type SshPendingInstruction,
} from '../src/core/ledger.ts'
import { isTerminalRunPhase, type SshRunRecord, type SshTarget } from '../src/core/target.ts'
import {
  findRun,
  HOST_HISTORY_LIMIT,
  latestSessionId,
  liveRunOf,
  withActiveRun,
  withSettledRun,
  writeHostPayload,
  type HostSshPayload,
} from '../src/host/payload.ts'

const TEXT_CODEPOINTS = [0x24, 0x41, 0x7a, 0x20, 0x0a, 0x00a2, 0x0416, 0x2500, 0x4e2d, 0x1f600, 0x10ffff]
const RUN_PHASES = ['queued', 'running', 'succeeded', 'failed', 'cancelled', 'lost'] as const

function unicodeText(rng: Prng, min: number, max: number, prefix: string): string {
  const len = rng.int(min, max)
  let out = prefix
  for (let i = 0; i < len; i += 1) out += String.fromCodePoint(rng.pick(TEXT_CODEPOINTS))
  return out
}

function runIdOf(rng: Prng): string {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789._-'
  const len = rng.int(1, 14)
  let out = 'r'
  for (let i = 0; i < len; i += 1) out += alphabet[rng.int(0, alphabet.length - 1)]
  return out
}

function runRecord(rng: Prng): SshRunRecord {
  const record: SshRunRecord = {
    runId: runIdOf(rng),
    phase: rng.pick(RUN_PHASES),
    startedAt: rng.int(0, 2_000_000_000),
  }
  if (rng.bool(0.6)) record.finishedAt = rng.int(0, 2_000_000_000)
  if (rng.bool(0.5)) record.exitCode = rng.int(-1, 255)
  if (rng.bool(0.6)) record.sessionId = unicodeText(rng, 0, 10, 's')
  if (rng.bool(0.5)) record.bytes = rng.int(0, 1_000_000_000)
  if (rng.bool(0.5)) record.branch = unicodeText(rng, 0, 10, 'b')
  if (rng.bool(0.5)) record.summary = unicodeText(rng, 0, 16, 'm')
  if (rng.bool(0.5)) record.error = unicodeText(rng, 0, 16, 'e')
  if (rng.bool(0.4)) record.followUps = rng.int(0, 5)
  if (rng.bool(0.4)) record.executionId = unicodeText(rng, 0, 8, 'x')
  if (rng.bool(0.4)) record.lastActivityAt = rng.int(0, 2_000_000_000)
  if (rng.bool(0.4)) record.errorCode = unicodeText(rng, 0, 8, 'c')
  return record
}

function pendingOf(rng: Prng): SshPendingInstruction {
  const pending: SshPendingInstruction = {
    kind: rng.pick(['follow-up', 'rework'] as const),
    text: unicodeText(rng, 0, 24, 'q'),
    queuedAt: rng.int(0, 2_000_000_000),
  }
  if (rng.bool(0.5)) pending.resumeSessionId = unicodeText(rng, 0, 10, 's')
  return pending
}

function targetOf(rng: Prng): SshTarget {
  const workspace = rng.bool()
    ? { kind: 'in-place' as const, path: `/work/${rng.int(0, 99)}` }
    : { kind: 'git' as const, source: { kind: 'url' as const, url: 'https://example.com/repo.git' } }
  return { mode: rng.pick(['direct', 'proxy'] as const), host: 'devbox', agent: { kind: 'dsh' }, workspace }
}

function ledgerPayload(rng: Prng): SshLedgerPayload {
  const history: SshRunRecord[] = []
  const count = rng.int(0, 60)
  for (let i = 0; i < count; i += 1) history.push(runRecord(rng))
  const payload: SshLedgerPayload = { version: SSH_LEDGER_VERSION, updatedAt: rng.int(0, 2_000_000_000), history }
  if (rng.bool(0.6)) payload.target = targetOf(rng)
  if (rng.bool(0.6)) payload.activeRun = runRecord(rng)
  if (rng.bool(0.5)) payload.pending = pendingOf(rng)
  return payload
}

function hostPayload(rng: Prng): HostSshPayload {
  const { updatedAt, history, target, activeRun, pending } = ledgerPayload(rng)
  const payload: HostSshPayload = { updatedAt, history }
  if (target !== undefined) payload.target = target
  if (activeRun !== undefined) payload.activeRun = activeRun
  if (pending !== undefined) payload.pending = pending
  return payload
}

function hasLoneSurrogate(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i)
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(i + 1)
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true
      i += 1
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true
    }
  }
  return false
}

function collectStrings(value: unknown, out: string[] = []): string[] {
  if (typeof value === 'string') out.push(value)
  else if (Array.isArray(value)) for (const item of value) collectStrings(item, out)
  else if (typeof value === 'object' && value !== null) for (const item of Object.values(value)) collectStrings(item, out)
  return out
}

function randomJson(rng: Prng, depth: number): unknown {
  const kind = rng.int(0, depth <= 0 ? 3 : 5)
  if (kind === 0) return null
  if (kind === 1) return rng.bool()
  if (kind === 2) return rng.int(-100, 100)
  if (kind === 3) return rng.pick(['', 'x', 'version', 'history', '1'])
  if (kind === 4) {
    const items: unknown[] = []
    const count = rng.int(0, 3)
    for (let i = 0; i < count; i += 1) items.push(randomJson(rng, depth - 1))
    return items
  }
  const record: Record<string, unknown> = {}
  const keys = ['version', 'updatedAt', 'history', 'activeRun', 'target', 'pending', 'kind', 'text', 'queuedAt', 'resumeSessionId', 'runId', 'phase', 'startedAt', 'extra']
  const count = rng.int(0, 4)
  for (let i = 0; i < count; i += 1) record[rng.pick(keys)] = randomJson(rng, depth - 1)
  return record
}

describe('task-board ssh ledger trimming properties', () => {
  it('operator storing arbitrary history and Unicode text gets a strictly under-ceiling payload with intact characters', () => {
    // Given arbitrary payloads with up to 60 history runs, targets, active runs and pending instructions
    const gen = { generate: (rng: Prng) => ledgerPayload(rng) }
    // When trimming under the default ceiling and under a tight 2048-byte budget
    const report = forAll(gen, (payload) => {
      const trimmed = trimSshLedgerPayload(payload)
      const tight = trimSshLedgerPayload(payload, { maxBytes: 2048, maxHistory: 5 })
      // Then both stay strictly under their budgets, keep the newest history and never split a surrogate pair
      expect(new TextEncoder().encode(JSON.stringify(trimmed)).length).toBeLessThan(SSH_LEDGER_LIMIT_BYTES)
      expect(new TextEncoder().encode(JSON.stringify(tight)).length).toBeLessThan(2048)
      expect(trimmed.history.length).toBeLessThanOrEqual(SSH_HISTORY_LIMIT)
      expect(tight.history.length).toBeLessThanOrEqual(5)
      expect(trimmed.version).toBe(SSH_LEDGER_VERSION)
      expect(trimmed.updatedAt).toBe(payload.updatedAt)
      expect(tight.updatedAt).toBe(payload.updatedAt)
      expect(parseSshLedgerPayload(trimmed).ok).toBe(true)
      expect(parseSshLedgerPayload(tight).ok).toBe(true)
      for (const text of collectStrings(trimmed)) expect(hasLoneSurrogate(text)).toBe(false)
      for (const text of collectStrings(tight)) expect(hasLoneSurrogate(text)).toBe(false)
    }, { seed: 0x5c101, runs: 200 })
    expect(report.passed).toBe(200)
  })

  it('operator reading arbitrary unknown payload values gets a diagnostic or an idempotently parsable payload', () => {
    // Given arbitrary JSON values with payload-like keys and random versions
    const gen = {
      generate(rng: Prng) {
        const value = randomJson(rng, 2)
        if (typeof value === 'object' && value !== null && !Array.isArray(value) && rng.bool(0.8)) {
          const record = value as Record<string, unknown>
          if (rng.bool(0.85)) record.version = 1
          if (rng.bool(0.85)) record.updatedAt = rng.int(0, 1000)
          if (rng.bool(0.6)) record.history = [randomJson(rng, 1), randomJson(rng, 1)]
        }
        return value
      },
    }
    // When parsing each value twice when it is accepted
    const report = forAll(gen, (value) => {
      const result = parseSshLedgerPayload(value)
      // Then failures are structured diagnostics and accepted payloads re-parse identically
      expect(typeof result.ok).toBe('boolean')
      if (!result.ok) {
        expect(result.errors.length).toBeGreaterThan(0)
        for (const issue of result.errors) {
          expect(typeof issue.path).toBe('string')
          expect(typeof issue.message).toBe('string')
        }
      } else {
        expect(result.value.version).toBe(SSH_LEDGER_VERSION)
        const again = parseSshLedgerPayload(result.value)
        expect(again.ok).toBe(true)
        if (again.ok) expect(again.value).toEqual(result.value)
      }
    }, { seed: 0x5c102, runs: 400 })
    expect(report.passed).toBe(400)
  })

  it('operator reading a payload with one bad history entry or an unknown pending member keeps the rest', () => {
    // Given arbitrary valid runs and an unknown pending member
    const gen = { generate: (rng: Prng) => ({ first: runRecord(rng), second: runRecord(rng) }) }
    // When parsing payloads carrying an invalid history entry and an extended pending object
    const report = forAll(gen, ({ first, second }) => {
      const withBadHistory = parseSshLedgerPayload({
        version: 1,
        updatedAt: 10,
        history: [first, { runId: 'bad', phase: 'invented', startedAt: 1 }, second],
      })
      const withExtendedPending = parseSshLedgerPayload({
        version: 1,
        updatedAt: 10,
        history: [],
        pending: { kind: 'follow-up', text: 'next', queuedAt: 5, extra: true },
      })
      const withValidPending = parseSshLedgerPayload({
        version: 1,
        updatedAt: 10,
        history: [],
        pending: { kind: 'rework', text: 'again', queuedAt: 5 },
      })
      // Then malformed history is skipped and the pending instruction is dropped rather than guessed
      expect(withBadHistory.ok).toBe(true)
      if (withBadHistory.ok) {
        expect(withBadHistory.value.history.map(record => record.runId)).toEqual([first.runId, second.runId])
      }
      expect(withExtendedPending.ok).toBe(true)
      if (withExtendedPending.ok) expect(withExtendedPending.value.pending).toBeUndefined()
      expect(withValidPending.ok).toBe(true)
      if (withValidPending.ok) expect(withValidPending.value.pending?.text).toBe('again')
    }, { seed: 0x5c103, runs: 200 })
    expect(report.passed).toBe(200)
  })
})

describe('task-board ssh payload bookkeeping properties', () => {
  it('operator settling a run removes the active slot, dedupes history by run id and keeps the bounded newest window', () => {
    // Given arbitrary host payloads and a run to settle
    const gen = { generate: (rng: Prng) => ({ payload: hostPayload(rng), run: runRecord(rng) }) }
    // When settling the run and asking for it back
    const report = forAll(gen, ({ payload, run }) => {
      const beforeHistory = payload.history.map(record => record.runId)
      const beforeActive = payload.activeRun
      const settled = withSettledRun(payload, run)
      const expectedHistory = [...payload.history.filter(record => record.runId !== run.runId), run].slice(-HOST_HISTORY_LIMIT)
      // Then the active slot is gone, history carries the run once and the input payload is untouched
      expect(Object.prototype.hasOwnProperty.call(settled, 'activeRun')).toBe(false)
      expect(settled.history).toEqual(expectedHistory)
      expect(settled.history.length).toBeLessThanOrEqual(HOST_HISTORY_LIMIT)
      expect(settled.history.filter(record => record.runId === run.runId)).toHaveLength(1)
      expect(withSettledRun(settled, run).history).toEqual(settled.history)
      expect(payload.history.map(record => record.runId)).toEqual(beforeHistory)
      expect(payload.activeRun).toEqual(beforeActive)
      expect(findRun(settled, run.runId)?.runId).toBe(run.runId)
      expect(findRun(payload, `${run.runId}~unknown`)).toBeUndefined()
    }, { seed: 0x5c104, runs: 250 })
    expect(report.passed).toBe(250)
  })

  it('operator reading live state and the latest session observes only non-terminal active runs and non-empty sessions', () => {
    // Given arbitrary host payloads and a replacement active run
    const gen = { generate: (rng: Prng) => ({ payload: hostPayload(rng), run: runRecord(rng) }) }
    // When reading liveRunOf and latestSessionId
    const report = forAll(gen, ({ payload, run }) => {
      const expectedLive = payload.activeRun === undefined || isTerminalRunPhase(payload.activeRun.phase)
        ? undefined
        : payload.activeRun
      const candidates = [...payload.history, ...(payload.activeRun === undefined ? [] : [payload.activeRun])]
      let expectedSession: string | undefined
      for (let index = candidates.length - 1; index >= 0; index -= 1) {
        const sessionId = candidates[index]?.sessionId
        if (sessionId !== undefined && sessionId !== '') {
          expectedSession = sessionId
          break
        }
      }
      // Then a terminal active run is never live and the latest session is the last non-empty id
      expect(liveRunOf(payload)).toEqual(expectedLive)
      expect(latestSessionId(payload)).toBe(expectedSession)
      const activated = withActiveRun(payload, run)
      expect(activated.activeRun).toEqual(run)
      expect(activated.history).toEqual(payload.history)
    }, { seed: 0x5c105, runs: 250 })
    expect(report.passed).toBe(250)
  })

  it('operator writing a host payload keeps cleared members explicit and survives a JSON round-trip under the ceiling', () => {
    // Given arbitrary host payloads and write instants
    const gen = { generate: (rng: Prng) => ({ payload: hostPayload(rng), now: rng.int(0, 2_000_000_000) }) }
    // When serializing and parsing the host payload back
    const report = forAll(gen, ({ payload, now }) => {
      const written = writeHostPayload(payload, now)
      const roundTripped: unknown = JSON.parse(JSON.stringify(written))
      const parsed = parseSshLedgerPayload(roundTripped)
      // Then cleared members are present as keys and the parsed payload stays within limits
      expect(Object.prototype.hasOwnProperty.call(written, 'target')).toBe(true)
      expect(Object.prototype.hasOwnProperty.call(written, 'activeRun')).toBe(true)
      expect(Object.prototype.hasOwnProperty.call(written, 'pending')).toBe(true)
      expect(parsed.ok).toBe(true)
      if (parsed.ok) {
        expect(parsed.value.version).toBe(SSH_LEDGER_VERSION)
        expect(parsed.value.updatedAt).toBe(now)
        expect(parsed.value.history.length).toBeLessThanOrEqual(HOST_HISTORY_LIMIT)
        expect(new TextEncoder().encode(JSON.stringify(parsed.value)).length).toBeLessThan(SSH_LEDGER_LIMIT_BYTES)
      }
    }, { seed: 0x5c106, runs: 250 })
    expect(report.passed).toBe(250)
  })
})