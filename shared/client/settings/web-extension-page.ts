/** Hands the page to webUiExtensions while that parent is live, otherwise registers the standalone settings section. */

export interface WebExtensionPageService {
  readonly sectionId: string
  registerPage(page: WebExtensionPageSeat): () => void
}

export interface WebExtensionPageSeat {
  key: string
  order: number
  locale: string
  label(): string
  inject(): object
  component: unknown
  children?: Record<string, { kind: 'keyed' | 'list'; scope: 'root' }>
}

export interface WebExtensionPageSlots {
  register(options: never, component: never): unknown
  inject(key: string, callback: () => () => void): () => void
}

export interface WebExtensionPageContext {
  slots: WebExtensionPageSlots
  get?(name: string): unknown
  effect?(factory: () => () => void, label?: string): unknown
}

const SETTINGS_SECTION = 'settings.section'
const WEB_EXTENSION_SLOT = 'web-ui.extension'

function serviceOf(ctx: WebExtensionPageContext): WebExtensionPageService | undefined {
  if (typeof ctx.get !== 'function') return undefined
  try {
    const candidate = ctx.get('webUiExtensions') as Partial<WebExtensionPageService> | undefined
    return candidate !== null
      && typeof candidate === 'object'
      && typeof candidate.sectionId === 'string'
      && typeof candidate.registerPage === 'function'
      ? candidate as WebExtensionPageService
      : undefined
  } catch {
    return undefined
  }
}

function warn(seat: string, error: unknown): void {
  try {
    console.warn(`[dsh-web-settings] page "${seat}" could not be mounted`, error)
  } catch {
  }
}

/**
 * Keeps one reachable contribution while the parent loads or unloads.
 * Both target declarations are tracked through ctx.slots.inject; synchronous slot
 * disposal requires a latch so a move cannot recursively register a duplicate.
 */
export function installWebExtensionPage(
  ctx: WebExtensionPageContext,
  page: WebExtensionPageSeat,
): () => void {
  const slots = ctx.slots

  const registerSeat = (seat: 'integrated' | 'legacy'): (() => void) => {
    if (seat === 'integrated') {
      const service = serviceOf(ctx)
      if (service === undefined) throw new Error('webUiExtensions service is unavailable')
      return service.registerPage(page)
    }
    return slots.register({
      name: SETTINGS_SECTION,
      id: page.key,
      order: page.order,
      label: page.label,
      locale: page.locale,
      inject: page.inject,
      ...(page.children === undefined ? {} : { children: page.children }),
    } as never, page.component as never) as () => void
  }

  const setup = (): (() => void) => {
    let disposed = false
    let integratedLive = false
    let legacyLive = false
    let current: 'integrated' | 'legacy' | undefined
    let currentDispose: (() => void) | undefined
    let reconciling = false

    const desiredSeat = (): 'integrated' | 'legacy' | undefined => {
      if (integratedLive && serviceOf(ctx) !== undefined) return 'integrated'
      return legacyLive ? 'legacy' : undefined
    }

    const reconcile = (): void => {
      if (disposed || reconciling) return
      if (current === desiredSeat()) return
      reconciling = true
      try {
        const previous = current
        const previousDispose = currentDispose
        current = undefined
        currentDispose = undefined
        previousDispose?.()
        const target = desiredSeat()
        if (disposed || target === undefined) return
        try {
          currentDispose = registerSeat(target)
          current = target
        } catch (error) {
          warn(target, error)
          if (previous !== undefined && previous !== target) {
            try {
              currentDispose = registerSeat(previous)
              current = previous
            } catch (restoreError) {
              warn(previous, restoreError)
            }
          }
        }
      } finally {
        reconciling = false
      }
    }

    const offIntegrated = slots.inject(WEB_EXTENSION_SLOT, () => {
      integratedLive = true
      reconcile()
      return () => {
        integratedLive = false
        reconcile()
      }
    })
    const offLegacy = slots.inject(SETTINGS_SECTION, () => {
      legacyLive = true
      reconcile()
      return () => {
        legacyLive = false
        reconcile()
      }
    })

    return () => {
      if (disposed) return
      disposed = true
      offIntegrated()
      offLegacy()
      currentDispose?.()
      currentDispose = undefined
      current = undefined
    }
  }

  let disposeInner: (() => void) | undefined
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => {
      disposeInner = setup()
      return disposeInner
    }, 'dsh-web: web extension page')
  } else {
    disposeInner = setup()
  }

  return () => {
    disposeInner?.()
  }
}
