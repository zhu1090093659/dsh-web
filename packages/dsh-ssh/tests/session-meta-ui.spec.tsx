// @vitest-environment jsdom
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
import { mountLocalSessionMeta } from '../src/client/remote-projects/sidebar-session-meta.ts'

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const roots: Root[] = []
const controllers: RemoteProjectsController[] = []
const disposers: Array<() => void> = []

afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose()
  for (const ctrl of controllers.splice(0)) ctrl.dispose()
  for (const root of roots.splice(0)) act(() => { root.unmount() })
  document.body.replaceChildren()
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

function makeApi(sessions: RemoteSessionSummary[] = []): { api: RemoteProjectsApi; stream: FakeStream } {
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
    projects: [{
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
  it('operator scanning the local sidebar sees branch and device under each session title', async () => {
    // Given an official sidebar session row and a local sessions list
    vi.useFakeTimers()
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
    const sessionMeta = vi.fn(async () => ({ device: 'local1', branches: { '/repo': 'dev' } }))
    const cache = new SessionMetaCache({ sessionMeta })
    disposers.push(() => { cache.dispose() })
    const unmount = mountLocalSessionMeta({ sessions }, cache)
    disposers.push(unmount)

    // When the metadata request resolves and the forge worktree branch changes
    await vi.advanceTimersByTimeAsync(60)
    expect(row.getAttribute('data-dsh-ssh-session-meta-row')).toBe('1')
    const line = row.querySelector('[data-dsh-ssh-session-meta-line]')
    expect(line?.getAttribute('aria-hidden')).toBe('true')
    expect(line?.querySelector('[data-ssh-session-branch]')?.textContent).toBe('dev')
    expect(line?.querySelector('[data-ssh-session-device]')?.textContent).toBe('local1')

    snapshot = { ids: ['s1'], byId: { s1: { cwd: '/repo', projectionValues: { forgeWorktree: { branch: 'feature/x' } } } } }
    for (const listener of listeners) listener()
    await vi.advanceTimersByTimeAsync(60)
    expect(line?.querySelector('[data-ssh-session-branch]')?.textContent).toBe('feature/x')

    // Then unmounting restores the untouched row
    unmount()
    expect(row.hasAttribute('data-dsh-ssh-session-meta-row')).toBe(false)
    expect(row.querySelector('[data-dsh-ssh-session-meta-line]')).toBeNull()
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
    const ctrl = new RemoteProjectsController(metaApi, { selectPanel: () => undefined, openSshPanel: () => undefined })
    controllers.push(ctrl)
    const cache = new SessionMetaCache(metaApi)
    disposers.push(() => { cache.dispose() })
    let unmount!: () => void
    await act(async () => {
      unmount = mountSidebarRemoteProjects(ctrl, metaApi as never, cache)
      await ctrl.ensureLoaded()
    })
    disposers.push(unmount)

    // When the remote project loads and the operator toggles its workspace row and the device filter
    await vi.advanceTimersByTimeAsync(80)
    const host = tree.querySelector(`[${SIDEBAR_REMOTE_PROJECTS_HOST_ATTR}]`)
    const workspace = tree.querySelector('[data-ssh-remote-project="macbook:/Users/zcl/code/app"]')
    const sessionRow = tree.querySelector('[data-ssh-remote-session="macbook:sess-mac-1"]')
    expect(tree.lastElementChild).toBe(host)
    expect(tree.textContent).not.toContain('远程项目')
    expect(tree.querySelector('[data-ssh-device-group]')).toBeNull()
    expect(workspace?.querySelector('[data-ssh-remote-workspace-header]')?.textContent).toContain('mac-app')
    expect(sessionRow?.textContent).toContain('Optimize build speed')
    expect(sessionRow?.querySelector('[data-ssh-session-branch]')?.textContent).toBe('main')
    expect(sessionRow?.querySelector('[data-ssh-session-device]')?.textContent).toBe('macbook')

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
