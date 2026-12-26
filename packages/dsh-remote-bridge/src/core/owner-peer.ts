
import type { Context } from '@deepseek-ai/cordis'
import { bindFiberAbort } from './fiber-lifecycle.ts'
import type { GatewayPeer } from './wire.ts'

// Attach the owner principal only after pairing; no client frame can choose a principal, and forwarded events stay disabled.
export function createOwnerPeer(ctx: Context): GatewayPeer {
  const controller = new AbortController()
  const detachAbort = bindFiberAbort(ctx, controller)
  let completion: Promise<void> | undefined
  const peer: GatewayPeer = {
    id: `remote-bridge-owner:${crypto.randomUUID()}` as GatewayPeer['id'],
    ctx,
    principal: { kind: 'owner' },
    signal: controller.signal,
    interactions: 'none',
    dispose() {
      if (completion === undefined) {
        detachAbort()
        controller.abort()
        completion = Promise.resolve()
      }
      return completion
    },
  }
  ctx.effect(() => () => { void peer.dispose() }, 'remote-bridge owner peer')
  return peer
}
