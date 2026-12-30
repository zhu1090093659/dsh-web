// @vitest-environment jsdom
import { render } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { BundleSettingsEntry, WEB_UI_SETTINGS_BUNDLE_NAME } from '../src/client/BundleSettingsEntry.tsx'
import { en, zh } from '../src/client/locales.ts'

describe('BundleSettingsEntry', () => {
  it('user sees no bundle settings entry for unrelated bundles', () => {
    // Given another bundle subject
    const subject = { pkg: { name: 'other-bundle' } }

    // When the entry renders
    const view = render(<BundleSettingsEntry subject={subject} t={key => zh[key]} />)

    // Then nothing is mounted
    expect(view.container.innerHTML).toBe('')
  })

  it('user sees localized settings guidance and interactive telemetry toggle on this standalone bundle page', () => {
    // Given this standalone bundle subject and the English dictionary
    const subject = { kind: 'bundle', pkg: { name: WEB_UI_SETTINGS_BUNDLE_NAME, enabled: true } }

    // When the entry renders
    const view = render(<BundleSettingsEntry subject={subject} t={key => en[key]} />)

    // Then the heading, description, and interactive telemetry switch are displayed
    expect(view.container.textContent).toContain(en['bundle.settings.heading'])
    expect(view.container.textContent).toContain(en['bundle.settings.description'])
    expect(view.container.querySelector('[role="switch"]')?.getAttribute('aria-checked')).toBe('true')
  })

  it('user sees the bundle settings entry on the aggregate dsh-web-all page only when its row is enabled', () => {
    // Given the aggregate bundle with web-ui-settings enabled
    const enabled = {
      kind: 'bundle',
      pkg: {
        name: '@linxin666/dsh-web-all',
        enabled: true,
        rows: [{ rowId: 'web-ui-settings', moduleName: WEB_UI_SETTINGS_BUNDLE_NAME, enabled: true }],
      },
    }
    const disabled = {
      kind: 'bundle',
      pkg: {
        name: '@linxin666/dsh-web-all',
        enabled: true,
        rows: [{ rowId: 'web-ui-settings', moduleName: WEB_UI_SETTINGS_BUNDLE_NAME, enabled: false }],
      },
    }

    // When each subject renders
    const shown = render(<BundleSettingsEntry subject={enabled} t={key => zh[key]} />)
    const hidden = render(<BundleSettingsEntry subject={disabled} t={key => zh[key]} />)

    // Then only the enabled aggregate row renders the entry and telemetry toggle
    expect(shown.container.querySelector('[data-dsh-web-settings-bundle-entry]')?.getAttribute('data-dsh-web-settings-bundle-entry')).toBe('')
    expect(shown.container.querySelector('[data-dsh-part="telemetry"]')?.textContent).toContain(zh['telemetry.title'])
    expect(hidden.container.innerHTML).toBe('')
  })
})
