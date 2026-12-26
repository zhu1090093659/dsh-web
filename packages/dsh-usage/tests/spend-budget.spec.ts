import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  SPEND_SAMPLE_MAX,
  appendSpendSample,
  deserializeSpendSamples,
  pruneSpendSamples,
  sumSpendSince,
  type SpendSample,
} from '../src/core/spend-budget.ts'
import { totalTokens } from '../src/core/ledger.ts'
import { UsageService, UsageSpendBridge, type UsageServiceOptions } from '../src/host/usage-service.ts'

const OPTIONS: UsageServiceOptions = { pollIntervalSec: 3600, retainDays: 180 }

function sample(at: number, tokens: number, costCny = 0): SpendSample {
  return { at, tokens, costCny, calls: 1 }
}

function makeCtx(services: Record<string, unknown> = {}) {
  const listeners = new Map<string, Array<(...args: unknown[]) => void>>()
  return {
    ctx: {
      on: (event: string, cb: (...args: unknown[]) => void) => {
        const list = listeners.get(event) ?? []
        list.push(cb)
        listeners.set(event, list)
        return () => {}
      },
      get: (name: string) => services[name],
    } as never,
    fireSessionEvent(session: object, event: unknown): void {
      for (const cb of listeners.get('session/event') ?? []) cb(session, event)
    },
  }
}

const requestHeaderEvent = (provider: string, model: string) => ({
  type: 'request/header',
  data: { header: { config: { provider, model } } },
})

const usageEvent = (inputTokens: number, outputTokens: number) => ({
  type: 'assistant/message',
  data: { usage: { inputTokens, outputTokens, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 } },
})

let home = ''
let previousHome: string | undefined
const services: UsageService[] = []

beforeEach(() => {
  previousHome = process.env.DSH_HOME
  home = mkdtempSync(join(tmpdir(), 'dsh-usage-budget-'))
  process.env.DSH_HOME = home
})

afterEach(async () => {
  for (const service of services.splice(0)) await service.stop()
  if (previousHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = previousHome
  rmSync(home, { recursive: true, force: true })
})

describe('spend budget samples', () => {
  it('operator sums spend since a timestamp boundary and excludes older samples', () => {
    // Given samples around a timestamp boundary, When summed, Then only samples at or after the boundary count.
    const samples = [sample(100, 50, 1), sample(200, 80, 2), sample(300, 20, 0.5)]
    expect(sumSpendSince(samples, 200)).toEqual({ costCny: 2.5, tokens: 100, calls: 2 })
    expect(sumSpendSince(samples, 500)).toEqual({ costCny: 0, tokens: 0, calls: 0 })
  })

  it('operator prune and deserialize bound ring size and reject malformed rows', () => {
    // Given oversized history and corrupt JSON rows, When normalized and pruned, Then caps and retention hold.
    const many = Array.from({ length: SPEND_SAMPLE_MAX + 50 }, (_, i) => sample(i + 1, 10))
    const pruned = pruneSpendSamples(many, SPEND_SAMPLE_MAX + 50)
    expect(pruned).toHaveLength(SPEND_SAMPLE_MAX)
    expect(pruned[0]?.at).toBe(51)

    const parsed = deserializeSpendSamples({
      version: 1,
      samples: [sample(1000, 12, 0.3), { at: -1, tokens: 5, costCny: 0, calls: 1 }, { at: 'bad', tokens: 1, costCny: 0, calls: 1 }, null],
    })
    expect(parsed).toEqual([sample(1000, 12, 0.3)])
    expect(deserializeSpendSamples(null)).toEqual([])
    expect(appendSpendSample([], { at: 0, tokens: 1, costCny: 0, calls: 1 }, 100)).toEqual([])
  })
})

describe('UsageService spend feed and UsageSpendBridge', () => {
  it('operator folds session usage events into live spend feed and notifies listeners', async () => {
    // Given a running UsageService with an active route, When session events fire, Then spendSince sums real token folds and onSpend delivers samples.
    const { ctx, fireSessionEvent } = makeCtx({
      llm: { listProviders: () => [{ id: 'deepseek', name: 'DeepSeek' }], listConfigurableProviders: () => [] },
    })
    const service = new UsageService(ctx, OPTIONS)
    services.push(service)
    service.start()
    await new Promise<void>(resolve => setImmediate(resolve))

    const received: SpendSample[] = []
    const unsubscribe = service.onSpend(item => { received.push(item) })
    const session = { id: 's-1' }
    fireSessionEvent(session, requestHeaderEvent('deepseek', 'deepseek-chat'))
    fireSessionEvent(session, usageEvent(100, 50))
    fireSessionEvent(session, usageEvent(30, 20))

    const total = service.spendSince(Date.now() - 60_000)
    expect(total.tokens).toBe(200)
    expect(total.calls).toBe(2)
    expect(total.costCny).toBeGreaterThan(0)
    expect(received.map(item => item.tokens)).toEqual([150, 50])
    unsubscribe()

    await service.stop()
    expect(service.isDisposed()).toBe(true)
    expect(service.onSpend(() => {})).toBeTypeOf('function')
  })

  it('operator bridge forwards spend across service swaps and persists samples to disk', async () => {
    // Given a bridge attached to one UsageService then swapped, When usage folds and persists, Then bridge listeners keep firing and spend-events.json reloads.
    const { ctx: ctx1, fireSessionEvent: fire1 } = makeCtx()
    const service1 = new UsageService(ctx1, OPTIONS)
    services.push(service1)
    service1.start()
    const bridge = new UsageSpendBridge()
    bridge.attach(service1)

    const seen: number[] = []
    bridge.onSpend(item => { seen.push(item.tokens) })
    const session = { id: 's-2' }
    fire1(session, requestHeaderEvent('deepseek', 'deepseek-chat'))
    fire1(session, usageEvent(40, 10))
    expect(seen).toEqual([50])
    expect(bridge.spendSince(Date.now() - 60_000)?.tokens).toBe(50)

    await vi.waitFor(() => {
      expect((service1 as unknown as { loaded: boolean }).loaded).toBe(true)
    })

    bridge.attach(undefined)
    expect(bridge.spendSince(Date.now())).toBeUndefined()

    await service1.stop()
    const file = JSON.parse(readFileSync(join(home, 'dsh-usage', 'spend-events.json'), 'utf8')) as { samples: SpendSample[] }
    expect(file.samples.length).toBeGreaterThanOrEqual(1)

    const service2 = new UsageService(ctx1, OPTIONS)
    services.push(service2)
    service2.start()
    bridge.attach(service2)
    fire1(session, requestHeaderEvent('deepseek', 'deepseek-reasoner'))
    fire1(session, usageEvent(20, 10))
    expect(seen).toEqual([50, 30])
    bridge.dispose()
    expect(bridge.spendSince(Date.now())).toBeUndefined()
    await service2.stop()
  })

  it('operator corrupt spend-events.json never prevents usage ledger load', async () => {
    // Given a corrupt spend-events.json and valid usage-ledger.json, When UsageService starts, Then ledger loads and spend starts clean.
    const dir = join(home, 'dsh-usage')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'spend-events.json'), '{broken json', 'utf8')
    const { ctx } = makeCtx()
    const service = new UsageService(ctx, OPTIONS)
    services.push(service)
    service.start()
    await new Promise<void>(resolve => setImmediate(resolve))
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(service.spendSince(0).tokens).toBe(0)
    expect(totalTokens(service.overview().usage.today.totals)).toBe(0)
  })
})
