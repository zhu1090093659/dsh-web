/** @vitest-environment jsdom */


import { afterEach, describe, expect, it, vi } from 'vitest'
import { mountPluginListToolbar, TOOLBAR_MOUNT_SELECTOR, toolbarSeat, type PluginToolbarMountOptions } from '../src/client/plugin-toolbar-mount.tsx'
import { en, type PluginManagerKey } from '../src/client/locales.ts'
import type { PluginListToolbarProps } from '../src/client/PluginListToolbar.tsx'

afterEach(() => { document.body.innerHTML = '' })

const t: PluginListToolbarProps['t'] = (key, params) => {
  const text = (en as Record<string, string>)[key as PluginManagerKey] ?? String(key)
  if (params === undefined) return text
  return text.replace(/\{(\w+)\}/g, (match, name: string) => String(params[name] ?? match))
}

function pluginPage(): { page: HTMLElement; group: HTMLElement; head: HTMLElement } {
  const page = document.createElement('section')
  page.setAttribute('data-plugin-panel', '')
  const group = document.createElement('section')
  group.setAttribute('data-plugin-group', 'bundles')
  const head = document.createElement('div')
  head.className = 'Page_module_groupHead-hash'
  const title = document.createElement('h3')
  title.textContent = 'Installed'
  const count = document.createElement('span')
  count.textContent = '7'
  head.append(title, count)
  const list = document.createElement('ul')
  group.append(head, list)
  page.append(group)
  document.body.append(page)
  return { page, group, head }
}

function officialPluginPage(): { page: HTMLElement; host: HTMLElement } {
  const page = document.createElement('section')
  page.setAttribute('data-plugin-panel', '')
  const host = document.createElement('div')
  host.setAttribute('data-plugin-toolbar', '')
  const refresh = document.createElement('button')
  refresh.setAttribute('data-official', 'refresh')
  const add = document.createElement('button')
  add.setAttribute('data-official', 'add')
  host.append(refresh, add)
  page.append(host)
  document.body.append(page)
  return { page, host }
}

const updateAll: PluginListToolbarProps['updateAll'] = async ids => ({
  applied: ids.map(id => ({ id, phase: 'done', landed: '1.0.0' }) as const),
  failed: [],
})

function options(extra: Partial<PluginToolbarMountOptions> = {}): PluginToolbarMountOptions {
  return {
    props: () => ({
      isLoopback: true,
      checkUpdates: async () => [],
      updateAll,
      restartPlan: async () => ({ mode: 'relaunch' as const }),
      restart: async () => 'relaunch' as const,
      t,
    }),
    ...extra,
  }
}

async function mountedToolbar(): Promise<Element | null> {
  await vi.waitFor(() => {
    expect(document.querySelector('[data-update-toolbar]')?.getAttribute('data-dsh-plugin')).toBe('plugin-manager')
  })
  return document.querySelector('[data-update-toolbar]')
}

describe('toolbar placement', () => {
  it('user finds the toolbar in the Installed heading', async () => {
    // Given the official Plugins page list view
    const { head } = pluginPage()

    // When the toolbar mounts
    const dispose = mountPluginListToolbar(options())

    // Then its container is a child of that heading, rendering the toolbar
    const container = document.querySelector(TOOLBAR_MOUNT_SELECTOR)
    expect(container?.parentElement).toBe(head)
    const toolbar = await mountedToolbar()
    expect(toolbar?.getAttribute('data-dsh-part')).toBe('update-toolbar')
    dispose()
  })

  it('user keeps exactly one toolbar when the mount runs twice', async () => {
    // Given one mounted toolbar
    pluginPage()
    const first = mountPluginListToolbar(options())
    await mountedToolbar()

    // When a duplicate apply mounts again
    const second = mountPluginListToolbar(options())

    // Then the second mount is an inert no-op, and its own disposal leaves the first
    expect(document.querySelectorAll(TOOLBAR_MOUNT_SELECTOR)).toHaveLength(1)
    second()
    expect(document.querySelectorAll(TOOLBAR_MOUNT_SELECTOR)).toHaveLength(1)
    first()
    expect(document.querySelectorAll(TOOLBAR_MOUNT_SELECTOR)).toHaveLength(0)
  })

  it('user sees no toolbar while the page is off the list view', () => {
    // Given a Plugins page showing a detail view (no Installed group)
    const page = document.createElement('section')
    page.setAttribute('data-plugin-panel', '')
    document.body.append(page)

    // When the toolbar is mounted and the seat is resolved
    const dispose = mountPluginListToolbar(options())

    // Then nothing is left behind on the page
    expect(toolbarSeat()).toBeUndefined()
    expect(document.querySelector(TOOLBAR_MOUNT_SELECTOR)).toBeNull()
    dispose()
  })

  it('user keeps the toolbar when the page rebuilds the heading', async () => {
    // Given a mounted toolbar
    const { page, group } = pluginPage()
    const dispose = mountPluginListToolbar(options())
    await mountedToolbar()
    const container = document.querySelector(TOOLBAR_MOUNT_SELECTOR)

    // When the page re-renders the group head from scratch
    const rebuilt = document.createElement('div')
    rebuilt.className = 'Page_module_groupHead-hash'
    rebuilt.append(document.createElement('h3'), document.createElement('span'))
    group.replaceChild(rebuilt, group.firstElementChild as HTMLElement)
    page.append(document.createElement('div'))

    // Then the container re-seats into the new heading
    await vi.waitFor(() => { expect(container?.parentElement).toBe(rebuilt) })
    dispose()
  })

  it('user loses the toolbar once the plugin unmounts it', async () => {
    // Given a mounted toolbar
    pluginPage()
    const dispose = mountPluginListToolbar(options())
    await mountedToolbar()

    // When the apply body disposes the mount
    dispose()

    // Then the container left the page
    expect(document.querySelectorAll(TOOLBAR_MOUNT_SELECTOR)).toHaveLength(0)
  })

  it('user sees the mounted toolbar follow a language switch', async () => {
    // Given a mount subscribed to locale changes
    pluginPage()
    const listeners = new Set<() => void>()
    let label = 'Check for updates'
    const dispose = mountPluginListToolbar({
      props: () => ({
        isLoopback: true,
        checkUpdates: async () => [],
        updateAll,
        restartPlan: async () => ({ mode: 'relaunch' as const }),
        restart: async () => 'relaunch' as const,
        t: () => label,
      }),
      subscribe: listener => { listeners.add(listener); return () => { listeners.delete(listener) } },
    })
    await vi.waitFor(() => {
      expect(document.querySelector('[data-update-toolbar]')?.textContent).toContain('Check for updates')
    })

    // When the active language moves
    label = 'Проверить обновления'
    for (const listener of [...listeners]) listener()

    // Then the mounted copy follows it
    await vi.waitFor(() => {
      expect(document.querySelector('[data-update-toolbar]')?.textContent).toContain('Проверить обновления')
    })
    dispose()
  })

  it('user finds the toolbar in the official toolbar on the new plugin page', async () => {
    // Given the new plugin page with its own toolbar and no legacy installed group
    const { host } = officialPluginPage()

    // When the toolbar mounts
    const dispose = mountPluginListToolbar(options())

    // Then it leads the official toolbar, before Refresh and Add plugin, without reordering those controls
    const container = document.querySelector(TOOLBAR_MOUNT_SELECTOR)
    expect(container?.parentElement).toBe(host)
    expect(container?.getAttribute('data-dsh-plugin-manager-seat')).toBe('official-toolbar')
    expect(host.firstElementChild).toBe(container)
    expect([...host.children].map(child => child === container ? 'ours' : child.getAttribute('data-official'))).toEqual(['ours', 'refresh', 'add'])
    expect((await mountedToolbar())?.getAttribute('data-dsh-part')).toBe('update-toolbar')
    dispose()
  })

  it('user keeps the toolbar when the new plugin page rebuilds its official toolbar', async () => {
    // Given a toolbar mounted in the new page's toolbar
    const { page } = officialPluginPage()
    const dispose = mountPluginListToolbar(options())
    await mountedToolbar()
    const container = document.querySelector(TOOLBAR_MOUNT_SELECTOR)

    // When the page re-renders the toolbar from scratch
    const rebuilt = document.createElement('div')
    rebuilt.setAttribute('data-plugin-toolbar', '')
    rebuilt.append(document.createElement('button'))
    page.replaceChild(rebuilt, page.firstElementChild as HTMLElement)

    // Then the same toolbar container moves before the replacement's official controls
    await vi.waitFor(() => { expect(container?.parentElement).toBe(rebuilt) })
    expect(rebuilt.firstElementChild).toBe(container)
    expect(document.querySelectorAll(TOOLBAR_MOUNT_SELECTOR)).toHaveLength(1)
    dispose()
  })

  it('user loses the toolbar when the new plugin page removes its official toolbar', async () => {
    // Given a toolbar mounted in the new page's toolbar
    const { page, host } = officialPluginPage()
    const dispose = mountPluginListToolbar(options())
    await mountedToolbar()

    // When the official page replaces its workspace with a non-list tab page
    host.remove()

    // Then the injected toolbar is removed too
    await vi.waitFor(() => { expect(document.querySelector(TOOLBAR_MOUNT_SELECTOR)).toBeNull() })
    expect(toolbarSeat()).toBeUndefined()
    expect(page.querySelector(TOOLBAR_MOUNT_SELECTOR)).toBeNull()
    dispose()
  })
})
