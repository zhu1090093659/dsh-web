// @vitest-environment jsdom
// The settings republish frame carries the pre-write value, so the client must reread authoritative state.
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { apply } from '../src/client/index.ts'
import { NewTaskModal } from '../src/client/board/NewTaskModal.tsx'
import { t } from '../src/client/locales.ts'
import type { BoardController, ControllerSnapshot } from '../src/core/controller.ts'
import { openFormSection } from './form-sections.ts'

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const roots: Root[] = []

class StubEventSource {
  onmessage: ((message: MessageEvent<string>) => void) | null = null
  onerror: (() => void) | null = null
  close(): void {}
}

const globalWithFaces = globalThis as { EventSource?: unknown; fetch?: unknown; __dshTaskboardApplied?: boolean }

beforeEach(() => {
  delete globalWithFaces.__dshTaskboardApplied
  globalWithFaces.EventSource = StubEventSource
  window.localStorage.clear()
})

afterEach(() => {
  for (const root of roots.splice(0)) act(() => { root.unmount() })
  document.body.replaceChildren()
  delete globalWithFaces.EventSource
  delete globalWithFaces.fetch
  delete globalWithFaces.__dshTaskboardApplied
  window.localStorage.clear()
})

const PRESET_ROSTER = [{ id: 'standard', name: '', description: '', isDefault: true }]

const MODEL_CATALOG = {
  groups: [{ id: 'alpha', models: [{ id: 'fast', name: 'Fast', reasoning: { efforts: [{ id: 'high' }] } }] }],
}

const DEFAULT_KEYS = {
  mode: 'cardDefaultMode',
  permission: 'cardDefaultPermission',
  model: 'cardDefaultModel',
  reasoningEffort: 'cardDefaultReasoningEffort',
} as const

function hostDefaultsOf(settings: Record<string, unknown>): Record<string, string> | undefined {
  const published: Record<string, string> = {}
  for (const [name, key] of Object.entries(DEFAULT_KEYS)) {
    const value = settings[key]
    if (typeof value === 'string' && value !== '') published[name] = value
  }
  return Object.keys(published).length === 0 ? undefined : published
}

function hostedSnapshot(cardDefaults?: Record<string, string>): Record<string, unknown> {
  return {
    schemaVersion: 6,
    revision: 7,
    tasks: [],
    scheduler: { ledgerId: 'ledger-live', timeZone: 'UTC' },
    power: { platform: 'linux', phase: 'unsupported', enabled: false, runningSessions: 0, armedSchedules: 0, sessionStateKnown: true },
    sessionDefaultPermission: 'read-only',
    maxSubtaskDepth: 1,
    ...(cardDefaults === undefined ? {} : { cardDefaults }),
  }
}

function hostServer(snapshot: () => Record<string, unknown>) {
  const reads: string[] = []
  const fetchImpl = async (url: string): Promise<unknown> => {
    reads.push(url)
    return { ok: true, status: 200, text: async () => JSON.stringify(snapshot()) }
  }
  return {
    fetchImpl,
    stateReads: () => reads.filter(url => url.endsWith('/state')).length,
  }
}

function liveSettingsForm(initial: Record<string, unknown>) {
  let user = { ...initial }
  let revision = 1
  const listeners = new Set<() => void>()
  const announce = (): void => { for (const listener of [...listeners]) listener() }
  const form = {
    entryId: 'task-board',
    getSnapshot: () => ({
      status: 'ready' as const,
      value: { ...user },
      base: undefined,
      user: { ...user },
      revision,
      writable: true as const,
    }),
    subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } },
    mutate: async (ops: Array<{ op: string; path: string[]; value?: unknown }>) => {
      for (const op of ops) {
        if (op.op === 'set') user[op.path[0]!] = op.value
        else delete user[op.path[0]!]
      }
      return true
    },
    set: async () => true,
    unset: async () => true,
  }
  return {
    form,
    settle: (value: Record<string, unknown>) => { user = { ...value }; revision += 1; announce() },
    announce,
  }
}

function unavailableSettingsForm() {
  return {
    entryId: 'task-board',
    getSnapshot: () => ({ status: 'unavailable' as const, value: undefined, base: undefined, user: undefined, revision: undefined, writable: false as const }),
    subscribe: () => () => {},
    mutate: async () => false,
    set: async () => false,
    unset: async () => false,
  }
}

function applyContext(form: Record<string, unknown>, binder = true) {
  const disposers: Array<() => void> = []
  const registrations: Array<{ name: string; options: Record<string, unknown> }> = []
  const parked: Array<() => void> = []
  let presetNamespace: { list: () => Promise<unknown> } | undefined
  const services: Record<string, unknown> = {
    sessions: { list: { getSnapshot: () => ({ byId: {} }), subscribe: () => () => {} } },
    workspaces: { list: { getSnapshot: () => ({ items: [] }), subscribe: () => () => {} }, create: async () => ({ workspaceId: 'w1' }) },
    ...(binder ? { webUiSettings: { bind: () => form } } : {}),
    remote: new Proxy({}, {
      get: (_target, prop) => { throw new Error(`cannot get property "${String(prop)}" without inject`) },
    }),
    connection: {
      isLoopback: true,
      rpc: {},
      api: { models: { catalog: async () => ({ result: { value: MODEL_CATALOG } }) } },
      start: () => ({ stop: () => {} }),
      generation: { getSnapshot: () => undefined },
    },
    layout: { selectPanel: () => {}, panelInfo: { getSnapshot: () => ({ activePanelId: null }), subscribe: () => () => {} } },
    configForms: { get: () => form, describe: () => { throw new Error('no describe mirror') } },
  }
  const slots = {
    register: (options: Record<string, unknown>) => {
      registrations.push({ name: String(options.name), options })
      const release = (): void => {}
      disposers.push(release)
      return release
    },
    inject: (_key: string, callback: () => () => void) => {
      const release = callback()
      disposers.push(release)
      return release
    },
  }
  const ctx = {
    effect(callback: () => void | (() => void)) {
      const disposer = callback()
      if (typeof disposer === 'function') disposers.push(disposer)
    },
    get: (name: string) => services[name],
    on: () => () => {},
    inject(names: readonly string[], callback: (scope: unknown) => unknown) {
      const run = (): void => {
        const scope = {
          get: (name: string) => (names.includes(name) ? presetNamespace : undefined),
          on: () => () => {},
          effect: (cb: () => void | (() => void)) => { const disposer = cb(); if (typeof disposer === 'function') disposers.push(disposer) },
        }
        const cleanup = callback(scope)
        if (typeof cleanup === 'function') disposers.push(cleanup as () => void)
      }
      parked.push(run)
      return { dispose: async () => {} }
    },
    locale: { register: () => () => {}, bind: () => (key: string) => key, subscribe: () => () => {} },
    configForms: services.configForms,
    slots,
  }
  return {
    ctx: ctx as never,
    disposers,
    registrations,
    mountPresetNamespace: () => {
      presetNamespace = { list: async () => ({ ok: true, value: { presets: PRESET_ROSTER } }) }
      for (const run of parked.splice(0)) run()
    },
  }
}

function boardController(registrations: Array<{ name: string; options: Record<string, unknown> }>): BoardController | undefined {
  const page = registrations.find(entry => entry.name === 'main')
  const inject = page?.options.inject as (() => { controller: BoardController }) | undefined
  return inject?.().controller
}

async function settle(): Promise<void> {
  for (let round = 0; round < 10; round += 1) await Promise.resolve()
}

function executionSelect(container: HTMLElement, label: string): HTMLSelectElement {
  const field = [...container.querySelectorAll('label')].find(node => node.textContent === label || node.querySelector('span')?.textContent === label)
  const byId = field !== undefined && field.htmlFor !== '' ? field.ownerDocument.getElementById(field.htmlFor) : null
  const select = byId ?? field?.querySelector('select')
  if (select === undefined || select === null || !(select instanceof HTMLSelectElement)) throw new Error(`no select labelled ${label}`)
  return select
}

function renderDialog(controller: BoardController): HTMLElement {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  roots.push(root)
  act(() => { root.render(<NewTaskModal controller={controller} onClose={() => {}} />) })
  openFormSection(container, t('new.section.execution'))
  return container
}

async function mountedBoard(settings: Record<string, unknown> = { enabled: true }) {
  const form = liveSettingsForm(settings)
  let hosted = { ...settings }
  const server = hostServer(() => hostedSnapshot(hostDefaultsOf(hosted)))
  globalWithFaces.fetch = server.fetchImpl
  const context = applyContext(form.form)
  apply(context.ctx)
  await settle()
  context.mountPresetNamespace()
  await settle()
  const controller = boardController(context.registrations)
  if (controller === undefined) throw new Error('the board panel never registered')
  return {
    ...context,
    form,
    server,
    controller,
    saveSettings: async (next: Record<string, unknown>): Promise<void> => {
      hosted = { ...next }
      form.settle({ enabled: true, ...next })
      await settle()
    },
  }
}

function mirroredDefaults(controller: BoardController): Record<string, unknown> | undefined {
  return (controller.getSnapshot() as ControllerSnapshot).host?.cardDefaults
}

describe('new-card defaults refreshed live from the settings form', () => {
  it('operator saving a default permission sees one state read and the new mirror', async () => {
    // Given a mounted board whose Host configures no new-card default
    const board = await mountedBoard()
    const readsBefore = board.server.stateReads()
    expect(mirroredDefaults(board.controller)).toBeUndefined()

    // When the user saves a default permission, which the form announces more
    await board.saveSettings({ cardDefaultPermission: 'workspace-write' })
    board.form.announce()
    await settle()

    // Then the board re-read the authoritative snapshot exactly once and its
    expect(board.server.stateReads()).toBe(readsBefore + 1)
    expect(mirroredDefaults(board.controller)).toEqual({ permission: 'workspace-write' })
  })

  it('user creating a card right after saving a default gets it prefilled without a reload', async () => {
    // Given a board whose Host already defaults the preset, model and level
    const board = await mountedBoard({
      enabled: true,
      cardDefaultMode: 'standard',
      cardDefaultModel: 'alpha/fast',
      cardDefaultReasoningEffort: 'high',
    })

    // When the user saves the default permission and then opens the create
    // When the user saves the default permission and then opens the create
    await board.saveSettings({
      cardDefaultMode: 'standard',
      cardDefaultModel: 'alpha/fast',
      cardDefaultReasoningEffort: 'high',
      cardDefaultPermission: 'workspace-write',
    })
    const container = renderDialog(board.controller)

    expect(executionSelect(container, t('new.permission')).value).toBe('workspace-write')
    expect(executionSelect(container, t('new.agentPreset')).value).toBe('standard')
    expect(executionSelect(container, t('new.model')).value).toBe('alpha/fast')
    expect(executionSelect(container, t('exec.reasoning')).value).toBe('high')
  })

  it('user clearing a default sees the mirror drop it and the dialog return to the session default', async () => {
    // Given a board whose Host defaulted the permission
    const board = await mountedBoard({ enabled: true, cardDefaultPermission: 'workspace-write' })
    expect(mirroredDefaults(board.controller)).toEqual({ permission: 'workspace-write' })

    // When the user clears that default, so the Host republishes a snapshot that
    await board.saveSettings({})

    // Then the mirror is unconfigured rather than holding the cleared value, and
    expect(mirroredDefaults(board.controller)).toBeUndefined()
    const container = renderDialog(board.controller)
    expect(executionSelect(container, t('new.permission')).value).toBe('')
  })

  it('operator performing a board action sees no extra state read', async () => {
    // Given a mounted board with nothing left to read
    const board = await mountedBoard({ enabled: true, cardDefaultPermission: 'workspace-write' })
    const readsBefore = board.server.stateReads()

    // When the user edits a card, which goes through a Host action of its own
    await board.controller.updateTask('task-1', { title: 'Renamed' })
    await settle()

    // Then that action's own reply was used and the board pulled no extra
    expect(board.server.stateReads()).toBe(readsBefore)
  })

  it('operator changing a setting that is not a new-card default sees no state read', async () => {
    // Given a mounted board with nothing left to read
    const board = await mountedBoard({ enabled: true, cardDefaultPermission: 'workspace-write' })
    const readsBefore = board.server.stateReads()

    // When the user toggles the board's announcement switch and saves
    await board.saveSettings({ cardDefaultPermission: 'workspace-write', announceToAgent: false })

    // Then the defaults did not change, so the ledger is not read again for it
    expect(board.server.stateReads()).toBe(readsBefore)
    expect(mirroredDefaults(board.controller)).toEqual({ permission: 'workspace-write' })
  })

  it('operator on a deployment that serves no settings surface keeps the board mounted', async () => {
    // Given a page with no family settings group and a config service that
    const server = hostServer(() => hostedSnapshot({ permission: 'workspace-write' }))
    globalWithFaces.fetch = server.fetchImpl
    const context = applyContext(unavailableSettingsForm(), false)

    // When the plugin applies
    apply(context.ctx)
    await settle()

    // Then the board's own page seat mounted and its mirror is the Host's: a
    expect(context.registrations.map(entry => entry.name)).toContain('main')
    const controller = boardController(context.registrations)
    if (controller === undefined) throw new Error('the board panel never registered')
    expect(mirroredDefaults(controller)).toEqual({ permission: 'workspace-write' })
  })
})
