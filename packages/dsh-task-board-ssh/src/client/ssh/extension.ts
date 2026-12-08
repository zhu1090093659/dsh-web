/**
 * Board and extension switches gate the rendering seats, while the settings section
 * stays available. Seats live in a dependency scope because board service publication
 * is unordered and may appear or withdraw after this installer runs.
 */
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import {
  resolveTaskBoardClientFace,
  TASK_BOARD_CARD_DECORATION,
  TASK_BOARD_COMPOSE_SECTION,
  TASK_BOARD_DETAIL_SECTION,
  TASK_BOARD_SETTINGS_SECTION,
} from '../../core/contract.ts'
import { SSH_EXTENSION_ID } from '../../core/action.ts'
import { SshCardDecoration } from './card-decoration.tsx'
import { SshComposeSection } from './compose-section.tsx'
import { SshDetailSection } from './detail-section.tsx'
import { acceptBoardContext, acceptPublishedSummary, clearSummary } from './summary.ts'

const LOCALE_NS = 'task-board-ssh'

export interface ExtensionEnabledSource {
  /**
   * Absent config means enabled.
   */
  read(): boolean
  subscribe(listener: () => void): () => void
}

/**
 * The settings section ignores the extension switch so it can always re-enable it.
 */
export interface SshSettingsSectionSeat {
  inject(): unknown
  component: unknown
}

export function installSshClientHalf(
  ctx: ClientContext,
  source: ExtensionEnabledSource,
  settings?: SshSettingsSectionSeat,
): () => void {
  let injection: ReturnType<ClientContext['inject']> | undefined
  let settingsInjection: ReturnType<ClientContext['inject']> | undefined

  const install = (): void => {
    if (injection !== undefined) return
    // Cordis runs the callback when taskBoard appears and disposes the scope when it
    // withdraws, releasing every seat.
    injection = ctx.inject(['taskBoard'], (scope: ClientContext) => {
      scope.effect(() => installSeats(scope), 'task-board-ssh: provider seats')
    })
  }

  const release = (): void => {
    const current = injection
    injection = undefined
    if (current === undefined) return
    void current.dispose()
    // A hidden provider keeps its last summary from looking live on an open settings page.
    clearSummary()
  }

  const apply = (): void => {
    if (source.read()) install()
    else release()
  }

  if (settings !== undefined) {
    settingsInjection = ctx.inject(['taskBoard'], (scope: ClientContext) => {
      scope.effect(() => registerSettingsSection(scope, settings), 'task-board-ssh: provider settings section')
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
 * `slots.inject` follows seat re-declarations; one-shot registration is silently dropped
 * when the board card moves between plugin-card seats.
 */
function registerSettingsSection(ctx: ClientContext, seat: SshSettingsSectionSeat): () => void {
  const slots = ctx.slots as {
    register(options: Record<string, unknown>, component: unknown): () => void
    inject?(key: string, callback: () => () => void): () => void
  }
  const register = (): (() => void) => {
    try {
      const dispose = slots.register({
        name: TASK_BOARD_SETTINGS_SECTION,
        id: SSH_EXTENSION_ID,
        locale: LOCALE_NS,
        inject: seat.inject,
      }, seat.component as never)
      return () => {
        try { dispose() } catch {  }
      }
    } catch (error) {
      console.error('[dsh-task-board-ssh] provider settings section registration failed', error)
      return () => {}
    }
  }
  if (typeof slots.inject !== 'function') {
    // Without declaration tracking, register once for the first seat declaration.
    return register()
  }
  try {
    return slots.inject(TASK_BOARD_SETTINGS_SECTION, register)
  } catch (error) {
    console.error('[dsh-task-board-ssh] provider settings section could not follow its seat', error)
    return () => {}
  }
}

function installSeats(ctx: ClientContext): () => void {
  const face = resolveTaskBoardClientFace(ctx)
  if (face === undefined) {
    // The scope normally guarantees the client face; this guard handles a service that
    // answers the name without the contract and may be replaced later.
    console.error('[dsh-task-board-ssh] the taskBoard service does not answer the client contract')
    return () => {}
  }
  const slots = ctx.slots as {
    register(options: Record<string, unknown>, component: unknown): () => void
    inject?(key: string, callback: () => () => void): () => void
  }
  const seats: Array<() => void> = []
  let registered = false

  const followSeat = (options: Record<string, unknown>, component: unknown): (() => void) => {
    const seatName = String(options.name)
    const doRegister = (): (() => void) => {
      try {
        const dispose = slots.register(options, component)
        return () => {
          try { dispose() } catch {  }
        }
      } catch (error) {
        console.error(`[dsh-task-board-ssh] seat registration failed for ${seatName}`, error)
        return () => {}
      }
    }
    if (typeof slots.inject !== 'function') return doRegister()
    try {
      return slots.inject(seatName, doRegister)
    } catch (error) {
      console.error(`[dsh-task-board-ssh] seat ${seatName} could not follow its declaration`, error)
      return doRegister()
    }
  }

  const ensure = (): void => {
    if (registered) return
    const next: Array<() => void> = []
    try {
      next.push(followSeat({ name: TASK_BOARD_DETAIL_SECTION, id: SSH_EXTENSION_ID, locale: LOCALE_NS }, SshDetailSection as never))
      next.push(followSeat({ name: TASK_BOARD_CARD_DECORATION, id: SSH_EXTENSION_ID }, SshCardDecoration as never))
      next.push(followSeat({ name: TASK_BOARD_COMPOSE_SECTION, id: SSH_EXTENSION_ID, locale: LOCALE_NS }, SshComposeSection as never))
      seats.push(...next)
      registered = true
    } catch (error) {
      for (const dispose of next) {
        try { dispose() } catch {  }
      }
      console.error('[dsh-task-board-ssh] seat registration failed', error)
    }
  }
  const release = (): void => {
    registered = false
    for (const dispose of seats.splice(0)) {
      try { dispose() } catch {  }
    }
  }

  const applyMirror = (mirror: ReturnType<typeof face.snapshot>): void => {
    if (mirror.enabled) ensure()
    else release()
    acceptBoardContext({
      ...(mirror.workspaces === undefined ? {} : { workspaces: mirror.workspaces }),
      lastError: mirror.lastError,
    })
    // Wait for the first authoritative snapshot; the initial empty extensions map is not
    // evidence that the host half is unmounted.
    if (mirror.hydrated !== false) {
      acceptPublishedSummary(mirror.extensions)
    }
  }

  const unsubscribe = face.subscribe(applyMirror)
  applyMirror(face.snapshot())

  return () => {
    unsubscribe()
    release()
  }
}
