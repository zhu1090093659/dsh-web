import { describe, expect, it } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { createOwnerPeer } from '../src/core/owner-peer.ts'

describe('owner peer fiber abort binding', () => {
  it('operator sees the owner peer abort immediately when ctx.fiber.signal aborts', () => {
    // Given a context exposing a Cordis fiber AbortSignal and effect hook
    const controller = new AbortController()
    let disposed = 0
    const ctx = {
      fiber: { signal: controller.signal },
      effect: (fn: () => () => void) => {
        const stop = fn()
        return () => { disposed += 1; stop() }
      },
    } as unknown as Context

    // When the owner peer is created and the fiber signal aborts
    const peer = createOwnerPeer(ctx)
    const before = peer.signal.aborted
    controller.abort(new Error('plugin unloading'))
    const after = peer.signal.aborted
    void peer.dispose()

    // Then the peer signal aborts with the fiber before any explicit dispose
    expect([before, after, disposed]).toEqual([false, true, 0])
  })
})
