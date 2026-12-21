/**
 * Device chip in the native conversation header for mirrored remote sessions,
 * so the owning SSH device stays visible once session rows no longer name it.
 */

import { type ReactNode, useRef, useState, useSyncExternalStore } from 'react'
import {
  IconRefreshOutlineRegular,
  IconSettingsOutlineRegular,
  IconTerminalOutlineRegular,
  Menu,
  type MenuEntry,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import { tt } from '../panel/helpers.ts'
import type { RemoteProjectsController } from './controller.ts'
import { deviceAddress, deviceStatusText, deviceTooltip, statusDotClass } from './device-status.ts'
import css from './remote-projects.module.css'

export interface RemoteSessionDeviceChipProps {
  sessionId?: string
  controller: RemoteProjectsController
}

export function RemoteSessionDeviceChip({ sessionId, controller }: RemoteSessionDeviceChipProps): ReactNode {
  const snap = useSyncExternalStore(controller.subscribe, controller.getSnapshot)
  const [open, setOpen] = useState(false)
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const target = typeof sessionId === 'string' && snap.mirrorSessionIds.has(sessionId)
    ? controller.remoteTargetForLocal(sessionId)
    : undefined
  const harnessTarget = target === undefined && typeof sessionId === 'string'
    ? controller.harnessDeviceForSession(sessionId)
    : undefined
  const alias = target?.alias ?? harnessTarget?.alias
  if (alias === undefined) return null
  const device = snap.devices.find(d => d.alias === alias)
  const syncing = snap.syncingAliases.has(alias) || device?.status === 'syncing'
  const details = [deviceAddress(device), device?.platform, deviceStatusText(device, syncing)]
    .filter((part): part is string => typeof part === 'string' && part !== '')
    .join(' · ')
  const items: MenuEntry[] = [
    { type: 'label', id: 'device', text: details === '' ? alias : `${alias} · ${details}` },
    { id: 'terminal', label: tt('projects.header.openTerminal'), icon: <IconTerminalOutlineRegular /> },
    { id: 'sync', label: tt('projects.header.syncDevice'), icon: <IconRefreshOutlineRegular className={syncing ? css.spinIcon : undefined} /> },
    { type: 'separator', id: 'manage-separator' },
    { id: 'manage', label: tt('projects.action.manageDevices'), icon: <IconSettingsOutlineRegular /> },
  ]
  const onSelect = (id: string): void => {
    setOpen(false)
    if (id === 'terminal') controller.openTerminalForDevice(alias)
    else if (id === 'sync') void controller.syncDevices({ alias, force: true })
    else if (id === 'manage') controller.openSshHostsManager('projects')
  }
  const label = `${tt('projects.header.aria')} · ${deviceTooltip(alias, device, syncing)}`

  const trigger = (
    <button
      ref={triggerRef}
      type="button"
      className={css.headerDeviceChip}
      data-dsh-plugin="ssh"
      data-ssh-session-device-chip={alias}
      aria-haspopup="menu"
      aria-expanded={open}
      aria-label={label}
      title={label}
      onClick={() => { setOpen(prev => !prev) }}
    >
      <span className={statusDotClass(device, syncing)} aria-hidden="true" />
      <span className={css.headerDeviceChipText}>{alias}</span>
    </button>
  )

  return (
    <Menu
      open={open}
      anchor={trigger}
      anchorRef={triggerRef}
      items={items}
      onClose={() => { setOpen(false) }}
      onSelect={onSelect}
      portal={true}
      dense={true}
      align="start"
    />
  )
}
