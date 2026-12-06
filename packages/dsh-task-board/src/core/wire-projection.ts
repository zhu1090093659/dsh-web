import type { TaskBoardSnapshot } from '../protocol.ts'
import type { TaskBoardExtensionPayload } from './extension.ts'
import type { TaskRecord } from './tasks.ts'

const CREDENTIAL_KEYS: ReadonlySet<string> = new Set([
  'leasetoken',
  'lease_token',
  'token',
  'secret',
  'password',
  'apikey',
  'credential',
])

function withoutCredentials(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutCredentials)
  if (value === null || typeof value !== 'object') return value
  const copy: Record<string, unknown> = {}
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (CREDENTIAL_KEYS.has(key.toLowerCase())) continue
    copy[key] = withoutCredentials(entry)
  }
  return copy
}

export function projectTaskForWire(task: TaskRecord): TaskRecord {
  const stored = task.integrations
  if (stored === undefined) return task
  const integrations: Record<string, TaskBoardExtensionPayload> = {}
  for (const [id, payload] of Object.entries(stored)) {
    integrations[id] = withoutCredentials(payload) as TaskBoardExtensionPayload
  }
  return { ...task, integrations }
}

export function projectSnapshotForWire(snapshot: TaskBoardSnapshot): TaskBoardSnapshot {
  return { ...snapshot, tasks: snapshot.tasks.map(projectTaskForWire) }
}
