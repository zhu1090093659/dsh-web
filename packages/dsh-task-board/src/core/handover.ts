import { isTaskPermission, type TaskPermission, type TaskRecord } from './tasks.ts'

export type { TaskPermission }

export interface TaskHandoverInput {
  workspaceId?: string
  mode?: string
  permission?: TaskPermission
  references: string[]
}

export interface TaskHandover extends TaskHandoverInput {
  bundledAt: number
}

export const HANDOVER_MAX_REFERENCES = 32
export const HANDOVER_MAX_REFERENCE_BYTES = 512
export const HANDOVER_MAX_TOTAL_BYTES = 8 * 1024
export const HANDOVER_MAX_TARGET_BYTES = 256

export const DEFAULT_SESSION_PERMISSION: TaskPermission = 'read-only'

export const PERMISSION_RANK: ReadonlyMap<TaskPermission, number> = new Map([
  ['read-only', 0],
  ['workspace-write', 1],
  ['danger-full-access', 2],
])

function byteLength(value: string): number {
  return new TextEncoder().encode(value).length
}

export function sanitizeHandover(value: unknown): TaskHandoverInput | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const bundle = value as Record<string, unknown>
  const keys = Object.keys(bundle)
  if (!keys.every(key => ['workspaceId', 'mode', 'permission', 'references'].includes(key))) return undefined
  if (!Array.isArray(bundle.references)) return undefined
  if (bundle.references.length > HANDOVER_MAX_REFERENCES) return undefined
  let total = 0
  for (const reference of bundle.references) {
    if (typeof reference !== 'string' || reference === '') return undefined
    const size = byteLength(reference)
    if (size > HANDOVER_MAX_REFERENCE_BYTES) return undefined
    total += size
    if (total > HANDOVER_MAX_TOTAL_BYTES) return undefined
  }
  for (const key of ['workspaceId', 'mode'] as const) {
    const target: unknown = bundle[key]
    if (target !== undefined && (typeof target !== 'string' || byteLength(target) > HANDOVER_MAX_TARGET_BYTES)) return undefined
  }
  if (bundle.permission !== undefined && !isTaskPermission(bundle.permission)) return undefined
  const workspaceId = bundle.workspaceId
  const mode = bundle.mode
  return {
    ...(typeof workspaceId === 'string' ? { workspaceId } : {}),
    ...(typeof mode === 'string' ? { mode } : {}),
    ...(bundle.permission === undefined ? {} : { permission: bundle.permission as TaskPermission }),
    references: [...bundle.references as string[]],
  }
}

export function handoverOf(input: TaskHandoverInput, now: number): TaskHandover {
  return { ...input, bundledAt: now }
}

export function effectivePermission(task: Pick<TaskRecord, 'permission' | 'handover'>): TaskPermission | undefined {
  return task.handover?.permission ?? task.permission
}

export function exceedsSessionDefault(permission: TaskPermission | undefined, sessionDefault: TaskPermission): boolean {
  if (permission === undefined) return false
  return (PERMISSION_RANK.get(permission) ?? -1) > (PERMISSION_RANK.get(sessionDefault) ?? -1)
}

export function permissionCarriedBy(holder: TaskPermission, permission: TaskPermission | undefined): boolean {
  return !exceedsSessionDefault(permission, holder)
}

export function requiresPermissionConfirmation(
  task: Pick<TaskRecord, 'permission' | 'handover' | 'permissionConfirmedAt'>,
  sessionDefault: TaskPermission = DEFAULT_SESSION_PERMISSION,
): boolean {
  return exceedsSessionDefault(effectivePermission(task), sessionDefault) && task.permissionConfirmedAt === undefined
}
