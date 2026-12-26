import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { WebRoute } from '@deepseek-ai/dsh-host-webserver'



type UsagePlugin = typeof import('../src/index.ts')


async function loadPlugin(): Promise<UsagePlugin> {
  vi.resetModules()
  return import('../src/index.ts')
}


function volatileField<T>(value: T): { get(): T; set(next: T): void } {
  let current = value
  return {
    get: () => current,
    set: (next) => { current = next },
  }
}


const disposers: Array<() => void> = []

function makeCtx() {
  const registered = new Map<string, WebRoute>()
  let sessionListenerCount = 0
  let volatileListener: ((paths: readonly (readonly string[])[]) => void) | undefined
  const effect = (fn: () => unknown) => {
    const disposer = fn()
    disposers.push(disposer as () => void)
    return disposer
  }
  const ctx = {
    effect,
    on: (event: string, listener: (paths: readonly (readonly string[])[]) => void) => {
      if (event === 'session/event') sessionListenerCount += 1
      if (event === 'loader/volatile-update') volatileListener = listener
      return () => {}
    },
    get: () => undefined,
    webServer: {
      register: (route: WebRoute) => {
        registered.set(route.path, route)
        return () => {
          registered.delete(route.path)
        }
      },
    },
  }
  return {
    ctx: ctx as never,
    registered,
    listeners: () => sessionListenerCount,

    commitVolatile: (paths: readonly (readonly string[])[] = [['enabled']]) => { volatileListener?.(paths) },
  }
}


function disposeAll(): void {
  while (disposers.length > 0) disposers.pop()!()
}


function settle(): Promise<void> {
  return new Promise<void>((resolve) => setTimeout(resolve, 20))
}

let home: string

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'dsh-usage-apply-'))
  process.env.DSH_HOME = home
})

afterEach(() => {
  delete process.env.DSH_HOME
  rmSync(home, { recursive: true, force: true })
  disposeAll()
})

describe('resolveConfig', () => {
  it('operator gets the documented defaults when no config is saved', async () => {
    // Given a plugin loaded without a saved config
    const { resolveConfig } = await loadPlugin()
    // When resolveConfig runs
    // Then the documented defaults are resolved
    expect(resolveConfig()).toEqual({
      enabled: true, pollIntervalSec: 60, retainDays: 180,
      display: { currency: 'CNY', cnyPerUsd: 7.2 },
    })
  })

  it('operator gets out-of-band values coerced into the enum and valid ones kept', async () => {
    // Given one config inside the documented ranges and one with a non-numeric poll interval
    const { resolveConfig } = await loadPlugin()
    // When resolveConfig runs on both
    // Then valid values pass through and the out-of-band interval falls back to the documented default
    expect(resolveConfig({ pollIntervalSec: 120, enabled: false, retainDays: 30 })).toEqual({
      enabled: false, pollIntervalSec: 120, retainDays: 30,
      display: { currency: 'CNY', cnyPerUsd: 7.2 },
    })
    expect(resolveConfig({ pollIntervalSec: 'fast' as unknown as number }).pollIntervalSec).toBe(60)
  })

  it('operator who chose a USD display gets it resolved onto the service options', async () => {
    // Given a saved USD display with a custom rate
    const { resolveConfig } = await loadPlugin()
    // When resolveConfig runs
    const resolved = resolveConfig({ spendCurrency: 'USD', cnyPerUsd: 7.1 })
    // Then the display travels with the other options, and an unusable rate falls back
    expect(resolved.display).toEqual({ currency: 'USD', cnyPerUsd: 7.1 })
    expect(resolveConfig({ spendCurrency: 'USD', cnyPerUsd: 0 }).display.cnyPerUsd).toBe(7.2)
  })

  it('operator gets a settings field for every config key because each one is volatile', async () => {
    // Given the Config schema the Host reads when it decides what the settings page may hold and write
    const { Config } = await loadPlugin()
    const dict = (Config as unknown as { dict: Record<string, { meta?: { volatile?: boolean } }> }).dict
    // When every declared field is inspected
    // Then each is volatile, which is exactly what the Host requires


    const fields = ['enabled', 'pollIntervalSec', 'retainDays']
    for (const field of fields) {
      expect(dict[field]?.meta?.volatile, field).toBe(true)
    }
  })
})

describe('host apply', () => {
  it('operator gets every usage route registered and the service started when enabled', async () => {
    // Given an enabled plugin and a host context that records routes and listeners
    const { apply } = await loadPlugin()
    const { ctx, registered, listeners } = makeCtx()
    // When apply runs
    apply(ctx, {})
    // Then every usage route is mounted and exactly one lifecycle listener is collecting
    expect([...registered.keys()].sort()).toEqual([
      '/api/dsh-usage/day',
      '/api/dsh-usage/overview',
      '/api/dsh-usage/partner',
      '/api/dsh-usage/refresh',
      '/api/dsh-usage/update',
      '/api/dsh-usage/update/apply',
      '/api/dsh-usage/update/notes',
    ])
    expect(listeners()).toBe(1)
  })

  it('mounts nothing when the plugin is disabled', async () => {
    const { apply } = await loadPlugin()
    const { ctx, registered, listeners } = makeCtx()
    apply(ctx, { enabled: false })
    expect(registered.size).toBe(0)
    expect(listeners()).toBe(0)
  })

  it('re-arms on a Host row reload with the newly saved config, including disable then enable', async () => {
    const { apply } = await loadPlugin()
    const first = makeCtx()
    apply(first.ctx, {})
    expect(first.registered.size).toBe(7)



    disposeAll()
    expect(first.registered.size).toBe(0)

    const disabled = makeCtx()
    apply(disabled.ctx, { enabled: false })
    await settle()
    expect(disabled.registered.size).toBe(0)
    expect(disabled.listeners()).toBe(0)

    disposeAll()
    const enabled = makeCtx()
    apply(enabled.ctx, { enabled: true })

    expect(enabled.registered.size).toBe(0)
    await settle()
    expect([...enabled.registered.keys()].sort()).toEqual(['/api/dsh-usage/day', '/api/dsh-usage/overview', '/api/dsh-usage/partner', '/api/dsh-usage/refresh', '/api/dsh-usage/update', '/api/dsh-usage/update/apply', '/api/dsh-usage/update/notes'])
    expect(enabled.listeners()).toBe(1)
  })

  it('does not start a successor whose fiber went down inside the flush window', async () => {
    const { apply } = await loadPlugin()
    const first = makeCtx()
    apply(first.ctx, {})
    disposeAll()

    const second = makeCtx()
    apply(second.ctx, {})
    expect(second.registered.size).toBe(0)


    disposeAll()
    await settle()
    expect(second.registered.size).toBe(0)
    expect(second.listeners()).toBe(0)
  })

  it('keeps the flush chain for the reload after a row disposed before it started', async () => {
    const { apply } = await loadPlugin()
    const first = makeCtx()
    apply(first.ctx, {})
    disposeAll()



    const skipped = makeCtx()
    apply(skipped.ctx, {})
    disposeAll()

    const third = makeCtx()
    apply(third.ctx, {})
    expect(third.registered.size).toBe(0)
    await settle()
    expect([...third.registered.keys()].sort()).toEqual(['/api/dsh-usage/day', '/api/dsh-usage/overview', '/api/dsh-usage/partner', '/api/dsh-usage/refresh', '/api/dsh-usage/update', '/api/dsh-usage/update/apply', '/api/dsh-usage/update/notes'])
    expect(third.listeners()).toBe(1)
    expect(skipped.listeners()).toBe(0)
  })

  it('runs at most once per process (mountOnce)', async () => {
    const { apply } = await loadPlugin()
    const first = makeCtx()
    apply(first.ctx, {})
    const second = makeCtx()
    apply(second.ctx, {})
    expect(second.registered.size).toBe(0)
    expect(second.listeners()).toBe(0)
    expect(first.registered.size).toBe(7)
  })
})

describe('live settings write (volatile path)', () => {
  it('operator disabling a live row through a volatile write unmounts it without a reload', async () => {
    // Given a running activation whose enabled field the Host handed over as a live reference
    const { apply } = await loadPlugin()
    const enabled = volatileField(true)
    const { ctx, registered, commitVolatile } = makeCtx()
    apply(ctx, { enabled })
    expect(registered.size).toBe(7)
    // When the user saves the disable, which the Loader commits into that same reference
    enabled.set(false)
    commitVolatile()
    // Then the routes are released on the same activation, with no remount of the row
    expect(registered.size).toBe(0)
  })

  it('operator re-enabling a live row through a volatile write restores it in place', async () => {
    // Given a row the user has switched off through the live write path
    const { apply } = await loadPlugin()
    const enabled = volatileField(true)
    const { ctx, registered, commitVolatile } = makeCtx()
    apply(ctx, { enabled })
    enabled.set(false)
    commitVolatile()
    expect(registered.size).toBe(0)
    // When the user saves the enable again
    enabled.set(true)
    commitVolatile()
    // Then every usage route comes back on the same activation, after the stopped

    await settle()
    expect([...registered.keys()].sort()).toEqual(['/api/dsh-usage/day', '/api/dsh-usage/overview', '/api/dsh-usage/partner', '/api/dsh-usage/refresh', '/api/dsh-usage/update', '/api/dsh-usage/update/apply', '/api/dsh-usage/update/notes'])
  })

  it('operator saving an unrelated field keeps the running service and its routes', async () => {
    // Given a live activation
    const { apply } = await loadPlugin()
    const pollIntervalSec = volatileField(60)
    const { ctx, registered, commitVolatile } = makeCtx()
    apply(ctx, { pollIntervalSec })
    // When the user changes only the poll cadence
    pollIntervalSec.set(300)
    commitVolatile([['pollIntervalSec']])
    // Then the routes stay registered: the edit reached the running instance

    expect(registered.size).toBe(7)
  })

  it('operator gets the newly committed cadence read at call time, not the activation value', async () => {
    // Given a live activation started with the default cadence
    const { apply, resolveConfig } = await loadPlugin()
    const pollIntervalSec = volatileField(60)
    const { ctx, commitVolatile } = makeCtx()
    apply(ctx, { pollIntervalSec })
    // When the user commits a new cadence
    pollIntervalSec.set(300)
    commitVolatile([['pollIntervalSec']])
    // Then re-reading the settings follows the live reference rather than the

    expect(resolveConfig({ pollIntervalSec }).pollIntervalSec).toBe(300)
  })
})
