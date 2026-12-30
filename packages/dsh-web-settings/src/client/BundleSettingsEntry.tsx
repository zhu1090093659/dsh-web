import type { ReactElement } from 'react'
import type { WebUIPluginsKey } from './locales.ts'

export const WEB_UI_SETTINGS_BUNDLE_NAME = '@linxin666/dsh-client-ui-web-ui-settings'

export interface BundleSettingsEntryProps {
  readonly subject?: { readonly pkg?: { readonly name?: string } }
  readonly t: (key: WebUIPluginsKey) => string
}

export function BundleSettingsEntry({ subject, t }: BundleSettingsEntryProps): ReactElement | null {
  if (subject?.pkg?.name !== WEB_UI_SETTINGS_BUNDLE_NAME) return null
  return (
    <section data-dsh-web-settings-bundle-entry="">
      <strong>{t('bundle.settings.heading')}</strong>
      <p>{t('bundle.settings.description')}</p>
    </section>
  )
}
