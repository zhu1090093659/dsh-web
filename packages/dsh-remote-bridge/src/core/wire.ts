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
  /** Client uplink items delivered to a duplex Remote stream through `invocation.uplink()`. */
  readonly uplink?: AsyncIterable<unknown>
  /** Carrier frame byte budget advertised to the Remote method (e.g. terminal snapshot inputWindow). */
  readonly uplinkWindow?: { readonly maxBytes: number; readonly frameOverheadBytes: number }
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
  { namespace: 'workspace', method: 'deleteSession', wire: 'request' },
  { namespace: 'agentPresets', method: 'list', wire: 'none' },
  { namespace: 'commands', method: 'list', wire: { names: ['agentId'] } },
  { namespace: 'commands', method: 'execute', wire: { names: ['agentId', 'line', 'submittedAttachments'] } },
  { namespace: 'skills', method: 'list', wire: 'request' },
  { namespace: 'userQuestions', method: 'answer', wire: { names: ['agentId', 'callId', 'answer'] } },
  { namespace: 'userQuestions', method: 'attachWait', wire: { names: ['agentId', 'callId'] } },
  { namespace: 'pluginInventory', method: 'list', wire: 'none' },
  { namespace: 'pluginManager', method: 'listPlugins', wire: 'none' },
  { namespace: 'session', method: 'state', wire: 'request' },
  { namespace: 'session', method: 'updateQueue', wire: 'request' },
  { namespace: 'session', method: 'resumeQueue', wire: 'request' },
  { namespace: 'session', method: 'searchStream', wire: 'request' },
  { namespace: 'job', method: 'follow', wire: 'request' },
  { namespace: 'job', method: 'kill', wire: 'request' },
  { namespace: 'subagents', method: 'prompt', wire: 'request' },
  { namespace: 'subagents', method: 'interruptByUser', wire: { names: ['childSessionId'] } },
  { namespace: 'subagents', method: 'selectModelByUser', wire: 'request' },
  { namespace: 'schedule', method: 'deliveryLimits', wire: 'none' },
  { namespace: 'schedule', method: 'catalog', wire: 'none' },
  { namespace: 'schedule', method: 'list', wire: 'request' },
  { namespace: 'schedule', method: 'view', wire: 'request' },
  { namespace: 'schedule', method: 'history', wire: 'request' },
  { namespace: 'schedule', method: 'create', wire: 'request' },
  { namespace: 'schedule', method: 'run', wire: 'request' },
  { namespace: 'schedule', method: 'deleteInactive', wire: 'none' },
  { namespace: 'schedule', method: 'edit', wire: 'request' },
  { namespace: 'fileReferences', method: 'list', wire: { names: ['agentId', 'query'] } },
  { namespace: 'fileUploads', method: 'upload', wire: { names: ['agentId', 'request'] } },
  { namespace: 'workspaceFiles', method: 'list', wire: { names: ['workspaceFileScopeId', 'location'] } },
  { namespace: 'workspaceFiles', method: 'stat', wire: { names: ['workspaceFileScopeId', 'location'] } },
  { namespace: 'workspaceFiles', method: 'read', wire: { names: ['workspaceFileScopeId', 'location', 'range'] } },
  { namespace: 'workspaceFiles', method: 'readBytes', wire: { names: ['workspaceFileScopeId', 'location', 'options'] } },
  { namespace: 'workspaceFiles', method: 'writeBytes', wire: { names: ['workspaceFileScopeId', 'location', 'data', 'options'] } },
  { namespace: 'workspaceFiles', method: 'search', wire: { names: ['workspaceFileScopeId', 'location', 'request'] } },
  { namespace: 'terminal', method: 'list', wire: { names: ['sessionId'] } },
  { namespace: 'terminal', method: 'shells', wire: { names: ['agentId'] } },
  { namespace: 'terminal', method: 'create', wire: { names: ['agentId', 'request'] } },
  { namespace: 'terminal', method: 'attach', wire: { names: ['agentId', 'id'] } },
  { namespace: 'terminal', method: 'close', wire: { names: ['agentId', 'id'] } },
  { namespace: 'terminal', method: 'rename', wire: { names: ['agentId', 'id', 'title'] } },
  { namespace: 'terminal', method: 'handBack', wire: { names: ['agentId', 'id', 'confirmed'] } },
  { namespace: 'terminal', method: 'environment', wire: { names: ['agentId'] } },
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
