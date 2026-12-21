import type { RemoteDeviceSnapshot } from '../../protocol.ts'
import { tt } from '../panel/helpers.ts'
import css from './remote-projects.module.css'

export function statusDotClass(device: RemoteDeviceSnapshot | undefined, syncing: boolean): string {
  if (syncing || device?.status === 'syncing') return `${css.dot} ${css.dotSyncing}`
  if (device === undefined) return `${css.dot} ${css.dotIdle}`
  if (device.status === 'online') return `${css.dot} ${css.dotOnline}`
  if (device.status === 'error') return `${css.dot} ${css.dotError}`
  if (device.status === 'offline') return `${css.dot} ${css.dotOffline}`
  return `${css.dot} ${css.dotIdle}`
}

/** Status words worth surfacing next to a device; an online or idle device returns an empty string. */
export function deviceAttentionText(device: RemoteDeviceSnapshot | undefined, syncing: boolean): string {
  if (syncing || device?.status === 'syncing') return tt('projects.status.syncing')
  if (device?.status === 'offline') return tt('projects.status.offline')
  if (device?.status === 'error') return tt('projects.status.error')
  return ''
}

export function deviceStatusText(device: RemoteDeviceSnapshot | undefined, syncing: boolean): string {
  const attention = deviceAttentionText(device, syncing)
  if (attention !== '') return attention
  return device?.status === 'online' ? tt('projects.status.online') : tt('projects.status.idle')
}

export function deviceAddress(device: RemoteDeviceSnapshot | undefined): string {
  if (device === undefined) return ''
  return device.user ? `${device.user}@${device.host}` : device.host
}

export function deviceTooltip(alias: string, device: RemoteDeviceSnapshot | undefined, syncing: boolean): string {
  return [alias, deviceAddress(device), deviceStatusText(device, syncing)].filter(part => part !== '').join(' · ')
}
