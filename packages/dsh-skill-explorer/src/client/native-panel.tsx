import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-ui-slots/client'
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import type { SkillApi } from './api.ts'
import { SKILL_EXPLORER_PANEL_ID, type PanelController } from './panel/controller.ts'
import { SkillPanel } from './panel/SkillPanel.tsx'
import { tt } from './panel-helpers.ts'
import css from './panel/panel.module.css'

export { SKILL_EXPLORER_PANEL_ID }

const PANEL_ORDER = 30

export function SkillExplorerPanelIcon({ size }: { size: number; active: boolean }): React.ReactElement {
  return (
    <svg
      data-dsh-panel-entry={SKILL_EXPLORER_PANEL_ID}
      viewBox="0 0 16 16"
      width={size}
      height={size}
      fill="none"
      stroke="currentColor"
      strokeWidth="1.3"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M8 3.2C6.6 2 4.5 2 3 2v10.5c1.5 0 3.6 0 5 1.3 1.4-1.3 3.5-1.3 5-1.3V2c-1.5 0-3.6 0-5 1.2z" />
      <path d="M8 3.2v10.6" />
    </svg>
  )
}

export function SkillExplorerPanelPage({ controller, api }: { controller: PanelController; api: SkillApi }): React.ReactElement {
  return (
    <div className={css.view} data-dsh-skill-explorer-view="" data-dsh-plugin="skill-explorer">
      <SkillPanel controller={controller} api={api} />
    </div>
  )
}

interface PanelFace {
  controller: PanelController
  api: SkillApi
}

export function registerSkillExplorerPanel(ctx: ClientContext, controller: PanelController, api: SkillApi): () => void {
  const slots = ctx.slots as {
    inject(key: string, callback: () => () => void): () => void
    register(options: Record<string, unknown>, component: unknown): () => void
  }
  const disposers: Array<() => void> = []

  disposers.push(slots.inject('sidebar.panellist', () => slots.register({
    name: 'sidebar.panellist',
    id: SKILL_EXPLORER_PANEL_ID,
    order: PANEL_ORDER,
    label: () => tt('entry.label'),
  }, SkillExplorerPanelIcon)))

  disposers.push(slots.inject('main', () => slots.register({
    name: 'main',
    key: SKILL_EXPLORER_PANEL_ID,
    inject: (): PanelFace => ({ controller, api }),
  }, SkillExplorerPanelPage as never)))

  return () => {
    for (const dispose of disposers.splice(0)) dispose()
  }
}
