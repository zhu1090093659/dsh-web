import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type { ClientRemote } from '@deepseek-ai/dsh-api-remotes/client'
import type { ISessions } from '@deepseek-ai/dsh-api-session-controller/client'
import type { IWorkspaces } from '@deepseek-ai/dsh-api-workspace-controller/client'
import type { ConfigForm } from '@deepseek-ai/dsh-client-ui-settings/client'
import type {} from '@deepseek-ai/dsh-api-remotes/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-slots/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import type {} from '@deepseek-ai/dsh-client-ui-workspace/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import { BoardController, TASK_BOARD_PANEL_ID, type ExecutionModelOption, type ExecutionPresetOption } from '../core/controller.ts'
import { modelOptionsFromCatalog, modelOptionsFromDiscoveredModels } from './board/model-options.ts'
import { presetOptionsFromRoster, readPresetRoster, type PresetRemote } from './board/preset-roster.ts'
import { mainViewSessionId } from './main-session.ts'
import { LocalStorageTaskStore } from '../core/store.ts'
import { hasOpenExecution } from '../core/tasks.ts'
import { claimTaskboardApply, releaseTaskboardApply } from './apply-guard.ts'
import { registerTaskBoardPanel } from './native-panel.tsx'
import { installTaskBoardCommand } from './board-command.ts'
import { registerTaskBoardSessionActivity } from './session-activity.tsx'
import { registerUserMessageTaskAction } from './user-message-action.tsx'
import { TaskBoardSettingsCard, TaskBoardSettingsCardController, type TaskBoardSettings } from './TaskBoardSettingsCard.tsx'
import { en, zh, setRuntimeTranslate, type TaskBoardKey } from './locales.ts'
import { HttpTaskBoardHostTransport } from './host-api.ts'
import { startPendingVerification } from './pending-verify.ts'
import { reportDailyHeartbeat } from './telemetry.ts'
import { installPluginCard } from './plugin-card-seat.ts'
import { createServedEntryForm } from './settings-entry-form.ts'
import { sessionDirectoryFactsFromList } from '../core/working-directory.ts'
import { TaskBoardClientService } from './service.ts'
import { HomeHeroFrame, type HomeFlagSource, type HomeWorkspaceSource } from './HomeTaskSummary.tsx'
import { isHomeSummaryToggleOn } from './home-summary-model.ts'
import {
  TASK_BOARD_SERVICE_NAME,
  type TaskBoardCardDecorationProps,
  type TaskBoardComposeSectionProps,
  type TaskBoardDetailSectionProps,
  type TaskBoardHostFace,
  type TaskBoardSettingsSectionProps,
} from '../core/extension.ts'

const NS = 'task-board'

const TASK_BOARD_NS = 'task-board'

const AGGREGATE_ENTRY_ID = 'web-ui-task-board'

const TASK_BOARD_ENTRY_IDS: readonly string[] = [AGGREGATE_ENTRY_ID, 'ui-task-board', TASK_BOARD_NS]

export function isInstallationDirectoryError(error: unknown): boolean {
  if (typeof error === 'object' && error !== null) {
    const record = error as { code?: unknown; rpcError?: { code?: unknown }; message?: unknown }
    if (record.rpcError?.code === 'workspace/installation-directory') return true
    if (record.code === 'workspace/installation-directory') return true
    if (typeof record.message === 'string' && record.message.includes('workspace/installation-directory')) return true
  }
  return typeof error === 'string' && error.includes('workspace/installation-directory')
}

export class WorkspaceCreateCancelledError extends Error {
  readonly cancelled = true
  constructor() {
    super('workspace creation cancelled')
    this.name = 'WorkspaceCreateCancelledError'
  }
}

export async function createWorkspaceWithInstallDirPrompt(
  createWorkspace: (input: { path: string; acceptInstallationDirectory?: boolean }) => Promise<{ workspaceId: string }>,
  path: string,
  confirm: (message: string) => boolean,
  formatConfirm: (path: string) => string,
): Promise<{ workspaceId: string }> {
  try {
    const created = await createWorkspace({ path })
    return { workspaceId: created.workspaceId }
  } catch (error) {
    if (!isInstallationDirectoryError(error)) throw error
    if (!confirm(formatConfirm(path))) throw new WorkspaceCreateCancelledError()
    const created = await createWorkspace({ path, acceptInstallationDirectory: true })
    return { workspaceId: created.workspaceId }
  }
}

export interface SettingsFormSpec<T> {
  namespace: string
  decode?: (section: unknown) => T | undefined
}

export interface SettingsFormBinder {
  bind<T>(spec: SettingsFormSpec<T>): ConfigForm<T>
}

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface LocaleNamespaceMap {
    'task-board': TaskBoardKey
  }

  interface SlotMap {
    'web-ui.plugin.item': { kind: 'list'; scope: 'root'; owner: SettingsPluginItemOwnerProps }

    'task-board.detail.section': { kind: 'list'; scope: 'root'; owner: TaskBoardDetailSectionProps }
    'task-board.settings.section': { kind: 'list'; scope: 'root'; owner: TaskBoardSettingsSectionProps }
    'task-board.card.decoration': { kind: 'list'; scope: 'root'; owner: TaskBoardCardDecorationProps }
    'task-board.compose.section': { kind: 'list'; scope: 'root'; owner: TaskBoardComposeSectionProps }
  }
}

export interface SettingsPluginItemOwnerProps {
  children?: never
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    webUiSettings?: SettingsFormBinder
  }
}


export const inject = ['slots', 'sessions', 'workspaces', 'connection', 'configForms', 'locale', 'remote', 'remote.session', 'uiWorkspace', 'layout']

export function apply(ctx: ClientContext): void {
  // Anonymous install heartbeat (docs/telemetry.md): one beat per browser per
  // UTC day, package name only, silent failure.
  reportDailyHeartbeat([{ name: '@linxin666/dsh-client-ui-task-board' }])

  // A duplicated client injection (module factory executed twice in one page
  // lifetime) would otherwise mount a second sidebar entry and board view.
  // First application wins; later calls become no-ops (see apply-guard.ts).
  if (!claimTaskboardApply()) return

  ctx.effect(() => releaseTaskboardApply, 'task-board: apply claim')

  ctx.effect(() => {
    try {
      return ctx.locale.register(NS, { zh, en })
    } catch {
      return () => {}
    }
  }, 'task-board: dictionaries')

  try { setRuntimeTranslate(ctx.locale.bind(NS)) } catch { }

  const settingsForm = bindSettingsForm(ctx)
  // The board's browser-half extension service. It is provided before any
  // controller exists (the UI mounts only once the settings form settles), so
  // providers can subscribe and register visibility immediately.
  const clientService = new TaskBoardClientService()
  if (typeof (ctx as { provide?: unknown }).provide === 'function') {
    ;(ctx.provide as unknown as (name: string, value: unknown) => void)(TASK_BOARD_SERVICE_NAME, clientService as unknown as TaskBoardHostFace)
  }
  ctx.effect(() => () => { clientService.detach() }, 'task-board: extension service')

  const settingsCard = new TaskBoardSettingsCardController(settingsForm, request => clientService.dispatch(request))
  installPluginCard(ctx, {
    bundle: '@linxin666/dsh-client-ui-task-board',
    id: 'task-board',
    order: 110,
    locale: NS,
    children: { 'task-board.settings.section': { kind: 'list', scope: 'root' } },
    inject: () => settingsCard.inject(),
    component: TaskBoardSettingsCard,
  })
  ctx.effect(() => () => { settingsCard.dispose() }, 'task-board: settings card')

  // The agent-preset roster is a runtime fact of the deployment, not ledger
  // state, and TWO surfaces read it: the board's mode pickers and the settings
  // card's new-card-defaults topic. It is wired here, outside the board view,
  // because the settings card stays reachable while the board itself is
  // disabled — that is where it is switched back on — and its default-preset
  // field must not lose the roster with the view. The namespace mounts with the
  // official api-remotes assembly, which the page applies beside this entry: at
  // mount time it is usually still absent, and reading it through
  // `remote.agentPresets` before it lands throws ("cannot get property ...
  // without inject"), so a one-shot probe would leave both pickers with nothing
  // but "inherit" for the page lifetime. A hard inject is no better — it would
  // pend the whole plugin on a deployment that never mounts the namespace. The
  // scoped inject runs the feed exactly when the namespace exists and re-runs it
  // if the namespace is replaced; the reconnect read inside covers a deployment
  // change behind the same namespace.
  let presetRoster: readonly ExecutionPresetOption[] | undefined
  let liveController: BoardController | undefined
  const pushPresetOptions = async (presetRemote: PresetRemote): Promise<void> => {
    try {
      const roster = await readPresetRoster(presetRemote)
      if (!roster.ok) return
      const presets = presetOptionsFromRoster(roster.presets)
      presetRoster = presets
      settingsCard.setPresetRoster(presets)
      liveController?.setExecutionOptions({ presets })
    } catch (error) {
      console.error('[dsh-task-board] agent preset roster read failed', error)
    }
  }
  const presetRosterFeed = ctx.inject(['remote.agentPresets'], (inner) => {
    const presetRemote = inner.get('remote.agentPresets') as PresetRemote | undefined
    if (presetRemote === undefined) return
    void pushPresetOptions(presetRemote)
    // Subscribed inside the injected scope, so a namespace that goes away takes
    // its listener with it instead of leaving one per remount.
    return inner.on('connection/reset', () => { void pushPresetOptions(presetRemote) })
  })
  ctx.effect(() => () => { void presetRosterFeed.dispose() }, 'task-board: agent preset roster')

  // The sidebar entry and board view mount once the settings form settles;
  // while the form is still loading, the composition default is unknown, so
  // nothing mounts yet. Only an unavailable form (no settings surface served)
  // falls back to the composition default (enabled).
  let uiDisposer: (() => void) | undefined
  const mountUi = (): void => {
    if (uiDisposer !== undefined) return
    const sessions = ctx.get('sessions') as unknown as ISessions
    const workspaces = ctx.get('workspaces') as unknown as IWorkspaces
    const remote = ctx.get('remote') as unknown as ClientRemote

    const store = new LocalStorageTaskStore()
    const controller = new BoardController({
      store,
      transport: new HttpTaskBoardHostTransport(),
      // Panel navigation belongs to the layout service: the board asks it to
      // select its own panel id (or the conversation) instead of taking over
      // the center column at the DOM level. The lookup stays lazy so a
      // selection issued before the service settles still lands once it does,
      // and the face throws by contract before the layout root entry mounts,
      // which the controller tolerates.
      panel: {
        select: panelId => {
          const layout = ctx.get('layout') as { selectPanel?: (id: string | null) => void } | undefined
          layout?.selectPanel?.(panelId)
        },
      },
      sessions: {
        current: () => mainViewSessionId(sessions.list.getSnapshot().byId),
        open: id => ctx.uiWorkspace.openSession(id as never),
        subscribe: fn => sessions.list.subscribe(fn),
      },
    })
    controller.start()
    clientService.attach(controller)

    const disposers: Array<() => void> = []
    liveController = controller
    if (presetRoster !== undefined) controller.setExecutionOptions({ presets: presetRoster })
    // While the mirror shows work in flight it verifies that state itself: the
    // pushed frame is unverifiable from the browser (a stream can stay open and
    // silent), and a settled card would otherwise keep rendering as running for
    // as long as the tab stays open. Nothing is read once nothing is in flight.
    disposers.push(startPendingVerification({
      pending: () => controller.getSnapshot().tasks.some(hasOpenExecution),
      refresh: () => { controller.refreshHostState() },
      subscribe: listener => controller.subscribe(listener),
    }))

    // The new-card defaults are written through the very settings form this
    // plugin binds (that is the card's save), and the Host republishes its
    // snapshot on that write. Its SSE frame carries the value as of BEFORE the
    // write, though, so a mirror that only followed frames would hand the create
    // dialog the previous defaults for the rest of the page session — the
    // "configure a default, create a card, get nothing" report. Follow the form
    // instead: when the four defaults it holds change, re-read the authoritative
    // snapshot. The signature keeps one write to one GET (the form announces a
    // settled document more than once) and keeps an unrelated settings write, or
    // any board action, from pulling the ledger again.
    let followedDefaults = cardDefaultSignature(settingsForm.getSnapshot().value)
    disposers.push(settingsForm.subscribe(() => {
      const next = cardDefaultSignature(settingsForm.getSnapshot().value)
      if (next === followedDefaults) return
      followedDefaults = next
      controller.refreshHostState()
    }))

    const pushWorkspaceOptions = (): void => {
      const snapshot = workspaces.list.getSnapshot()
      controller.setExecutionOptions({
        workspaces: snapshot.items.map(item => ({
          workspaceId: item.workspaceId,
          title: item.title !== '' ? item.title : item.path,
        })),
      })
    }
    pushWorkspaceOptions()
    disposers.push(workspaces.list.subscribe(pushWorkspaceOptions))

    const selectBoardPanel = (): void => {
      try {
        const layout = ctx.get('layout') as { selectPanel?: (id: string | null) => void } | undefined
        layout?.selectPanel?.(TASK_BOARD_PANEL_ID)
      } catch {
      }
    }
    const readCurrentWorkspaceId = (): string | undefined => {
      const sessionSnapshot = sessions.list.getSnapshot()
      const sessionId = mainViewSessionId(sessionSnapshot.byId)
      if (sessionId === undefined) return undefined
      const localDirectory = sessionDirectoryFactsFromList(sessionSnapshot, sessionId).localDirectory
      if (localDirectory === undefined || localDirectory === '') return undefined
      return workspaces.list.getSnapshot().items.find(item => item.path === localDirectory)?.workspaceId
    }
    let cachedCurrentWorkspaceId = readCurrentWorkspaceId()
    const currentWorkspaceListeners = new Set<() => void>()
    const syncCurrentWorkspace = (): void => {
      const next = readCurrentWorkspaceId()
      if (next === cachedCurrentWorkspaceId) return
      cachedCurrentWorkspaceId = next
      for (const listener of [...currentWorkspaceListeners]) listener()
    }
    disposers.push(sessions.list.subscribe(syncCurrentWorkspace))
    disposers.push(workspaces.list.subscribe(syncCurrentWorkspace))
    disposers.push(() => { currentWorkspaceListeners.clear() })
    const currentWorkspace: HomeWorkspaceSource = {
      getSnapshot: () => cachedCurrentWorkspaceId,
      subscribe: listener => {
        currentWorkspaceListeners.add(listener)
        return () => { currentWorkspaceListeners.delete(listener) }
      },
    }
    const readHomeSummaryEnabled = (): boolean => isHomeSummaryToggleOn(settingsForm.getSnapshot().value)
    let cachedHomeSummaryEnabled = readHomeSummaryEnabled()
    const homeSummaryEnabledListeners = new Set<() => void>()
    const syncHomeSummaryEnabled = (): void => {
      const next = readHomeSummaryEnabled()
      if (next === cachedHomeSummaryEnabled) return
      cachedHomeSummaryEnabled = next
      for (const listener of [...homeSummaryEnabledListeners]) listener()
    }
    disposers.push(settingsForm.subscribe(syncHomeSummaryEnabled))
    disposers.push(() => { homeSummaryEnabledListeners.clear() })
    const homeSummaryEnabledSource: HomeFlagSource = {
      getSnapshot: () => cachedHomeSummaryEnabled,
      subscribe: listener => {
        homeSummaryEnabledListeners.add(listener)
        return () => { homeSummaryEnabledListeners.delete(listener) }
      },
    }
    const workspaceTranslate = ctx.locale.bind(TASK_BOARD_NS)
    controller.setWorkspaceCreator(async path => {
      const createWorkspace = workspaces.create as (input: { path: string; acceptInstallationDirectory?: boolean }) => Promise<{ workspaceId: string }>
      return await createWorkspaceWithInstallDirPrompt(
        createWorkspace,
        path,
        message => typeof window !== 'undefined' && typeof window.confirm === 'function' ? window.confirm(message) : false,
        targetPath => workspaceTranslate('board.projectConfirmInstallDir', { path: targetPath }),
      )
    })
    type ModelsCatalogRemote = { catalog?: () => Promise<{ ok: boolean; value?: unknown }> }
    const pushModelOptions = async (scopedModels?: ModelsCatalogRemote): Promise<void> => {
      try {
        let models: ExecutionModelOption[] = []
        let modelsRemote: ModelsCatalogRemote | undefined = scopedModels
        if (modelsRemote === undefined) {
          try {
            modelsRemote = (remote as unknown as { models?: ModelsCatalogRemote }).models
          } catch {
            modelsRemote = undefined
          }
        }
        if (typeof modelsRemote?.catalog === 'function') {
          const res = await modelsRemote.catalog()
          if (res.ok) models = modelOptionsFromCatalog(res.value)
        }
        if (models.length === 0) {
          const conn = ctx.get('connection') as {
            api?: {
              llm?: { discoverModels?: () => Promise<unknown> }
              models?: { catalog?: () => Promise<unknown> }
            }
          } | undefined
          if (conn?.api) {
            if (typeof conn.api.llm?.discoverModels === 'function') {
              const res = await conn.api.llm.discoverModels() as { result?: { value?: { models?: unknown } } }
              models = modelOptionsFromDiscoveredModels(res?.result?.value?.models)
            }
            if (models.length === 0 && typeof conn.api.models?.catalog === 'function') {
              const res = await conn.api.models.catalog() as { result?: { value?: unknown } }
              models = modelOptionsFromCatalog(res?.result?.value)
            }
          }
        }
        if (models.length > 0) {
          controller.setExecutionOptions({ models })
        }
      } catch (error) {
        console.error('[dsh-task-board] model options read failed', error)
      }
    }
    const modelsCatalogFeed = ctx.inject(['remote.models' as never], (inner) => {
      const modelsRemote = inner.get('remote.models' as never) as ModelsCatalogRemote | undefined
      if (modelsRemote === undefined) return
      void pushModelOptions(modelsRemote)
      return inner.on('connection/reset', () => { void pushModelOptions(modelsRemote) })
    })
    disposers.push(() => { void modelsCatalogFeed.dispose() })
    void pushModelOptions()
    disposers.push(ctx.on('connection/reset', () => { void pushModelOptions() }))
    try {
      const slots = ctx.slots
      disposers.push(slots.inject('conversation.hero.frame', () => slots.register({
        name: 'conversation.hero.frame',
        id: 'task-board-home',
        order: 50,
        inject: () => ({
          controller,
          currentWorkspace,
          homeSummaryEnabledSource,
          onOpenBoard: () => {
            controller.openBoard()
            selectBoardPanel()
          },
          onOpenTask: (taskId: string) => {
            if (controller.getSnapshot().archiveView) controller.toggleArchiveView()
            controller.openTask(taskId)
            controller.openBoard()
            selectBoardPanel()
          },
          onNewTask: (workspaceId?: string) => {
            controller.openNewTaskWithDraft({ ...(workspaceId ? { workspaceId } : {}) })
            selectBoardPanel()
          },
        }),
      }, HomeHeroFrame as never)))
    } catch (error) {
      console.error('[dsh-task-board] home summary registration failed:', error)
    }
    try {
      disposers.push(registerTaskBoardPanel(ctx, controller))
      disposers.push(installTaskBoardCommand(ctx, () => {
        const layout = ctx.get('layout') as { selectPanel?: (id: string | null) => void } | undefined
        layout?.selectPanel?.(TASK_BOARD_PANEL_ID)
      }))
      disposers.push(registerTaskBoardSessionActivity(ctx, controller))
      disposers.push(registerUserMessageTaskAction(ctx, controller, (sessionId) => {
        const facts = sessionDirectoryFactsFromList(sessions.list.getSnapshot(), sessionId)
        if (facts.localDirectory === undefined || facts.localDirectory === '') return undefined
        return workspaces.list.getSnapshot().items.find(item => item.path === facts.localDirectory)?.workspaceId
      }))
      const layoutFace = ctx.get('layout') as { panelInfo?: { subscribe(listener: () => void): () => void; getSnapshot(): { activePanelId: unknown } } } | undefined
      if (layoutFace?.panelInfo !== undefined) {
        const sync = (): void => {
          const active = layoutFace.panelInfo!.getSnapshot().activePanelId
          controller.syncPanelSelection(active === TASK_BOARD_PANEL_ID ? TASK_BOARD_PANEL_ID : null)
        }
        sync()
        disposers.push(layoutFace.panelInfo.subscribe(sync))
      }
    } catch (error) {
      console.error('[dsh-task-board] panel registration failed:', error)
    }

    uiDisposer = () => {
      for (const dispose of disposers.splice(0)) dispose()
      clientService.detach()
      controller.dispose()
      liveController = undefined
      uiDisposer = undefined
    }
  }
  const syncEnabled = (): void => {
    const snapshot = settingsForm.getSnapshot()
    const enabled = snapshot.status === 'ready'
      ? snapshot.value?.enabled ?? true
      : snapshot.status === 'unavailable'
    if (enabled) {
      mountUi()
      clientService.setEnabled(true)
    } else {
      clientService.setEnabled(false)
      uiDisposer?.()
    }
  }
  const unsubscribeSettings = settingsForm.subscribe(syncEnabled)
  ctx.effect(() => () => {
    unsubscribeSettings()
    uiDisposer?.()
  }, 'task-board: DOM surfaces')
  syncEnabled()
}

export function bindSettingsForm(ctx: ClientContext): ConfigForm<TaskBoardSettings> {
  const binder = ctx.get('webUiSettings')
  if (binder !== undefined && typeof binder.bind === 'function') {
    return binder.bind<TaskBoardSettings>({ namespace: TASK_BOARD_NS })
  }
  return createServedEntryForm<TaskBoardSettings>({
    forms: ctx.configForms,
    entryIds: TASK_BOARD_ENTRY_IDS,
  })
}

function cardDefaultSignature(value: unknown): string {
  const section = (value ?? {}) as Record<string, unknown>
  return JSON.stringify([
    section.cardDefaultMode,
    section.cardDefaultPermission,
    section.cardDefaultModel,
    section.cardDefaultReasoningEffort,
  ])
}
