// @vitest-environment jsdom
import { createElement } from 'react'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import type { ConfigForm, ConfigFormSnapshot } from '@deepseek-ai/dsh-client-ui-settings/client'
import { AutoSettingsPanel } from '../src/client/AutoSettings.tsx'
import { t as translate } from '../src/client/locales.ts'
import { ArchiveController } from '../src/client/archive-controller.ts'
import type { SessionArchiveConfig } from '../src/core/config.ts'

afterEach(() => {
  cleanup()
})

const SAVE_FAILED = 'Save failed: the Host did not accept the setting; please retry'

class PrototypeMethodForm implements ConfigForm<SessionArchiveConfig> {
  private snapshot: ConfigFormSnapshot<SessionArchiveConfig>
  readonly writes: Array<{ field: string; value: unknown }> = []
  accepted = true

  constructor(value: Partial<SessionArchiveConfig>) {
    this.snapshot = { status: 'ready', value, base: {}, user: {}, revision: 1, writable: true }
  }

  getSnapshot(): ConfigFormSnapshot<SessionArchiveConfig> {
    return this.snapshot
  }

  subscribe(listener: () => void): () => void {
    listener()
    return () => {}
  }

  async set(field: string, value: unknown): Promise<boolean> {
    this.writes.push({ field, value })
    if (!this.accepted) return false
    this.snapshot = {
      ...this.snapshot,
      value: { ...this.snapshot.value, [field]: value },
      revision: (this.snapshot.revision ?? 0) + 1,
    }
    return true
  }

  async unset(): Promise<boolean> {
    return this.accepted
  }

  async mutate(): Promise<boolean> {
    return this.accepted
  }
}

function panelFor(form: PrototypeMethodForm): ReturnType<typeof render> {
  document.documentElement.lang = 'en'
  const controller = new ArchiveController({ sessions: undefined })
  return render(createElement(AutoSettingsPanel, { settings: form, controller }))
}

describe('AutoSettingsPanel', () => {
  it('user toggles auto-archive and the bound form carries the accepted write', async () => {
    // Given an auto-maintenance panel bound to a form whose methods are prototype methods
    const form = new PrototypeMethodForm({ autoArchiveEnabled: true, autoArchiveDays: 7 })
    const { container } = panelFor(form)

    // When the user clears the auto-archive switch
    const toggle = container.querySelector('input[type="checkbox"]') as HTMLInputElement
    expect(toggle.checked).toBe(true)
    fireEvent.click(toggle)

    // Then the form carries that write and an accepted save shows no failure note
    await waitFor(() => { expect(form.writes).toEqual([{ field: 'autoArchiveEnabled', value: false }]) })
    expect(container.querySelector('[data-dsh-part="settings-save-failed"]')).toBeNull()
  })

  it('user sees a failure note when the Host refuses the auto-archive write', async () => {
    // Given a panel whose Host answers the next write with a refusal
    const form = new PrototypeMethodForm({ autoArchiveEnabled: false })
    form.accepted = false
    const { container } = panelFor(form)

    // When the user enables the auto-archive switch
    fireEvent.click(container.querySelector('input[type="checkbox"]') as HTMLInputElement)

    // Then the refused write surfaces as a failed save instead of a silent success
    await waitFor(() => {
      expect(container.querySelector('[data-dsh-part="settings-save-failed"]')?.textContent).toBe(SAVE_FAILED)
    })
    expect(form.writes).toEqual([{ field: 'autoArchiveEnabled', value: true }])
  })

  it('user relies on a bound form, so an unbound method call crashes (premise guard)', () => {
    // Given the faked form the panel is mounted against
    const form = new PrototypeMethodForm({})

    // When one of its prototype methods is detached and called
    const detached = form.getSnapshot

    // Then it throws, exactly like the official controller the panel binds
    expect(() => detached()).toThrow()
  })
})

describe('AutoSettingsPanel backfill switch', () => {
  it('user enables the backfill switch and the bound form carries that exact write', async () => {
    // Given a panel whose form has all three switches off
    const form = new PrototypeMethodForm({ autoArchiveEnabled: false, autoDeleteEnabled: false, recordManualArchive: false })
    const { container } = panelFor(form)
    const switches = container.querySelectorAll('input[type="checkbox"]')
    expect(switches).toHaveLength(3)

    // When the user ticks the backfill switch, the one bound to recordManualArchive
    fireEvent.click(switches[2] as HTMLInputElement)

    // Then the write goes through the same form channel as the other booleans, for this field only
    await waitFor(() => { expect(form.writes).toEqual([{ field: 'recordManualArchive', value: true }]) })
    expect(container.querySelector('[data-dsh-part="settings-save-failed"]')).toBeNull()
  })

  it('user reads default-off and basis rules from the title hint instead of inline notes', () => {
    // Given an auto-maintenance panel with default settings
    const form = new PrototypeMethodForm({})
    const { container } = panelFor(form)

    // When the panel renders before its title help is opened
    const helpButton = screen.getByRole('button', { name: `? ${translate('arch.auto.title')}` })

    // Then the rules do not occupy body rows and the title help carries both
    expect(container.textContent).toContain(translate('arch.auto.title'))
    expect(container.textContent).not.toContain(translate('arch.auto.defaultOff'))
    expect(container.textContent).not.toContain(translate('arch.auto.basis'))
    expect(screen.queryByRole('tooltip')).toBeNull()
    fireEvent.click(helpButton)
    expect(screen.getByRole('tooltip').textContent).toBe(`${translate('arch.auto.defaultOff')}\n\n${translate('arch.auto.basis')}`)
    expect(helpButton.closest('label')).toBeNull()
    expect(helpButton.parentElement?.closest('button')).toBeNull()
    expect(container.textContent).toContain(translate('arch.auto.neverRun'))
    expect(container.textContent).toContain(translate('arch.auto.days.unit'))
  })

  it('user reads the manual backfill note from its label hint without toggling the switch', () => {
    // Given an auto-maintenance panel with manual backfill off
    const form = new PrototypeMethodForm({ recordManualArchive: false })
    const { container } = panelFor(form)

    // When the user clicks the help button beside the backfill label
    const checkbox = screen.getByLabelText(translate('arch.auto.recordManualToggle')) as HTMLInputElement
    const helpButton = screen.getByRole('button', { name: `? ${translate('arch.auto.recordManualToggle')}` })

    // Then the note opens in a tooltip and neither toggles nor saves the switch
    expect(container.textContent).not.toContain(translate('arch.auto.recordManualNote'))
    expect(helpButton.closest('label')).toBeNull()
    fireEvent.click(helpButton)
    expect(screen.getByRole('tooltip').textContent).toBe(translate('arch.auto.recordManualNote'))
    expect(checkbox.checked).toBe(false)
    expect(form.writes).toEqual([])
  })
})
