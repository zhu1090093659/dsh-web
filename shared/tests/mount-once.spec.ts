import { describe, expect, it, vi } from 'vitest'
import { mountOnce } from '../host/mount-once.ts'

const MOUNTED = Symbol.for('dsh-web.mounted-plugins')

/** Flushes the microtask used to defer release handovers. */
async function settle(): Promise<void> {
  await Promise.resolve()
  await Promise.resolve()
}

/**
 * Minimal cordis effect double: callbacks run immediately, returned functions are fiber disposers, and fiber disposal runs all collected disposers.
 */
function fakeCtx(): { effect: ReturnType<typeof vi.fn>; dispose: () => void } {
  const disposers: Array<() => void> = []
  const effect = vi.fn((fn: () => unknown) => {
    const returned = fn()
    if (typeof returned === 'function') disposers.push(returned as () => void)
  })
  return {
    effect,
    dispose: () => {
      for (const dispose of disposers.splice(0).reverse()) dispose()
    },
  }
}

describe('mountOnce', () => {
  it('runs the first mount and releases the name on fiber disposal', () => {
    const apply = vi.fn()
    const wrapped = mountOnce('@linxin666/dsh-pet', apply)
    const ctx = fakeCtx()
    wrapped(ctx, { enabled: true })
    expect(apply).toHaveBeenCalledTimes(1)
    expect(apply).toHaveBeenCalledWith(ctx, { enabled: true })
    expect(ctx.effect).toHaveBeenCalledTimes(1)
    ctx.dispose()
    wrapped(fakeCtx())
    expect(apply).toHaveBeenCalledTimes(2)
  })

  it('replays a mount refused while another fiber held the name', async () => {
    const apply = vi.fn()
    const wrapped = mountOnce('@linxin666/dsh-task-board', apply)
    const holder = fakeCtx()
    const reloaded = fakeCtx()
    wrapped(holder, { plugin: 'previous-entry' })

    wrapped(reloaded, { plugin: 'reloaded-entry' })

    expect(apply).toHaveBeenCalledTimes(1)

    holder.dispose()
    await settle()
    expect(apply).toHaveBeenCalledTimes(2)
    expect(apply).toHaveBeenLastCalledWith(reloaded, { plugin: 'reloaded-entry' })
    reloaded.dispose()
  })

  it('never replays a refused mount whose own fiber was disposed first', async () => {
    const apply = vi.fn()
    const wrapped = mountOnce('@linxin666/dsh-market', apply)
    const holder = fakeCtx()
    const abandoned = fakeCtx()
    wrapped(holder)
    wrapped(abandoned)
    abandoned.dispose()

    holder.dispose()
    await settle()

    expect(apply).toHaveBeenCalledTimes(1)
  })

  it('keeps exactly one live mount when several waiters race the release', async () => {
    const apply = vi.fn()
    const wrapped = mountOnce('@linxin666/dsh-usage', apply)
    const holder = fakeCtx()
    const first = fakeCtx()
    const second = fakeCtx()
    wrapped(holder)
    wrapped(first)
    wrapped(second)
    expect(apply).toHaveBeenCalledTimes(1)

    holder.dispose()
    await settle()
    expect(apply).toHaveBeenCalledTimes(2)
    expect(apply).toHaveBeenLastCalledWith(first)
    expect(apply).not.toHaveBeenCalledWith(second)

    first.dispose()
    await settle()
    expect(apply).toHaveBeenCalledTimes(3)
    expect(apply).toHaveBeenLastCalledWith(second)
    second.dispose()
  })

  it('honors the shared Set a copy built from the older guard created', () => {
    const registry = globalThis as Record<symbol, unknown>
    const previous = registry[MOUNTED]
    registry[MOUNTED] = new Set(['@linxin666/dsh-legacy-holder'])
    try {
      const ctx = fakeCtx()
      mountOnce('@linxin666/dsh-skills-satellite', (_ctx: unknown) => {})(ctx)

      const shared = registry[MOUNTED]
      expect(shared).toBeInstanceOf(Set)
      expect([...(shared as Set<string>)].sort()).toEqual([
        '@linxin666/dsh-legacy-holder',
        '@linxin666/dsh-skills-satellite',
      ])
      ctx.dispose()
    } finally {
      if (previous === undefined) delete registry[MOUNTED]
      else registry[MOUNTED] = previous
    }
  })

  it('repairs a foreign value left under the shared registry key', () => {
    const registry = globalThis as Record<symbol, unknown>
    const previous = registry[MOUNTED]
    registry[MOUNTED] = new Map([['@linxin666/dsh-stale', {}]])
    try {
      const apply = vi.fn()
      const ctx = fakeCtx()
      mountOnce('@linxin666/dsh-repaired-row', apply)(ctx)
      expect(apply).toHaveBeenCalledTimes(1)
      expect((registry[MOUNTED] as Set<string>).has('@linxin666/dsh-repaired-row')).toBe(true)
      ctx.dispose()
    } finally {
      if (previous === undefined) delete registry[MOUNTED]
      else registry[MOUNTED] = previous
    }
  })

  it('lets different package names mount independently', () => {
    const applyA = vi.fn()
    const applyB = vi.fn()
    const ctxA = fakeCtx()
    const ctxB = fakeCtx()
    mountOnce('@linxin666/dsh-client-ui-usage', applyA)(ctxA)
    mountOnce('@linxin666/dsh-remote-web-ui', applyB)(ctxB)
    mountOnce('@linxin666/dsh-client-ui-usage', applyA)(fakeCtx())
    mountOnce('@linxin666/dsh-remote-web-ui', applyB)(fakeCtx())
    expect(applyA).toHaveBeenCalledTimes(1)
    expect(applyB).toHaveBeenCalledTimes(1)
    ctxA.dispose()
    ctxB.dispose()
  })
})