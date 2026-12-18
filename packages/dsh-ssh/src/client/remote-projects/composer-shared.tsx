/** Shared permission/model option tables for remote composers and the remote hero controls. */

import type { ReactNode } from 'react'
import {
  PermissionIconFullAccessMedium,
  PermissionIconFullAccessRegular,
  PermissionIconReadOnlyMedium,
  PermissionIconReadOnlyRegular,
  PermissionIconWorkspaceWriteMedium,
  PermissionIconWorkspaceWriteRegular,
} from '@deepseek-ai/dsh-client-ui-primitives/client'

export type RemotePermissionPreset = 'workspace-write' | 'danger-full-access' | 'read-only'

type LocaleKey = Parameters<typeof import('../panel/helpers.ts').tt>[0]

export const PERMISSION_PRESETS: ReadonlyArray<{
  value: RemotePermissionPreset
  labelKey: LocaleKey
  descKey: LocaleKey
  triggerIcon: () => ReactNode
  menuIcon: () => ReactNode
}> = [
  {
    value: 'workspace-write',
    labelKey: 'projects.permission.workspaceWrite',
    descKey: 'projects.permission.workspaceWriteDesc',
    triggerIcon: () => <PermissionIconWorkspaceWriteMedium />,
    menuIcon: () => <PermissionIconWorkspaceWriteRegular />,
  },
  {
    value: 'danger-full-access',
    labelKey: 'projects.permission.fullAccess',
    descKey: 'projects.permission.fullAccessDesc',
    triggerIcon: () => <PermissionIconFullAccessMedium />,
    menuIcon: () => <PermissionIconFullAccessRegular />,
  },
  {
    value: 'read-only',
    labelKey: 'projects.permission.readOnly',
    descKey: 'projects.permission.readOnlyDesc',
    triggerIcon: () => <PermissionIconReadOnlyMedium />,
    menuIcon: () => <PermissionIconReadOnlyRegular />,
  },
]

export const DEFAULT_EFFORTS = ['low', 'medium', 'high', 'max'] as const

export function formatEffortLabel(effort: string | undefined): string {
  if (effort === undefined || effort.trim() === '') return ''
  const lower = effort.trim().toLowerCase()
  if (lower === 'xhigh') return 'XHigh'
  return lower.charAt(0).toUpperCase() + lower.slice(1)
}
