import type { Context as ClientContext } from '@deepseek-ai/cordis'
import {
  resolveTaskBoardClientFace,
  TASK_BOARD_CARD_DECORATION,
  TASK_BOARD_DETAIL_SECTION,
  TASK_BOARD_SETTINGS_SECTION,
} from '../../core/contract.ts'
import { GITHUB_EXTENSION_ID } from '../../core/types.ts'
import { GitHubCardDecoration, GitHubDetailSection } from './sections.tsx'
import { acceptPublishedSummaries, clearSummary } from './summary.ts'
import { isGitHubTaskVisible } from './visibility.ts'
import { gitHubSourceGroup } from './grouping.ts'

const LOCALE_NS = 'task-board-github'

export interface ExtensionEnabledSource {
  read(): boolean
  subscribe(listener: () => void): () => void
}

/**
 * Keep this section outside the extension switch because it owns the control that re-enables the extension.
 */
export interface GitHubSettingsSectionSeat {
  inject(): unknown
  component: unknown
}

export function installGitHubClientHalf(
  ctx: ClientContext,
  source: ExtensionEnabledSource,
  settings?: GitHubSettingsSectionSeat,
): () => void {
  let injection: ReturnType<ClientContext['inject']> | undefined
  let settingsInjection: ReturnType<ClientContext['inject']> | undefined

  const install = (): void => {
    if (injection !== undefined) return
        // The dependency scope mounts when the board service appears and releases every seat when it withdraws.
    injection = ctx.inject(['taskBoard'], (scope: ClientContext) => {
      scope.effect(() => installSeats(scope), 'task-board-github: provider seats')
    })
  }

  const release = (): void => {
    const current = injection
    injection = undefined
    if (current === undefined) return
    void current.dispose()
        // A hidden provider must not leave its last summary looking current on an open settings page.
    clearSummary()
  }

  const apply = (): void => {
    if (source.read()) install()
    else release()
  }

  if (settings !== undefined) {
    settingsInjection = ctx.inject(['taskBoard'], (scope: ClientContext) => {
      scope.effect(() => registerSettingsSection(scope, settings), 'task-board-github: provider settings section')
    })
  }

  const unsubscribe = source.subscribe(apply)
  apply()

  return () => {
    unsubscribe()
    release()
    const currentSettings = settingsInjection
    settingsInjection = undefined
    if (currentSettings !== undefined) void currentSettings.dispose()
  }
}

/**
 * Follow the seat declaration lifecycle: re-declaring a seat releases every entry registered in it.
 */
function registerSettingsSection(ctx: ClientContext, seat: GitHubSettingsSectionSeat): () => void {
  const slots = ctx.slots as {
    register(options: Record<string, unknown>, component: unknown): () => void
    inject?(key: string, callback: () => () => void): () => void
  }
  const register = (): (() => void) => {
    try {
      const dispose = slots.register({
        name: TASK_BOARD_SETTINGS_SECTION,
        id: GITHUB_EXTENSION_ID,
        locale: LOCALE_NS,
        inject: seat.inject,
      }, seat.component as never)
      return () => {
        try { dispose() } catch { /* best-effort */ }
      }
    } catch (error) {
      console.error('[dsh-task-board-github] provider settings section registration failed', error)
      return () => {}
    }
  }
  if (typeof slots.inject !== 'function') {
        // Without declaration tracking, register once and rely on the board's first declaration.
    return register()
  }
  try {
    return slots.inject(TASK_BOARD_SETTINGS_SECTION, register)
  } catch (error) {
    console.error('[dsh-task-board-github] provider settings section could not follow its seat', error)
    return () => {}
  }
}

/**
 * Keep rendering seats behind the board switch; the settings seat must outlive the extension switch.
 */
function installSeats(ctx: ClientContext): () => void {
  const face = resolveTaskBoardClientFace(ctx)
  if (face === undefined) {
        // The scope guarantees the service exists; this guard rejects a service that lacks the client contract.
    console.error('[dsh-task-board-github] the taskBoard service does not answer the client contract')
    return () => {}
  }
  const slots = ctx.slots as {
    register(options: Record<string, unknown>, component: unknown): () => void
  }
  const seats: Array<() => void> = []
  let registered = false

  const ensure = (): void => {
    if (registered) return
    registered = true
    try {
      seats.push(slots.register({ name: TASK_BOARD_DETAIL_SECTION, id: GITHUB_EXTENSION_ID, locale: LOCALE_NS }, GitHubDetailSection as never))
      seats.push(slots.register({ name: TASK_BOARD_CARD_DECORATION, id: GITHUB_EXTENSION_ID }, GitHubCardDecoration as never))
    } catch (error) {
      console.error('[dsh-task-board-github] seat registration failed', error)
    }
  }
  const release = (): void => {
    registered = false
    for (const dispose of seats.splice(0)) {
      try { dispose() } catch { /* best-effort */ }
    }
  }

  const disposeVisibility = face.registerVisibility(isGitHubTaskVisible)
  const disposeGrouping = face.registerGrouping?.(gitHubSourceGroup)
  const unsubscribe = face.subscribe(mirror => {
    if (mirror.enabled) ensure()
    else release()
    acceptPublishedSummaries(mirror.extensions)
  })
  const current = face.snapshot()
  if (current.enabled) ensure()
  acceptPublishedSummaries(current.extensions)

  return () => {
    unsubscribe()
    disposeVisibility()
    disposeGrouping?.()
    release()
  }
}
