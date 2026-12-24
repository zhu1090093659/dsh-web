/** NDJSON control protocol between a Mac Host and the DSH host that owns the remote session. */

import type { RemoteAgentPresetOption, RemotePromptImageMediaType, RemoteTurnLiveEvent } from '../protocol.ts'
import type { RemoteSessionActionKind, RemoteSessionReading } from '../protocol.ts'

export const HOST_TURN_SOCKET_NAME = 'dsh-ssh-host-turn.sock'

export interface HostTurnPromptImage {
  mediaType: RemotePromptImageMediaType
  data: string
  name?: string
}

export interface HostTurnPromptRequest {
  op: 'prompt'
  requestId: string
  sessionId?: string
  cwd: string
  prompt: string
  images?: HostTurnPromptImage[]
  mode: 'queue' | 'steer'
  stream: boolean
  permissionMode?: string
  provider?: string
  model?: string
  reasoningEffort?: string
  agentPreset?: string
  fresh?: boolean
}

export interface HostTurnListPresetsRequest {
  op: 'list-presets'
}

export interface HostTurnCancelRequest {
  op: 'cancel'
  sessionId: string
}

export interface HostTurnUpdateQueueRequest {
  op: 'update-queue'
  sessionId: string
  itemId: string
  action: { kind: 'remove' } | { kind: 'steer' } | { kind: 'edit'; content: Array<{ type: 'text'; text: string }> }
}

export interface HostTurnHelloRequest {
  op: 'hello'
}

export interface HostTurnSessionStatesRequest {
  op: 'session-states'
  sessionIds: string[]
}

export interface HostTurnForkSideRequest {
  op: 'fork-side'
  requestId: string
  sessionId: string
}

export interface HostTurnSessionActionRequest {
  op: 'session-action'
  action: RemoteSessionActionKind
  sessionId: string
  title?: string
  stopActivity?: boolean
  throughTurn?: number
  allowMigration?: boolean
}

export interface HostTurnListReadingRequest {
  op: 'list-reading'
}

export interface HostTurnSubagentPromptRequest {
  op: 'subagent-prompt'
  requestId: string
  childSessionId: string
  delivery: 'queue' | 'steer'
  content: Array<{ type: 'text'; text: string }>
  clientTimeZone?: string
}

export interface HostTurnSubagentInterruptRequest {
  op: 'subagent-interrupt'
  childSessionId: string
}

export interface HostTurnSelectModelRequest {
  op: 'select-model'
  sessionId: string
  provider: string
  model: string
  reasoningEffort?: string
  subagent?: boolean
}

export type HostTurnRequest =
  | HostTurnPromptRequest
  | HostTurnListPresetsRequest
  | HostTurnCancelRequest
  | HostTurnUpdateQueueRequest
  | HostTurnForkSideRequest
  | HostTurnSessionActionRequest
  | HostTurnListReadingRequest
  | HostTurnHelloRequest
  | HostTurnSessionStatesRequest
  | HostTurnSubagentPromptRequest
  | HostTurnSubagentInterruptRequest
  | HostTurnSelectModelRequest

export type HostTurnResponse =
  | { type: 'ready'; pid: number }
  | { type: 'presets'; presets: RemoteAgentPresetOption[] }
  | { type: 'accepted'; sessionId: string; started: boolean }
  | { type: 'forked'; sessionId: string }
  | {
    type: 'session-action-ok'
    action: RemoteSessionActionKind
    sessionId: string
    title?: string
    seq?: number
    pinned?: boolean
    archived?: boolean
    reading?: RemoteSessionReading
  }
  | { type: 'reading-list'; items: Array<{ sessionId: string } & RemoteSessionReading> }
  | { type: 'session-states'; states: Array<{ sessionId: string; running: boolean }> }
  | { type: 'event'; event: RemoteTurnLiveEvent }
  | { type: 'heartbeat' }
  | { type: 'done'; ok: boolean; cancelled?: boolean; error?: string }
  | { type: 'accepted-cancel' }
  | { type: 'accepted-queue' }
  | { type: 'accepted-subagent'; messageId?: string }
  | { type: 'accepted-interrupt' }
  | { type: 'selected-model' }
  | { type: 'error'; error: string; code?: string; details?: unknown }
