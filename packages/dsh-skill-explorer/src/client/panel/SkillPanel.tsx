import { useSyncExternalStore } from 'react'
import { SkillApi } from '../api.ts'
import { tt } from '../panel-helpers.ts'
import type { PanelController, SkillTab } from './controller.ts'
import { CreateTab } from './CreateTab.tsx'
import { EditTab } from './EditTab.tsx'
import { ImportTab } from './ImportTab.tsx'
import { SkillsTab } from './SkillsTab.tsx'
import css from './panel.module.css'

export interface SkillPanelProps {
  controller: PanelController
  api: SkillApi
}

export function SkillPanel({ controller, api }: SkillPanelProps) {
  const { activeTab, editing } = useSyncExternalStore(
    (listener) => controller.subscribe(listener),
    () => controller.getSnapshot(),
  )

  const tabs: ReadonlyArray<{ id: SkillTab; label: () => string }> = [
    { id: 'skills', label: () => tt('tab.list') },
    { id: 'create', label: () => tt('tab.create') },
    { id: 'import', label: () => tt('tab.import') },
    ...(editing === undefined ? [] : [{ id: 'edit' as SkillTab, label: () => tt('tab.edit') }]),
  ]

  return (
    <div className={css.panel} data-dsh-plugin="skill-explorer">
      {}
      <div className={css.panelHeader}>
        <h2 className={css.panelTitle}>{tt('panel.title')}</h2>
      </div>
      <div className={css.tabBar} role="tablist" data-dsh-part="tab-bar">
        {tabs.map(tab => (
          <button
            key={tab.id}
            type="button"
            role="tab"
            aria-selected={activeTab === tab.id}
            data-active={activeTab === tab.id ? '' : undefined}
            data-dsh-part="tab"
            className={css.tab}
            onClick={() => { controller.setActiveTab(tab.id) }}
          >
            {tab.label()}
          </button>
        ))}
      </div>
      <div className={css.panelContent}>
        {activeTab === 'skills' && (
          <SkillsTab
            api={api}
            onEdit={skill => { controller.openEditor(skill) }}
            onImport={() => { controller.setActiveTab('import') }}
            onDuplicate={draft => { controller.openCreateFromTemplate(draft) }}
          />
        )}
        {activeTab === 'create' && <CreateTab api={api} controller={controller} />}
        {activeTab === 'import' && <ImportTab api={api} />}
        {activeTab === 'edit' && editing !== undefined && (
          <EditTab
            api={api}
            skill={editing}
            onDone={() => { controller.closeEditor() }}
            onCancel={() => { controller.closeEditor() }}
          />
        )}
      </div>
    </div>
  )
}
