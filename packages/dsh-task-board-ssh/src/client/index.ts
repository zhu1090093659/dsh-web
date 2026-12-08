/**
 * Missing client services are handled so one plugin cannot abort GUI boot.
 */
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type { ConfigForm, ConfigFormSnapshot, ConfigForms } from '@deepseek-ai/dsh-client-ui-settings/client'
// Type-only import for the settings Context merge.
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
// Type-only import for the locale Context and namespace-map merges.
import type {} from '@deepseek-ai/dsh-client-locale/client'
// Type-only import for the renderer Context merge.
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-slots/client'
import { SshSettingsCardController, SshSettingsSection, type SshSettings } from './ssh/settings-section.tsx'
import { installSshClientHalf, type ExtensionEnabledSource } from './ssh/extension.ts'
import { en, setRuntimeTranslate, zh, type TaskBoardSshKey } from './locales.ts'
import { createServedEntryForm } from './settings-entry-form.ts'

export const NS = 'task-board-ssh'

export const SETTINGS_NAMESPACE = 'task-board-ssh'

/**
 * Aggregate profile entry id used by the shared-forms fallback.
 */
const AGGREGATE_ENTRY_ID = 'web-ui-task-board-ssh'

const ENTRY_IDS: readonly string[] = [AGGREGATE_ENTRY_ID, 'ui-task-board-ssh', 'dsh-task-board-ssh', SETTINGS_NAMESPACE]

interface SettingsFormBinder {
  bind<T>(spec: { namespace: string }): ConfigForm<T>
}

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface SlotMap {
    'task-board.detail.section': { kind: 'list'; scope: 'root'; owner: import('./seat-props.ts').SshDetailSectionProps }
    'task-board.settings.section': { kind: 'list'; scope: 'root'; owner: import('./seat-props.ts').SshSettingsSectionProps }
    'task-board.card.decoration': { kind: 'list'; scope: 'root'; owner: import('./seat-props.ts').SshCardDecorationProps }
    'task-board.compose.section': { kind: 'list'; scope: 'root'; owner: import('./seat-props.ts').SshComposeSectionProps }
  }

  interface LocaleNamespaceMap {
    'task-board-ssh': TaskBoardSshKey
  }
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    webUiSettings?: SettingsFormBinder
  }
}

export const inject = ['slots', 'locale', 'configForms']

/**
 * The family binder resolves the served profile entry; without it, shared forms bind
 * the mirror-justified entry id and rebind when the mirror answers.
 */
export function bindSettingsForm(ctx: ClientContext): ConfigForm<SshSettings> {
  const binder = ctx.get('webUiSettings')
  if (binder !== undefined && typeof binder.bind === 'function') {
    return binder.bind<SshSettings>({ namespace: SETTINGS_NAMESPACE })
  }
  return createServedEntryForm<SshSettings>({
    forms: ctx.configForms as ConfigForms,
    entryIds: ENTRY_IDS,
  })
}

/**
 * An inert form explains the missing namespace while seats keep the enabled default.
 */
function unavailableForm(): ConfigForm<SshSettings> {
  const snapshot: ConfigFormSnapshot<SshSettings> = {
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

export function apply(ctx: ClientContext): void {
  ctx.effect(() => {
    try {
      return ctx.locale.register(NS, { zh, en })
    } catch {
      return () => {}
    }
  }, 'task-board-ssh: dictionaries')

  try { setRuntimeTranslate(ctx.locale.bind(NS)) } catch { /* locale missing: document-language fallback stays */ }

  let scope: ConfigForm<SshSettings>
  try {
    scope = bindSettingsForm(ctx)
  } catch {
    scope = unavailableForm()
  }

  // The enabled source follows the same volatile form reference the Host updates.
  const enabledSource: ExtensionEnabledSource = {
    read: () => scope.getSnapshot().value?.enabled !== false,
    subscribe: listener => scope.subscribe(listener),
  }

  let controller: SshSettingsCardController | undefined
  try {
    controller = new SshSettingsCardController(scope)
  } catch {
    // A form that cannot be staged removes only the configuration section.
    controller = undefined
  }

  const settingsSeat = controller === undefined
    ? undefined
    : { inject: () => controller.inject(), component: SshSettingsSection }
  ctx.effect(() => installSshClientHalf(ctx, enabledSource, settingsSeat), 'task-board-ssh: provider seats')
  if (controller !== undefined) {
    const owned = controller
    ctx.effect(() => () => { owned.dispose() }, 'task-board-ssh: provider settings section')
  }
}
