import type { SkillEntry } from '../api.ts'

export const SKILL_EXPLORER_PANEL_ID = 'skill-explorer'

export type SkillTab = 'skills' | 'create' | 'import' | 'edit'

export interface SkillDraft {
  from: string
  name: string
  description: string
  whenToUse?: string
  content: string
}

export interface PanelControllerSnapshot {
  panelOpen: boolean
  activeTab: SkillTab
  editing: SkillEntry | undefined
  template: SkillDraft | undefined
}

export interface PanelNavigationFace {
  select(panelId: string | null): void
}

export interface PanelControllerDeps {
  panel?: PanelNavigationFace
}

export class PanelController {
  private panelOpen = false
  private activeTab: SkillTab = 'skills'
  private editing: SkillEntry | undefined
  private template: SkillDraft | undefined
  private listeners = new Set<() => void>()
  /** Cached so getSnapshot stays referentially stable between changes. */
  private snapshot: PanelControllerSnapshot = { panelOpen: false, activeTab: 'skills', editing: undefined, template: undefined }

  constructor(private readonly deps: PanelControllerDeps = {}) {}

  getSnapshot(): PanelControllerSnapshot {
    return this.snapshot
  }

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn)
    return () => { this.listeners.delete(fn) }
  }

  open(): void {
    if (this.panelOpen) return
    this.panelOpen = true
    this.commit()
    this.selectPanel(SKILL_EXPLORER_PANEL_ID)
  }

  close(): void {
    if (!this.panelOpen) return
    this.panelOpen = false
    this.commit()
    this.selectPanel(null)
  }

  toggle(): void {
    if (this.panelOpen) this.close()
    else this.open()
  }

  /**
   * Reflect a selection made outside this controller (the user clicked another
   * sidebar row, or the layout dropped the panel id), keeping `panelOpen`
   * aligned with what the column actually shows.
   * @param panelId - the layout's current panel id, or null for the conversation.
   */
  syncPanelSelection(panelId: string | null): void {
    const open = panelId === SKILL_EXPLORER_PANEL_ID
    if (open === this.panelOpen) return
    this.panelOpen = open
    this.commit()
  }

  setActiveTab(tab: SkillTab): void {
    if (this.activeTab === tab) return
    this.activeTab = tab
    this.commit()
  }

  openEditor(skill: SkillEntry): void {
    this.editing = skill
    this.activeTab = 'edit'
    this.commit()
  }

  closeEditor(): void {
    this.editing = undefined
    this.activeTab = 'skills'
    this.commit()
  }

  openCreateFromTemplate(draft: SkillDraft): void {
    this.template = draft
    this.activeTab = 'create'
    this.commit()
  }

  clearTemplate(): void {
    if (this.template === undefined) return
    this.template = undefined
    this.commit()
  }

  private commit(): void {
    this.snapshot = {
      panelOpen: this.panelOpen,
      activeTab: this.activeTab,
      editing: this.editing,
      template: this.template,
    }
    for (const fn of [...this.listeners]) fn()
  }

  private selectPanel(panelId: string | null): void {
    try {
      this.deps.panel?.select(panelId)
    } catch {
      // The layout service throws by contract before its root entry mounts;
    }
  }
}
