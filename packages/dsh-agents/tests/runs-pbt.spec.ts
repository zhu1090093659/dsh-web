import type { IncomingMessage } from 'node:http'
import { describe, expect, it } from 'vitest'
import { forAll, type Prng } from '../../../shared/testing/pbt.ts'
import { latestRunFor, newestSquadRun, runKindOf, runTimeIso, runTimeLabel, squadRunsOf } from '../src/client/runs.ts'
import { isTrustedAgentsRequest } from '../src/host/routes.ts'
import type { RunRecord } from '../src/protocol.ts'

const TEAMS = ['team-a', 'team-b', 'team-c']
const MEMBERS = ['m1', 'm2', 'm3']
const STATUSES = ['running', 'settled', 'failed'] as const

function genRuns(rng: Prng): { runs: RunRecord[]; teamId: string; memberId: string; limit: number } {
  const count = rng.int(0, 35)
  const runs: RunRecord[] = []
  for (let i = 0; i < count; i += 1) {
    const kind = rng.pick([undefined, 'member', 'squad'] as const)
    runs.push({
      id: `run-${i}`,
      teamId: rng.pick(TEAMS),
      memberId: rng.pick(MEMBERS),
      sessionId: `sess-${i}`,
      status: rng.pick(STATUSES),
      createdAt: rng.int(1_700_000_000_000, 1_800_000_000_000),
      updatedAt: 1_750_000_000_000,
      ...(kind === undefined ? {} : { kind }),
    } as RunRecord)
  }
  return { runs, teamId: rng.pick(TEAMS), memberId: rng.pick(MEMBERS), limit: rng.int(0, 25) }
}

describe('agents run history and timestamp formatting properties', () => {
  it('user viewing squadRunsOf gets a non-mutating descending slice consistent with newestSquadRun and latestRunFor', () => {
    // Given arbitrary mixed member and squad runs across multiple teams
    const arbCase = { generate: (rng: Prng) => genRuns(rng) }
    // When querying squadRunsOf, newestSquadRun and latestRunFor
    const report = forAll(arbCase, ({ runs, teamId, memberId, limit }) => {
      const before = runs.map(r => r.id)
      const slice = squadRunsOf(runs, teamId, limit)
      // Then input order is preserved, slice belongs strictly to teamId, is capped by limit, and is descending by createdAt
      expect(runs.map(r => r.id)).toEqual(before)
      expect(slice.length).toBeLessThanOrEqual(limit)
      for (let i = 0; i < slice.length; i += 1) {
        expect(slice[i]!.teamId).toBe(teamId)
        if (i > 0) expect(slice[i - 1]!.createdAt).toBeGreaterThanOrEqual(slice[i]!.createdAt)
      }
      const newest = newestSquadRun(runs, teamId)
      const squadMatches = runs.filter(r => r.teamId === teamId && runKindOf(r) === 'squad')
      if (squadMatches.length === 0) {
        expect(newest).toBeUndefined()
      } else {
        const maxTs = Math.max(...squadMatches.map(r => r.createdAt))
        expect(newest?.createdAt).toBe(maxTs)
      }
      const latest = latestRunFor(runs, teamId, memberId)
      const memberMatches = runs.filter(r => r.teamId === teamId && r.memberId === memberId)
      if (memberMatches.length === 0) {
        expect(latest).toBeUndefined()
      } else {
        const maxTs = Math.max(...memberMatches.map(r => r.createdAt))
        expect(latest?.createdAt).toBe(maxTs)
      }
    }, { seed: 0xa9e001, runs: 300 })
    expect(report.passed).toBe(300)
  })

  it('user formatting invalid or out-of-range run timestamps never crashes with RangeError', () => {
    // Given non-finite or out-of-ECMA-Date-range timestamps
    const wild = [Number.NaN, Infinity, -Infinity, 1e16, -1e16, 8.64e15 + 1, -8.64e15 - 1]
    const arbWild = { generate: (rng: Prng) => rng.pick(wild) }
    // When runTimeIso and runTimeLabel format the record
    const report = forAll(arbWild, (createdAt) => {
      const run = { id: 'r', teamId: 't', memberId: 'm', sessionId: 's', status: 'running', createdAt, updatedAt: 0 } as RunRecord
      // Then both return empty string without throwing
      expect(runTimeIso(run)).toBe('')
      expect(runTimeLabel(run)).toBe('')
    }, { seed: 0xa9e002, runs: 100 })
    expect(report.passed).toBe(100)
  })

  it('guest sending forwarded headers, non-loopback host, or forged dsh-auth cookie is always refused by agents routes', () => {
    // Given loopback-socket requests poisoned with proxy headers, non-loopback Host, or unverified dsh-auth- cookies
    const proxyHeaders = ['x-forwarded-for', 'forwarded', 'cf-connecting-ip', 'x-real-ip', 'true-client-ip']
    const badHosts = ['evil.example:3000', 'evil@localhost:3000', '127.0.0.1:3000/x', '127.256.0.1:3000', '']
    const arbReq = {
      generate(rng: Prng) {
        const mode = rng.int(0, 2)
        if (mode === 0) {
          const hdr = rng.pick(proxyHeaders)
          return { socket: { remoteAddress: '127.0.0.1' }, headers: { host: '127.0.0.1:3000', 'sec-fetch-site': 'same-origin', [hdr]: '203.0.113.9' } }
        }
        if (mode === 1) {
          return { socket: { remoteAddress: '127.0.0.1' }, headers: { host: rng.pick(badHosts), 'sec-fetch-site': 'same-origin' } }
        }
        return { socket: { remoteAddress: '127.0.0.1' }, headers: { host: '127.0.0.1:3000', cookie: `dsh-auth-forged=${rng.int(1, 9999)}` } }
      },
    }
    // When isTrustedAgentsRequest evaluates each request
    const report = forAll(arbReq, (req) => {
      // Then every untrusted request is rejected
      expect(isTrustedAgentsRequest(req as unknown as IncomingMessage)).toBe(false)
    }, { seed: 0xa9e003, runs: 200 })
    expect(report.passed).toBe(200)
  })
})
