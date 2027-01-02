import type { ComponentType } from 'react'
import { BrowserScreenshotToolView, type BrowserScreenshotToolViewProps } from './BrowserScreenshotToolView.tsx'

export const SCREENSHOT_TOOLVIEW_SLOT = 'tool.call.toolview'

interface ScreenshotSlotPort {
  inject(name: string, seats: () => (() => void) | void): (() => void) | void
  register(
    options: { readonly name: 'tool.call.toolview'; readonly key: string; readonly locale: string },
    view: ComponentType<BrowserScreenshotToolViewProps>,
  ): (() => void) | void
}

export function registerScreenshotToolview(source: unknown, locale: string): void {
  if (typeof source !== 'object' || source === null) return
  const slots = (source as { slots?: unknown }).slots as ScreenshotSlotPort | undefined
  if (typeof slots?.inject !== 'function' || typeof slots?.register !== 'function') return
  slots.inject(SCREENSHOT_TOOLVIEW_SLOT, () => {
    try {
      const dispose = slots.register({ name: SCREENSHOT_TOOLVIEW_SLOT, key: 'browser_screenshot', locale }, BrowserScreenshotToolView)
      return typeof dispose === 'function' ? dispose : () => {}
    } catch {
      return () => {}
    }
  })
}
