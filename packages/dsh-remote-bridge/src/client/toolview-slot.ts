// Mirror the keyed toolview slot locally because its owning client package is not a dependency here.

import type { ComponentType } from 'react'
import { UiPresentRow, type UiPresentRowProps } from './UiPresentRow.tsx'

export const TOOLVIEW_SLOT = 'tool.call.toolview'

export const PRESENT_TOOL = 'ui_present'

export interface ToolviewRegistration {
  readonly name: 'tool.call.toolview'
  readonly key: string
  readonly locale: string
}

export interface ToolviewSlotPort {
  inject(name: string, seats: () => (() => void) | Iterable<() => void>): void
  register(options: ToolviewRegistration, view: ComponentType<UiPresentRowProps>): () => void
}

export interface ToolviewSlotHost {
  readonly slots: unknown
}

export function registerPresentToolview(host: ToolviewSlotHost, locale: string): void {
  const slots = host.slots as unknown as ToolviewSlotPort
  slots.inject(TOOLVIEW_SLOT, () => {
    try {
      return slots.register({ name: TOOLVIEW_SLOT, key: PRESENT_TOOL, locale }, UiPresentRow)
    } catch {
      return () => {}
    }
  })
}
