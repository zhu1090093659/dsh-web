import { describe, expect, it } from 'vitest'
import { installWorkshopSection } from '../src/client/extension-seat.ts'

interface InjectionRecord {
  key: string
  callback: () => () => void
  cleanup: (() => void) | undefined
  stopped: boolean
}

function makeCtx(initiallyDeclared: readonly string[] = ['settings.section']) {
  const declared = new Set<string>(initiallyDeclared)
  const injections = new Set<InjectionRecord>()
  let current: object | undefined
  const registered: Array<{ options: Record<string, unknown> }> = []

  const startRecord = (record: InjectionRecord): void => {
    if (record.stopped || record.cleanup !== undefined || !declared.has(record.key)) return
    record.cleanup = record.callback()
  }

  const stopRecord = (record: InjectionRecord): void => {
    const cleanup = record.cleanup
    record.cleanup = undefined
    cleanup?.()
  }

  const declare = (key: string): void => {
    if (declared.has(key)) return
    declared.add(key)
    for (const record of [...injections]) if (record.key === key) startRecord(record)
  }

  const collapse = (key: string): void => {
    if (!declared.has(key)) return
    declared.delete(key)
    for (const record of [...injections]) if (record.key === key) stopRecord(record)
  }

  const push = (options: Record<string, unknown>) => {
    const entry = { options }
    registered.push(entry)
    return () => {
      const index = registered.indexOf(entry)
      if (index >= 0) registered.splice(index, 1)
    }
  }
  const service = {
    sectionId: 'web-ui-plugins',
    label: () => 'Web Extensions',
    open: () => true,
    registerPage: (page: Record<string, unknown>) => push({ name: 'web-ui.extension', ...page }),
  }
  const ctx = {
    get: () => current,
    slots: {
      inject: (key: string, callback: () => () => void) => {
        const record: InjectionRecord = { key, callback, cleanup: undefined, stopped: false }
        injections.add(record)
        startRecord(record)
        return () => {
          if (record.stopped) return
          record.stopped = true
          stopRecord(record)
          injections.delete(record)
        }
      },
      register: push,
    },
  }
  return {
    ctx,
    registered,
    service,
    declare,
    setService(value: object | undefined) {
      current = value
      if (value === undefined) collapse('web-ui.extension')
      else declare('web-ui.extension')
    },
  }
}

const registration = { locale: 'dsh-web-ui-market', label: () => 'Workshop', inject: () => ({}), component: () => null }

describe('Workshop extension seat', () => {
  it('user keeps one page while the parent service changes', () => {
    // Given a standalone Workshop registration over native slot declarations
    const { ctx, registered, service, setService } = makeCtx()
    const dispose = installWorkshopSection(ctx, registration)
    // When the page starts standalone, joins the parent and returns standalone
    const initialNames = registered.map(entry => entry.options.name)
    setService(service)
    const integrated = registered.map(entry => entry.options)
    setService(undefined)
    const restored = registered.map(entry => entry.options)

    // Then each phase holds exactly one entry on its expected seat
    expect(initialNames).toEqual(['settings.section'])
    expect(integrated).toHaveLength(1)
    expect(integrated[0]).toMatchObject({ name: 'web-ui.extension', key: 'dsh-workshop' })
    expect(integrated[0]).not.toHaveProperty('id')
    expect(restored).toHaveLength(1)
    expect(restored[0]).toMatchObject({ name: 'settings.section', id: 'dsh-workshop' })
    dispose()
    expect(registered).toEqual([])
  })

  it('user gets registered only after the target declaration is ready', () => {
    // Given a live parent service while neither target declaration exists yet
    const { ctx, registered, service, declare } = makeCtx([])
    ctx.get = () => service
    // When Workshop installs and later the web-ui.extension declaration arrives
    installWorkshopSection(ctx, registration)
    const beforeDeclaration = registered.length
    declare('web-ui.extension')
    // Then nothing mounted before the declaration and exactly one child mounts after it
    expect(beforeDeclaration).toBe(0)
    expect(registered).toHaveLength(1)
    expect(registered[0]?.options).toMatchObject({ name: 'web-ui.extension', key: 'dsh-workshop' })
  })
})
