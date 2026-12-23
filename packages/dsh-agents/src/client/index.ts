import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-ui-slots/client'
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type { ConfigForm, ConfigForms } from '@deepseek-ai/dsh-client-ui-settings/client'
import { AgentsSettingsCard, AgentsSettingsCardController } from './AgentsSettingsCard.tsx'
import type { AgentsSettings } from './AgentsSettingsCard.tsx'
import { createAgentsTransport } from './host-api.ts'
import { AGENTS_LOCALE_NAMESPACE, registerAgentLocales } from './locales.ts'
import type { AgentsKey, LocaleRegistrar } from './locales.ts'
import { registerAgentsPanel } from './panel.tsx'
import { registerTeamLive } from './team-live.tsx'
import { createAutoOpenTeamLiveController } from './auto-open-team-live.ts'
import { createSquadRunMirror, observeAgentsTransport, registerAgentsSessionActivity } from './session-activity.tsx'
import { createHarnessStateMirror, createHarnessToolViewRegistry } from './harness-tool-views.ts'
import { installPluginCard } from './plugin-card-seat.ts'
import type { PluginCardContext, SettingsPluginItemOwnerProps } from './plugin-card-seat.ts'
import { createServedEntryForm } from './settings-entry-form.ts'
import { bridgeSessionFaces, createSessionFaces } from './session-faces.ts'
import { bridgeAgentMention, createMentionStateCache } from './agent-mention.ts'
import { createAgentTargetStore, createMirrorBridge, installMirrorBridgeSync, installMirrorDisplayBridge, installNativeMirrorPromptBridge } from './native-mirror.ts'
import { registerMirrorPermissions } from './mirror-permission.tsx'
import { registerAgentModelMenu } from './model-menu.tsx'

/** Require locale so dictionaries are registered before the first paint. */
export const inject = ['slots', 'locale']

export const SETTINGS_NAMESPACE = 'dsh-agents'

const AGGREGATE_ENTRY_ID = 'web-ui-agents'

const AGENTS_ENTRY_IDS: readonly string[] = [AGGREGATE_ENTRY_ID, SETTINGS_NAMESPACE]

interface FamilySettingsBinder {
  bind<T>(spec: { namespace: string }): ConfigForm<T>
}

/** Probe optional services without inject so a missing settings surface cannot block the page. */
function optionalService(ctx: ClientContext, name: string): unknown {
  try {
    const get = (ctx as unknown as { get?: (name: string) => unknown }).get
    return get === undefined ? undefined : get.call(ctx, name)
  } catch {
    return undefined
  }
}

export function bindSettingsForm(ctx: ClientContext): ConfigForm<AgentsSettings> {
  const binder = optionalService(ctx, 'webUiSettings') as FamilySettingsBinder | undefined
  if (binder !== undefined && typeof binder.bind === 'function') {
    return binder.bind<AgentsSettings>({ namespace: SETTINGS_NAMESPACE })
  }
  const forms = optionalService(ctx, 'configForms') as ConfigForms | undefined
  if (forms === undefined) throw new Error('dsh-agents: this deployment serves no settings surface')
  return createServedEntryForm<AgentsSettings>({ forms, entryIds: AGENTS_ENTRY_IDS })
}

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface SlotMap {
    'web-ui.plugin.item': { kind: 'list'; scope: 'root'; owner: SettingsPluginItemOwnerProps }
  }

  interface LocaleNamespaceMap {
    'dsh-agents': AgentsKey
  }
}

/** Bridge optional session faces per instance so providers that load later still enable them. */
export function apply(ctx: ClientContext): void {
  ctx.effect(() => registerAgentLocales(ctx as unknown as { locale?: LocaleRegistrar }), 'dsh-agents: dictionaries')

  const runMirror = createSquadRunMirror()
  const baseTransport = createAgentsTransport()
  const harnessMirror = createHarnessStateMirror()
  const mentionCache = createMentionStateCache()
  const mirrorBridge = createMirrorBridge()
  const targetStore = createAgentTargetStore()
  const harnessViews = createHarnessToolViewRegistry(ctx, baseTransport)
  const transport = observeAgentsTransport(baseTransport, runMirror, (view) => {
    const snapshot = harnessMirror.setState(view)
    harnessViews.sync(snapshot.profiles, snapshot.adapters)
    mentionCache.set(view)
  })
  const faces = createSessionFaces()
  bridgeSessionFaces(ctx, faces)
  let settingsForm: ConfigForm<AgentsSettings> | undefined
  try {
    settingsForm = bindSettingsForm(ctx)
  } catch {
    settingsForm = undefined
  }
  ctx.effect(() => registerAgentsPanel(ctx, transport, faces), 'dsh-agents: sidebar row and page')
  ctx.inject(['sidebarRightTabs'], (inner) => {
    inner.effect(() => registerTeamLive(inner, transport, faces), 'dsh-agents: live squad right sidebar')
    inner.inject(['sidebarRight', 'sessions'], (scope) => {
      scope.effect(() => {
        const controller = createAutoOpenTeamLiveController({
          sidebarRight: scope.get('sidebarRight'),
          sessions: scope.get('sessions'),
          uiSession: optionalService(scope, 'uiSession'),
          settingsForm,
        })
        return controller.start()
      }, 'dsh-agents: auto-open team live on subagent run')
    })
  })
  try {
    const disposeMention = bridgeAgentMention(ctx, transport, faces, mentionCache, mirrorBridge)
    ctx.effect(() => disposeMention, 'dsh-agents: @ agent mention')
  } catch {
  }
  try {
    ctx.effect(() => registerAgentModelMenu(ctx, { transport, faces, cache: mentionCache, bridge: mirrorBridge, targets: targetStore }), 'dsh-agents: model selector agent targets')
  } catch {
  }
  try {
    ctx.effect(() => registerMirrorPermissions(ctx, transport, mirrorBridge, { transport, faces, cache: mentionCache, bridge: mirrorBridge, targets: targetStore }), 'dsh-agents: native mirror permissions')
  } catch {
  }
  try {
    const disposePromptBridge = installNativeMirrorPromptBridge(ctx, mirrorBridge, transport, () => optionalService(ctx, 'sessions'), targetStore, () => faces.getSnapshot().openSession)
    ctx.effect(() => disposePromptBridge, 'dsh-agents: native mirror prompt bridge')
  } catch (error) {
    console.error('[dsh-agents] native mirror prompt bridge failed to install', error)
  }
  try {
    const disposeDisplayBridge = installMirrorDisplayBridge(ctx, mirrorBridge)
    ctx.effect(() => disposeDisplayBridge, 'dsh-agents: native mirror display bridge')
  } catch {
  }
  try {
    const disposeBridgeSync = installMirrorBridgeSync(ctx, mirrorBridge, transport)
    ctx.effect(() => disposeBridgeSync, 'dsh-agents: native mirror id refresh')
  } catch {
  }
  try {
    const disposeActivity = registerAgentsSessionActivity(ctx, runMirror, async () => (await transport.state()).runs, transport)
    ctx.effect(() => disposeActivity, 'dsh-agents: session activity')
  } catch {
  }
  try {
    ctx.effect(() => () => { harnessViews.dispose() }, 'dsh-agents: harness tool views')
  } catch {
  }
  void transport.state().catch(() => undefined)

  const form = settingsForm
  if (form !== undefined) {
    try {
      const settingsCard = new AgentsSettingsCardController(form)
      installPluginCard(ctx as unknown as PluginCardContext, {
        bundle: '@linxin666/dsh-agents',
        id: SETTINGS_NAMESPACE,
        order: 130,
        locale: AGENTS_LOCALE_NAMESPACE,
        inject: () => settingsCard.inject(),
        component: AgentsSettingsCard,
      })
      ctx.effect(() => () => { settingsCard.dispose() }, 'dsh-agents: settings card')
    } catch {
    }
  }
}
