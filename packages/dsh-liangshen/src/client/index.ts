/**
 * Mount the lever only for blank sessions and treat missing slots or Remote
 * services as inert so this plugin cannot break GUI boot.
 */

import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-client-ui-slots/client'
import type { ConfigForm, ConfigForms } from '@deepseek-ai/dsh-client-ui-settings/client'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import { LiangShenLever } from './LiangShenLever.tsx'
import { LeverController } from './lever-controller.ts'
import { LIANGSHEN_PRESET_ID } from '../core/lever.ts'
import { LiangShenSettingsCard, LiangShenSettingsCardController, type LiangShenSettings } from './LiangShenSettingsCard.tsx'
import { en, zh, type LiangShenKey } from './locales.ts'
import { installPluginCard } from './plugin-card-seat.ts'
import { createServedEntryForm } from './settings-entry-form.ts'
import { installPredictionClient } from './prediction.ts'
import { installEnhancementClient } from './enhancement.ts'
import { LiangShenToolAnnotation } from './ToolCallAnnotation.tsx'

export const NS = 'liangshen'

export const SETTINGS_NAMESPACE = 'liangshen'

const AGGREGATE_ENTRY_ID = 'web-ui-liangshen'

const LIANGSHEN_ENTRY_IDS: readonly string[] = [AGGREGATE_ENTRY_ID, 'ui-liangshen', SETTINGS_NAMESPACE]

/**
 * An unanswered describe mirror is not evidence of absence. Prefer the
 * aggregate row id, and keep the namespace only when the mirror proves this
 * package's standalone row is served.
 */
export function servedEntryId(forms: ConfigForms): string {
  let served: readonly string[] | undefined
  try {
    served = forms.describe().getSnapshot().view?.namespaces.map(view => view.ns)
  } catch {
    served = undefined
  }
  if (served === undefined || served.length === 0) return AGGREGATE_ENTRY_ID
  return LIANGSHEN_ENTRY_IDS.find(id => served.includes(id)) ?? SETTINGS_NAMESPACE
}

export function bindSettingsForm(ctx: ClientContext): ConfigForm<LiangShenSettings> {
  const binder = ctx.get('webUiSettings')
  if (binder !== undefined && typeof binder.bind === 'function') {
    return binder.bind<LiangShenSettings>({ namespace: SETTINGS_NAMESPACE })
  }
  return createServedEntryForm<LiangShenSettings>({
    forms: ctx.configForms,
    entryIds: LIANGSHEN_ENTRY_IDS,
  })
}

export interface SettingsPluginItemOwnerProps {
  children?: never
}

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface SlotMap {
    'web-ui.plugin.item': { kind: 'list'; scope: 'root'; owner: SettingsPluginItemOwnerProps }
    'tool.call.annotation': { kind: 'list'; scope: 'session'; inline: true; owner: { callId: string; toolName: string } }
  }
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    webUiSettings?: { bind<S>(spec: LiangShenFormSpec<S>): ConfigForm<S> }
  }
}

export interface LiangShenFormSpec<T> {
  namespace: string
  decode?: (section: unknown) => T | undefined
}

/**
 * Declare both `remote` and `remote.agentPresets`; a nested service does not
 * inject its parent.
 */
export const inject = ['slots', 'locale', 'sessions', 'configForms', 'remote', 'remote.agentPresets']

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface LocaleNamespaceMap {
    'liangshen': LiangShenKey
  }
}

export { LiangShenLever } from './LiangShenLever.tsx'
export { LeverController, type LeverFace, type LeverSnapshot } from './lever-controller.ts'
export { LIANGSHEN_PRESET_ID, leverState, restoreTarget, type LeverFacts, type LeverState } from '../core/lever.ts'

export function apply(ctx: ClientContext): void {
  ctx.effect(() => {
    try {
      return ctx.locale.register(NS, { zh, en })
    } catch {
      return () => {}
    }
  }, 'liangshen: lever dictionaries')

  const controller = new LeverController(ctx)
  ctx.effect(() => () => controller.dispose(), 'liangshen: lever controller')
  try {
    controller.start()
  } catch {
    // Missing session or Remote services leave the lever inert instead of throwing.
  }

  let settingsForm: ConfigForm<LiangShenSettings> | undefined
  try {
    settingsForm = bindSettingsForm(ctx)
    const settingsCard = new LiangShenSettingsCardController(settingsForm)
    installPluginCard(ctx, {
      bundle: '@linxin666/dsh-liangshen',
      id: 'liangshen',
      order: 120,
      locale: NS,
      inject: () => settingsCard.inject(),
      component: LiangShenSettingsCard,
    })
    ctx.effect(() => () => { settingsCard.dispose() }, 'liangshen: settings card')
  } catch {
    // A missing settings surface removes only the card; the lever stays available.
  }

  installPredictionClient(ctx, () => {
    const value = settingsForm?.getSnapshot().value
    return {
      promptPrediction: value?.promptPrediction === true,
      predictionHistoryReference: value?.predictionHistoryReference === true,
      predictionCandidates: value?.predictionCandidates ?? 3,
      predictionModel: typeof value?.predictionModel === 'string' ? value.predictionModel : '',
      predictionTiming: value?.predictionTiming,
    }
  }, {
    subscribeConfig: listener => settingsForm?.subscribe(listener) ?? (() => {}),
    isConfigReady: () => settingsForm?.getSnapshot().status === 'ready',
  })

  installEnhancementClient(ctx, () => {
    const value = settingsForm?.getSnapshot().value
    return {
      promptEnhancement: value?.promptEnhancement === true,
      enhancementModel: typeof value?.enhancementModel === 'string' ? value.enhancementModel : '',
    }
  }, {
    subscribeConfig: listener => settingsForm?.subscribe(listener) ?? (() => {}),
  })

  ctx.slots.inject('conversation.input.right', () => {
    try {
      const unregister = ctx.slots.register({
        name: 'conversation.input.right',
        id: 'liangshen-lever',
        order: 20,
        inject: () => controller.face(),
      }, LiangShenLever)
      return () => { unregister() }
    } catch {
      return () => {}
    }
  })

  ctx.slots.inject('tool.call.annotation', () => {
    try {
      const unregister = ctx.slots.register({
        name: 'tool.call.annotation',
        id: 'liangshen:tool-annotation',
        order: 50,
        locale: NS,
        inject: (sessionId?: unknown) => ({
          isLiangShen: () => {
            try {
              const sid = sessionId === undefined ? undefined : String(sessionId)
              const sessions = (ctx as unknown as {
                sessions?: { list?: { getSnapshot?: () => { byId?: Record<string, { projectionValues?: { agentPreset?: unknown } } | undefined> } } }
              }).sessions
              const entry = sid === undefined ? undefined : sessions?.list?.getSnapshot?.()?.byId?.[sid]
              const preset = entry?.projectionValues?.agentPreset
              return preset === LIANGSHEN_PRESET_ID
            } catch {
              return false
            }
          },
        }),
      }, LiangShenToolAnnotation)
      return () => { unregister() }
    } catch {
      return () => {}
    }
  })
}
