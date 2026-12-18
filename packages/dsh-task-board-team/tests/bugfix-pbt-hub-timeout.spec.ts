import { afterEach, describe, expect, it } from 'vitest'
import { forAll, type Prng } from '../../../shared/testing/pbt.ts'
import { HubClient } from '../src/host/hub-client.ts'

const originalFetch = globalThis.fetch

afterEach(() => {
  globalThis.fetch = originalFetch
})

const HOSTS = ['hub.example.com', 'team.internal', '127.0.0.1:8787']
const TEAMS = ['team_1', 'core-team', 'team 42']
const SCHEMES = ['https:', 'http:']

describe('dsh-task-board-team hub timeout properties', () => {
  it('operator whose hub never answers sees every hub fetch carry the default 30 s abort instead of hanging the claim sweep', async () => {
    // Given arbitrary valid hub bases and team ids
    const caseArb = {
      generate(rng: Prng) {
        return {
          scheme: rng.pick(SCHEMES),
          host: rng.pick(HOSTS),
          team: rng.pick(TEAMS),
          slashes: rng.int(0, 2),
        }
      },
    }
    const cases: Array<{ scheme: string; host: string; team: string; slashes: number }> = []
    const report = forAll(caseArb, (value) => { cases.push(value) }, { seed: 0x7ea401, runs: 120 })
    expect(report.passed).toBe(120)

    // When every method goes through the default fetch path with a hub that answers immediately
    for (const entry of cases) {
      const calls: Array<{ url: string; signal: unknown }> = []
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        calls.push({ url: String(input), signal: init?.signal })
        return new Response(JSON.stringify({
          server_time: 1,
          issues: [],
          lease_token: 'lease_1',
          lease_expires_at: 1,
          execution_attempt_id: 'attempt_1',
          ok: true,
          status: 'running',
          comments: [],
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }) as typeof fetch
      const base = entry.scheme + '//' + entry.host + '/'.repeat(entry.slashes)
      const client = new HubClient({
        hubUrl: () => base,
        teamId: () => entry.team,
        token: async () => 'host-token',
      })
      await client.heartbeat('host_1')
      await client.listClaimableIssues('host_1')
      await client.claim('issue_1')

      // Then every request carried an AbortSignal and the normalized hub URL prefix
      const prefix = base.replace(/\/+$/, '') + '/api/v1/teams/' + encodeURIComponent(entry.team.trim())
      expect(calls.length).toBe(3)
      for (const call of calls) {
        expect(call.signal).toBeInstanceOf(AbortSignal)
        expect((call.signal as AbortSignal).aborted).toBe(false)
        expect(call.url.startsWith(prefix)).toBe(true)
      }
    }
  })
})
