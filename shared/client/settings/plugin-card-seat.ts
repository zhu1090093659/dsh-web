/**
 * Selects the family seat from the dsh-web-settings service, never from seat declaration.
 * Official seats exist before external plugins apply, so probing them misroutes every card in family deployments.
 * Reconciles on slots/changed because the group may load later; the old entry is disposed before replacement.
 * Structural context types keep the shared tree independent of the client SDK.
 */

export const FAMILY_PLUGIN_CARD_SEAT = 'web-ui.plugin.item'

export const OFFICIAL_PLUGIN_CARD_SEAT = 'plugins.bundle.config'

export const FAMILY_GROUP_SERVICE = 'webUiSettings'

export interface PluginCardSlots {
  register(options: never, component: never): unknown
  /** Optional declaration probe; the target seat may appear after this plugin applies. */
  spec?(key: string): unknown
}

export interface PluginCardContext {
  slots: PluginCardSlots
  get?(name: string): unknown
  on?(event: never, listener: never): unknown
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
    // A refused service lookup means the family group is absent.
    return false
  }
}

function warnRefusedSeat(seat: string, error: unknown): void {
  try {
    console.warn(`[dsh-web] plugin card registration into "${seat}" was refused; the card will not render`, error)
  } catch {
    // A failed warning must not break the plugin.
  }
}

export function installPluginCard(ctx: PluginCardContext, seat: PluginCardSeat): void {
  const slots = ctx.slots
  const component = seat.component as never
  const inject = seat.inject as never

  let dispose: (() => void) | undefined
  let current: string | undefined
  /** Registry changes fire synchronously from register and dispose; the latch prevents recursive duplicate registration. */
  let reconciling = false

  const reconcile = (): void => {
    if (reconciling) return
    const target = familyGroupLoaded(ctx) ? FAMILY_PLUGIN_CARD_SEAT : OFFICIAL_PLUGIN_CARD_SEAT
    if (current === target) return
    // The family child seat may be declared after this card applies; wait instead of logging a refusal on every boot.
    if (typeof slots.spec === 'function' && slots.spec(target) === undefined) return
    reconciling = true
    const previous = dispose
    dispose = undefined
    current = undefined
    previous?.()
    try {
      dispose = slots.register((target === FAMILY_PLUGIN_CARD_SEAT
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
      current = target
    } catch (error) {
      warnRefusedSeat(target, error)
    } finally {
      reconciling = false
    }
  }

  if (typeof ctx.on === 'function') {
    try {
      ctx.on('slots/changed' as never, (() => { reconcile() }) as never)
    } catch {
      // A refused subscription leaves the initial seat choice in place.
    }
  }
  reconcile()
}