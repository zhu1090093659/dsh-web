import type { ReactElement } from 'react'
import { TelemetryToggle } from './TelemetryToggle.tsx'
import type { WebUIPluginsKey } from './locales.ts'

export const WEB_UI_SETTINGS_BUNDLE_NAME = '@linxin666/dsh-client-ui-web-ui-settings'

export interface BundleSettingsSubjectRow {
  readonly rowId?: string
  readonly moduleName?: string
  readonly enabled?: boolean
}

export interface BundleSettingsSubject {
  readonly kind?: string
  readonly pkg?: {
    readonly name?: string
    readonly enabled?: boolean
    readonly rows?: readonly BundleSettingsSubjectRow[]
  }
}

export interface BundleSettingsEntryProps {
  readonly subject?: BundleSettingsSubject
  readonly t: (key: WebUIPluginsKey) => string
}

function matchesWebUiSettingsBundle(subject: BundleSettingsSubject | undefined): boolean {
  if (subject?.kind !== undefined && subject.kind !== 'bundle') return false
  const pkg = subject?.pkg
  if (pkg === undefined || pkg.enabled === false) return false
  if (pkg.name === WEB_UI_SETTINGS_BUNDLE_NAME) return true
  return pkg.rows?.some(row => row.enabled !== false && row.moduleName === WEB_UI_SETTINGS_BUNDLE_NAME) === true
}

export function BundleSettingsEntry({ subject, t }: BundleSettingsEntryProps): ReactElement | null {
  if (!matchesWebUiSettingsBundle(subject)) return null
  return (
    <section data-dsh-web-settings-bundle-entry="">
      <strong>{t('bundle.settings.heading')}</strong>
      <p>{t('bundle.settings.description')}</p>
      <TelemetryToggle t={t} />
    </section>
  )
}
