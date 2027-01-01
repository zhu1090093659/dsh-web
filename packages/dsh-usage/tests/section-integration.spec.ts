import { describe, expect, it, vi } from 'vitest'
import { installUsageSection, openIntegratedUsageSettings } from '../src/client/section-integration.ts'

function makeCtx() {
  let service: object | undefined
  const declared = new Set<string>(['settings.section'])
  const changedListeners = new Set<() => void>()
  const injections: Array<{ key: string; cb: () => unknown; cleanup?: () => void; stopped: boolean }> = []
  const registered: Array<{ options: Record<string, unknown>; component?: unknown }> = []
  let reconciling = false
  let notifying = false

  const emitChanged = (): void => {
    if (notifying) return
    notifying = true
    try {
      for (const listener of [...changedListeners]) listener()
    } finally {
      notifying = false
    }
  }

  const once = (fn: () => void): (() => void) => {
    let called = false
    return () => {
      if (called) return
      called = true
      fn()
    }
  }

  const normalizeCleanup = (result: unknown): (() => void) | undefined => {
    if (typeof result === 'function') return once(result as () => void)
    if (Array.isArray(result)) {
      const disposers = result.filter((item): item is () => void => typeof item === 'function')
      return once(() => { for (const dispose of disposers.reverse()) dispose() })
    }
    return undefined
  }

  const syncInjections = (): void => {
    if (reconciling) return
    reconciling = true
    try {
      for (const inj of [...injections]) {
        if (inj.stopped) continue
        if (declared.has(inj.key) && inj.cleanup === undefined) {
          inj.cleanup = normalizeCleanup(inj.cb())
        } else if (!declared.has(inj.key) && inj.cleanup !== undefined) {
          const cleanup = inj.cleanup
          inj.cleanup = undefined
          cleanup()
        }
      }
    } finally {
      reconciling = false
    }
  }

  const push = (options: Record<string, unknown>, component?: unknown) => {
    const entry = { options, component }
    registered.push(entry)
    emitChanged()
    return () => {
      const index = registered.indexOf(entry)
      if (index >= 0) registered.splice(index, 1)
      emitChanged()
    }
  }

  const ctx = {
    get: (name: string) => name === 'webUiExtensions' ? service : undefined,
    on: (event: string, listener: () => void) => {
      if (event !== 'slots/changed') return () => {}
      changedListeners.add(listener)
      return () => { changedListeners.delete(listener) }
    },
    slots: {
      inject: (key: string, cb: () => unknown) => {
        const inj: { key: string; cb: () => unknown; cleanup?: () => void; stopped: boolean } = { key, cb, stopped: false }
        injections.push(inj)
        syncInjections()
        return () => {
          if (inj.stopped) return
          inj.stopped = true
          const cleanup = inj.cleanup
          inj.cleanup = undefined
          cleanup?.()
          const index = injections.indexOf(inj)
          if (index >= 0) injections.splice(index, 1)
          syncInjections()
        }
      },
      register: (options: Record<string, unknown>, component?: unknown) => push(options, component),
      spec: (key: string) => (declared.has(key) ? { kind: 'list', scope: 'root' } : undefined),
      entries: (key: string) => registered.filter((entry) => entry.options.name === key),
    },
  }
  return {
    ctx,
    registered,
    setService(value: object | undefined) {
      service = value === undefined
        ? undefined
        : {
          ...value,
          registerPage: (page: Record<string, unknown>) => push({
            name: 'web-ui.extension',
            key: page.key,
            locale: page.locale,
            inject: page.inject,
            children: page.children,
          }),
        }
      if (service === undefined) declared.delete('web-ui.extension')
      else declared.add('web-ui.extension')
      syncInjections()
      emitChanged()
    },
  }
}

function exposeNativeStore(ctx: ReturnType<typeof makeCtx>['ctx'], openSection: (id: string) => void): void {
  Object.assign(ctx.slots, {
    entries: (key: string) => key === 'sidebar.settings'
      ? [{ store: { create: () => ({ actions: { openSection } }) } }]
      : [],
  })
}

const registration = {
  order: 151,
  locale: 'dsh-usage',
  label: () => 'Usage',
  inject: () => ({}),
  component: () => null,
}

describe('usage Web Extensions registration', () => {
  it('user keeps one section while moving between standalone and integrated seats', () => {
    // Given a standalone usage registration
    const { ctx, registered, setService } = makeCtx()
    const dispose = installUsageSection(ctx as never, registration)
    expect(registered[0]?.options).toMatchObject({ name: 'settings.section', id: 'dsh-usage', order: 151 })

    // When the parent appears and later disappears
    setService({ sectionId: 'web-ui-plugins', label: () => 'Web Extensions', open: () => true })
    // Then one live entry moves seats and returns without duplication
    expect(registered).toHaveLength(1)
    expect(registered[0]?.options).toMatchObject({ name: 'web-ui.extension', key: 'dsh-usage' })
    expect(registered[0]?.options).not.toHaveProperty('id')
    expect(registered[0]?.options).not.toHaveProperty('order')
    expect(registered[0]?.options).not.toHaveProperty('label')

    setService(undefined)
    expect(registered).toHaveLength(1)
    expect(registered[0]?.options).toMatchObject({ name: 'settings.section', id: 'dsh-usage' })

    // When the caller disposes the section registration
    dispose()
    // Then every seat registration is released
    expect(registered).toHaveLength(0)
  })
})

describe('usage settings deep link', () => {
  it('user opens usage through the parent service first', () => {
    // Given an integrated parent that accepts native navigation
    const { ctx, setService } = makeCtx()
    const openSection = vi.fn()
    exposeNativeStore(ctx, openSection)
    const open = vi.fn(() => true)
    setService({ sectionId: 'web-ui-plugins', label: () => 'Web Extensions', open })
    // When the foot card opens usage
    openIntegratedUsageSettings(ctx as never)
    // Then the service handles it without a second native-store call
    expect(open).toHaveBeenCalledWith('dsh-usage')
    expect(openSection).not.toHaveBeenCalled()
  })

  it('user lands on the parent section after a declined native open', () => {
    // Given a parent whose own navigation call declines
    const { ctx, setService } = makeCtx()
    const openSection = vi.fn()
    exposeNativeStore(ctx, openSection)
    setService({ sectionId: 'web-ui-plugins', label: () => 'Web Extensions', open: () => false })
    // When the foot card falls back to the native settings store
    openIntegratedUsageSettings(ctx as never)
    // Then the stable parent section opens
    expect(openSection).toHaveBeenCalledWith('web-ui-plugins')
  })

  it('user keeps the standalone target when no parent exists', () => {
    // Given a standalone install with only the native settings store
    const { ctx } = makeCtx()
    const openSection = vi.fn()
    exposeNativeStore(ctx, openSection)
    // When the foot card opens usage
    openIntegratedUsageSettings(ctx as never)
    // Then the original usage section opens
    expect(openSection).toHaveBeenCalledWith('dsh-usage')
  })
})
