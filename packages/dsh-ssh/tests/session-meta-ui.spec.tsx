// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type {
  RemoteDeviceSnapshot,
  RemoteProjectsConfig,
  RemoteProjectsServerFrame,
  RemoteSessionItem,
  RemoteSessionPage,
  RemoteSessionSummary,
} from '../src/protocol.ts'
import type { RemoteProjectsStreamConnection } from '../src/client/api.ts'
import { mountSidebarRemoteProjects, SIDEBAR_REMOTE_PROJECTS_HOST_ATTR } from '../src/client/remote-projects/sidebar-mount.tsx'
import { RemoteProjectsController, type RemoteProjectsApi } from '../src/client/remote-projects/controller.ts'
import { RemoteSessionView } from '../src/client/remote-projects/RemoteSessionView.tsx'
import { SessionMetaCache } from '../src/client/remote-projects/session-meta.ts'
import { SIDEBAR_FLAT_ORDER_ATTR } from '../src/client/remote-projects/sidebar-flat-order.ts'
import { RemoteSidebarViewStore, SIDEBAR_VIEW_STORAGE_KEY } from '../src/client/remote-projects/workspace-view-state.ts'
import { mountLocalSessionMeta } from '../src/client/remote-projects/sidebar-session-meta.ts'
import type { SessionRowMetaMode, SessionRowMetaPreference } from '../src/client/remote-projects/session-row-meta.ts'

const testStorageMap = new Map<string, string>()
Object.defineProperty(globalThis, 'localStorage', {
  value: {
    getItem: (key: string): string | null => testStorageMap.get(key) ?? null,
    setItem: (key: string, value: string): void => { testStorageMap.set(key, String(value)) },
    removeItem: (key: string): void => { testStorageMap.delete(key) },
    clear: (): void => { testStorageMap.clear() },
  },
  configurable: true,
  writable: true,
});
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const roots: Root[] = []
const controllers: RemoteProjectsController[] = []
const disposers: Array<() => void> = []

function makeSessionRowMetaPreference(initial: unknown) {
  let value = initial
  const listeners = new Set<() => void>()
  const preference: SessionRowMetaPreference = {
    get: () => value as SessionRowMetaMode,
    subscribe: (listener) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }
  return {
    preference,
    set(next: unknown): void {
      value = next
      for (const listener of [...listeners]) listener()
    },
    listenerCount: () => listeners.size,
  }
}

afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose()
  for (const ctrl of controllers.splice(0)) ctrl.dispose()
  for (const root of roots.splice(0)) act(() => { root.unmount() })
  document.body.replaceChildren()
  globalThis.localStorage?.clear()
  vi.useRealTimers()
})

class FakeStream implements RemoteProjectsStreamConnection {
  onOpen: (() => void) | undefined
  onFrame: ((frame: RemoteProjectsServerFrame) => void) | undefined
  onClose: ((reason?: string) => void) | undefined
  open = true
  closed = false
  send(): boolean { return this.open && !this.closed }
  isOpen(): boolean { return this.open && !this.closed }
  close(): void { this.open = false; this.closed = true }
}

function makeApi(
  sessions: RemoteSessionSummary[] = [],
  projects?: RemoteDeviceSnapshot['projects'],
): { api: RemoteProjectsApi; stream: FakeStream } {
  const config: RemoteProjectsConfig = { version: 1, devices: [{ alias: 'macbook', enabled: true, pinnedProjects: [] }] }
  const devices: RemoteDeviceSnapshot[] = [{
    alias: 'macbook',
    host: '192.168.31.20',
    user: 'zcl',
    port: 22,
    enabled: true,
    status: 'online',
    dshAvailable: true,
    stale: false,
    projects: projects ?? [{
      id: 'ws-mac-1',
      alias: 'macbook',
      path: '/Users/zcl/code/app',
      title: 'mac-app',
      manual: false,
      sessions,
    }],
    ungroupedSessions: [],
  }]
  const stream = new FakeStream()
  const api: RemoteProjectsApi = {
    listRemoteProjects: async () => ({ devices, config }),
    syncRemoteProjects: async () => ({ devices }),
    patchRemoteDeviceConfig: async () => ({ device: config.devices[0]!, devices, config }),
    addRemotePinnedProject: async () => ({ device: config.devices[0]!, devices, config }),
    removeRemotePinnedProject: async () => ({ device: config.devices[0]!, devices, config }),
    readRemoteSession: async () => makePage([]),
    openRemoteProjectsStream: () => stream,
  }
  return { api, stream }
}

function makePage(items: RemoteSessionItem[]): RemoteSessionPage {
  return {
    alias: 'macbook',
    sessionId: 'sess-mac-1',
    cwd: '/Users/zcl/code/app',
    title: 'Optimize build speed',
    unchanged: false,
    items,
    earliestSeq: 1,
    latestSeq: items.length,
    hasMoreBefore: false,
    totalItems: items.length,
    running: false,
    transport: { mode: 'remote-projected', compressed: false, wireBytes: 100, durationMs: 1 },
  }
}

describe('SessionMetaCache', () => {
  it('operator viewing session rows gets batched branch lookups and fresh entries reused', async () => {
    // Given two local session paths sharing one device bucket
    vi.useFakeTimers()
    const sessionMeta = vi.fn(async (paths: string[], alias?: string) => ({
      device: alias ?? 'local1',
      branches: Object.fromEntries(paths.map(p => [p, p.endsWith('/a') ? 'dev' : null])),
    }))
    const cache = new SessionMetaCache({ sessionMeta })
    // When both paths are requested within one flush window and a fresh path is requested again
    cache.request(undefined, ['/repo/a', '/repo/b'])
    cache.request(undefined, ['/repo/a'])
    await vi.advanceTimersByTimeAsync(50)
    // Then one batched call resolves each branch and the fresh path needs no second call
    expect(sessionMeta).toHaveBeenCalledTimes(1)
    expect(sessionMeta).toHaveBeenCalledWith(['/repo/a', '/repo/b'], undefined)
    expect(cache.get(undefined, '/repo/a')).toMatchObject({ branch: 'dev', device: 'local1' })
    expect(cache.get(undefined, '/repo/b')).toMatchObject({ branch: null, device: 'local1' })
    cache.request(undefined, ['/repo/a'])
    await vi.advanceTimersByTimeAsync(50)
    expect(sessionMeta).toHaveBeenCalledTimes(1)
    cache.request('macbook', ['/Users/zcl/code/app'])
    await vi.advanceTimersByTimeAsync(50)
    expect(sessionMeta).toHaveBeenCalledWith(['/Users/zcl/code/app'], 'macbook')
    expect(cache.get('macbook', '/Users/zcl/code/app')).toMatchObject({ branch: null, device: 'macbook' })
  })

  it('operator whose metadata lookup failed sees the branch after the retry window', async () => {
    // Given a session-meta endpoint that fails once and then resolves
    vi.useFakeTimers()
    const sessionMeta = vi.fn()
      .mockRejectedValueOnce(new Error('route missing'))
      .mockResolvedValueOnce({ device: 'local1', branches: { '/repo/a': 'dev' } })
    const cache = new SessionMetaCache({ sessionMeta })
    // When the first request fails and the backoff elapses
    cache.request(undefined, ['/repo/a'])
    await vi.advanceTimersByTimeAsync(50)
    expect(sessionMeta).toHaveBeenCalledTimes(1)
    expect(cache.get(undefined, '/repo/a')).toBeUndefined()
    await vi.advanceTimersByTimeAsync(10_200)
    // Then the retry fills the cached branch and device
    expect(sessionMeta).toHaveBeenCalledTimes(2)
    expect(cache.get(undefined, '/repo/a')).toMatchObject({ branch: 'dev', device: 'local1' })
  })
})

describe('local sidebar session metadata', () => {
  it('operator scanning the local flat list sees single-line inline metadata with the hostname hidden by default and revealed live', async () => {
    // Given the flat list view, an official sidebar session row, and a local sessions list
    vi.useFakeTimers()
    localStorage.setItem(SIDEBAR_VIEW_STORAGE_KEY, JSON.stringify({ groupBy: 'flat', orderBy: 'updated', archivedFilter: 'default' }))
    const scrollport = document.createElement('div')
    scrollport.setAttribute('data-sidebar-scrollport', '')
    const row = document.createElement('div')
    row.className = 'YDXeBa_sessionRow'
    row.setAttribute('role', 'treeitem')
    row.setAttribute('aria-selected', 'false')
    row.setAttribute('data-row-key', 'session:s1')
    const title = document.createElement('span')
    title.className = 'Ak1RXq_text YDXeBa_title'
    title.textContent = 'Native session'
    row.appendChild(title)
    scrollport.appendChild(row)
    document.body.appendChild(scrollport)

    let snapshot = { ids: ['s1'], byId: { s1: { cwd: '/repo', projectionValues: {} } } }
    const listeners = new Set<() => void>()
    const sessions = {
      list: {
        getSnapshot: () => snapshot,
        subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } },
      },
    }
    let showDevice = false
    const preferenceListeners = new Set<() => void>()
    const showLocalDeviceName = {
      get: () => showDevice,
      subscribe: (listener: () => void) => {
        preferenceListeners.add(listener)
        return () => { preferenceListeners.delete(listener) }
      },
    }
    const sessionMeta = vi.fn(async () => ({ device: 'local1', branches: { '/repo': 'dev' } }))
    const cache = new SessionMetaCache({ sessionMeta })
    disposers.push(() => { cache.dispose() })
    const unmount = mountLocalSessionMeta({ sessions }, cache, { showLocalDeviceName })
    disposers.push(unmount)

    // When the metadata request resolves while the setting is off
    await vi.advanceTimersByTimeAsync(60)
    expect(row.getAttribute('data-dsh-ssh-session-meta-row')).toBe('1')
    const line = row.querySelector('[data-dsh-ssh-session-meta-line]')
    expect(line?.getAttribute('aria-hidden')).toBe('true')
    expect(line?.parentElement).toBe(row)
    expect(line?.previousElementSibling).toBe(title)
    expect(title.getAttribute('data-dsh-ssh-session-title')).toBe('1')
    expect(row.getAttribute('style')).toBeNull()
    expect(line?.querySelector('[data-ssh-session-branch]')?.textContent).toBe('dev')
    expect(line?.querySelector('[data-ssh-session-branch]')?.getAttribute('title')).toBe('dev')
    expect(line?.querySelector('[data-ssh-session-device]')).toBeNull()

    // When the forge worktree branch changes and the operator enables the local device name live
    snapshot = { ids: ['s1'], byId: { s1: { cwd: '/repo', projectionValues: { forgeWorktree: { branch: 'feature/x' } } } } }
    for (const listener of listeners) listener()
    await vi.advanceTimersByTimeAsync(60)
    expect(line?.querySelector('[data-ssh-session-branch]')?.textContent).toBe('feature/x')

    // When the worktree split renames the projection key to sessionWorktree
    snapshot = { ids: ['s1'], byId: { s1: { cwd: '/repo', projectionValues: { sessionWorktree: { branch: 'feature/split' } } } } }
    for (const listener of listeners) listener()
    await vi.advanceTimersByTimeAsync(60)
    // Then the badge follows sessionWorktree without losing the branch
    expect(line?.querySelector('[data-ssh-session-branch]')?.textContent).toBe('feature/split')

    snapshot = { ids: ['s1'], byId: { s1: { cwd: '/repo', projectionValues: { forgeWorktree: { branch: 'feature/x' } } } } }
    for (const listener of listeners) listener()
    await vi.advanceTimersByTimeAsync(60)
    showDevice = true
    for (const listener of preferenceListeners) listener()
    await vi.advanceTimersByTimeAsync(60)
    expect(line?.querySelector('[data-ssh-session-branch]')?.textContent).toBe('feature/x')
    expect(line?.querySelector('[data-ssh-session-device]')?.textContent).toBe('local1')

    // When the operator turns the device name off again, only the branch remains
    showDevice = false
    for (const listener of preferenceListeners) listener()
    await vi.advanceTimersByTimeAsync(60)
    expect(line?.querySelector('[data-ssh-session-branch]')?.textContent).toBe('feature/x')
    expect(line?.querySelector('[data-ssh-session-device]')).toBeNull()

    // Then unmounting restores the untouched row and releases the preference listener
    unmount()
    expect(preferenceListeners.size).toBe(0)
    expect(row.hasAttribute('data-dsh-ssh-session-meta-row')).toBe(false)
    expect(row.querySelector('[data-dsh-ssh-session-meta-line]')).toBeNull()
    expect(title.hasAttribute('data-dsh-ssh-session-title')).toBe(false)
  })

  it('operator filtering local flat-list metadata through every mode sees rows update live, clear when empty, and keep native row styles', async () => {
    // Given the flat list view and a local session row with both metadata kinds and privacy opt-in enabled
    vi.useFakeTimers()
    localStorage.setItem(SIDEBAR_VIEW_STORAGE_KEY, JSON.stringify({ groupBy: 'flat', orderBy: 'updated', archivedFilter: 'default' }))
    const scrollport = document.createElement('div')
    scrollport.setAttribute('data-sidebar-scrollport', '')
    const row = document.createElement('div')
    row.className = 'YDXeBa_sessionRow'
    row.setAttribute('role', 'treeitem')
    row.setAttribute('aria-selected', 'false')
    row.setAttribute('data-row-key', 'session:s1')
    const title = document.createElement('span')
    title.className = 'Ak1RXq_text YDXeBa_title'
    title.textContent = 'Native session'
    row.appendChild(title)
    scrollport.appendChild(row)
    document.body.appendChild(scrollport)
    const snapshot = { ids: ['s1'], byId: { s1: { cwd: '/repo', projectionValues: {} } } }
    const sessions = { list: { getSnapshot: () => snapshot, subscribe: () => () => {} } }
    let showDevice = true
    const deviceListeners = new Set<() => void>()
    const showLocalDeviceName = {
      get: () => showDevice,
      subscribe: (listener: () => void) => {
        deviceListeners.add(listener)
        return () => { deviceListeners.delete(listener) }
      },
    }
    const rowMeta = makeSessionRowMetaPreference('both')
    const sessionMeta = vi.fn(async () => ({ device: 'local1', branches: { '/repo': 'dev' } }))
    const cache = new SessionMetaCache({ sessionMeta })
    disposers.push(() => { cache.dispose() })
    const unmount = mountLocalSessionMeta({ sessions }, cache, {
      showLocalDeviceName,
      sessionRowMeta: rowMeta.preference,
    })
    disposers.push(unmount)
    const currentLine = () => row.querySelector('[data-dsh-ssh-session-meta-line]')

    // When the cache resolves in both mode
    await vi.advanceTimersByTimeAsync(60)
    const line = currentLine()
    expect(row.getAttribute('data-dsh-ssh-session-meta-row')).toBe('1')
    expect(line?.querySelector('[data-ssh-session-branch]')?.textContent).toBe('dev')
    expect(line?.querySelector('[data-ssh-session-device]')?.textContent).toBe('local1')
    expect(row.getAttribute('style')).toBeNull()
    expect(rowMeta.listenerCount()).toBe(1)

    // When the operator selects branch-only mode
    rowMeta.set('branch')
    await vi.advanceTimersByTimeAsync(60)
    expect(currentLine()).toBe(line)
    expect(line?.querySelector('[data-ssh-session-branch]')?.textContent).toBe('dev')
    expect(line?.querySelector('[data-ssh-session-device]')).toBeNull()
    expect(row.getAttribute('data-dsh-ssh-session-meta-row')).toBe('1')

    // When the operator selects device-only mode
    rowMeta.set('device')
    await vi.advanceTimersByTimeAsync(60)
    expect(currentLine()).toBe(line)
    expect(line?.querySelector('[data-ssh-session-branch]')).toBeNull()
    expect(line?.querySelector('[data-ssh-session-device]')?.textContent).toBe('local1')

    // When metadata is disabled entirely
    rowMeta.set('none')
    await vi.advanceTimersByTimeAsync(60)
    expect(currentLine()).toBeNull()
    expect(row.hasAttribute('data-dsh-ssh-session-meta-row')).toBe(false)
    expect(title.hasAttribute('data-dsh-ssh-session-title')).toBe(false)
    expect(title.parentElement).toBe(row)
    expect(row.getAttribute('style')).toBeNull()

    // When device-only mode is paired with the local privacy gate turned off
    showDevice = false
    for (const listener of deviceListeners) listener()
    rowMeta.set('device')
    await vi.advanceTimersByTimeAsync(60)
    expect(currentLine()).toBeNull()
    expect(row.hasAttribute('data-dsh-ssh-session-meta-row')).toBe(false)

    // When the operator opts in to the local device name again
    showDevice = true
    for (const listener of deviceListeners) listener()
    await vi.advanceTimersByTimeAsync(60)
    expect(currentLine()?.querySelector('[data-ssh-session-branch]')).toBeNull()
    expect(currentLine()?.querySelector('[data-ssh-session-device]')?.textContent).toBe('local1')
    expect(row.getAttribute('style')).toBeNull()

    // When an unknown runtime preference arrives
    rowMeta.set('unexpected')
    await vi.advanceTimersByTimeAsync(60)
    expect(currentLine()?.querySelector('[data-ssh-session-branch]')?.textContent).toBe('dev')
    expect(currentLine()?.querySelector('[data-ssh-session-device]')?.textContent).toBe('local1')

    // Then unmounting releases both listeners and restores the row
    unmount()
    expect(rowMeta.listenerCount()).toBe(0)
    expect(deviceListeners.size).toBe(0)
    expect(row.hasAttribute('data-dsh-ssh-session-meta-row')).toBe(false)
    expect(currentLine()).toBeNull()
  })

  it('operator grouping local sessions by workspace sees the device on the workspace header while session rows keep only the branch', async () => {
    // Given the workspace-grouped view with one official workspace header and one session row beneath it
    vi.useFakeTimers()
    const scrollport = document.createElement('div')
    scrollport.setAttribute('data-sidebar-scrollport', '')
    const header = document.createElement('div')
    header.className = 'YDXeBa_projectRow'
    header.setAttribute('role', 'treeitem')
    header.setAttribute('data-row-key', 'workspace:ws-1')
    const projectText = document.createElement('span')
    projectText.className = 'YDXeBa_projectText'
    projectText.textContent = 'repo'
    const rowActions = document.createElement('span')
    rowActions.className = 'YDXeBa_rowActions'
    header.append(projectText, rowActions)
    const row = document.createElement('div')
    row.className = 'YDXeBa_sessionRow'
    row.setAttribute('role', 'treeitem')
    row.setAttribute('aria-selected', 'false')
    row.setAttribute('data-row-key', 'session:s1')
    const title = document.createElement('span')
    title.className = 'YDXeBa_title'
    title.textContent = 'Native session'
    row.appendChild(title)
    scrollport.append(header, row)
    document.body.appendChild(scrollport)
    const snapshot = { ids: ['s1'], byId: { s1: { cwd: '/repo', projectionValues: {} } } }
    const sessions = { list: { getSnapshot: () => snapshot, subscribe: () => () => {} } }
    let showDevice = false
    const deviceListeners = new Set<() => void>()
    const showLocalDeviceName = {
      get: () => showDevice,
      subscribe: (listener: () => void) => {
        deviceListeners.add(listener)
        return () => { deviceListeners.delete(listener) }
      },
    }
    let mixed = false
    const scopeListeners = new Set<() => void>()
    const workspaceDeviceScope = {
      get: () => mixed,
      subscribe: (listener: () => void) => {
        scopeListeners.add(listener)
        return () => { scopeListeners.delete(listener) }
      },
    }
    const rowMeta = makeSessionRowMetaPreference('both')
    const sessionMeta = vi.fn(async () => ({ device: 'local1', branches: { '/repo': 'dev' } }))
    const cache = new SessionMetaCache({ sessionMeta })
    disposers.push(() => { cache.dispose() })
    const unmount = mountLocalSessionMeta({ sessions }, cache, {
      showLocalDeviceName,
      sessionRowMeta: rowMeta.preference,
      workspaceDeviceScope,
    })
    disposers.push(unmount)
    const badge = () => header.querySelector<HTMLElement>('[data-dsh-ssh-workspace-device]')

    // When only local workspaces are listed
    await vi.advanceTimersByTimeAsync(60)
    // Then the row carries the branch inline and neither row nor header names a device
    expect(row.querySelector('[data-ssh-session-branch]')?.textContent).toBe('dev')
    expect(row.querySelector('[data-ssh-session-device]')).toBeNull()
    expect(badge()).toBeNull()

    // When remote workspaces join the list
    mixed = true
    for (const listener of scopeListeners) listener()
    await vi.advanceTimersByTimeAsync(60)
    // Then the header shows the local label between its title and actions, and the row stays single-line without a device
    expect(badge()?.textContent).toBe('本机')
    expect(badge()?.title).toBe('本机 · local1')
    expect(badge()?.previousElementSibling).toBe(projectText)
    expect(badge()?.nextElementSibling).toBe(rowActions)
    expect(row.querySelector('[data-ssh-session-device]')).toBeNull()

    // When the operator opts in to the local device name
    showDevice = true
    for (const listener of deviceListeners) listener()
    await vi.advanceTimersByTimeAsync(60)
    // Then the header names the hostname while the row still omits the device
    expect(badge()?.textContent).toBe('local1')
    expect(row.querySelector('[data-ssh-session-device]')).toBeNull()

    // When the metadata mode excludes devices
    rowMeta.set('branch')
    await vi.advanceTimersByTimeAsync(60)
    // Then the header badge is removed and the branch remains on the row
    expect(badge()).toBeNull()
    expect(row.querySelector('[data-ssh-session-branch]')?.textContent).toBe('dev')

    // Then unmounting removes every injected node and releases the scope listener
    rowMeta.set('both')
    await vi.advanceTimersByTimeAsync(60)
    expect(badge()?.textContent).toBe('local1')
    unmount()
    expect(badge()).toBeNull()
    expect(scopeListeners.size).toBe(0)
    expect(row.querySelector('[data-dsh-ssh-session-meta-line]')).toBeNull()
  })

  it('operator scanning the local and remote session lists sees metadata styles that never reserve a second line', () => {
    // Given the sidebar stylesheet shared by local and remote rows
    const dirname = (import.meta as ImportMeta & { dirname?: string }).dirname
    if (!dirname) throw new Error('import.meta.dirname is unavailable; run the suite through vitest')
    const source = readFileSync(join(dirname, '..', 'src', 'client', 'remote-projects', 'remote-projects.module.css'), 'utf8')
    const metadataStart = source.indexOf('/* Sidebar session metadata')
    const followingSection = source.indexOf('/* Native-parity remote chrome', metadataStart)
    expect(metadataStart).toBeGreaterThan(-1)
    expect(followingSection).toBeGreaterThan(metadataStart)
    const metadataStyles = source.slice(metadataStart, followingSection)
    const remoteRowStyles = source.match(/\.sessionRow\s*\{([^}]*)\}/)?.[1] ?? ''

    // When the shell renders native, Claude Style, and compact local rows or SSH remote rows
    const localTitleStyles = metadataStyles.match(/\[data-dsh-ssh-session-meta-row\]\[data-row-key\^="session:"\]\s*>\s*\[data-dsh-ssh-session-title\]\s*\{([^}]*)\}/)?.[1] ?? ''
    const remoteTitleStyles = source.match(/\.sessionTitle\s*\{([^}]*)\}/)?.[1] ?? ''
    const localMetaStyles = metadataStyles.match(/\.sessionMetaLocal\s*\{([^}]*)\}/)?.[1] ?? ''

    // Then metadata shrinks inline beside the title without absolute placement or a taller fixed row
    expect(metadataStyles).toMatch(/flex:\s*0 1 auto/)
    expect(metadataStyles).not.toMatch(/position:\s*absolute|height:\s*50px|data-dsh-claude-style/)
    expect(localTitleStyles).toMatch(/min-width:\s*min\(50%,\s*112px\)/)
    expect(remoteTitleStyles).toMatch(/min-width:\s*min\(50%,\s*112px\)/)
    expect(localMetaStyles).not.toMatch(/pointer-events:\s*none/)
    expect(remoteRowStyles).toMatch(/align-items:\s*center/)
    expect(remoteRowStyles).toMatch(/height:\s*28px/)
    expect(remoteRowStyles).not.toMatch(/height:\s*50px/)
  })
})

describe('remote session view native parity', () => {
  it('operator reading a remote session sees compact process groups, expandable tool details, and one turn footer', async () => {
    // Given a remote session snapshot with two assistant items in one turn
    vi.useFakeTimers()
    const { api, stream } = makeApi()
    const ctrl = new RemoteProjectsController(api, { selectPanel: () => undefined, openSshPanel: () => undefined })
    controllers.push(ctrl)
    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)
    roots.push(root)
    await act(async () => { root.render(<RemoteSessionView controller={ctrl} />) })
    await act(async () => { await ctrl.loadDevices({ syncStale: false }) })
    await act(async () => {
      ctrl.openRemoteSession({ alias: 'macbook', projectPath: '/Users/zcl/code/app', projectTitle: 'app', sessionId: 'sess-mac-1', sessionTitle: 'Optimize build speed' })
    })
    const items: RemoteSessionItem[] = [
      { seq: 1, time: 1797000001000, kind: 'user', text: 'go' },
      {
        seq: 2, time: 1797000002000, kind: 'assistant', turn: 1, text: 'step text',
        reasoning: 'Inspect the interface first.',
        toolCalls: [{ callId: 'c1', name: 'run_code', arguments: '{"description":"Probe interface"}', output: 'ok' }],
        usage: { inputTokens: 100, outputTokens: 50 }, model: 'deepseek-flash',
      },
      {
        seq: 3, time: 1797000003000, kind: 'assistant', turn: 1, text: 'final answer',
        usage: { inputTokens: 200, outputTokens: 100 }, model: 'deepseek-flash',
      },
    ]
    await act(async () => {
      stream.onOpen?.()
      stream.onFrame?.({ type: 'snapshot', page: makePage(items) })
    })

    // When the operator expands the process group and then the tool leaf
    const groups = host.querySelectorAll('[data-ssh-process-group]')
    expect(groups).toHaveLength(1)
    const toggle = groups[0]!.querySelector<HTMLButtonElement>('[data-ssh-process-toggle]')!
    expect(toggle.textContent).toContain('运行了代码')
    expect(toggle.textContent).toContain('Probe interface')
    expect(groups[0]!.querySelectorAll('[data-ssh-process-leaf]')).toHaveLength(0)

    await act(async () => { toggle.click() })
    const leaves = groups[0]!.querySelectorAll('[data-ssh-process-leaf]')
    expect(leaves).toHaveLength(2)
    expect(leaves[0]!.textContent).toContain('思考')
    expect(leaves[1]!.textContent).toContain('运行代码')
    const toolButton = leaves[1]!.querySelector<HTMLButtonElement>('button')!
    await act(async () => { toolButton.click() })
    expect(leaves[1]!.querySelectorAll('pre')).toHaveLength(2)
    expect(leaves[1]!.textContent).toContain('参数')
    expect(leaves[1]!.textContent).toContain('输出')

    // Then the turn shows one footer with aggregated usage and a copy action
    const footers = host.querySelectorAll('[data-ssh-session-footer]')
    expect(footers).toHaveLength(1)
    expect(footers[0]!.textContent).toContain('450')
    expect(host.querySelector('[data-ssh-session-footer] button[aria-label]')?.getAttribute('aria-label')).toMatch(/复制|Copy/)
  })
})


function buildOfficialSidebarDom(): { scrollport: HTMLDivElement; tree: HTMLDivElement; localGroup: HTMLDivElement } {
  const scrollport = document.createElement('div')
  scrollport.setAttribute('data-sidebar-scrollport', '')
  const region = document.createElement('div')
  region.className = 'mock_regionArea'
  const listArea = document.createElement('div')
  listArea.setAttribute('data-sidebar-list-area', '')
  const treeBody = document.createElement('div')
  treeBody.className = 'bhn1Oq_treeBody bhn1Oq_wide'
  const tree = document.createElement('div')
  tree.className = 'bhn1Oq_list'
  tree.setAttribute('role', 'tree')
  const localGroup = document.createElement('div')
  localGroup.className = 'bhn1Oq_groupSection'
  const localRow = document.createElement('div')
  localRow.setAttribute('data-row-key', 'workspace:local-1')
  localRow.textContent = 'local-workspace'
  localGroup.appendChild(localRow)
  tree.appendChild(localGroup)
  treeBody.appendChild(tree)
  listArea.appendChild(treeBody)
  region.appendChild(listArea)
  scrollport.appendChild(region)
  document.body.appendChild(scrollport)
  return { scrollport, tree, localGroup }
}

function buildOfficialFlatSidebarDom(localSessions: Array<{ id: string; updatedAt: number }>): {
  scrollport: HTMLDivElement
  tree: HTMLDivElement
  rows: Map<string, HTMLElement>
} {
  const scrollport = document.createElement('div')
  scrollport.setAttribute('data-sidebar-scrollport', '')
  const region = document.createElement('div')
  region.className = 'mock_regionArea'
  const listArea = document.createElement('div')
  listArea.setAttribute('data-sidebar-list-area', '')
  const treeBody = document.createElement('div')
  treeBody.className = 'bhn1Oq_treeBody bhn1Oq_wide'
  const tree = document.createElement('div')
  tree.className = 'bhn1Oq_list bhn1Oq_flatList'
  tree.setAttribute('role', 'tree')
  const rows = new Map<string, HTMLElement>()
  for (const session of localSessions) {
    const wrapper = document.createElement('span')
    wrapper.className = 'kxABTG_root'
    const row = document.createElement('div')
    row.className = 'bhn1Oq_sessionRow'
    row.setAttribute('data-row-key', `session:${session.id}`)
    row.setAttribute('aria-selected', 'false')
    row.textContent = session.id
    wrapper.appendChild(row)
    rows.set(session.id, wrapper)
    tree.appendChild(wrapper)
  }
  treeBody.appendChild(tree)
  listArea.appendChild(treeBody)
  region.appendChild(listArea)
  scrollport.appendChild(region)
  document.body.appendChild(scrollport)
  return { scrollport, tree, rows }
}

function makeLocalFlatOrderSources(
  localSessions: Array<{ id: string; updatedAt: number; blank?: boolean }>,
  pinnedIds: string[] = [],
  archivedIds: string[] = [],
) {
  const sessionListeners = new Set<() => void>()
  let byId: Record<string, { updatedAt: number; blank: boolean }> = Object.fromEntries(
    localSessions.map(session => [session.id, { updatedAt: session.updatedAt, blank: session.blank === true }]),
  )
  const workspaceListeners = new Set<() => void>()
  const pinnedSessionIds = [...pinnedIds]
  const archivedSessionIds = [...archivedIds]
  const sessions = {
    list: {
      getSnapshot: () => ({ ids: Object.keys(byId), byId }),
      subscribe: (listener: () => void) => {
        sessionListeners.add(listener)
        return () => { sessionListeners.delete(listener) }
      },
    },
  }
  const workspaces = {
    list: {
      getSnapshot: () => ({ archivedSessionIds, pinnedSessionIds }),
      subscribe: (listener: () => void) => {
        workspaceListeners.add(listener)
        return () => { workspaceListeners.delete(listener) }
      },
    },
  }
  return {
    ctx: { get: (name: string) => name === 'sessions' ? sessions : name === 'workspaces' ? workspaces : undefined },
    updateSession(id: string, updatedAt: number): void {
      byId = { ...byId, [id]: { ...byId[id]!, updatedAt } }
      for (const listener of [...sessionListeners]) listener()
    },
  }
}

function makeSession(id: string, updatedAt: number, archived = false, pinned = false): RemoteSessionSummary {
  return {
    id,
    workspaceId: 'ws-mac-1',
    cwd: `/Users/zcl/code/app/${id}`,
    title: `Session ${id}`,
    createdAt: updatedAt,
    updatedAt,
    pinned,
    archived,
    blank: false,
    running: false,
    turns: 1,
    steps: 1,
  }
}

function withSessionMeta(api: RemoteProjectsApi) {
  return {
    ...api,
    sessionMeta: async (paths: string[], alias?: string) => ({
      device: alias ?? 'local1',
      branches: Object.fromEntries(paths.map(path => [path, path.includes('code/app') ? 'main' : 'dev'])),
    }),
  }
}

async function mountRemoteSidebar(
  metaApi: RemoteProjectsApi & { sessionMeta: NonNullable<RemoteProjectsApi['sessionMeta']> },
  ctx?: unknown,
  sessionRowMeta?: SessionRowMetaPreference,
): Promise<{ ctrl: RemoteProjectsController; unmount: () => void }> {
  const ctrl = new RemoteProjectsController(metaApi, { selectPanel: () => undefined, openSshPanel: () => undefined })
  controllers.push(ctrl)
  const cache = new SessionMetaCache(metaApi)
  disposers.push(() => { cache.dispose() })
  let unmount!: () => void
  await act(async () => {
    unmount = mountSidebarRemoteProjects(ctrl, metaApi as never, cache, ctx, sessionRowMeta)
    await ctrl.ensureLoaded()
  })
  disposers.push(unmount)
  return { ctrl, unmount }
}

describe('RemoteSidebarViewStore', () => {
  it("operator's persisted workspace view preferences feed the remote sidebar state", () => {
    // Given a persisted flat, manual, archived-only view
    localStorage.setItem(SIDEBAR_VIEW_STORAGE_KEY, JSON.stringify({ groupBy: 'flat', orderBy: 'manual', archivedFilter: 'only', groupExpansion: {} }))
    // When the store reads it and refreshes after a persisted change
    const store = new RemoteSidebarViewStore()
    const initial = store.getSnapshot()
    let notified = false
    const unsubscribe = store.subscribe(() => { notified = true })
    localStorage.setItem(SIDEBAR_VIEW_STORAGE_KEY, JSON.stringify({ groupBy: 'wrong', orderBy: 'updated', archivedFilter: 'show' }))
    const changed = store.refresh()
    // Then the snapshot tracks persistence, invalid grouping falls back to workspace, and subscribers are notified
    expect(initial).toEqual({ groupBy: 'flat', orderBy: 'manual', archivedFilter: 'only' })
    expect(changed).toBe(true)
    expect(store.getSnapshot()).toEqual({ groupBy: 'workspace', orderBy: 'updated', archivedFilter: 'show' })
    expect(notified).toBe(true)
    unsubscribe()
  })
})

describe('remote sidebar view modes', () => {
  it('operator choosing the single-list view sees remote sessions as recency-ordered flat rows', async () => {
    // Given the persisted flat + recent workspace view and two remote sessions with different update times
    vi.useFakeTimers()
    localStorage.setItem(SIDEBAR_VIEW_STORAGE_KEY, JSON.stringify({ groupBy: 'flat', orderBy: 'updated', archivedFilter: 'default' }))
    const newSession = makeSession('sess-new', Date.now() - 60_000)
    const oldSession = makeSession('sess-old', Date.now() - 3_600_000)
    const { api } = makeApi([], [{
      id: 'ws-mac-1', alias: 'macbook', path: '/Users/zcl/code/app', title: 'mac-app', manual: false,
      sessions: [oldSession, newSession],
    }])
    const metaApi = withSessionMeta(api)
    const { tree } = buildOfficialSidebarDom()
    await mountRemoteSidebar(metaApi)
    // When the remote rows render under the flat view
    await vi.advanceTimersByTimeAsync(80)
    // Then workspace headers disappear and flat rows follow recency order
    expect(tree.querySelector('[data-ssh-remote-workspace-header]')).toBeNull()
    const ids = [...tree.querySelectorAll('[data-ssh-remote-session]')].map(el => el.getAttribute('data-ssh-remote-session'))
    expect(ids).toEqual(['macbook:sess-new', 'macbook:sess-old'])
    expect(tree.querySelector('[data-ssh-remote-project]')).toBeNull()
  })

  it('operator sees native ongoing spinner on running remote rows and blank slot on idle or archived rows', async () => {
    // Given persisted workspace view showing archived rows with running, idle and running-archived sessions
    vi.useFakeTimers()
    const now = Date.now()
    const running = { ...makeSession('sess-run', now - 10_000), running: true }
    const idle = makeSession('sess-idle', now - 20_000)
    const archivedRun = { ...makeSession('sess-arch-run', now - 30_000, true), running: true }
    localStorage.setItem(SIDEBAR_VIEW_STORAGE_KEY, JSON.stringify({ groupBy: 'workspace', orderBy: 'updated', archivedFilter: 'show' }))
    const { api } = makeApi([], [
      { id: 'ws-mac-1', alias: 'macbook', path: '/Users/zcl/code/app', title: 'mac-app', manual: false, sessions: [running, idle, archivedRun] },
    ])
    const { tree } = buildOfficialSidebarDom()
    await mountRemoteSidebar(withSessionMeta(api))
    // When the remote rows render in the unified sidebar list
    await vi.advanceTimersByTimeAsync(80)
    // Then the running row renders the native StateDot ongoing loader with a screen-reader label
    const slotOf = (id: string) => tree.querySelector(`[data-ssh-remote-session="macbook:${id}"]`)?.firstElementChild
    const runSlot = slotOf('sess-run')
    expect(runSlot?.querySelectorAll('[data-state="ongoing"]')).toHaveLength(1)
    expect(runSlot?.getAttribute('aria-hidden')).toBeNull()
    expect(runSlot?.textContent).toContain('进行中')
    // And idle and archived rows keep the leading status slot blank like native rows
    expect(slotOf('sess-idle')?.childElementCount).toBe(0)
    expect(slotOf('sess-arch-run')?.childElementCount).toBe(0)
  })

  it('operator switching sort and archive filter sees remote rows follow the workspace view state', async () => {
    // Given persisted manual workspace grouping that shows only archived sessions
    vi.useFakeTimers()
    const now = Date.now()
    const older = makeSession('sess-old', now - 3_600_000)
    const archived = makeSession('sess-archived', now - 1_800_000, true)
    const newest = makeSession('sess-new', now - 60_000)
    const other = makeSession('other-live', now - 120_000)
    other.workspaceId = 'ws-mac-2'
    other.cwd = '/Users/zcl/code/other'
    localStorage.setItem(SIDEBAR_VIEW_STORAGE_KEY, JSON.stringify({ groupBy: 'workspace', orderBy: 'manual', archivedFilter: 'only' }))
    const { api } = makeApi([], [
      { id: 'ws-mac-1', alias: 'macbook', path: '/Users/zcl/code/app', title: 'mac-app', manual: false, sessions: [older, archived, newest] },
      { id: 'ws-mac-2', alias: 'macbook', path: '/Users/zcl/code/other', title: 'other-app', manual: false, sessions: [other] },
    ])
    const metaApi = withSessionMeta(api)
    const { tree } = buildOfficialSidebarDom()
    await mountRemoteSidebar(metaApi)
    await vi.advanceTimersByTimeAsync(80)
    // Then only the archived session and its workspace are shown
    const onlyIds = [...tree.querySelectorAll('[data-ssh-remote-session]')].map(el => el.getAttribute('data-ssh-remote-session'))
    expect(onlyIds).toEqual(['macbook:sess-archived'])
    expect(tree.querySelector('[data-ssh-remote-project="macbook:/Users/zcl/code/other"]')).toBeNull()
    // When the operator switches to recency order with archived sessions visible
    localStorage.setItem(SIDEBAR_VIEW_STORAGE_KEY, JSON.stringify({ groupBy: 'workspace', orderBy: 'updated', archivedFilter: 'show' }))
    await act(async () => {
      document.body.appendChild(document.createElement('div'))
      await vi.advanceTimersByTimeAsync(10)
    })
    // Then the workspace follows recency order with archived rows kept and the second workspace appears
    const app = tree.querySelector('[data-ssh-remote-project="macbook:/Users/zcl/code/app"]')
    const ids = [...(app?.querySelectorAll('[data-ssh-remote-session]') ?? [])].map(el => el.getAttribute('data-ssh-remote-session'))
    expect(ids).toEqual(['macbook:sess-new', 'macbook:sess-archived', 'macbook:sess-old'])
    expect(tree.querySelector('[data-ssh-remote-session="macbook:other-live"]')?.textContent).toContain('Session other-live')
  })

  it('operator sorting all devices by recent update sees local and remote flat rows interleaved globally', async () => {
    // Given flat + recent view where local rows are older than remote rows and one remote row is pinned
    vi.useFakeTimers()
    const now = Date.now()
    const localRecent = { id: 'local-recent', updatedAt: now - 3 * 86_400_000 }
    const localOlder = { id: 'local-older', updatedAt: now - 4 * 86_400_000 }
    const remotePinned = makeSession('remote-pinned', now - 10 * 86_400_000, false, true)
    const remoteNew = makeSession('remote-new', now - 60_000)
    const remoteMid = makeSession('remote-mid', now - 25 * 60_000)
    localStorage.setItem(SIDEBAR_VIEW_STORAGE_KEY, JSON.stringify({ groupBy: 'flat', orderBy: 'updated', archivedFilter: 'default' }))
    const { api } = makeApi([], [{
      id: 'ws-mac-1', alias: 'macbook', path: '/Users/zcl/code/app', title: 'mac-app', manual: false,
      sessions: [remoteMid, remoteNew, remotePinned],
    }])
    const metaApi = withSessionMeta(api)
    const { tree, rows: localRows } = buildOfficialFlatSidebarDom([localRecent, localOlder])
    const localSources = makeLocalFlatOrderSources([localRecent, localOlder])
    await mountRemoteSidebar(metaApi, localSources.ctx)
    await vi.advanceTimersByTimeAsync(80)

    // When the combined rows render under the flat recent view
    const remoteRow = (key: string) => tree.querySelector<HTMLElement>(`[data-ssh-remote-session="${key}"]`)!
    const orderOf = (element: HTMLElement) => Number(element.style.order)
    expect(tree.getAttribute(SIDEBAR_FLAT_ORDER_ATTR)).toBe('updated')
    expect(tree.style.display).toBe('flex')
    expect(orderOf(remoteRow('macbook:remote-pinned'))).toBe(1)
    expect(orderOf(remoteRow('macbook:remote-new'))).toBe(2)
    expect(orderOf(remoteRow('macbook:remote-mid'))).toBe(3)
    expect(orderOf(localRows.get('local-recent')!)).toBe(4)
    expect(orderOf(localRows.get('local-older')!)).toBe(5)

    // When a local session becomes the newest updated session
    await act(async () => {
      localSources.updateSession('local-older', now)
      await Promise.resolve()
      await Promise.resolve()
    })
    // Then its order moves above the previously newer remote rows while the pinned row stays first
    expect(orderOf(remoteRow('macbook:remote-pinned'))).toBe(1)
    expect(orderOf(localRows.get('local-older')!)).toBe(2)
    expect(orderOf(remoteRow('macbook:remote-new'))).toBe(3)

    // When the operator switches the flat list back to manual ordering
    localStorage.setItem(SIDEBAR_VIEW_STORAGE_KEY, JSON.stringify({ groupBy: 'flat', orderBy: 'manual', archivedFilter: 'default' }))
    await act(async () => {
      document.body.appendChild(document.createElement('div'))
      await vi.advanceTimersByTimeAsync(10)
      await Promise.resolve()
    })
    // Then the unified flex ordering and inline offsets are removed
    expect(tree.getAttribute(SIDEBAR_FLAT_ORDER_ATTR)).toBeNull()
    expect(tree.style.display).toBe('')
    expect(remoteRow('macbook:remote-new').style.order).toBe('')
    expect(localRows.get('local-recent')!.style.order).toBe('')
    expect(localRows.get('local-recent')!.style.marginTop).toBe('')
  })

  it('operator filtering remote metadata through every mode sees the branch on the row and the device on the workspace header', async () => {
    // Given a grouped remote workspace with one session in the unified sidebar
    vi.useFakeTimers()
    const session = makeSession('sess-meta', Date.now() - 60_000)
    const { api } = makeApi([session])
    const rowMeta = makeSessionRowMetaPreference('both')
    const { tree } = buildOfficialSidebarDom()
    await mountRemoteSidebar(withSessionMeta(api), undefined, rowMeta.preference)
    await vi.advanceTimersByTimeAsync(80)
    const selector = '[data-ssh-remote-session="macbook:sess-meta"]'
    const row = tree.querySelector<HTMLElement>(selector)!
    const header = tree.querySelector<HTMLElement>('[data-ssh-remote-workspace-header]')!
    const originalClass = row.className
    const originalChildCount = row.childElementCount
    const listenersAtMount = rowMeta.listenerCount()
    expect(row.getAttribute('style')).toBeNull()
    expect(listenersAtMount).toBeGreaterThan(0)
    const metaLine = row.querySelector('[data-dsh-ssh-session-meta-line]')
    expect(metaLine?.previousElementSibling?.textContent).toContain('Session sess-meta')
    expect(row.querySelector('[data-ssh-session-branch]')?.textContent).toBe('main')
    expect(row.querySelector('[data-ssh-session-device]')).toBeNull()
    expect(header.querySelector('[data-ssh-workspace-device]')?.textContent).toBe('macbook')
    expect(header.querySelector('[data-ssh-workspace-device]')?.getAttribute('title')).toContain('zcl@192.168.31.20')

    // When the operator selects branch-only mode
    await act(async () => { rowMeta.set('branch') })
    // Then the row keeps its branch and the header drops the device
    expect(tree.querySelector(selector)).toBe(row)
    expect(row.querySelector('[data-ssh-session-branch]')?.textContent).toBe('main')
    expect(header.querySelector('[data-ssh-workspace-device]')).toBeNull()

    // When the operator selects device-only mode
    await act(async () => { rowMeta.set('device') })
    // Then the row has no metadata line and the header names the device
    expect(tree.querySelector(selector)).toBe(row)
    expect(row.querySelector('[data-dsh-ssh-session-meta-line]')).toBeNull()
    expect(row.childElementCount).toBe(originalChildCount - 1)
    expect(header.querySelector('[data-ssh-workspace-device]')?.textContent).toBe('macbook')

    // When metadata is disabled entirely
    await act(async () => { rowMeta.set('none') })
    // Then neither the row nor the header shows metadata while the title stays in place
    expect(tree.querySelector(selector)).toBe(row)
    expect(row.querySelector('[data-dsh-ssh-session-meta-line]')).toBeNull()
    expect(header.querySelector('[data-ssh-workspace-device]')).toBeNull()
    expect(row.textContent).toContain('Session sess-meta')

    // When an unknown runtime preference arrives
    await act(async () => { rowMeta.set('unexpected') })
    // Then both placements are restored on the same elements without layout or listener changes
    expect(tree.querySelector(selector)).toBe(row)
    expect(row.querySelector('[data-dsh-ssh-session-meta-line]')?.previousElementSibling?.textContent).toContain('Session sess-meta')
    expect(row.querySelector('[data-ssh-session-branch]')?.textContent).toBe('main')
    expect(header.querySelector('[data-ssh-workspace-device]')?.textContent).toBe('macbook')
    expect(row.childElementCount).toBe(originalChildCount)
    expect(row.className).toBe(originalClass)
    expect(row.getAttribute('style')).toBeNull()
    expect(rowMeta.listenerCount()).toBe(listenersAtMount)

    // When the operator switches to the flat list, which has no workspace headers
    localStorage.setItem(SIDEBAR_VIEW_STORAGE_KEY, JSON.stringify({ groupBy: 'flat', orderBy: 'updated', archivedFilter: 'default' }))
    await act(async () => {
      document.body.appendChild(document.createElement('div'))
      await vi.advanceTimersByTimeAsync(10)
      await Promise.resolve()
    })
    // Then the flat row names its device inline on the same single line
    const flatRow = tree.querySelector<HTMLElement>(selector)!
    expect(tree.querySelector('[data-ssh-remote-workspace-header]')).toBeNull()
    expect(flatRow.querySelector('[data-ssh-session-branch]')?.textContent).toBe('main')
    expect(flatRow.querySelector('[data-ssh-session-device]')?.textContent).toBe('macbook')
  })
})

describe('unified remote workspaces list', () => {
  it('operator viewing the sidebar sees remote workspaces merged into the official workspaces list', async () => {
    // Given an official Workspaces list with one local group and a remote device with one project and session
    vi.useFakeTimers()
    const session = {
      id: 'sess-mac-1',
      workspaceId: 'ws-mac-1',
      cwd: '/Users/zcl/code/app',
      title: 'Optimize build speed',
      createdAt: 1797000000000,
      updatedAt: Date.now() - 60_000,
      pinned: false,
      archived: false,
      blank: false,
      running: false,
      turns: 1,
      steps: 2,
    }
    const { api } = makeApi([session])
    const { tree, localGroup } = buildOfficialSidebarDom()

    type MetaApi = Pick<RemoteProjectsApi, 'listRemoteProjects' | 'syncRemoteProjects' | 'patchRemoteDeviceConfig' | 'addRemotePinnedProject' | 'removeRemotePinnedProject' | 'readRemoteSession' | 'openRemoteProjectsStream'> & {
      sessionMeta: (paths: string[], alias?: string) => Promise<{ device: string; branches: Record<string, string | null> }>
    }
    const metaApi: MetaApi = {
      ...api,
      listRemoteProjects: async () => {
        const listed = await api.listRemoteProjects()
        return listed
      },
      sessionMeta: async (paths: string[], alias?: string) => ({
        device: alias ?? 'local1',
        branches: Object.fromEntries(paths.map(p => [p, p.includes('code/app') ? 'main' : null])),
      }),
    }
    const { ctrl, unmount } = await mountRemoteSidebar(metaApi)

    // When the remote project loads and the operator toggles its workspace row and the device filter
    await vi.advanceTimersByTimeAsync(80)
    const host = tree.querySelector(`[${SIDEBAR_REMOTE_PROJECTS_HOST_ATTR}]`)
    const workspace = tree.querySelector('[data-ssh-remote-project="macbook:/Users/zcl/code/app"]')
    const sessionRow = tree.querySelector('[data-ssh-remote-session="macbook:sess-mac-1"]')
    const metaLine = sessionRow?.querySelector('[data-dsh-ssh-session-meta-line]')
    expect(tree.lastElementChild).toBe(host)
    expect(tree.textContent).not.toContain('远程项目')
    expect(tree.querySelector('[data-ssh-device-group]')).toBeNull()
    expect(workspace?.querySelector('[data-ssh-remote-workspace-header]')?.textContent).toContain('mac-app')
    expect(sessionRow?.textContent).toContain('Optimize build speed')
    expect(metaLine?.parentElement).toBe(sessionRow)
    expect(metaLine?.previousElementSibling?.textContent).toContain('Optimize build speed')
    expect(sessionRow?.querySelector('[data-ssh-session-branch]')?.textContent).toBe('main')
    expect(sessionRow?.querySelector('[data-ssh-session-device]')).toBeNull()
    expect(workspace?.querySelector('[data-ssh-remote-workspace-header] [data-ssh-workspace-device]')?.textContent).toBe('macbook')

    await act(async () => { workspace?.querySelector<HTMLElement>('[data-ssh-remote-workspace-header]')?.click() })
    expect(tree.querySelector('[data-ssh-remote-session="macbook:sess-mac-1"]')).toBeNull()
    await act(async () => { workspace?.querySelector<HTMLElement>('[data-ssh-remote-workspace-header]')?.click() })
    expect(tree.querySelector('[data-ssh-remote-session="macbook:sess-mac-1"]')?.textContent).toContain('Optimize build speed')

    await act(async () => { ctrl.selectDevice('macbook') })
    expect(localGroup.style.display).toBe('none')
    expect((host as HTMLElement).style.display).not.toBe('none')
    await act(async () => { ctrl.selectDevice('all') })
    expect(localGroup.style.display).toBe('')
    await act(async () => { ctrl.selectDevice('local') })
    expect(tree.querySelector('[data-ssh-remote-projects-tree]')).toBeNull()

    // Then unmounting restores the local rows and removes the remote host
    await act(async () => { unmount() })
    expect(localGroup.style.display).toBe('')
    expect(tree.querySelector(`[${SIDEBAR_REMOTE_PROJECTS_HOST_ATTR}]`)).toBeNull()
  })
})
