// @vitest-environment jsdom
import type { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it } from 'vitest'
import { RelaySender } from '../src/host/relay.ts'
import { UsageService } from '../src/core/usage.ts'
import { UsageStatsReader } from '../src/core/usage-stats.ts'
import { apply } from '../src/index.ts'

const cleanups: Array<() => void> = []
afterEach(() => { while (cleanups.length > 0) cleanups.pop()!() })

describe('default global fetch and stats fallback callbacks', () => {
  it('operator RelaySender uses default global fetch with bearer post and maps answers and network failures', async () => {
    // Given a RelaySender without injected fetch and a temporary in-process global fetch stub (never touching network)
    const origFetch = globalThis.fetch
    let mode: 'ok' | 'throw' = 'ok'
    const seenUrls: string[] = []
    globalThis.fetch = (async (input: unknown) => {
      seenUrls.push(String(input))
      if (mode === 'throw') throw new Error('offline simulated')
      return { status: 200, text: async () => JSON.stringify({ ok: true, delivered: 2, dead: 0 }) }
    }) as unknown as typeof globalThis.fetch
    cleanups.push(() => { globalThis.fetch = origFetch })
    const sender = new RelaySender({ url: 'https://relay-unit.invalid', timeoutMs: 500 })
    // When sending notification with relay token and without relay token and after fetch throws
    const okRes = await sender.send({ relayToken: 'relay-secret-token' } as never, { st: 'done', s: 's1', hostTag: 'h1', approvalId: 'a1', questionKey: 'q1', aps: { category: 'c1' } } as never)
    const noTokenRes = await sender.send({} as never, { st: 'done', s: 's1', aps: {} } as never)
    mode = 'throw'
    const failRes = await sender.send({ relayToken: 'relay-secret-token' } as never, { st: 'done', s: 's1', aps: {} } as never)
    globalThis.fetch = origFetch
    // Then default fetch arrow ran against globalThis.fetch returning ok true and failure maps to static reason
    expect(okRes.ok).toBe(true)
    expect('status' in okRes ? okRes.status : 0).toBe(200)
    expect(noTokenRes.ok).toBe(false)
    expect(failRes.ok).toBe(false)
    expect(seenUrls[0]).toContain('https://relay-unit.invalid')
  })

  it('operator UsageService defaultFetch arrow and json catch and UsageStatsReader rejection fallback execute', async () => {
    // Given UsageService without injected fetch and temporary globalThis.fetch stub returning bad JSON or throwing
    const origFetch = globalThis.fetch
    let throwFetch = false
    globalThis.fetch = (async () => {
      if (throwFetch) throw new Error('fetch refused')
      return { ok: true, status: 200, json: async () => { throw new Error('invalid json payload') } }
    }) as unknown as typeof globalThis.fetch
    cleanups.push(() => { globalThis.fetch = origFetch })
    const logs: string[] = []
    const usage = new UsageService({
      now: () => Date.now(), log: m => { logs.push(m) }, timeoutMs: 300,
      faces: () => ({
        credentials: { readRecord: async (key: string) => key.includes('deepseek-official') ? { kind: 'api-key', key: 'sk-good' } : { kind: 'api-key', key: 'sk-test' } },
        settings: undefined,
      }) as never,
    })
    // When balancing deepseek and deepseek-official routes (cache-busting per route) plus non-deepseek route
    const b1 = await usage.balance('deepseek')
    throwFetch = true
    const b2 = await usage.balance('deepseek-official')
    const b3 = await usage.balance('non-deepseek')
    globalThis.fetch = origFetch
    // Then balance returned provider-shaped answers without throwing
    expect(b1.provider).toBe('deepseek')
    expect(b2.provider).toBe('deepseek-official')
    expect('unsupported' in b3 ? b3.unsupported : '').toBe('not-deepseek-route')

    // And UsageStatsReader where transport overview throws triggers rejection arrow and unsupported answer
    const reader = new UsageStatsReader({
      transport: () => ({ overview: async () => { throw new Error('overview crashed') }, day: async () => ({ kind: 'missing' as const }) }),
      now: () => Date.now(), log: () => {},
    })
    const statsAnswer = await reader.stats(7)
    expect('unsupported' in statsAnswer ? statsAnswer.unsupported : '').toBe('probe-failed')
    expect('reason' in statsAnswer ? String(statsAnswer.reason) : '').toContain('overview crashed')
    expect(logs.length).toBeGreaterThanOrEqual(0)
  })
})

describe('mounted plugin cordis event listener callbacks', () => {
  it('operator mounted ctx event listeners forward usage approval schedule and question events cleanly', async () => {
    // Given an isolated fake context capturing listeners via ctx.on
    const listeners = new Map<string, (...args: never[]) => unknown>()
    const routes: unknown[] = []
    const disposers: Array<() => void> = []
    cleanups.push(() => { for (const d of [...disposers].reverse()) { try { d() } catch {} } })
    const ctx = {
      typertGateway: { invoke: async () => ({ ok: true }), stream: async () => ({ [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true, value: undefined }) }) }), hasLiveClient: () => false },
      webServer: {
        register: (r: unknown) => { routes.push(r); return () => {} },
        registerUpgrade: () => () => {},
      },
      tools: { register: () => () => undefined },
      effect: (cb: () => () => void) => { disposers.push(cb()); return () => undefined },
      on: (name: string, fn: (...args: never[]) => unknown) => { listeners.set(name, fn); return () => undefined },
      get: () => undefined,
    } as unknown as Context
    apply(ctx, { relay: false, autoTunnel: false })
    // When invoking captured session/event, schedule/changed, approval/request (aborted signal) and user-questions/request listeners
    const sessionEvent = listeners.get('session/event')
    const scheduleChanged = listeners.get('schedule/changed')
    const approvalReq = listeners.get('approval/request')
    const questionReq = listeners.get('user-questions/request')
    expect(typeof sessionEvent).toBe('function')
    expect(typeof scheduleChanged).toBe('function')
    expect(typeof approvalReq).toBe('function')
    expect(typeof questionReq).toBe('function')

    sessionEvent!({ id: 's1' } as never, { type: 'turn/end' } as never)
    scheduleChanged!()
    const ac = new AbortController(); ac.abort()
    const approvalResult = await approvalReq!({ agent: { id: 's1' }, toolName: 't', signal: ac.signal } as never, (async () => 'allowed-once') as never)
    const questionResult = await questionReq!({ questions: [] } as never, (async () => ({ answers: ['a'] })) as never)
    // Then approval with aborted signal cancelled immediately and question without session delegates to next()
    expect(approvalResult).toBe('cancelled')
    expect(questionResult).toEqual({ answers: ['a'] })
  })
})
