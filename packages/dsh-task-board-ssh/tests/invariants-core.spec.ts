/**
 * Invariant register proofs for the task-board SSH core: shell quoting, run ids,
 * untrusted target/action/ledger parsing and the ledger byte budget.
 */
import { describe, expect, it } from 'vitest'
import { forAll, type Prng } from '../../../shared/testing/pbt.ts'
import { posixShellAvailable, runPosixSh } from '../../../shared/testing/posix-shell.ts'
import { parseSshActionRequest, SSH_ACTION_NAMES } from '../src/core/action.ts'
import {
  composeDraftPayload,
  parseSshLedgerPayload,
  SSH_BRANCH_MAX_LENGTH,
  SSH_ERROR_MAX_LENGTH,
  SSH_PENDING_TEXT_MAX_LENGTH,
  SSH_SESSION_ID_MAX_LENGTH,
  SSH_SUMMARY_MAX_LENGTH,
  trimSshLedgerPayload,
  type SshLedgerPayload,
} from '../src/core/ledger.ts'
import { isRunId, parseLauncherStatus, runDirectory, runFilePath } from '../src/core/launcher.ts'
import { shellJoin, shellQuote } from '../src/core/shell.ts'
import { parseSshRunRecord, parseSshTarget, type SshRunRecord, type SshTarget } from '../src/core/target.ts'

const TERMINAL_PHASES = ['queued', 'running', 'succeeded', 'failed', 'cancelled', 'lost'] as const
const AGENT_KINDS = ['dsh', 'claude', 'codex', 'custom'] as const
const RUN_ID_CHARS = /^[A-Za-z0-9._-]+$/

function hasGitRefForbidden(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index)
    if (code <= 0x20 || code === 0x7f) return true
  }
  return /[~^:?*[\\]/.test(value)
}

function jsonBytes(value: unknown): number {
  return new TextEncoder().encode(JSON.stringify(value)).length
}

function codePointLength(text: string): number {
  return [...text].length
}

function hasLoneSurrogate(text: string): boolean {
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index)
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(index + 1)
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true
      index += 1
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true
    }
  }
  return false
}

function collectStrings(value: unknown, out: string[] = []): string[] {
  if (typeof value === 'string') out.push(value)
  else if (Array.isArray(value)) for (const item of value) collectStrings(item, out)
  else if (typeof value === 'object' && value !== null) {
    for (const item of Object.values(value)) collectStrings(item, out)
  }
  return out
}

type Json = null | boolean | number | string | Json[] | { [key: string]: Json }

const JSON_KEYS = ['mode', 'host', 'agent', 'workspace', 'kind', 'url', 'base', 'workspaceId', 'path', 'command', 'resumeCommand', 'extra', 'version', 'updatedAt', 'history', 'activeRun', 'target', 'pending', 'runId', 'phase', 'startedAt', 'action', 'extensionId', 'taskId', 'payload', 'text', 'instructions', 'offset']
const JSON_STRINGS = ['', ' ', 'dsh', 'claude', 'codex', 'custom', 'direct', 'proxy', 'in-place', 'git', 'url', 'workspace', 'build-box', '/abs/path', 'rel/path', 'main', 'a..b', '--upload-pack=x', 'x y', 'a\u0000b', 'x.lock', '@{', '~x', 'follow-up', 'rework']

function randomJson(rng: Prng, depth: number): Json {
  const leaf = rng.int(0, 5)
  if (depth <= 0 || leaf < 3) {
    switch (rng.int(0, 4)) {
      case 0: return null
      case 1: return rng.bool()
      case 2: return rng.int(-5, 5)
      case 3: return rng.pick(JSON_STRINGS)
      default: return rng.pick(['/', 'dsh', 'x', 'run-1'])
    }
  }
  if (leaf === 3) {
    const items: Json[] = []
    const count = rng.int(0, 4)
    for (let index = 0; index < count; index += 1) items.push(randomJson(rng, depth - 1))
    return items
  }
  const obj: Record<string, Json> = {}
  const count = rng.int(0, 5)
  for (let index = 0; index < count; index += 1) obj[rng.pick(JSON_KEYS)] = randomJson(rng, depth - 1)
  return obj
}

const HOSTS = ['build-box', 'a.b-c_d', 'A1', '-bad', 'a b', 'a/b', '', 'a'.repeat(129)]
const MODES = ['direct', 'proxy', 'other']
const RUN_IDS = ['r1', 'run-2', 'a.b_c', '.', '..', 'a/b', 'a b', '', 'a'.repeat(129), 'ok'.repeat(64)]
const PHASES = ['queued', 'running', 'succeeded', 'failed', 'cancelled', 'lost', 'bogus']
const URLS = ['https://example.com/team/repo.git', 'git@example.com:team/repo.git', '--upload-pack=touch /x', ' -x', 'a b', 'a\u0000b', 'x..y']
const BASES = ['main', 'release/2.0', '--upload-pack=x', '-b', '-', 'a..b', 'x.lock', '/abs', 'a b', 'a@{b}', 'feature/one-two']

function randomAgent(rng: Prng): unknown {
  const kind = rng.pick([...AGENT_KINDS, 'other'])
  const agent: Record<string, unknown> = { kind }
  if (rng.bool()) agent.command = rng.pick(['', 'run {{prompt}}', 'x', '  '])
  if (rng.bool()) agent.resumeCommand = rng.pick(['resume {{sessionId}}', '', 'y'])
  if (rng.bool()) agent.extra = 'x'
  return agent
}

function randomWorkspace(rng: Prng): unknown {
  const kind = rng.pick(['in-place', 'git', 'other'])
  if (kind === 'in-place') {
    return { kind, path: rng.pick(['/work/dir', '/abs path', 'relative/path', '/a\u0000b', '/a\nb', '']) }
  }
  if (kind === 'git') {
    const sourceKind = rng.pick(['url', 'workspace', 'other'])
    if (sourceKind === 'url') {
      const source: Record<string, unknown> = { kind: 'url', url: rng.pick(URLS) }
      if (rng.bool()) source.base = rng.pick(BASES)
      return { kind, source }
    }
    if (sourceKind === 'workspace') return { kind, source: { kind: 'workspace', workspaceId: rng.pick(['ws1', '']) } }
    return { kind, source: { kind: 'nope' } }
  }
  return { kind }
}

function randomTarget(rng: Prng): unknown {
  const target: Record<string, unknown> = {
    mode: rng.pick(MODES),
    host: rng.pick(HOSTS),
    agent: randomAgent(rng),
    workspace: randomWorkspace(rng),
  }
  if (rng.bool()) target.extra = 'x'
  return target
}

function randomText(rng: Prng, maxLength: number): string {
  const pieces = ['a', 'Z', '0', ' ', '\n', '中', 'é', String.fromCodePoint(0x1d11e)]
  let text = ''
  const length = rng.int(0, maxLength)
  for (let index = 0; index < length; index += 1) text += rng.pick(pieces)
  return text
}

function randomRunRecord(rng: Prng, validOnly: boolean): SshRunRecord {
  const runId = validOnly ? rng.pick(['r1', 'run-2', 'a.b_c']) : rng.pick(RUN_IDS)
  const record: Record<string, unknown> = {
    runId: validOnly ? runId : runId.slice(0, 128),
    phase: validOnly ? rng.pick([...TERMINAL_PHASES]) : rng.pick(PHASES),
    startedAt: rng.int(0, 2 ** 40),
  }
  if (!validOnly && rng.bool()) {
    record.startedAt = rng.pick([-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])
  }
  if (rng.bool()) record.finishedAt = rng.int(0, 2 ** 40)
  if (rng.bool()) record.exitCode = rng.int(-1, 255)
  if (rng.bool()) record.bytes = rng.int(0, 1_000_000)
  if (rng.bool()) record.followUps = rng.int(0, 5)
  if (rng.bool()) record.lastActivityAt = rng.int(0, 2 ** 40)
  if (rng.bool() || !validOnly) record.summary = randomText(rng, validOnly ? 700 : 40)
  if (rng.bool() || !validOnly) record.branch = randomText(rng, validOnly ? 300 : 40)
  if (rng.bool() || !validOnly) record.error = randomText(rng, validOnly ? 700 : 40)
  if (rng.bool()) record.sessionId = randomText(rng, validOnly ? 300 : 40)
  if (rng.bool()) record.executionId = randomText(rng, validOnly ? 200 : 40)
  if (rng.bool()) record.errorCode = randomText(rng, validOnly ? 100 : 40)
  if (!validOnly && rng.bool()) record[rng.pick(['extra', 'unknown'])] = 'x'
  return record as unknown as SshRunRecord
}

function randomLedgerCase(rng: Prng): { payload: SshLedgerPayload; maxBytes: number; maxHistory: number } {
  const history: SshRunRecord[] = []
  const count = rng.int(0, 5)
  for (let index = 0; index < count; index += 1) history.push(randomRunRecord(rng, true))
  const payload: SshLedgerPayload = {
    version: 1,
    updatedAt: rng.int(0, 2 ** 40),
    history,
  }
  if (rng.bool()) {
    payload.target = (parseSshTarget({
      mode: 'direct',
      host: 'build-box',
      agent: { kind: 'dsh' },
      workspace: { kind: 'in-place', path: '/work/dir' },
    }) as { ok: true; value: SshTarget }).value
  }
  if (rng.bool()) payload.activeRun = randomRunRecord(rng, true)
  if (rng.bool()) {
    const pending: SshLedgerPayload['pending'] = {
      kind: rng.pick(['follow-up', 'rework'] as const),
      text: randomText(rng, 4200),
      queuedAt: rng.int(0, 2 ** 40),
    }
    if (rng.bool()) pending.resumeSessionId = randomText(rng, 250)
    payload.pending = pending
  }
  return { payload, maxBytes: rng.int(256, 2048), maxHistory: rng.int(0, 6) }
}

describe.skipIf(!posixShellAvailable)('remote shell word invariants', () => {
  it('operator quoting every short word over shell metacharacters gets back identical bytes from a real sh', () => {
    // Given the exhaustive domain of words up to length three over the shell-special alphabet
    const alphabet = ['a', "'", '"', '$', String.fromCharCode(96), '\\', '\n', ' ', ';', '|', '*', '\t']
    const values: string[] = ['']
    for (const one of alphabet) values.push(one)
    for (const one of alphabet) for (const two of alphabet) values.push(one + two)
    for (const one of alphabet) for (const two of alphabet) for (const three of alphabet) values.push(one + two + three)

    // When every value is quoted as one POSIX word and expanded by sh
    const script = "printf '%s\\0' " + values.map(shellQuote).join(' ')
    const result = runPosixSh(script)
    expect(result.status).toBe(0)
    const pieces = result.stdout.toString('utf8').split('\0')
    pieces.pop()

    // Then sh returns one word per value with identical bytes
    expect(values).toHaveLength(1 + 12 + 144 + 1728)
    expect(pieces).toEqual(values)
  })

  it('operator joining words hands each value to sh as its own word, and a NUL word is refused', () => {
    // Given word lists mixing spaces, quotes, substitutions and emptiness
    const groups = [
      ['a b', "c'd"],
      ['$HOME', String.fromCharCode(96) + 'id' + String.fromCharCode(96)],
      ['', 'x', '*'],
    ]

    // When the joined list is expanded by a real sh
    const expanded = groups.map((group) => {
      const script = "printf '%s\\0' " + shellJoin(group)
      const result = runPosixSh(script)
      expect(result.status).toBe(0)
      const pieces = result.stdout.toString('utf8').split('\0')
      pieces.pop()
      return pieces
    })

    // Then each list expands to exactly its words and NUL is rejected before quoting
    expect(expanded).toEqual(groups)
    expect(shellJoin([])).toBe('')
    expect(() => shellQuote('a\u0000b')).toThrow(RangeError)
  })
})

describe('run id path-segment invariants', () => {
  it('operator supplying every short run id over path punctuation gets only single safe path segments accepted', () => {
    // Given the exhaustive domain of run ids up to length three over path and shell punctuation
    const alphabet = ['a', 'b', 'Z', '0', '.', '_', '-', '/', '\\', ' ', '\u0000', ':', '@']
    const candidates: string[] = ['']
    for (const one of alphabet) candidates.push(one)
    for (const one of alphabet) for (const two of alphabet) candidates.push(one + two)
    for (const one of alphabet) for (const two of alphabet) for (const three of alphabet) candidates.push(one + two + three)

    // When each candidate is tested for acceptance and path construction
    const accepted: string[] = []
    const rejected: string[] = []
    for (const candidate of candidates) {
      if (isRunId(candidate)) {
        accepted.push(candidate)
        expect(candidate).not.toBe('.')
        expect(candidate).not.toBe('..')
        expect(candidate.includes('\u0000')).toBe(false)
        expect(/[\\/\s:]/.test(candidate)).toBe(false)
        expect(candidate.length).toBeLessThanOrEqual(128)
        expect(runDirectory('/state', candidate)).toBe('/state/runs/' + candidate)
      } else {
        rejected.push(candidate)
        expect(() => runDirectory('/state', candidate)).toThrow(RangeError)
        expect(() => runFilePath('/state', candidate, 'spec.json')).toThrow(RangeError)
      }
    }

    // Then the accepted set is exactly the non-empty single segments of the allowed alphabet
    expect(accepted.length).toBeGreaterThan(0)
    expect(rejected).toContain('..')
    expect(rejected).toContain('a/b')
    expect(rejected).toContain('a\\b')
    expect(rejected).toContain('')
  })

  it('operator handing over a run id at the length boundary gets exactly 1..128 accepted', () => {
    // Given ids just below, at and above the cap
    const ids = ['a'.repeat(127), 'a'.repeat(128), 'a'.repeat(129)]

    // When each is checked
    const verdicts = ids.map(isRunId)

    // Then only the 128-character id is accepted and path building agrees
    expect(verdicts).toEqual([true, true, false])
    expect(runDirectory('/state', ids[1]!)).toBe('/state/runs/' + ids[1])
    expect(() => runDirectory('/state', ids[2]!)).toThrow(RangeError)
  })
})

describe('execution target parsing invariants', () => {
  it('operator handing over arbitrary structured values gets a diagnostic instead of an exception', () => {
    // Given arbitrary nested JSON-like values
    const gen = { generate: (rng: Prng) => [randomJson(rng, 2), randomJson(rng, 1), randomTarget(rng)] as const }

    // When each value is parsed as a target, a run record, an action or a ledger payload
    const report = forAll(gen, ([value]) => {
      const target = parseSshTarget(value)
      const record = parseSshRunRecord(value)
      const action = parseSshActionRequest(value)
      const ledger = parseSshLedgerPayload(value)
      for (const result of [target, record, action, ledger]) {
        if (!result.ok) {
          expect(result.errors.length).toBeGreaterThan(0)
          for (const issue of result.errors) expect(issue.message.length).toBeGreaterThan(0)
        }
      }
    }, { seed: 0x7a09e1, runs: 300 })

    // Then every parser returns a verdict with non-empty diagnostics on refusal
    expect(report.passed).toBe(300)
  })

  it('operator pinning any accepted target gets only values that pass the safety conditions', () => {
    // Given randomly shaped targets with mixed valid and hostile fields
    const gen = { generate: (rng: Prng) => randomTarget(rng) }

    // When each target is parsed
    const report = forAll(gen, (value) => {
      const result = parseSshTarget(value)
      if (!result.ok) {
        expect(result.errors.length).toBeGreaterThan(0)
        return
      }
      const parsed = result.value
      expect(['direct', 'proxy']).toContain(parsed.mode)
      expect(parsed.host.length).toBeGreaterThan(0)
      expect(parsed.host.length).toBeLessThanOrEqual(128)
      expect(/[^A-Za-z0-9._-]/.test(parsed.host)).toBe(false)
      expect(AGENT_KINDS).toContain(parsed.agent.kind)
      if (parsed.agent.kind === 'custom') {
        expect(typeof parsed.agent.command === 'string' && parsed.agent.command.length > 0).toBe(true)
      } else {
        expect(parsed.agent.command).toBeUndefined()
        expect(parsed.agent.resumeCommand).toBeUndefined()
      }
      if (parsed.workspace.kind === 'in-place') {
        expect(parsed.workspace.path.startsWith('/')).toBe(true)
        expect(parsed.workspace.path.includes('\u0000')).toBe(false)
        expect(/[\n\r]/.test(parsed.workspace.path)).toBe(false)
      } else {
        const source = parsed.workspace.source
        if (source.kind === 'url') {
          expect(source.url.startsWith('-')).toBe(false)
          expect(/\s/.test(source.url)).toBe(false)
          expect(source.url.includes('\u0000')).toBe(false)
          if (source.base !== undefined) {
            expect(source.base.startsWith('-')).toBe(false)
            expect(source.base.includes('..')).toBe(false)
            expect(source.base.includes('@{')).toBe(false)
            expect(source.base.endsWith('.lock')).toBe(false)
            expect(hasGitRefForbidden(source.base)).toBe(false)
          }
        } else {
          expect(source.kind).toBe('workspace')
          expect(source.workspaceId.length).toBeGreaterThan(0)
          expect(source.workspaceId.includes('\u0000')).toBe(false)
        }
      }
    }, { seed: 0x7a09e2, runs: 400 })

    // Then accepted targets always satisfy the documented invariants
    expect(report.passed).toBe(400)
  })

  it('operator pinning git sources gets the option-injection refusal before the whitespace refusal', () => {
    // Given a finite table of hostile and ordinary git sources
    const base = { mode: 'direct', host: 'build-box', agent: { kind: 'dsh' } }
    const target = (source: Record<string, unknown>) => ({ ...base, workspace: { kind: 'git', source } })
    const optionCases = ['--upload-pack=touch /x', '-oProxyCommand=x', '--', '-']
    const whitespaceCases = ['  --upload-pack=x', '\t--upload-pack=x', '\n-x', '\u00a0--x', 'a b']
    const nulCases = ['https://x\u0000y']
    const badBases = ['--upload-pack=x', '-b', '-', 'a..b', 'x.lock', '/abs', 'a b', 'a@{b}', 'a~b', 'a^b', 'a:b', 'a\\b']
    const goodBases = ['main', 'release/2.0', 'feature/one-two', 'v1.2.3']

    // When each target is parsed
    const optionVerdicts = optionCases.map((url) => parseSshTarget(target({ kind: 'url', url })))
    const whitespaceVerdicts = whitespaceCases.map((url) => parseSshTarget(target({ kind: 'url', url })))
    const nulVerdicts = nulCases.map((url) => parseSshTarget(target({ kind: 'url', url })))
    const baseVerdicts = badBases.map((item) => parseSshTarget(target({ kind: 'url', url: 'https://example.com/r.git', base: item })))
    const goodVerdicts = goodBases.map((item) => parseSshTarget(target({ kind: 'url', url: 'https://example.com/r.git', base: item })))

    // Then each refusal lands on the right field with the right reason
    for (const verdict of optionVerdicts) {
      expect(verdict).toEqual({ ok: false, errors: [{ path: 'workspace.source.url', message: 'must not start with "-": git reads a leading dash as an option, not as a word' }] })
    }
    for (const verdict of whitespaceVerdicts) {
      expect(verdict).toEqual({ ok: false, errors: [{ path: 'workspace.source.url', message: 'must not contain whitespace' }] })
    }
    for (const verdict of nulVerdicts) {
      expect(verdict).toEqual({ ok: false, errors: [{ path: 'workspace.source.url', message: 'must not contain NUL bytes' }] })
    }
    for (const verdict of baseVerdicts) {
      expect(verdict.ok).toBe(false)
      if (!verdict.ok) {
        expect(verdict.errors).toHaveLength(1)
        expect(verdict.errors[0]!.path).toBe('workspace.source.base')
      }
    }
    for (const verdict of goodVerdicts) expect(verdict.ok).toBe(true)
  })
})

describe('run record, action and ledger parsing invariants', () => {
  it('operator reading random run records gets either a record that obeys the field domain or diagnostics', () => {
    // Given random run records with mixed valid and invalid fields
    const gen = { generate: (rng: Prng) => randomRunRecord(rng, rng.bool(0.3)) }

    // When each record is parsed
    const report = forAll(gen, (record) => {
      const parsed = parseSshRunRecord(record)
      if (!parsed.ok) {
        expect(parsed.errors.length).toBeGreaterThan(0)
        return
      }
      const value = parsed.value
      expect(TERMINAL_PHASES).toContain(value.phase)
      expect(value.startedAt).toBeTypeOf('number')
      expect(Number.isFinite(value.startedAt)).toBe(true)
      expect(value.runId.length).toBeGreaterThan(0)
      expect(value.runId.length).toBeLessThanOrEqual(128)
      expect(RUN_ID_CHARS.test(value.runId)).toBe(true)
      expect(value.runId).not.toBe('.')
      expect(value.runId).not.toBe('..')
      for (const numeric of [value.finishedAt, value.exitCode, value.bytes, value.followUps, value.lastActivityAt]) {
        if (numeric === undefined) continue
        expect(Number.isFinite(numeric)).toBe(true)
      }
      for (const text of [value.sessionId, value.branch, value.summary, value.error, value.executionId, value.errorCode]) {
        if (text === undefined) continue
        expect(text.length).toBeLessThanOrEqual(2048)
      }
    }, { seed: 0x7a09e3, runs: 400 })

    // Then every accepted record stays inside the declared domain
    expect(report.passed).toBe(400)
  })

  it('operator sending random action envelopes gets only accepted requests whose payload matches the action', () => {
    // Given random action envelopes over the known names and payload shapes
    const gen = {
      generate: (rng: Prng): unknown => {
        const envelope: Record<string, unknown> = {
          extensionId: rng.pick(['ssh', 'ssh', 'other']),
          action: rng.pick([...SSH_ACTION_NAMES, 'bogus', '', undefined]),
          taskId: rng.pick([undefined, '', '  ', 't1', 't 2', 't'.repeat(129), 42]),
        }
        const payloads: unknown[] = [
          undefined,
          {},
          { text: 'hi' },
          { text: '' },
          { text: '  ' },
          { instructions: 'do it' },
          { target: randomTarget(rng) },
          { runId: 'run-1' },
          { offset: 0 },
          { offset: -1 },
          { offset: 1.5 },
          { text: 'x', extra: 1 },
          [],
          'x',
        ]
        envelope.payload = rng.pick(payloads)
        if (rng.bool(0.15)) envelope.extra = 'x'
        return envelope
      },
    }

    // When each envelope is parsed
    const report = forAll(gen, (value) => {
      const parsed = parseSshActionRequest(value)
      if (!parsed.ok) {
        expect(parsed.errors.length).toBeGreaterThan(0)
        for (const issue of parsed.errors) expect(issue.message.length).toBeGreaterThan(0)
        return
      }
      const request = parsed.value
      expect(SSH_ACTION_NAMES).toContain(request.action)
      if (request.action !== 'refresh') {
        expect(request.taskId.length).toBeGreaterThan(0)
        expect(request.taskId.length).toBeLessThanOrEqual(128)
        expect(/\s/.test(request.taskId)).toBe(false)
      }
      if (request.action === 'follow-up') {
        expect(request.text.trim().length).toBeGreaterThan(0)
        expect(request.text.length).toBeLessThanOrEqual(4000)
      }
      if (request.action === 'rework') {
        expect(request.instructions.trim().length).toBeGreaterThan(0)
        expect(request.instructions.length).toBeLessThanOrEqual(4000)
      }
      if (request.action === 'refresh') {
        if (request.offset !== undefined) {
          expect(Number.isInteger(request.offset)).toBe(true)
          expect(request.offset).toBeGreaterThanOrEqual(0)
        }
      }
    }, { seed: 0x7a09e4, runs: 400 })

    // Then every accepted action obeys its own payload contract
    expect(report.passed).toBe(400)
  })

  it('operator reading a ledger payload that parsed once gets the same payload back on re-parse', () => {
    // Given random ledger-shaped values including malformed entries
    const gen = {
      generate: (rng: Prng): unknown => {
        if (rng.bool(0.3)) return randomJson(rng, 2)
        const history: unknown[] = []
        const count = rng.int(0, 4)
        for (let index = 0; index < count; index += 1) history.push(randomRunRecord(rng, rng.bool(0.5)))
        const payload: Record<string, unknown> = {
          version: rng.pick([1, 1, 2, '1']),
          updatedAt: rng.pick([0, 1, Number.NaN, '1']),
          history,
        }
        if (rng.bool()) payload.activeRun = randomRunRecord(rng, rng.bool(0.5))
        if (rng.bool()) payload.target = randomTarget(rng)
        if (rng.bool()) {
          payload.pending = rng.pick([
            { kind: 'follow-up', text: 'more', queuedAt: 5 },
            { kind: 'rework', text: 'again', queuedAt: 6, resumeSessionId: 's1' },
            { kind: 'follow-up', text: 'x', queuedAt: 7, extra: 1 },
            { kind: 'other', text: 'x', queuedAt: 7 },
            { kind: 'follow-up', text: '   ', queuedAt: 7 },
            { kind: 'follow-up', text: 'x', queuedAt: Number.NaN },
          ])
        }
        return payload
      },
    }

    // When each value is parsed twice
    const report = forAll(gen, (value) => {
      const first = parseSshLedgerPayload(value)
      if (!first.ok) {
        expect(first.errors.length).toBeGreaterThan(0)
        return
      }
      expect(first.value.version).toBe(1)
      expect(Number.isFinite(first.value.updatedAt)).toBe(true)
      for (const entry of first.value.history) expect(parseSshRunRecord(entry).ok).toBe(true)
      const second = parseSshLedgerPayload(first.value)
      expect(second.ok).toBe(true)
      if (second.ok) expect(second.value).toEqual(first.value)
      if (first.value.pending !== undefined) {
        expect(['follow-up', 'rework']).toContain(first.value.pending.kind)
        expect(first.value.pending.text.trim().length).toBeGreaterThan(0)
        expect(first.value.pending.text.length).toBeLessThanOrEqual(SSH_PENDING_TEXT_MAX_LENGTH)
        expect(Number.isFinite(first.value.pending.queuedAt)).toBe(true)
      }
    }, { seed: 0x7a09e5, runs: 400 })

    // Then parsing is total and idempotent on every accepted payload
    expect(report.passed).toBe(400)
  })
})

describe('ledger payload budget invariants', () => {
  it('operator trimming any random payload gets a bounded, parseable, idempotent result', () => {
    // Given random payloads with long multi-byte text, history and a pending instruction
    const gen = { generate: (rng: Prng) => randomLedgerCase(rng) }

    // When each payload is trimmed to a random budget and history cap
    const report = forAll(gen, ({ payload, maxBytes, maxHistory }) => {
      const out = trimSshLedgerPayload(payload, { maxBytes, maxHistory })

      // Then the serialized result is strictly under the budget
      expect(jsonBytes(out)).toBeLessThan(maxBytes)
      expect(out.version).toBe(1)
      expect(out.updatedAt).toBe(payload.updatedAt)

      // And history is a bounded suffix of the input
      expect(out.history.length).toBeLessThanOrEqual(maxHistory)
      const expectedIds = payload.history.slice(payload.history.length - out.history.length).map(entry => entry.runId)
      expect(out.history.map(entry => entry.runId)).toEqual(expectedIds)

      // And every retained run stays inside its field caps without splitting a surrogate pair
      const runs = out.activeRun === undefined ? out.history : [...out.history, out.activeRun]
      for (const run of runs) {
        expect(codePointLength(run.runId)).toBeLessThanOrEqual(128)
        expect(run.sessionId === undefined || codePointLength(run.sessionId) <= SSH_SESSION_ID_MAX_LENGTH).toBe(true)
        expect(run.branch === undefined || codePointLength(run.branch) <= SSH_BRANCH_MAX_LENGTH).toBe(true)
        expect(run.summary === undefined || codePointLength(run.summary) <= SSH_SUMMARY_MAX_LENGTH).toBe(true)
        expect(run.error === undefined || codePointLength(run.error) <= SSH_ERROR_MAX_LENGTH).toBe(true)
        expect(run.errorCode === undefined || codePointLength(run.errorCode) <= 64).toBe(true)
      }
      if (out.pending !== undefined) {
        expect(codePointLength(out.pending.text)).toBeLessThanOrEqual(SSH_PENDING_TEXT_MAX_LENGTH)
      }
      for (const text of collectStrings(out)) expect(hasLoneSurrogate(text)).toBe(false)

      // And the result still parses and trims to itself
      expect(parseSshLedgerPayload(out).ok).toBe(true)
      expect(trimSshLedgerPayload(out, { maxBytes, maxHistory })).toEqual(out)
    }, { seed: 0x7a09e6, runs: 150 })

    // Then every generated case satisfies the budget contract
    expect(report.passed).toBe(150)
  })

  it('operator trimming a payload with pending loses pending only when the bare envelope still exceeds the budget', () => {
    // Given payloads that carry a pending instruction
    const gen = { generate: (rng: Prng) => randomLedgerCase(rng) }

    // When each payload is trimmed and compared with the bare envelope that keeps only pending
    const report = forAll(gen, ({ payload, maxBytes, maxHistory }) => {
      const out = trimSshLedgerPayload(payload, { maxBytes, maxHistory })
      if (payload.pending === undefined) return
      const envelope = trimSshLedgerPayload(
        { version: 1, updatedAt: payload.updatedAt, history: [], pending: payload.pending },
        { maxBytes: 64 * 1024, maxHistory: 0 },
      )
      const envelopeBytes = jsonBytes(envelope)
      if (out.pending === undefined) {
        expect(envelopeBytes).toBeGreaterThanOrEqual(maxBytes)
      } else {
        expect(envelopeBytes).toBeLessThan(maxBytes)
      }
    }, { seed: 0x7a09e7, runs: 150 })

    // Then pending is dropped exactly when the bare envelope with pending cannot fit
    expect(report.passed).toBe(150)
  })

  it('operator trimming a payload drops the target only after the active run and strips run text atomically', () => {
    // Given payloads with an active run and target
    const gen = { generate: (rng: Prng) => randomLedgerCase(rng) }

    // When each payload is trimmed across the loss order
    const report = forAll(gen, ({ payload, maxBytes, maxHistory }) => {
      const out = trimSshLedgerPayload(payload, { maxBytes, maxHistory })
      // the target is dropped after the active run, so a kept active run still has its target
      if (payload.activeRun !== undefined && payload.target !== undefined && out.activeRun !== undefined) {
        expect(out.target).toEqual(payload.target)
        expect(out.activeRun.runId).toBe(payload.activeRun.runId)
      }
      // stripping is atomic: a run that kept any text kept every non-empty text, and then the target too
      if (payload.activeRun !== undefined && out.activeRun !== undefined) {
        const keys = ['branch', 'summary', 'error'] as const
        const keptAnyText = keys.some(key => out.activeRun?.[key] !== undefined)
        if (keptAnyText) {
          for (const key of keys) {
            const source = payload.activeRun[key]
            if (source === undefined || source === '') continue
            expect(out.activeRun[key] === undefined).toBe(false)
          }
          if (payload.target !== undefined) expect(out.target === undefined).toBe(false)
        }
      }
    }, { seed: 0x7a09e7, runs: 150 })

    // Then the loss order never drops a later item while keeping an earlier one
    expect(report.passed).toBe(150)
  })

  it('operator composing a draft from an accepted target gets a payload that parses back to the same target', () => {
    // Given targets drawn from the hostile and ordinary generator
    const gen = { generate: (rng: Prng) => randomTarget(rng) }

    // When each target is accepted and turned into a create-dialog payload
    const report = forAll(gen, (value) => {
      const parsed = parseSshTarget(value)
      if (!parsed.ok) return
      const draft = composeDraftPayload(parsed.value, 1234)
      expect(draft === undefined).toBe(false)
      if (draft === undefined) return
      const round = parseSshLedgerPayload(draft)
      expect(round.ok).toBe(true)
      if (round.ok) {
        expect(round.value.target).toEqual(parsed.value)
        expect(round.value.history).toEqual([])
        expect(round.value.updatedAt).toBe(1234)
      }
    }, { seed: 0x7a09e8, runs: 300 })

    // Then every accepted target round-trips through the ledger parser
    expect(report.passed).toBe(300)
  })
})


  it('operator binding a target host gets the same alias grammar dsh-ssh stores accept', () => {
    // Given hosts that start with punctuation, contain whitespace, or are empty
    const rejectedHosts = ['-bad', '.x', '_x', 'a b', '']
    // When each host is parsed inside a direct target
    for (const host of rejectedHosts) {
      const result = parseSshTarget({ mode: 'direct', host, agent: { kind: 'dsh' }, workspace: { kind: 'in-place', path: '/work/dir' } })
      // Then every host outside the stored alias grammar is refused
      expect(result.ok).toBe(false)
    }
    // And an ordinary stored alias still parses
    const ok = parseSshTarget({ mode: 'direct', host: 'build-box', agent: { kind: 'dsh' }, workspace: { kind: 'in-place', path: '/work/dir' } })
    expect(ok.ok).toBe(true)
  })

describe('launcher status grammar invariants', () => {
  it('operator reading every known state and numeric field gets the documented field mapping', () => {
    // Given the closed state vocabulary plus unknown words and numeric tokens
    const knownStates = ['running', 'exited', 'cancelled', 'lost', 'missing', 'not-running']
    const unknownStates = ['', 'weird', 'done', 'RUNNING']
    const pids = ['0', '-1', '1', '123', '1.5', 'abc', '']
    const exits = ['0', '1', '-1', '143', '1.5', 'abc', '']
    const bytes = ['0', '1', '100', '1.5', 'abc', '', '-1']

    // When each line is parsed
    const known = knownStates.map(state => parseLauncherStatus('state=' + state + ' started=1').state)
    const unknown = unknownStates.map(state => parseLauncherStatus('state=' + state).state)
    const pidVerdicts = pids.map(token => parseLauncherStatus('state=running pid=' + token).pid)
    const exitVerdicts = exits.map(token => parseLauncherStatus('state=exited exit=' + token).exitCode)
    const byteVerdicts = bytes.map(token => parseLauncherStatus('state=running bytes=' + token).bytes)

    // Then known states pass through, unknown words collapse to unknown, and numeric fields keep only integers
    expect(known).toEqual(knownStates)
    expect(unknown).toEqual(unknownStates.map(() => 'unknown'))
    expect(pidVerdicts).toEqual([undefined, undefined, 1, 123, undefined, undefined, undefined])
    expect(exitVerdicts).toEqual([0, 1, -1, 143, undefined, undefined, undefined])
    expect(byteVerdicts).toEqual([0, 1, 100, undefined, undefined, undefined, undefined])
    expect(parseLauncherStatus('state=running started=0').started).toBe(false)
    expect(parseLauncherStatus('state=running started=2').started).toBeUndefined()
    expect(parseLauncherStatus('state=running pid=9 bytes=0 started=1')).toEqual({ state: 'running', pid: 9, bytes: 0, started: true })
    expect(parseLauncherStatus('state=exited exit=3 bytes=64\nnoise')).toEqual({ state: 'exited', exitCode: 3, bytes: 64 })
  })

  it('operator feeding arbitrary status text gets a value whose fields stay inside the status domain', () => {
    // Given arbitrary text over status-line punctuation
    const gen = {
      generate: (rng: Prng): string => {
        const alphabet = 'state=exited runinglostcancelledpidbytes0123456789.- \t\n'
        let text = ''
        const length = rng.int(0, 40)
        for (let index = 0; index < length; index += 1) text += alphabet[rng.int(0, alphabet.length - 1)]
        return text
      },
    }

    // When each text is parsed as launcher status
    const refStatus = (text: string): Record<string, unknown> => {
      const first = text.trim().split(String.fromCharCode(10)).find(x => x.trim().length > 0) || ''
      const fields = new Map<string, string>()
      for (const tok of first.replaceAll(String.fromCharCode(9), ' ').split(' ')) {
        if (tok === '') continue
        const eq = tok.indexOf('=')
        if (eq > 0) fields.set(tok.slice(0, eq), tok.slice(eq + 1))
      }
      const st = fields.get('state')
      const validStates = ['running', 'exited', 'cancelled', 'lost', 'missing', 'not-running']
      if (st === undefined || !validStates.includes(st)) return { state: 'unknown' }
      const ri = (k: string) => {
        const r = fields.get(k)
        if (r === undefined || !/^-?[0-9]+$/.test(r)) return undefined
        const v = Number(r)
        return Number.isSafeInteger(v) ? v : undefined
      }
      const pid = ri('pid'); const ex = ri('exit'); const by = ri('bytes')
      const started = fields.get('started') === '1' ? true : (fields.get('started') === '0' ? false : undefined)
      return {
        state: st,
        ...(pid !== undefined && pid > 0 ? { pid } : {}),
        ...(ex !== undefined ? { exitCode: ex } : {}),
        ...(by !== undefined && by >= 0 ? { bytes: by } : {}),
        ...(started !== undefined ? { started } : {}),
      }
    }
    const report = forAll(gen, (line) => {
      const status = parseLauncherStatus(line)
      expect(status).toEqual(refStatus(line))
      expect(['running', 'exited', 'cancelled', 'lost', 'missing', 'not-running', 'unknown']).toContain(status.state)
      if (status.pid !== undefined) {
        expect(Number.isInteger(status.pid)).toBe(true)
        expect(status.pid).toBeGreaterThan(0)
      }
      if (status.exitCode !== undefined) expect(Number.isInteger(status.exitCode)).toBe(true)
      if (status.bytes !== undefined) expect(Number.isInteger(status.bytes)).toBe(true)
      if (status.state === 'unknown') {
        expect(status.pid).toBeUndefined()
        expect(status.exitCode).toBeUndefined()
        expect(status.bytes).toBeUndefined()
        expect(status.started).toBeUndefined()
      }
    }, { seed: 0x7a09e9, runs: 400 })

    // Then the parser is total and never invents a field for an unknown state
    expect(report.passed).toBe(400)
  })
})
