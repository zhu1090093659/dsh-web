
import type { RemoteBridgeDeltas } from './delta.ts'
import type { ReconcileSeat } from './reconcile.ts'
import { KNOWN_METHODS } from './protocol.ts'

export const REMOTE_BRIDGE_SERVICE = 'remoteBridge'

export interface RemoteBridgeCall {
  readonly connectionId: string
  declares(capability: string): boolean
  readonly deltas: RemoteBridgeDeltas
  readonly reconcile?: ReconcileSeat
}

export type RemoteBridgeMethodResult =
  | { readonly ok: true; readonly r?: unknown }
  | { readonly ok: false; readonly code: string; readonly msg: string }

export type RemoteBridgeMethodHandler = (
  payload: Readonly<Record<string, unknown>>,
  call: RemoteBridgeCall,
) => RemoteBridgeMethodResult | Promise<RemoteBridgeMethodResult>

export interface RemoteBridgeMethods {
  readonly capability?: string
  readonly methods: Readonly<Record<string, RemoteBridgeMethodHandler>>
}

export interface RemoteBridgeFace {
  registerMethods(table: RemoteBridgeMethods): () => void
  broadcast(topic: string, payload: unknown, capability?: string): number
}

export interface RemoteBridgeFanout {
  broadcast(topic: string, payload: unknown): number
  broadcastTo(capability: string, topic: string, payload: unknown): number
}

interface RegisteredMethod {
  readonly capability: string | undefined
  readonly handler: RemoteBridgeMethodHandler
}

export class RemoteBridgeRegistry {
  readonly #methods = new Map<string, RegisteredMethod>()

  registerMethods(table: RemoteBridgeMethods): () => void {
    const entries: [string, RegisteredMethod][] = []
    for (const [name, handler] of Object.entries(table.methods)) {
      if (name.trim() === '') throw new Error('a remote bridge method needs a non-empty name')
      if (typeof handler !== 'function') throw new Error(`remote bridge method ${name} has no handler`)
      // Protocol methods cannot be overridden by extensions.


      if (KNOWN_METHODS.has(name)) throw new Error(`remote bridge method ${name} is a protocol method`)
      if (this.#methods.has(name)) throw new Error(`remote bridge method ${name} is already registered`)
      entries.push([name, { capability: table.capability, handler }])
    }
    for (const [name, entry] of entries) this.#methods.set(name, entry)
    return () => {
      for (const [name, entry] of entries) {


        if (this.#methods.get(name) === entry) this.#methods.delete(name)
      }
    }
  }





  has(method: string): boolean {
    return this.#methods.has(method)
  }













  capabilities(): readonly string[] {
    const names = new Set<string>()
    for (const entry of this.#methods.values()) {
      if (entry.capability !== undefined && entry.capability.trim() !== '') names.add(entry.capability)
    }
    return [...names].sort()
  }






  handlerFor(method: string, declares: (capability: string) => boolean): RemoteBridgeMethodHandler | undefined {
    const entry = this.#methods.get(method)
    if (entry === undefined) return undefined
    if (entry.capability !== undefined && !declares(entry.capability)) return undefined
    return entry.handler
  }
}







export function createRemoteBridgeFace(methods: RemoteBridgeRegistry, fanout: RemoteBridgeFanout): RemoteBridgeFace {
  return {
    registerMethods: table => methods.registerMethods(table),
    broadcast: (topic, payload, capability) => capability === undefined
      ? fanout.broadcast(topic, payload)
      : fanout.broadcastTo(capability, topic, payload),
  }
}

declare module '@deepseek-ai/cordis' {
  interface Context {





    remoteBridge: RemoteBridgeFace
  }
}
