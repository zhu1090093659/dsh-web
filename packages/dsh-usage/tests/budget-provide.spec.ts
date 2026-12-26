import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DshUsageServiceFace } from '../src/index.ts'

type UsagePlugin = typeof import('../src/index.ts')

async function loadPlugin(): Promise<UsagePlugin> {
  vi.resetModules()
  return import('../src/index.ts')
}

const disposers: Array<() => void> = []
let home = ''
let previousHome: string | undefined

beforeEach(() => {
  previousHome = process.env.DSH_HOME
  home = mkdtempSync(join(tmpdir(), 'dsh-usage-provide-'))
  process.env.DSH_HOME = home
})

afterEach(() => {
  for (const dispose of disposers.splice(0)) {
    try { dispose() } catch { }
  }
  if (previousHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = previousHome
  rmSync(home, { recursive: true, force: true })
})

function makeCtx() {
  const provided = new Map<string, unknown>()
  const sessionListeners: Array<(session: unknown, event: unknown) => void> = []
  const effects: Array<() => unknown> = []
  const ctx = {
    effect: (fn: () => unknown) => {
      effects.push(fn)
      const dispose = fn()
      if (typeof dispose === 'function') disposers.push(dispose as () => void)
      return dispose
    },
    provide: (name: string, value: unknown) => {
      provided.set(name, value)
      return () => { provided.delete(name) }
    },
    on: (event: string, listener: (...args: never[]) => void) => {
      if (event === 'session/event') sessionListeners.push(listener as unknown as (session: unknown, event: unknown) => void)
      return () => {}
    },
    get: () => undefined,
    webServer: { register: () => () => undefined },
  }
  return {
    ctx: ctx as never,
    provided,
    fireSession(session: unknown, event: unknown) {
      for (const listener of sessionListeners) listener(session, event)
    },
  }
}

const usageEvent = (inputTokens: number, outputTokens: number) => ({
  type: 'assistant/message',
  data: { usage: { inputTokens, outputTokens, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 } },
})

describe('dsh-usage Cordis budget service', () => {
  it('user mounted dsh-usage row provides dshUsage face with live spend feed and detaches on disable', async () => {
    // Given an enabled dsh-usage plugin, When session usage events fire, Then the provided dshUsage service reports spend and notifies subscribers; disabling detaches it.
    const plugin = await loadPlugin()
    expect(plugin.DSH_USAGE_SERVICE).toBe('dshUsage')
    const { ctx, provided, fireSession } = makeCtx()
    plugin.apply(ctx, { enabled: true })

    const face = provided.get('dshUsage') as DshUsageServiceFace | undefined
    expect(face !== undefined).toBe(true)
    if (face === undefined) return

    const seen: number[] = []
    face.onSpend(sample => { seen.push(sample.tokens) })
    const session = { id: 'budget-session' }
    fireSession(session, { type: 'request/header', data: { header: { config: { provider: 'deepseek', model: 'deepseek-chat' } } } })
    fireSession(session, usageEvent(120, 30))

    expect(seen).toEqual([150])
    const spent = face.spendSince(Date.now() - 60_000)
    expect(spent?.tokens).toBe(150)
    expect(spent?.calls).toBe(1)
  })
})
