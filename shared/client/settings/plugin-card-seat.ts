/**
 * Selects the family seat from the dsh-web-settings service, never from seat declaration alone.
 * Both candidate seats are watched through native ctx.slots.inject so registrations follow slot declaration lifetimes.
 * The family seat is used only while the family group service and the family slot are both live.
 */

export const FAMILY_PLUGIN_CARD_SEAT = 'web-ui.plugin.item'

export const OFFICIAL_PLUGIN_CARD_SEAT = 'plugins.bundle.config'

export const FAMILY_GROUP_SERVICE = 'webUiSettings'

export interface PluginCardSlots {
  register(options: never, component: never): unknown
  inject(key: string, callback: () => () => void): () => void
}

export interface PluginCardContext {
  slots: PluginCardSlots
  get?(name: string): unknown
  effect?(factory: () => () => void, label?: string): unknown
}

export interface SettingsPluginItemOwnerProps {
  /** The family seat supplies no owner props. */
  children?: never
}

export interface PluginCardSeat {
  /** Bundle package name used by the official keyed seat. */
  bundle: string
  id: string
  order?: number
  label?: () => string
  locale: string
  children?: Record<string, unknown>
  inject?: () => object
  /** Runtime-composed seat props force an erased component type; callers keep precise typing. */
  component: unknown
}

export function familyGroupLoaded(ctx: PluginCardContext): boolean {
  const get = ctx.get
  if (typeof get !== 'function') return false
  try {
    return get.call(ctx, FAMILY_GROUP_SERVICE) !== undefined
  } catch {
    return false
  }
}

function warnRefusedSeat(seat: string, error: unknown): void {
  try {
    console.warn(`[dsh-web] plugin card registration into "${seat}" was refused; the card will not render`, error)
  } catch {
  }
}

export function installPluginCard(ctx: PluginCardContext, seat: PluginCardSeat): void {
  const slots = ctx.slots
  const component = seat.component as never
  const inject = seat.inject as never

  const registerSeat = (target: string): (() => void) => {
    return slots.register((target === FAMILY_PLUGIN_CARD_SEAT
      ? {
        name: FAMILY_PLUGIN_CARD_SEAT,
        id: seat.id,
        ...(seat.order === undefined ? {} : { order: seat.order }),
        ...(seat.label === undefined ? {} : { label: seat.label }),
        locale: seat.locale,
        ...(seat.children === undefined ? {} : { children: seat.children }),
        ...(seat.inject === undefined ? {} : { inject }),
      }
      : {
        name: OFFICIAL_PLUGIN_CARD_SEAT,
        key: seat.bundle,
        locale: seat.locale,
        ...(seat.children === undefined ? {} : { children: seat.children }),
        ...(seat.inject === undefined ? {} : { inject }),
      }) as never, component) as () => void
  }

  const setup = (): (() => void) => {
    let disposed = false
    let familySlotLive = false
    let officialSlotLive = false
    let current: string | undefined
    let currentDispose: (() => void) | undefined
    let reconciling = false

    const desiredSeat = (): string | undefined => {
      if (familySlotLive && familyGroupLoaded(ctx)) return FAMILY_PLUGIN_CARD_SEAT
      return officialSlotLive ? OFFICIAL_PLUGIN_CARD_SEAT : undefined
    }

    const reconcile = (): void => {
      if (disposed || reconciling) return
      if (current === desiredSeat()) return
      reconciling = true
      try {
        const previousDispose = currentDispose
        currentDispose = undefined
        current = undefined
        previousDispose?.()
        const target = desiredSeat()
        if (disposed || target === undefined) return
        try {
          currentDispose = registerSeat(target)
          current = target
        } catch (error) {
          warnRefusedSeat(target, error)
        }
      } finally {
        reconciling = false
      }
    }

    const offFamily = slots.inject(FAMILY_PLUGIN_CARD_SEAT, () => {
      familySlotLive = true
      reconcile()
      return () => {
        familySlotLive = false
        reconcile()
      }
    })
    const offOfficial = slots.inject(OFFICIAL_PLUGIN_CARD_SEAT, () => {
      officialSlotLive = true
      reconcile()
      return () => {
        officialSlotLive = false
        reconcile()
      }
    })

    return () => {
      if (disposed) return
      disposed = true
      offFamily()
      offOfficial()
      currentDispose?.()
      currentDispose = undefined
      current = undefined
    }
  }

  if (typeof ctx.effect === 'function') {
    ctx.effect(setup, 'dsh-web: plugin card seat')
  } else {
    setup()
  }
}
