import type { ComponentType } from 'react'
import { WinBashToolView, type WinBashToolViewProps } from './WinBashToolView.tsx'

export const WIN_BASH_TOOLVIEW_SLOT = 'tool.call.toolview'

export interface WinBashToolviewSlotPort {
  inject(name: string, seats: () => (() => void) | void): (() => void) | void
  register(options: { readonly name: 'tool.call.toolview'; readonly key: string; readonly locale: string }, view: ComponentType<WinBashToolViewProps>): (() => void) | void
}

export function registerWinBashToolview(source: unknown, locale: string): void {
  if (!isRecord(source) || !isRecord(source.slots)) return
  const slots = source.slots as unknown as WinBashToolviewSlotPort
  if (typeof slots.inject !== 'function' || typeof slots.register !== 'function') return
  slots.inject(WIN_BASH_TOOLVIEW_SLOT, () => {
    try {
      const dispose = slots.register({ name: WIN_BASH_TOOLVIEW_SLOT, key: 'win_bash', locale }, WinBashToolView)
      return typeof dispose === 'function' ? dispose : () => {}
    } catch {
      return () => {}
    }
  })
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}
