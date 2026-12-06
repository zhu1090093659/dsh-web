// Bulk updates exclude @deepseek-ai packages and rows whose declared DSH minimum is unsatisfied.

import type { PluginUpdateItem } from './protocol.ts'

export const OFFICIAL_SCOPE = '@deepseek-ai/'

export interface IgnoredPluginUpdate {
  id: string
  version: string
}

export function isUpdateIgnored(item: PluginUpdateItem, ignored: readonly IgnoredPluginUpdate[]): boolean {
  return ignored.some(entry => entry.id === item.id && entry.version === item.latest)
}

export function unignoredUpdates(items: readonly PluginUpdateItem[], ignored: readonly IgnoredPluginUpdate[]): PluginUpdateItem[] {
  return items.filter(item => !isUpdateIgnored(item, ignored))
}

export function ignoredUpdates(items: readonly PluginUpdateItem[], ignored: readonly IgnoredPluginUpdate[]): PluginUpdateItem[] {
  return items.filter(item => isUpdateIgnored(item, ignored))
}

export function withIgnoredUpdate(current: readonly IgnoredPluginUpdate[], item: PluginUpdateItem): IgnoredPluginUpdate[] {
  if (isUpdateIgnored(item, current)) return [...current]
  return [...current, { id: item.id, version: item.latest }]
}

export function withoutIgnoredUpdate(current: readonly IgnoredPluginUpdate[], item: PluginUpdateItem): IgnoredPluginUpdate[] {
  return current.filter(entry => entry.id !== item.id || entry.version !== item.latest)
}

export function isThirdPartyPlugin(id: string): boolean {
  return !id.startsWith(OFFICIAL_SCOPE)
}

export function thirdPartyUpdates(items: readonly PluginUpdateItem[]): PluginUpdateItem[] {
  return items.filter(item => isThirdPartyPlugin(item.id))
}

export function isUpdateApplicable(item: PluginUpdateItem): boolean {
  return item.compatible !== false
}

export function applicableUpdates(items: readonly PluginUpdateItem[]): PluginUpdateItem[] {
  return thirdPartyUpdates(items).filter(isUpdateApplicable)
}
