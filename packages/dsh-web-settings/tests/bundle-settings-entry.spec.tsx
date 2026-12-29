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

  it('user sees localized settings guidance on this bundle page', () => {
    // Given this bundle subject and the English dictionary
    const subject = { pkg: { name: WEB_UI_SETTINGS_BUNDLE_NAME } }

    // When the entry renders
    const view = render(<BundleSettingsEntry subject={subject} t={key => en[key]} />)

    // Then the heading and description are displayed
    expect(view.container.textContent).toContain(en['bundle.settings.heading'])
    expect(view.container.textContent).toContain(en['bundle.settings.description'])
  })
})
