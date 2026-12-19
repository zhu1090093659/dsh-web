import { t } from './locales.ts'
import type { SquadDesignRequestBody } from '../protocol.ts'

/** Localized onboarding for the ordinary chat session that designs squads through the shipped squad tools. */
export function squadDesignerRequest(): SquadDesignRequestBody {
  return { title: t('squad.design.title'), prompt: t('squad.design.prompt') }
}
