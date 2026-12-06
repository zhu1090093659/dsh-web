import { t } from './locales.ts'
import type { AgentsKey } from './locales.ts'
import type { AgentsPermission } from '../protocol.ts'

export const PERMISSION_MODES: readonly AgentsPermission[] = ['read-only', 'workspace-write', 'danger-full-access']

const PERMISSION_KEYS: Record<AgentsPermission, AgentsKey> = {
  'read-only': 'permission.read-only',
  'workspace-write': 'permission.workspace-write',
  'danger-full-access': 'permission.danger-full-access',
}

export function permissionLabel(permission: AgentsPermission | undefined): string {
  return permission === undefined ? t('member.inherit') : t(PERMISSION_KEYS[permission])
}
