/**
 * A missing browser service degrades this extension instead of throwing and failing the web shell boot.
 */
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type { ConfigForm, ConfigFormSnapshot, ConfigForms } from '@deepseek-ai/dsh-client-ui-settings/client'
// Type-only import activates the ctx.configForms Context merge.
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
// Type-only import activates the ctx.locale Context merge.
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-slots/client'
import { GitHubSettingsSection, GithubSettingsCardController, type GitHubSettings } from './GithubSettingsCard.tsx'
import { createGitHubSetupApi } from './setup-api.ts'
import { installGitHubClientHalf, type ExtensionEnabledSource } from './github/extension.ts'
import { en, setRuntimeTranslate, zh, type TaskBoardGithubKey } from './locales.ts'
import { createServedEntryForm } from './settings-entry-form.ts'

export const NS = 'task-board-github'

export const SETTINGS_NAMESPACE = 'task-board-github'

const AGGREGATE_ENTRY_ID = 'web-ui-task-board-github'

const ENTRY_IDS: readonly string[] = [AGGREGATE_ENTRY_ID, 'ui-task-board-github', SETTINGS_NAMESPACE]

interface SettingsFormBinder {
  bind<T>(spec: { namespace: string }): ConfigForm<T>
}

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface SlotMap {
    'task-board.detail.section': { kind: 'list'; scope: 'root'; owner: import('../core/contract.ts').TaskBoardDetailSectionProps }
    'task-board.settings.section': { kind: 'list'; scope: 'root'; owner: import('../core/contract.ts').TaskBoardSettingsSectionProps }
    'task-board.card.decoration': { kind: 'list'; scope: 'root'; owner: import('../core/contract.ts').TaskBoardCardDecorationProps }
  }

  interface LocaleNamespaceMap {
    'task-board-github': TaskBoardGithubKey
  }
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    webUiSettings?: SettingsFormBinder
  }
}

export const inject = ['slots', 'locale', 'configForms']

/** Prefer the family binder; fall back to the shared forms service when that group is absent. */
export function bindSettingsForm(ctx: ClientContext): ConfigForm<GitHubSettings> {
  const binder = ctx.get('webUiSettings')
  if (binder !== undefined && typeof binder.bind === 'function') {
    return binder.bind<GitHubSettings>({ namespace: SETTINGS_NAMESPACE })
  }
  return createServedEntryForm<GitHubSettings>({
    forms: ctx.configForms as ConfigForms,
    entryIds: ENTRY_IDS,
  })
}

/** An unavailable namespace must not disable provider seats or invent a broken form. */
function unavailableForm(): ConfigForm<GitHubSettings> {
  const snapshot: ConfigFormSnapshot<GitHubSettings> = {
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
  }, 'task-board-github: dictionaries')

    // Read the active locale at call time so child seats follow runtime language switches.
  try { setRuntimeTranslate(ctx.locale.bind(NS)) } catch { /* locale missing: document-language fallback stays */ }

  let scope: ConfigForm<GitHubSettings>
  try {
    scope = bindSettingsForm(ctx)
  } catch {
    scope = unavailableForm()
  }

  const enabledSource: ExtensionEnabledSource = {
    read: () => scope.getSnapshot().value?.enabled !== false,
    subscribe: listener => scope.subscribe(listener),
  }

  const setupApi = createGitHubSetupApi()
  let controller: GithubSettingsCardController
  try {
    controller = new GithubSettingsCardController(scope, setupApi)
  } catch {
    return
  }

    // Rendering seats follow both switches; the settings section follows only the board service so it can re-enable the extension.
  ctx.effect(() => installGitHubClientHalf(ctx, enabledSource, {
    inject: () => controller.inject(),
    component: GitHubSettingsSection,
  }), 'task-board-github: provider seats')
  ctx.effect(() => () => { controller.dispose() }, 'task-board-github: provider settings section')
}
