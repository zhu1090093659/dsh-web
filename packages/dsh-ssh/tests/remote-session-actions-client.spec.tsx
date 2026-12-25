// @vitest-environment jsdom
import { act } from 'react'
import { afterEach, describe, expect, it } from 'vitest'
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type { RemoteDeviceSnapshot, RemoteSessionActionRequest, RemoteSessionActionResponse, RemoteSessionSummary } from '../src/protocol.ts'
import { SshApiError } from '../src/client/api.ts'
import type { RemoteProjectsStreamConnection } from '../src/client/api.ts'
import { RemoteProjectsController, type RemoteProjectsApi } from '../src/client/remote-projects/controller.ts'
import { installMirrorSessionActions } from '../src/client/remote-projects/mirror-session-actions.ts'
import { mountSidebarRemoteProjects } from '../src/client/remote-projects/sidebar-mount.tsx'
import { SessionMetaCache } from '../src/client/remote-projects/session-meta.ts'
import { registerRemoteSessionMenus, resolveContextMenus, type RemoteContextMenusFace, type RemoteMenuActionView } from '../src/client/remote-projects/session-row-actions.tsx'

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const NOW = 1797000100000

interface Contribution {
  id: string
  target: string
  order: number
  observe?(target: never): ReadonlyArray<{ subscribe(fn: () => void): () => void }>
  resolve(target: { alias: string; sessionId: string; displayTitle: string }, signal: AbortSignal): readonly RemoteMenuActionView[]
}

function makeMenuHarness() {
  const contributions = new Map<string, Contribution>()
  const opened: Array<{ target: { kind: string; value: { alias?: string; sessionId?: string; displayTitle?: string } }; point: { x: number; y: number }; opener?: string }> = []
  const notices: Array<{ text: string; success?: boolean; action?: { label: string; run: () => void | Promise<void>; failureLabel: string } }> = []
  let openerValue: string | null = null
  const openerListeners = new Set<() => void>()
  const menus = {
    opener: {
      getSnapshot: () => openerValue,
      subscribe: (fn: () => void) => { openerListeners.add(fn); return () => { openerListeners.delete(fn) } },
    },
    open: (target: { kind: string; value: { alias?: string; sessionId?: string; displayTitle?: string } }, point: { x: number; y: number }, options?: { opener: string }) => {
      opened.push({ target, point, ...(options?.opener !== undefined ? { opener: options.opener } : {}) })
      openerValue = options?.opener ?? 'external'
      for (const fn of [...openerListeners]) fn()
    },
    close: () => {
      openerValue = null
      for (const fn of [...openerListeners]) fn()
    },
    notify: (text: string, success?: boolean, action?: { label: string; run: () => void | Promise<void>; failureLabel: string }) => {
      notices.push({ text, ...(success !== undefined ? { success } : {}), ...(action !== undefined ? { action } : {}) })
    },
    register: (c: Contribution) => {
      contributions.set(c.id, c)
      return () => { contributions.delete(c.id) }
    },
  }
  return { menus: menus as unknown as RemoteContextMenusFace, contributions, opened, notices }
}

function makeSession(id: string, overrides: Partial<RemoteSessionSummary> = {}): RemoteSessionSummary {
  return {
    id,
    cwd: '/Users/zcl/code/app',
    title: 'Title ' + id,
    createdAt: NOW - 600_000,
    updatedAt: NOW - 60_000,
    pinned: false,
    archived: false,
    blank: false,
    running: false,
    turns: 1,
    steps: 2,
    ...overrides,
  }
}

function makeDevice(sessions: RemoteSessionSummary[], overrides: Partial<RemoteDeviceSnapshot> = {}): RemoteDeviceSnapshot {
  return {
    alias: 'mac',
    host: '127.0.0.1',
    user: 'zcl',
    port: 22,
    enabled: true,
    status: 'online',
    dshAvailable: true,
    hostTurnAvailable: true,
    stale: false,
    projects: [{ id: 'w1', alias: 'mac', path: '/Users/zcl/code/app', title: 'app', manual: false, sessions }],
    ungroupedSessions: [],
    ...overrides,
  }
}

interface ClientFixture {
  controller: RemoteProjectsController
  calls: RemoteSessionActionRequest[]
  openNative: string[]
  syncCalls: Array<{ alias?: string; aliases?: string[]; force?: boolean }>
}

function makeClientFixture(options: {
  sessions?: RemoteSessionSummary[]
  reading?: RemoteDeviceSnapshot['reading']
  onAction?: (req: RemoteSessionActionRequest, dev: RemoteDeviceSnapshot) => Partial<RemoteSessionActionResponse['result']> | Error
  mirrors?: Array<{ localId: string; alias: string; remoteId: string }>
} = {}): ClientFixture {
  let device = makeDevice(options.sessions ?? [makeSession('remote-1'), makeSession('remote-2')], {
    ...(options.reading !== undefined ? { reading: options.reading } : {}),
  })
  const calls: RemoteSessionActionRequest[] = []
  const syncCalls: Array<{ alias?: string; aliases?: string[]; force?: boolean }> = []
  const openNative: string[] = []
  const mirrorTargets = options.mirrors ?? [{ localId: 'local-m1', alias: 'mac', remoteId: 'remote-1' }]
  const api = {
    listRemoteProjects: async () => ({
      devices: [device],
      config: { version: 1 as const, devices: [] },
      mirrors: mirrorTargets.map(t => t.localId),
      mirrorTargets,
    }),
    syncRemoteProjects: async (opts?: { alias?: string; aliases?: string[]; force?: boolean; signal?: AbortSignal }) => {
      if (opts === undefined) syncCalls.push({})
      else {
        const { signal: _signal, ...recorded } = opts
        syncCalls.push(recorded)
      }
      return {
        devices: [device],
        mirrors: mirrorTargets.map(t => t.localId),
        mirrorTargets,
      }
    },
    patchRemoteDeviceConfig: async () => { throw new Error('not used') },
    addRemotePinnedProject: async () => { throw new Error('not used') },
    removeRemotePinnedProject: async () => { throw new Error('not used') },
    readRemoteSession: async () => { throw new Error('not used') },
    mirrorRemoteSession: async () => ({ sessionId: 'local-m1', mirrorSessionIds: ['local-m1'], mirrorTargets }),
    openRemoteProjectsStream: (): RemoteProjectsStreamConnection => ({
      isOpen: () => false,
      send: () => {},
      close: () => {},
    }) as unknown as RemoteProjectsStreamConnection,
    mutateRemoteSession: async (req: RemoteSessionActionRequest): Promise<RemoteSessionActionResponse> => {
      calls.push(req)
      let override: Partial<RemoteSessionActionResponse['result']> | Error = {}
      if (options.onAction !== undefined) override = options.onAction(req, device)
      if (override instanceof Error) throw override
      const nextSessions = device.projects[0]!.sessions.map((s) => {
        if (s.id !== req.sessionId) return s
        const copy = { ...s }
        if (req.action === 'pin') copy.pinned = true
        if (req.action === 'unpin') copy.pinned = false
        if (req.action === 'archive') { copy.archived = true; copy.pinned = false }
        if (req.action === 'unarchive') copy.archived = false
        if (req.action === 'rename' && req.title !== undefined) copy.title = req.title
        return copy
      })
      const nextReading = { ...device.reading }
      if (req.action === 'mark-unread') nextReading[req.sessionId] = { completedTurn: 2, readTurn: 1, manualUnread: true, failed: false }
      if (req.action === 'mark-read') nextReading[req.sessionId] = { completedTurn: 2, readTurn: 2, manualUnread: false, failed: false }
      device = { ...device, reading: nextReading, projects: [{ ...device.projects[0]!, sessions: nextSessions }] }
      const result = {
        action: req.action,
        sessionId: req.action === 'fork' ? 'remote-fork-1' : req.sessionId,
        ...(override.sessionId !== undefined ? { sessionId: override.sessionId } : {}),
        ...(override.title !== undefined ? { title: override.title } : {}),
        ...(override.localMirrorId !== undefined ? { localMirrorId: override.localMirrorId } : {}),
        ...(override.localSeq !== undefined ? { localSeq: override.localSeq } : {}),
        ...(req.action === 'pin' || req.action === 'unpin' ? { pinned: req.action === 'pin' } : {}),
        ...(override.pinned !== undefined ? { pinned: override.pinned } : {}),
      }
      return {
        device,
        result,
        mirrors: mirrorTargets.map(t => t.localId),
        mirrorTargets: req.action === 'fork' && override.localMirrorId !== undefined
          ? [...mirrorTargets, { localId: override.localMirrorId, alias: 'mac', remoteId: 'remote-fork-1' }]
          : mirrorTargets,
      } as RemoteSessionActionResponse
    },
  } as unknown as RemoteProjectsApi
  const controller = new RemoteProjectsController(api, {
    selectPanel: () => {},
    openSshPanel: () => {},
    openNativeSession: id => { openNative.push(id) },
  })
  return { controller, calls, openNative, syncCalls }
}

function makeInjectCtx(services: Record<string, Record<string, unknown>>): ClientContext {
  const inner = { get: (name: string): unknown => services[name] } as unknown as ClientContext
  return {
    get: (name: string): unknown => services[name],
    inject: (_deps: readonly string[], cb: (i: ClientContext) => (() => void) | void) => {
      const cleanup = cb(inner)
      return { dispose: () => { cleanup?.() } }
    },
  } as unknown as ClientContext
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 8; i += 1) await Promise.resolve()
}

const cleanups: Array<() => void> = []
afterEach(() => {
  for (const fn of cleanups.splice(0).reverse()) fn()
  document.body.innerHTML = ''
})

describe('remote fork menu title increment and convergence', () => {
  it('operator forking from the menu renames the remote child to the next free fork title and converges incrementally', async () => {
    // Given a loaded remote device whose source title already has a taken (1) sibling
    const fx = makeClientFixture({
      sessions: [
        makeSession('remote-1', { title: '备份脚本' }),
        makeSession('remote-2', { title: '备份脚本 (1)' }),
      ],
    })
    cleanups.push(() => { fx.controller.dispose() })
    await fx.controller.loadDevices()
    const menuHarness = makeMenuHarness()
    const disposeMenus = registerRemoteSessionMenus({}, menuHarness.menus, fx.controller)
    cleanups.push(disposeMenus)

    // When the operator runs the fork item from the remote row menu
    const contribution = menuHarness.contributions.get('ssh-remote.fork')!
    const items = contribution.resolve({ alias: 'mac', sessionId: 'remote-1', displayTitle: '备份脚本' }, new AbortController().signal)
    await items.find(item => item.id === 'fork')?.run?.()

    // Then the fork child is renamed on the remote host and convergence uses non-force sync
    expect(fx.calls).toEqual([
      { alias: 'mac', sessionId: 'remote-1', action: 'fork', allowMigration: false },
      { alias: 'mac', sessionId: 'remote-fork-1', action: 'rename', title: '备份脚本 (2)' },
    ])
    expect(fx.syncCalls).toContainEqual({ alias: 'mac', force: false })
    expect(fx.syncCalls.every(s => s.force !== true)).toBe(true)
  })

  it('operator forking applies full-width counter increments while mirrorChild forks defer rename to ClientSessions.fork', async () => {
    // Given a full-width numbered source and a mirror-backed fork mapping
    const fx = makeClientFixture({
      sessions: [makeSession('remote-1', { title: '发布流程（1）' })],
      onAction: req => req.action === 'fork' ? { sessionId: 'remote-full-fork' } : {},
    })
    cleanups.push(() => { fx.controller.dispose() })
    await fx.controller.loadDevices()

    // When forking once via the menu flow and once as a mirror child
    await fx.controller.forkRemoteSession('mac', 'remote-1', { allowMigration: false })
    await fx.controller.forkRemoteSession('mac', 'remote-1', { mirrorChild: true })

    // Then full-width numbering increments and mirrorChild fork leaves rename to ClientSessions.fork
    expect(fx.calls).toEqual([
      { alias: 'mac', sessionId: 'remote-1', action: 'fork', allowMigration: false },
      { alias: 'mac', sessionId: 'remote-full-fork', action: 'rename', title: '发布流程（2）' },
      { alias: 'mac', sessionId: 'remote-1', action: 'fork', mirrorChild: true },
    ])
  })

  it('operator still receives a created fork child and converges when follow-up title rename fails', async () => {
    // Given a fork whose child creation succeeds on remote while the follow-up title rename fails
    const fx = makeClientFixture({
      onAction: req => req.action === 'rename'
        ? new SshApiError('bridge temporarily unreachable', 'ssh/host-turn-unavailable')
        : {},
    })
    cleanups.push(() => { fx.controller.dispose() })
    await fx.controller.loadDevices()

    // When the operator forks from the menu flow
    const result = await fx.controller.forkRemoteSession('mac', 'remote-1', { allowMigration: false })

    // Then the created child is still returned without throwing and incremental convergence still runs
    expect(result.sessionId).toBe('remote-fork-1')
    expect(fx.calls).toEqual([
      { alias: 'mac', sessionId: 'remote-1', action: 'fork', allowMigration: false },
      { alias: 'mac', sessionId: 'remote-fork-1', action: 'rename', title: 'Title remote-1 (1)' },
    ])
    expect(fx.syncCalls).toContainEqual({ alias: 'mac', force: false })
  })
})

describe('mirror session service interception for native shortcuts and dialogs', () => {
  it('operator renaming, forking, pinning and marking read on an open remote mirror targets the remote session while local ids pass through', async () => {
    // Given a mirrored remote session mapped from local-m1 to mac/remote-1
    const fx = makeClientFixture({
      onAction: req => req.action === 'fork'
        ? { localMirrorId: 'local-fork-m' }
        : req.action === 'rename'
          ? { title: req.title ?? '', localMirrorId: 'local-m1', localSeq: 55 }
          : {},
    })
    await fx.controller.openRemoteSessionMirrored({ alias: 'mac', projectPath: '/Users/zcl/code/app', projectTitle: 'app', sessionId: 'remote-1' })
    const localCalls: string[] = []
    const acceptedReading: Array<Record<string, unknown>> = []
    const currentReading: Record<string, unknown> = {}
    const readingModel = {
      accept: (item: { sessionId: string } & Record<string, unknown>) => {
        acceptedReading.push(item)
        currentReading[item.sessionId] = item
      },
      getSnapshot: () => ({ items: currentReading }),
    }
    const services: Record<string, Record<string, unknown>> = {
      'remote.session': {
        rename: async (req: { sessionId: string; title: string }) => { localCalls.push('rename:' + req.sessionId); return { ok: true, value: { title: req.title, seq: 1 } } },
        fork: async (req: { sessionId: string }) => { localCalls.push('fork:' + req.sessionId); return { ok: true, value: { sessionId: 'local-direct-fork' } } },
      },
      workspaces: {
        archiveSession: async (id: string) => { localCalls.push('archive:' + id) },
        unarchiveSession: async (id: string) => { localCalls.push('unarchive:' + id) },
        pinSession: async (id: string) => { localCalls.push('pin:' + id) },
        unpinSession: async (id: string) => { localCalls.push('unpin:' + id) },
      },
      'remote.sessionStatus': {
        mark: async (id: string) => { localCalls.push('mark:' + id); return { ok: true, value: undefined } },
      },
      uiSession: { sessionStatus: { reading: readingModel } },
      'uiSession.sessionStatus': { reading: readingModel },
      sessions: { list: { getSnapshot: () => ({ byId: {} }), subscribe: () => () => {} } },
      layout: { panelInfo: { getSnapshot: () => ({ activePanelId: null }), subscribe: () => () => {} } },
    }
    const ctx = makeInjectCtx(services)
    const dispose = installMirrorSessionActions(ctx, fx.controller)
    cleanups.push(() => { dispose(); fx.controller.dispose() })

    // When native session/workspace/status services are called for both mirror and local ids
    const remoteRename = await (services['remote.session']!.rename as (r: unknown) => Promise<{ ok: boolean; value?: { title: string; seq: number } }>)({ sessionId: 'local-m1', title: 'Mirror rename' })
    const localRename = await (services['remote.session']!.rename as (r: unknown) => Promise<{ ok: boolean; value?: { title: string } }>)({ sessionId: 'plain-local', title: 'Local rename' })
    const remoteFork = await (services['remote.session']!.fork as (r: unknown) => Promise<{ ok: boolean; value?: { sessionId: string } }>)({ sessionId: 'local-m1' })
    await (services.workspaces!.pinSession as (id: string) => Promise<unknown>)('local-m1')
    await (services.workspaces!.pinSession as (id: string) => Promise<unknown>)('plain-local')
    const markResult = await (services['remote.sessionStatus']!.mark as (id: string, a: unknown) => Promise<{ ok: boolean }>)('local-m1', { type: 'unread' })

    // Then mirror calls hit remote ids and local ids still hit original methods
    expect(remoteRename.value).toEqual({ title: 'Mirror rename', seq: 55 })
    expect(localRename.value?.title).toBe('Local rename')
    expect(remoteFork.value?.sessionId).toBe('local-fork-m')
    expect(localCalls).toEqual(['rename:plain-local', 'pin:plain-local'])
    expect(fx.calls.map(c => [c.alias, c.sessionId, c.action])).toEqual([
      ['mac', 'remote-1', 'rename'],
      ['mac', 'remote-1', 'fork'],
      ['mac', 'remote-1', 'pin'],
      ['mac', 'remote-1', 'mark-unread'],
    ])
    expect(markResult.ok).toBe(true)
    expect(acceptedReading.some(r => r.sessionId === 'local-m1' && r.manualUnread === true)).toBe(true)
  })

  it('operator archiving a busy mirrored session through workspaces throws native WorkspaceArchiveError shape for the official confirm dialog', async () => {
    // Given a mirrored session whose remote archive refuses while active
    const fx = makeClientFixture({
      onAction: req => req.action === 'archive' && !req.stopActivity
        ? new SshApiError('session still running', 'workspace/session-active', { sessionId: 'remote-1', activity: [{ kind: 'turn', items: [] }] })
        : {},
    })
    await fx.controller.openRemoteSessionMirrored({ alias: 'mac', projectPath: '/Users/zcl/code/app', projectTitle: 'app', sessionId: 'remote-1' })
    let originalArchiveCount = 0
    const services: Record<string, Record<string, unknown>> = {
      workspaces: {
        archiveSession: async () => { originalArchiveCount += 1 },
      },
      sessions: { list: { getSnapshot: () => ({ byId: {} }), subscribe: () => () => {} } },
      layout: { panelInfo: { getSnapshot: () => ({ activePanelId: null }), subscribe: () => () => {} } },
    }
    const dispose = installMirrorSessionActions(makeInjectCtx(services), fx.controller)
    cleanups.push(() => { dispose(); fx.controller.dispose() })

    // When archiving without stopActivity and then confirming with stopActivity
    let caught: (Error & { rpcError?: { code?: string; details?: { activity?: unknown[] } } }) | undefined
    try { await (services.workspaces!.archiveSession as (id: string) => Promise<unknown>)('local-m1') } catch (e) { caught = e as typeof caught }
    await (services.workspaces!.archiveSession as (id: string, o: unknown) => Promise<unknown>)('local-m1', { stopActivity: true })

    // Then first rejection matches official activeSessionRefusal and confirm bypasses original local archive
    expect(caught?.name).toBe('WorkspaceArchiveError')
    expect(caught?.rpcError?.code).toBe('workspace/session-active')
    expect(Array.isArray(caught?.rpcError?.details?.activity)).toBe(true)
    expect(originalArchiveCount).toBe(0)
    expect(fx.calls.map(c => [c.sessionId, c.action, c.stopActivity ?? false])).toEqual([
      ['remote-1', 'archive', false],
      ['remote-1', 'archive', true],
    ])
  })
})

describe('cordis inject guard compatibility', () => {
  it('operator running on a strict Cordis context still resolves contextMenus and reading status without property-inject access', async () => {
    // Given a context proxy that rejects direct property access to undeclared services like Cordis
    const fx = makeClientFixture()
    await fx.controller.loadDevices()
    const h = makeMenuHarness()
    const accepted: unknown[] = []
    const strictCtx = new Proxy({} as Record<string, unknown>, {
      get(target, prop: string) {
        if (prop === 'get') return (name: string) => {
          if (name === 'contextMenus') return h.menus
          if (name === 'uiSession.sessionStatus') return { reading: { accept: (item: unknown) => { accepted.push(item) }, getSnapshot: () => ({ items: {} }) } }
          if (name === 'sessions') return { list: { getSnapshot: () => ({ byId: {} }), subscribe: () => () => {} } }
          if (name === 'layout') return { panelInfo: { getSnapshot: () => ({ activePanelId: null }), subscribe: () => () => {} } }
          return undefined
        }
        if (prop === 'inject') return undefined
        throw new Error('cannot get property "' + prop + '" without inject')
      },
    })

    // When resolving context menus and installing mirror session actions on that strict context
    const resolved = resolveContextMenus(strictCtx)
    const dispose = installMirrorSessionActions(strictCtx as unknown as ClientContext, fx.controller)
    fx.controller.pinRemoteSession('mac', 'remote-1', true)
    await new Promise<void>((resolve) => queueMicrotask(() => resolve()))
    await new Promise<void>((resolve) => queueMicrotask(() => resolve()))

    // Then context menu service is resolved and neither installation nor commits throw
    expect(resolved).toBeInstanceOf(Object)
    expect(typeof resolved?.open).toBe('function')
    dispose()
    fx.controller.dispose()
    expect(Array.isArray(accepted)).toBe(true)
  })
})

describe('remote session row native menu parity', () => {
  it('operator resolving remote session menu entries sees native labels icons commandIds separators and actions', async () => {
    // Given a remote session on mac and registered remote menu contributions
    const fx = makeClientFixture()
    await fx.controller.loadDevices()
    const h = makeMenuHarness()
    let clipboardText = ''
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: async (text: string) => { clipboardText = text } },
    })
    const dispose = registerRemoteSessionMenus({}, h.menus, fx.controller)
    cleanups.push(() => { dispose(); fx.controller.dispose() })

    // When contributions resolve for the remote target in MenuRegistry order
    const target = { alias: 'mac', sessionId: 'remote-1', displayTitle: 'Title remote-1' }
    const providers = [...h.contributions.values()].sort((a, b) => a.order - b.order || a.id.localeCompare(b.id))
    const actions = providers.flatMap(p => p.resolve(target, new AbortController().signal))
    await actions[4]!.run?.()
    await actions[0]!.run?.()

    // Then menu items, icons, shortcut bindings and separators match local registerSessionMenus
    expect(actions.map(a => a.label)).toEqual(['置顶会话', '重命名', '标为未读', '分叉会话', '复制 Session ID', '归档会话'])
    expect(actions.map(a => a.icon?.key)).toEqual(['workspace.pin', 'workspace.rename', 'workspace.markUnread', 'workspace.fork', 'workspace.copy', 'workspace.archive'])
    expect(actions.map(a => a.commandId)).toEqual([undefined, 'session.rename', 'session.toggleRead', 'session.fork', undefined, 'session.archive'])
    expect(actions.map(a => a.separatorBefore === true)).toEqual([false, false, false, false, true, true])
    expect(actions.map(a => a.afterContent === true)).toEqual([false, false, false, false, false, true])
    expect(clipboardText).toBe('remote-1')
    expect(h.notices.some(n => n.success === true)).toBe(true)
    expect(fx.calls.at(-1)?.action).toBe('pin')
  })

  it('operator interacting with sidebar remote rows opens native menus, quick buttons, highlight and dialogs without local session calls', async () => {
    // Given a mounted sidebar with two remote sessions and mirror local-m1 mapped to remote-1
    const h = makeMenuHarness()
    const fx = makeClientFixture({
      reading: { 'remote-2': { completedTurn: 2, readTurn: 1, manualUnread: false, failed: false } },
      onAction: (req) => req.action === 'archive' && !req.stopActivity
        ? new SshApiError('active', 'workspace/session-active', { sessionId: req.sessionId, activity: [{ kind: 'turn', items: [] }] })
        : req.action === 'rename'
          ? { title: req.title ?? '' }
          : {},
    })
    await fx.controller.loadDevices()
    const scrollport = document.createElement('div')
    scrollport.setAttribute('data-sidebar-scrollport', '')
    document.body.appendChild(scrollport)
    const ctx = { get: (name: string): unknown => (name === 'contextMenus' ? h.menus : undefined) }
    const metaCache = new SessionMetaCache({ sessionMeta: async () => ({ device: 'mac', branches: {} }) } as never)
    let disposeMount = (): void => {}
    await act(async () => {
      disposeMount = mountSidebarRemoteProjects(fx.controller, {} as never, metaCache, ctx)
      await flushMicrotasks()
    })
    cleanups.push(() => { disposeMount(); metaCache.dispose(); fx.controller.dispose() })

    const row = (id: string): HTMLElement => document.querySelector(`[data-ssh-remote-session="mac:${id}"]`)!
    // Then unread session renders a done StateDot while idle session has an empty leading slot
    expect(row('remote-2').querySelector('[data-state="done"]')?.getAttribute('data-state')).toBe('done')
    expect(row('remote-1').firstElementChild?.childElementCount).toBe(0)
    expect(row('remote-1').querySelector('[data-ssh-session-pin-btn]')).toBeInstanceOf(HTMLButtonElement)
    expect(row('remote-1').querySelector('[data-ssh-session-menu]')).toBeInstanceOf(HTMLButtonElement)

    // When operator right-clicks row 1
    await act(async () => {
      row('remote-1').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 30, clientY: 40 }))
    })
    // Then context menu opens with the remote target and pointer position
    expect(h.opened.at(-1)?.target).toEqual({ kind: 'sshRemoteSession', value: { alias: 'mac', sessionId: 'remote-1', displayTitle: 'Title remote-1' } })
    expect(h.opened.at(-1)?.point).toEqual({ x: 30, y: 40 })

    // When the mirrored remote session is selected then deselected in main view
    await act(async () => { fx.controller.setMainViewLocalSession('local-m1') })
    const selectedWhileOpen = row('remote-1').getAttribute('aria-selected')
    await act(async () => { fx.controller.setMainViewLocalSession(null) })
    // Then its remote sidebar row highlights only while its mirror owns main view
    expect(selectedWhileOpen).toBe('true')
    expect(row('remote-1').getAttribute('aria-selected')).toBe('false')

    // When quick pin is clicked
    await act(async () => {
      row('remote-1').querySelector<HTMLButtonElement>('[data-ssh-session-pin-btn]')!.click()
      await flushMicrotasks()
    })
    // Then remote pin runs and main view is not opened
    expect(fx.calls.at(-1)).toMatchObject({ alias: 'mac', sessionId: 'remote-1', action: 'pin' })
    expect(fx.openNative).toEqual([])

    // When operator double-clicks the title and confirms rename via Enter
    await act(async () => {
      row('remote-1').querySelector<HTMLElement>('[class*="sessionTitle"]')!.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))
      await flushMicrotasks()
    })
    const input = document.querySelector<HTMLInputElement>('[data-ssh-session-rename-input]')!
    expect(input.value).toBe('Title remote-1')
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'Renamed from row')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
      await flushMicrotasks()
    })
    // Then rename action carries the new title for the remote session and closes the dialog
    expect(fx.calls.at(-1)).toMatchObject({ alias: 'mac', sessionId: 'remote-1', action: 'rename', title: 'Renamed from row' })
    expect(document.querySelector('[data-ssh-session-rename-input]')).toBeNull()

    // When quick archive hits an active session and operator confirms in the dialog
    await act(async () => {
      row('remote-1').querySelector<HTMLButtonElement>('[data-ssh-session-archive-btn]')!.click()
      await flushMicrotasks()
    })
    const confirmModal = document.querySelector<HTMLElement>('[role="dialog"]')!
    expect(confirmModal.textContent).toContain('停止并归档此会话？')
    const confirmBtn = [...confirmModal.querySelectorAll('button')].find(b => b.textContent?.trim() === '停止并归档')!
    await act(async () => {
      confirmBtn.click()
      await flushMicrotasks()
    })
    // Then archive with stopActivity runs on remote, hides archived row under default filter, and shows undo toast
    expect(fx.calls.at(-1)).toMatchObject({ sessionId: 'remote-1', action: 'archive', stopActivity: true })
    expect(h.notices.some(n => n.action?.label === '撤销')).toBe(true)
    expect(document.querySelector('[data-ssh-remote-session="mac:remote-1"]')).toBeNull()
    expect(fx.openNative).toEqual([])
  })
})
