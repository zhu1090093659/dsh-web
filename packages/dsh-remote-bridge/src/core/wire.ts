// Preserve each Remote endpoint's exact argument names; the gateway rejects missing or extra keys.

import type { InvokeRemoteRequest } from '@deepseek-ai/dsh-api-gateway'

export type GatewayPeer = InvokeRemoteRequest['peer']

export interface GatewayInvokeRequest {
  readonly namespace: string
  readonly method: string
  readonly args: Readonly<Record<string, unknown>>
  // The bridge attaches its in-process peer; no client frame field can choose it.
  readonly peer: GatewayPeer
  readonly signal?: AbortSignal
}

export interface BridgeGateway {
  invoke(request: GatewayInvokeRequest): Promise<unknown>
  stream(request: GatewayInvokeRequest): Promise<AsyncIterable<unknown>>
}

// Address delegated children as children because the harness rejects them when sent as ordinary sessions.
export type SessionAddress = {
  readonly kind: 'session'
  readonly sessionId: string
} | {
  readonly kind: 'subagent'
  readonly parentSessionId: string
  readonly childSessionId: string
  readonly mode: SubagentMode
}

export type SubagentMode = 'one-shot' | 'continuable' | 'unknown'

export function sessionAddress(sessionId: string): SessionAddress {
  return { kind: 'session', sessionId }
}

export function subagentAddress(parentSessionId: string, childSessionId: string): SessionAddress {
  return { kind: 'subagent', parentSessionId, childSessionId, mode: 'unknown' }
}

export const CODE_SUBAGENT_ADDRESS_REQUIRED = 'session/agent-busy'

export const CODE_HOST_SESSION_NOT_FOUND = 'session/not-found'

export type WireName = 'request' | '_request' | 'none' | { readonly names: readonly string[] }

export interface WireRow {
  readonly namespace: string
  readonly method: string
  readonly wire: WireName
}

export const WIRE_TABLE: readonly WireRow[] = [
  { namespace: 'session', method: 'list', wire: '_request' },
  { namespace: 'session', method: 'create', wire: 'request' },
  { namespace: 'session', method: 'fork', wire: 'request' },
  { namespace: 'session', method: 'events', wire: 'request' },
  { namespace: 'session', method: 'follow', wire: 'request' },
  { namespace: 'session', method: 'prompt', wire: 'request' },
  { namespace: 'session', method: 'cancel', wire: 'request' },
  { namespace: 'session', method: 'attachment', wire: 'request' },
  { namespace: 'session', method: 'projections', wire: 'request' },
  { namespace: 'models', method: 'catalog', wire: 'none' },
  { namespace: 'session', method: 'selectModel', wire: 'request' },
  { namespace: 'session', method: 'rename', wire: 'request' },
  { namespace: 'workspace', method: 'pinSession', wire: 'request' },
  { namespace: 'workspace', method: 'unpinSession', wire: 'request' },
  { namespace: 'workspace', method: 'archiveSession', wire: 'request' },
  { namespace: 'workspace', method: 'unarchiveSession', wire: 'request' },
  { namespace: 'agentPresets', method: 'list', wire: 'none' },
  { namespace: 'commands', method: 'list', wire: { names: ['agentId'] } },
  { namespace: 'commands', method: 'execute', wire: { names: ['agentId', 'line', 'submittedAttachments'] } },
  { namespace: 'skills', method: 'list', wire: 'request' },
  { namespace: 'userQuestions', method: 'answer', wire: { names: ['agentId', 'callId', 'answer'] } },
  { namespace: 'userQuestions', method: 'attachWait', wire: { names: ['agentId', 'callId'] } },
  { namespace: 'pluginInventory', method: 'list', wire: 'none' },
  { namespace: 'pluginManager', method: 'listPlugins', wire: 'none' },
]

const WIRE_INDEX = new Map<string, Map<string, WireRow>>()
for (const row of WIRE_TABLE) {
  let byMethod = WIRE_INDEX.get(row.namespace)
  if (byMethod === undefined) {
    byMethod = new Map()
    WIRE_INDEX.set(row.namespace, byMethod)
  }
  byMethod.set(row.method, row)
}

export function wireRowFor(namespace: string, method: string): WireRow | undefined {
  return WIRE_INDEX.get(namespace)?.get(method)
}

export function wireArgs(namespace: string, method: string, request: Readonly<Record<string, unknown>> = {}): Record<string, unknown> {
  const wire = wireRowFor(namespace, method)?.wire ?? 'request'
  if (wire === 'none') return {}
  if (typeof wire === 'object') {
    const named: Record<string, unknown> = {}
    for (const name of wire.names) if (Object.hasOwn(request, name)) named[name] = request[name]
    return named
  }
  return { [wire]: request }
}
