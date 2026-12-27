import { settingsSection, type SettingsFace } from './usage.ts'

/** Delivery mode the desktop DSH conversation accepts for plain Enter while busy. */
export type BusyEnterBehavior = 'queue' | 'steer'

export const CONVERSATION_SETTINGS_NS = 'ui-conversation'

/** Read the user's DSH conversation setting; queue remains the safe default on old hosts. */
export function busyEnterBehavior(settings: SettingsFace | undefined): BusyEnterBehavior {
  const section = settingsSection(settings, CONVERSATION_SETTINGS_NS)
  if (typeof section !== 'object' || section === null) return 'queue'
  return (section as { busyEnter?: unknown }).busyEnter === 'steer' ? 'steer' : 'queue'
}
