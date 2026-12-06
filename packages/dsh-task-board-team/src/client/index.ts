import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type { ConfigForm, ConfigFormSnapshot } from '@deepseek-ai/dsh-client-ui-settings/client'
// Empty type imports activate the Context augmentations used below.
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-slots/client'
import { installTeamClientHalf, type ExtensionEnabledSource } from './team/extension.ts'
import { optionalService } from './optional-service.ts'
import { en, setRuntimeTranslate, t, zh, type TeamKey } from './locales.ts'

export const NS = 'task-board-team'

export const SETTINGS_NAMESPACE = 'task-board-team'

/** Profile entry ids, ordered from most to least specific. */
export const ENTRY_IDS: readonly string[] = ['web-ui-task-board-team', 'ui-task-board-team', SETTINGS_NAMESPACE]

export interface TeamSettingsValue {
  enabled?: boolean
}

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface SlotMap {
    'task-board.detail.section': { kind: 'list'; scope: 'root'; owner: import('../core/contract.ts').TaskBoardDetailSectionProps }
    'task-board.settings.section': { kind: 'list'; scope: 'root'; owner: import('../core/contract.ts').TaskBoardSettingsSectionProps }
    'task-board.card.decoration': { kind: 'list'; scope: 'root'; owner: import('../core/contract.ts').TaskBoardCardDecorationProps }
  }

  interface LocaleNamespaceMap {
    'task-board-team': TeamKey
  }
}

/** An unavailable settings form follows the documented default of enabled. */
function unavailableForm(): ConfigForm<TeamSettingsValue> {
  const snapshot: ConfigFormSnapshot<TeamSettingsValue> = {
    status: 'unavailable',
    value: undefined,
    base: undefined,
    user: undefined,
    revision: undefined,
    writable: false,
  }
  return {
    getSnapshot: () => snapshot,
    subscribe: () => () => {},
    set: async () => false,
    unset: async () => false,
    mutate: async () => false,
  }
}

function bindSettingsForm(ctx: ClientContext): ConfigForm<TeamSettingsValue> {
  const forms = optionalService(ctx, 'configForms') as { describe?: unknown } | undefined
  if (forms === undefined) return unavailableForm()
  const binder = optionalService(ctx, 'webUiSettings') as
    { bind?: <T>(spec: { namespace: string }) => ConfigForm<T> } | undefined
  if (binder !== undefined && typeof binder.bind === 'function') {
    try {
      return binder.bind<TeamSettingsValue>({ namespace: SETTINGS_NAMESPACE })
    } catch {
      return unavailableForm()
    }
  }
  return unavailableForm()
}

interface LocaleSeat {
  register(namespace: string, dictionaries: { zh: unknown; en: unknown }): () => void
  bind(namespace: string): unknown
}

export function apply(ctx: ClientContext): void {
  const locale = optionalService(ctx, 'locale') as LocaleSeat | undefined

  ctx.effect(() => {
    if (locale === undefined) return () => {}
    try {
      return locale.register(NS, { zh, en })
    } catch {
      return () => {}
    }
  }, 'task-board-team: dictionaries')

  // Bind the runtime locale so language switches reach seats without a reload.
  if (locale !== undefined) {
    try { setRuntimeTranslate(locale.bind(NS) as (key: TeamKey) => string) } catch { void t }
  }

  const scope = bindSettingsForm(ctx)
  const enabledSource: ExtensionEnabledSource = {
    read: () => scope.getSnapshot().value?.enabled !== false,
    subscribe: listener => scope.subscribe(listener),
  }

  ctx.effect(() => installTeamClientHalf(ctx, enabledSource), 'task-board-team: provider seats')
}
