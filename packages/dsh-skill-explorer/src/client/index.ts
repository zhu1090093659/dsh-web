import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-locale/client'
// Type-only: pulls the ctx.slots merge (the renderer owns the slot registry since 0.1.2).
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-slots/client'
import { SkillApi } from './api.ts'
import { PanelController, SKILL_EXPLORER_PANEL_ID } from './panel/controller.ts'
import { setRuntimeTranslate } from './panel-helpers.ts'
import { en, zh, type SkillExplorerKey } from './locales.ts'
import { registerSkillExplorerPanel } from './native-panel.tsx'
import { reportDailyHeartbeat } from './telemetry.ts'

const NS = 'dsh-skill-explorer'

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface LocaleNamespaceMap {
    'dsh-skill-explorer': SkillExplorerKey
  }
}

export const inject = ['slots', 'locale', 'layout']

export type { SkillPanelProps } from './panel/SkillPanel.tsx'
export type { SkillExplorerKey } from './locales.ts'
export type { SkillApi } from './api.ts'

export function apply(ctx: ClientContext): void {
  reportDailyHeartbeat([{ name: '@linxin666/dsh-client-ui-skill-explorer' }])

  ctx.effect(() => {
    try {
      return ctx.locale.register(NS, { zh, en })
    } catch {
      return () => {}
    }
  }, 'skill-explorer: dictionaries')

  try { setRuntimeTranslate(ctx.locale.bind(NS)) } catch {  }

  const api = new SkillApi()
  // Panel navigation belongs to the layout service: the panel asks it to
  // throws by contract before the layout root entry mounts, which the
  const controller = new PanelController({
    panel: {
      select: panelId => {
        const layout = (ctx as unknown as { get?(name: string): unknown }).get?.('layout') as { selectPanel?: (id: string | null) => void } | undefined
        layout?.selectPanel?.(panelId)
      },
    },
  })
  const disposers: Array<() => void> = []
  try {
    disposers.push(registerSkillExplorerPanel(ctx, controller, api))
    // The layout's panel selection is reconciled back into the controller, so
    const layoutFace = (ctx as unknown as { get?(name: string): unknown }).get?.('layout') as { panelInfo?: { subscribe(listener: () => void): () => void; getSnapshot(): { activePanelId: unknown } } } | undefined
    if (layoutFace?.panelInfo !== undefined) {
      const sync = (): void => {
        const active = layoutFace.panelInfo!.getSnapshot().activePanelId
        controller.syncPanelSelection(active === SKILL_EXPLORER_PANEL_ID ? SKILL_EXPLORER_PANEL_ID : null)
      }
      sync()
      disposers.push(layoutFace.panelInfo.subscribe(sync))
    }
  } catch (error) {
    console.warn('[skill-explorer] panel registration failed:', error)
  }
  ctx.effect(() => () => {
    for (const dispose of disposers.splice(0)) dispose()
  }, 'skill-explorer: ui mounts')
}
