
import { installWebExtensionPage, type WebExtensionPageContext } from './web-extension-page.ts'

export const WORKSHOP_SECTION_ID = 'dsh-workshop'
export const WEB_UI_EXTENSION_SEAT = 'web-ui.extension'
export const LEGACY_SETTINGS_SEAT = 'settings.section'

export type WorkshopSectionContext = WebExtensionPageContext

export interface WorkshopSectionRegistration {
  locale: string
  label(): string
  inject(): object
  component: unknown
}

export function installWorkshopSection(
  ctx: WorkshopSectionContext,
  registration: WorkshopSectionRegistration,
): () => void {
  return installWebExtensionPage(ctx, {
    key: WORKSHOP_SECTION_ID,
    order: 150,
    locale: registration.locale,
    label: registration.label,
    inject: registration.inject,
    component: registration.component,
    children: { 'dsh-workshop.panel': { kind: 'keyed', scope: 'root' } },
  })
}
