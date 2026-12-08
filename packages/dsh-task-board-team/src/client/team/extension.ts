/** Mount seats in a taskBoard dependency scope so they follow the board service's lifecycle. */
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import { TEAM_EXTENSION_ID } from '../../core/identity.ts'
import {
  resolveTaskBoardClientFace,
  TASK_BOARD_CARD_DECORATION,
  TASK_BOARD_DETAIL_SECTION,
  TASK_BOARD_SETTINGS_SECTION,
  type TaskBoardClientFace,
} from '../../core/contract.ts'
import { TeamCardDecoration, TeamDetailSection } from './sections.tsx'
import { TeamSettingsSection } from './settings.tsx'
import { optionalService } from '../optional-service.ts'
import { acceptPublishedSummaries, clearSummary } from './summary.ts'

const LOCALE_NS = 'task-board-team'

export interface ExtensionEnabledSource {
  /** Absent configuration means enabled. */
  read(): boolean
  subscribe(listener: () => void): () => void
}

interface SlotRegistry {
  register(options: Record<string, unknown>, component: unknown): () => void
  inject?(key: string, callback: () => () => void): () => void
}

function registerSeat(
  slots: SlotRegistry,
  seat: string,
  component: unknown,
  withLocale: boolean,
): () => void {
  const register = (): (() => void) => {
    try {
      const dispose = slots.register({
        name: seat,
        id: TEAM_EXTENSION_ID,
        ...(withLocale ? { locale: LOCALE_NS } : {}),
      }, component)
      return () => {
        try { dispose() } catch { /* One failed disposer must not block the remaining seats. */ }
      }
    } catch (error) {
      console.error('[dsh-task-board-team] seat registration failed: ' + seat, error)
      return () => {}
    }
  }
  if (typeof slots.inject !== 'function') return register()
  try {
    return slots.inject(seat, register)
  } catch (error) {
    console.error('[dsh-task-board-team] seat could not follow its declaration: ' + seat, error)
    return register()
  }
}

export function installTeamClientHalf(ctx: ClientContext, source: ExtensionEnabledSource): () => void {
  let rendering: ReturnType<ClientContext['inject']> | undefined
  let configuration: ReturnType<ClientContext['inject']> | undefined
  const slots = optionalService(ctx, 'slots') as SlotRegistry | undefined
  if (slots === undefined) return () => {}

  const install = (): void => {
    if (rendering !== undefined) return
    rendering = ctx.inject(['taskBoard'], (scope: ClientContext) => {
      scope.effect(() => installSeats(scope, slots), 'task-board-team: provider seats')
    })
  }

  const release = (): void => {
    const current = rendering
    rendering = undefined
    if (current === undefined) return
    void current.dispose()
    // A hidden provider must not leave a stale summary on an open settings page.
    clearSummary()
  }

  const apply = (): void => {
    if (source.read()) install()
    else release()
  }

  configuration = ctx.inject(['taskBoard'], (scope: ClientContext) => {
    scope.effect(
      () => registerSeat(slots, TASK_BOARD_SETTINGS_SECTION, TeamSettingsSection, true),
      'task-board-team: provider settings section',
    )
  })

  const unsubscribe = source.subscribe(apply)
  apply()

  return () => {
    unsubscribe()
    release()
    const currentConfiguration = configuration
    configuration = undefined
    if (currentConfiguration !== undefined) void currentConfiguration.dispose()
  }
}

function installSeats(ctx: ClientContext, slots: SlotRegistry): () => void {
  const face: TaskBoardClientFace | undefined = resolveTaskBoardClientFace(ctx)
  if (face === undefined) {
    console.error('[dsh-task-board-team] the taskBoard service does not answer the client contract')
    return () => {}
  }
  const seats: Array<() => void> = []
  let registered = false

  const ensure = (): void => {
    if (registered) return
    registered = true
    seats.push(registerSeat(slots, TASK_BOARD_DETAIL_SECTION, TeamDetailSection, true))
    seats.push(registerSeat(slots, TASK_BOARD_CARD_DECORATION, TeamCardDecoration, false))
  }
  const release = (): void => {
    registered = false
    for (const dispose of seats.splice(0)) {
      try { dispose() } catch { /* One failed disposer must not block the remaining seats. */ }
    }
  }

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
    release()
  }
}