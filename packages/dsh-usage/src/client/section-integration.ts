

import { openUsageSettings, settingsShellStore, type SlotSeatReader } from './foot-card-mount.tsx'
import { t } from './locales.ts'
import { installWebExtensionPage, type WebExtensionPageContext } from './web-extension-page.ts'


export const USAGE_SETTINGS_SEAT = 'settings.section'
export const USAGE_SECTION_ID = 'dsh-usage'


export const WEB_UI_EXTENSION_SEAT = 'web-ui.extension'


export interface WebUiExtensionsService {
  sectionId: 'web-ui-plugins'
  label(): string
  open(id: string): boolean
}


export type UsageSectionContext = WebExtensionPageContext


export interface UsageNavigationContext {
  get?(name: string): unknown
  slots: SlotSeatReader
}


export interface UsageSectionRegistration {
  order: number
  locale: string
  label(): string
  inject(): object
  component: unknown
}


export function getWebUiExtensions(ctx: { get?(name: string): unknown }): WebUiExtensionsService | undefined {
  if (typeof ctx.get !== 'function') return undefined
  try {
    const service = ctx.get('webUiExtensions') as Partial<WebUiExtensionsService> | undefined
    return service?.sectionId === 'web-ui-plugins'
      && typeof service.label === 'function'
      && typeof service.open === 'function'
      ? service as WebUiExtensionsService
      : undefined
  } catch {
    return undefined
  }
}


export function installUsageSection(
  ctx: UsageSectionContext,
  registration: UsageSectionRegistration,
): () => void {
  return installWebExtensionPage(ctx, {
    key: USAGE_SECTION_ID,
    order: registration.order,
    locale: registration.locale,
    label: registration.label,
    inject: registration.inject,
    component: registration.component,
  })
}


export function openIntegratedUsageSettings(ctx: UsageNavigationContext): void {
  const service = getWebUiExtensions(ctx)
  if (service?.open(USAGE_SECTION_ID) === true) return
  openUsageSettings({
    id: service?.sectionId ?? USAGE_SECTION_ID,
    label: service === undefined ? () => t('usage.title') : () => service.label(),
    store: settingsShellStore(ctx.slots),
  })
}
