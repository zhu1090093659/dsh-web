import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { assertGolden } from '../../../shared/testing/golden.ts'
import { loadFixtureCases } from '../../../shared/testing/fixtures.ts'
import { forAll, type Arbitrary, type Prng } from '../../../shared/testing/pbt.ts'
import { HUB_PROTOCOL_HEADER, HUB_PROTOCOL_VERSION, readServerFrame, type HubServerFrame } from '../src/core/hub-protocol.ts'
import { teamSocketHeaders, teamSocketUrl } from '../src/host/channel.ts'
import { HubClient, HubError, type HubFetch } from '../src/host/hub-client.ts'
import { loadHandshakeSample } from './support/contract.ts'

const HERE = dirname(fileURLToPath(import.meta.url))

type ErrorEnvelopeCase = {
  id: string
  code: string
  status: number
  envelope: {
    error: {
      code: string
      message: string
      details: Record<string, unknown>
    }
  }
}

type ServerFrameCase = {
  id: string
  accepted: boolean
  emittedByHub: boolean
  frame: Record<string, unknown>
  expected?: Record<string, unknown>
}

const ERROR_FLOOR = 29
const FRAME_FLOOR = 16

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

type FieldSpec = { kind: 'number' | 'string' | 'boolean' | 'object'; required: boolean; fallback: unknown }

const ORACLE_TABLE: Record<string, Record<string, FieldSpec>> = {
  pong: { ts: { kind: 'number', required: false, fallback: 0 } },
  event: {
    seq: { kind: 'number', required: true, fallback: undefined },
    event: { kind: 'string', required: true, fallback: undefined },
    payload: { kind: 'object', required: false, fallback: {} },
    ts: { kind: 'number', required: false, fallback: 0 },
  },
  resync_required: {
    reason: { kind: 'string', required: false, fallback: '' },
    latest_seq: { kind: 'number', required: false, fallback: 0 },
    sync: { kind: 'boolean', required: false, fallback: false },
  },
}

function oracleReadServerFrame(raw: unknown): Record<string, unknown> | undefined {
  if (!isRecord(raw)) return undefined
  const tag = raw.t
  if (typeof tag !== 'string' || !Object.hasOwn(ORACLE_TABLE, tag)) return undefined
  const fields = ORACLE_TABLE[tag]
  if (fields === undefined) return undefined
  const out: Record<string, unknown> = { t: tag }
  for (const [key, spec] of Object.entries(fields)) {
    const value = raw[key]
    const valid = spec.kind === 'number'
      ? typeof value === 'number'
      : spec.kind === 'string'
        ? typeof value === 'string'
        : spec.kind === 'boolean'
          ? typeof value === 'boolean'
          : isRecord(value)
    if (valid) out[key] = value
    else if (spec.required) return undefined
    else out[key] = spec.fallback
  }
  return out
}

function sameValue(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false
    return left.every((entry, index) => sameValue(entry, right[index]))
  }
  if (!isRecord(left) || !isRecord(right)) return false
  const leftKeys = Object.keys(left)
  const rightKeys = Object.keys(right)
  if (leftKeys.length !== rightKeys.length) return false
  return leftKeys.every(key => Object.hasOwn(right, key) && sameValue(left[key], right[key]))
}

function oracleMatches(got: HubServerFrame | undefined, expected: Record<string, unknown> | undefined): boolean {
  if (got === undefined || expected === undefined) return got === expected
  return sameValue(got, expected)
}

function randomFrameCandidate(rng: Prng): Record<string, unknown> {
  const tags = ['pong', 'event', 'resync_required', 'ping', 'resume', 'future_notice', '', 'toString', 'constructor']
  const out: Record<string, unknown> = {}
  if (rng.bool(0.85)) out.t = rng.pick(tags)
  const scalarPool: readonly unknown[] = [0, 1, -3, 42.5, 1700000000000, NaN, '5', '', 'issue.created', true, false, null, [1], { nested: 'ok' }]
  for (const key of ['ts', 'seq', 'event', 'reason', 'latest_seq', 'since_seq', 'sync']) {
    if (rng.bool(0.75)) out[key] = scalarPool[rng.int(0, scalarPool.length - 1)]
  }
  if (rng.bool(0.7)) out.payload = rng.bool(0.6) ? { issue_id: 'issue_1', nested: { ok: rng.bool() } } : rng.pick(scalarPool)
  return out
}

const frameArbitrary: Arbitrary<Record<string, unknown>> = {
  generate: (rng) => randomFrameCandidate(rng),
}

describe('cross-language shared fixtures', () => {
  it('member client surfaces every shared hub error envelope as its protocol HubError', async () => {
    // Given the shared error envelope cases also consumed by the Go hub tests
    const fixture = loadFixtureCases<ErrorEnvelopeCase>('team-hub-errors', { minimum: ERROR_FLOOR })

    // When each envelope is returned by the hub to the Host HubClient
    const seenCodes = new Set<string>()
    for (const item of fixture.cases) {
      let sentHeaders: Record<string, string> = {}
      const fetchImpl: HubFetch = async (_url, init) => {
        sentHeaders = init.headers
        return { ok: false, status: item.status, text: async () => JSON.stringify(item.envelope) }
      }
      const client = new HubClient({
        hubUrl: () => 'https://hub.example.test',
        teamId: () => 'team_1',
        token: async () => 'th_host_test',
        fetch: fetchImpl,
      })
      let caught: unknown
      try {
        await client.listClaimableIssues('host_1')
      } catch (err) {
        caught = err
      }

      // Then the client raises HubError with the fixture code, message and HTTP status
      expect(caught).toBeInstanceOf(HubError)
      const hubError = caught as HubError
      expect(hubError.name, item.id).toBe('HubError')
      expect(hubError.code, item.id).toBe(item.code)
      expect(hubError.status, item.id).toBe(item.status)
      expect(hubError.message, item.id).toBe(item.envelope.error.message)
      expect(item.envelope.error.code, item.id).toBe(item.code)
      expect(sentHeaders[HUB_PROTOCOL_HEADER], item.id).toBe(HUB_PROTOCOL_VERSION)
      expect(sentHeaders.authorization, item.id).toBe('Bearer th_host_test')
      seenCodes.add(item.code)
    }

    // And the non-empty shared table stays at or above its declared floor
    expect(fixture.cases.length).toBeGreaterThan(0)
    expect(fixture.cases.length).toBeGreaterThanOrEqual(ERROR_FLOOR)
    expect(fixture.cases.length).toBeGreaterThanOrEqual(fixture.minCases)
    expect(seenCodes.size).toBe(fixture.cases.length)
  })

  it('member client falls back to HTTP status codes for non-envelope error bodies', async () => {
    // Given hub failures whose bodies are not protocol error envelopes
    const bodies = ['{}', 'plain text failure', '{"error":{"code":42}}', '']

    // When HubClient reads each failure
    for (const body of bodies) {
      const fetchImpl: HubFetch = async () => ({ ok: false, status: 502, text: async () => body })
      const client = new HubClient({ hubUrl: () => 'https://hub.example.test', teamId: () => 'team_1', token: async () => 'tok', fetch: fetchImpl })
      let caught: unknown
      try {
        await client.heartbeat('host_1')
      } catch (err) {
        caught = err
      }

      // Then the fallback code names the HTTP status rather than a fabricated hub code
      expect(caught).toBeInstanceOf(HubError)
      expect((caught as HubError).code).toBe('HTTP_502')
      expect((caught as HubError).status).toBe(502)
    }
  })

  it('operator socket and hub protocol constants agree with the frozen handshake sample', () => {
    // Given the frozen handshake sample and the protocol version fixture detail
    const handshake = loadHandshakeSample()
    const versionCase = loadFixtureCases<ErrorEnvelopeCase>('team-hub-errors', { minimum: ERROR_FLOOR }).cases
      .find(item => item.code === 'UNSUPPORTED_PROTOCOL_VERSION')

    // When the Host builds its socket URL, socket headers and handshake version
    const url = teamSocketUrl('http://127.0.0.1:18080/', 'team_1', 3)
    const headers = teamSocketHeaders('th_host_secret')

    // Then all three advertise the same protocol version header and query parameter
    expect(handshake.headers[HUB_PROTOCOL_HEADER]).toBe(HUB_PROTOCOL_VERSION)
    expect(versionCase?.envelope.error.details.supported).toBe(HUB_PROTOCOL_VERSION)
    expect(headers[HUB_PROTOCOL_HEADER]).toBe(HUB_PROTOCOL_VERSION)
    expect(new URL(url).searchParams.get('protocol_version')).toBe(HUB_PROTOCOL_VERSION)
    expect(new URL(url).searchParams.get('token')).toBeNull()
  })

  it('operator channel decodes shared server frame vectors to their expected outcomes', () => {
    // Given the shared server frame cases also verified against Go hub output
    const fixture = loadFixtureCases<ServerFrameCase>('team-hub-server-frames', { minimum: FRAME_FLOOR })

    // When the Host channel decodes each frame
    const emittedTypes = new Set<string>()
    for (const item of fixture.cases) {
      const decoded = readServerFrame(item.frame)

      // Then accepted frames match their expected shape and others are ignored
      if (item.accepted) {
        expect(decoded, item.id).toStrictEqual(item.expected)
        expect(oracleMatches(decoded, oracleReadServerFrame(item.frame)), item.id).toBe(true)
      } else {
        expect(decoded, item.id).toBeUndefined()
      }
      if (item.emittedByHub) {
        expect(item.accepted, item.id).toBe(true)
        expect(decoded, item.id).toStrictEqual(item.frame)
        emittedTypes.add(String(item.frame.t))
      }
    }

    // And the non-empty vector table and hub-emitted frame kinds stay complete
    expect(fixture.cases.length).toBeGreaterThan(0)
    expect(fixture.cases.length).toBeGreaterThanOrEqual(FRAME_FLOOR)
    expect([...emittedTypes].sort()).toEqual(['event', 'pong', 'resync_required'])
  })

  it('operator channel keeps oracle and PBT primary alongside a byte-exact differential golden', () => {
    // Given the independent oracle and the shared canonical frames
    const fixture = loadFixtureCases<ServerFrameCase>('team-hub-server-frames', { minimum: FRAME_FLOOR })
    expect(fixture.cases.length).toBeGreaterThan(0)
    expect(fixture.cases.length).toBeGreaterThanOrEqual(FRAME_FLOOR)

    // When PBT drives random and adversarial frames against the independent oracle
    const report = forAll(frameArbitrary, candidate => oracleMatches(readServerFrame(candidate), oracleReadServerFrame(candidate)), {
      seed: 0x5eed2026,
      runs: 400,
    })

    // Then oracle and SUT agree on every generated input, and wrong outputs are rejected
    expect(report.passed).toBe(400)
    expect(oracleMatches({ t: 'pong', ts: 123 }, { t: 'pong', ts: 0 })).toBe(false)
    expect(oracleMatches({ t: 'event', seq: 1, event: 'x', payload: {}, ts: 1 }, undefined)).toBe(false)
    for (const item of fixture.cases) {
      expect(oracleMatches(readServerFrame(item.frame), oracleReadServerFrame(item.frame)), item.id).toBe(true)
    }

    // And the golden file pins exact normalized bytes only as a differential supplement
    const projection = fixture.cases.map(item => ({ id: item.id, result: readServerFrame(item.frame) ?? null }))
    assertGolden({
      name: 'team-hub-server-frames',
      actual: JSON.stringify(projection, null, 2) + '\n',
      goldenPath: join(HERE, 'golden', 'team-hub-server-frames.golden.json'),
    })
  })
})
