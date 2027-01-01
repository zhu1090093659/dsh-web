// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest'
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import { apply, inject as browserViewInject } from '../../src/client/index.ts'
import { zh } from '../../src/client/locales.ts'
import {
  BROWSER_VIEW_GUIDE_ENTRY_ID,
  BROWSER_VIEW_GUIDE_ENTRY_ORDER,
  BROWSER_VIEW_TAB_ID,
  BROWSER_VIEW_TAB_KIND,
} from '../../src/client/tab-type.ts'
import type { BrowserViewCloseGuard, SidebarRightLifecycleFace } from '../../src/client/close-guard.ts'
import { createFakeTabRegistry, type FakeTabRegistry } from './fake-registry.ts'
import { render, type RenderedTree } from './render.tsx'

interface RecordedRegistration {
  readonly name: string
  readonly options: Record<string, unknown>
}

interface FakeShell {
  readonly ctx: ClientContext
  readonly registrations: ReadonlyArray<RecordedRegistration>
  readonly awaitedSeats: ReadonlyArray<string>
  readonly tabs: FakeTabRegistry
  setCopy(copy: Record<string, string>): void
  unload(): void
}

function createShell(options: { bindThrows?: boolean; sidebarRight?: SidebarRightLifecycleFace } = {}): FakeShell {
  let copy: Record<string, string> = {}
  const registrations: Array<RecordedRegistration> = []
  const awaitedSeats: string[] = []
  const disposers: Array<() => void> = []
  const tabs = createFakeTabRegistry()

  const ctx = {
    get: (name: string) => (name === 'sidebarRight' ? options.sidebarRight : undefined),
    on: () => () => {},
    configForms: undefined,
    effect(factory: () => (() => void) | void): () => void {
      const dispose = factory()
      if (typeof dispose === 'function') disposers.push(dispose)
      return dispose ?? (() => {})
    },
    locale: {
      register(): () => void {
        return () => {}
      },
      bind(): (key: string) => string {
        if (options.bindThrows === true) throw new Error('locale face unavailable')
        return (key: string): string => copy[key] ?? key
      },
    },
    slots: {
      inject(key: string, callback: () => () => void): () => void {
        awaitedSeats.push(key)
        const dispose = callback()
        let disposed = false
        const idempotentDispose = (): void => {
          if (disposed) return
          disposed = true
          dispose()
        }
        disposers.push(idempotentDispose)
        return idempotentDispose
      },
      register(registration: { name: string } & Record<string, unknown>): () => void {
        registrations.push({ name: registration.name, options: registration })
        return () => {}
      },
      spec: () => ({ kind: 'list' }),
      entries: () => [],
    },
    sidebarRightTabs: tabs.service,
  } as unknown as ClientContext

  return {
    ctx,
    registrations,
    awaitedSeats,
    tabs,
    setCopy(next: Record<string, string>): void {
      copy = next
    },
    unload(): void {
      for (const dispose of disposers.splice(0).reverse()) dispose()
    },
  }
}

function registrationOf(shell: FakeShell, name: string): RecordedRegistration {
  const found = shell.registrations.find((registration) => registration.name === name)
  if (found === undefined) throw new Error(`no registration for ${name}`)
  return found
}

let shell: FakeShell | null = null
let tree: RenderedTree | null = null

afterEach(() => {
  tree?.unmount()
  tree = null
  shell?.unload()
  shell = null
})

describe('browser view plugin wiring', () => {
  it('operator loads the plugin and the browser view becomes a right-sidebar tab type with a body and a chip', () => {
    // Given a shell that declares the sidebar tab registry and the two pane seats
    // When the plugin applies
    // Then it declares the tab type, waits for the two keyed seats, and registers the body and the chip under the type own id
    shell = createShell()
    shell.setCopy({ 'tab.title': zh['tab.title'] })

    apply(shell.ctx)

    expect(browserViewInject).not.toContain('sidebarRight')
    expect(browserViewInject).toContain('sidebarRightTabs')
    expect(shell.awaitedSeats.slice(0, 4)).toEqual(['sidebar.right.pane.tab', 'tool.call.toolview', 'sidebar.right.pane.tab.title', 'plugins.row.config'])
    expect(shell.registrations.slice(0, 5).map((registration) => registration.name)).toEqual([
      'sidebar.right.pane.tab',
      'tool.call.toolview',
      'sidebar.right.pane.tab.title',
      'plugins.row.config',
      'plugins.row.config',
    ])
    expect(shell.registrations.some((registration) => registration.name === 'plugins.bundle.config' || registration.name === 'web-ui.plugin.item')).toBe(true)
    expect(shell.awaitedSeats).not.toContain('conversation.session.header.actions')
    expect(shell.awaitedSeats).not.toContain('main')
    expect(shell.awaitedSeats).not.toContain('sidebar.panellist')

    const definition = shell.tabs.definitions[0]
    expect(definition.id).toBe(BROWSER_VIEW_TAB_ID)
    expect(definition.kind).toBe(BROWSER_VIEW_TAB_KIND)
    expect(definition.kind).not.toBe('browser')
    expect(definition.keepMounted).toBe(true)
    expect(definition.priority).toBe('extension')
    expect(definition.title(BROWSER_VIEW_TAB_KIND)).toBe(zh['tab.title'])

    const body = registrationOf(shell, 'sidebar.right.pane.tab')
    expect(body.options.key).toBe(BROWSER_VIEW_TAB_ID)
    expect(body.options.locale).toBe('browser-view')

    const chip = registrationOf(shell, 'sidebar.right.pane.tab.title')
    expect(chip.options.key).toBe(BROWSER_VIEW_TAB_ID)
    expect(chip.options.locale).toBe('browser-view')

    shell.unload()
    expect(shell.tabs.disposed()).toBe(1)
  })

  it('operator intercepts tab close through native registerCloseHandler and reveals the on-screen tab', () => {
    // Given a shell exposing the alpha.2 sidebarRight close-handler face
    let closeHandler: ((sessionId: string, tab: { id: string; kind: string }) => void | false) | undefined
    const kinds: string[] = []
    const focusCalls: Array<{ tabId: string; reveal?: boolean }> = []
    let onScreen = 's-1'
    let unregisters = 0
    const sidebarRight: SidebarRightLifecycleFace = {
      mounted: { getSnapshot: () => onScreen },
      focus: (tabId, opts) => { focusCalls.push({ tabId, reveal: opts?.reveal }) },
      closeIn: () => {},
      registerCloseHandler: (kind, handler) => {
        kinds.push(kind)
        closeHandler = handler
        return () => { unregisters += 1 }
      },
      tabDomain: {
        occurrence: () => ({ retain: () => () => {}, markDirty: () => () => {} }),
      },
    }
    shell = createShell({ sidebarRight })

    // When the plugin applies and a running guard entry is closed on the on-screen session
    apply(shell.ctx)
    const body = registrationOf(shell, 'sidebar.right.pane.tab')
    const injected = (body.options.inject as (sessionId: string) => { closeGuard: BrowserViewCloseGuard })('s-1')
    injected.closeGuard.setActive('s-1', 'tab-1', true)
    const interceptedOnScreen = closeHandler?.('s-1', { id: 'tab-1', kind: BROWSER_VIEW_TAB_KIND })

    // Then the handler returns false, focuses the tab with reveal on the mounted session, and asks in the guard
    expect(kinds).toEqual([BROWSER_VIEW_TAB_KIND])
    expect(interceptedOnScreen).toBe(false)
    expect(focusCalls).toEqual([{ tabId: 'tab-1', reveal: true }])
    expect(injected.closeGuard.isAsking('s-1', 'tab-1')).toBe(true)

    // When another session's active tab closes while a different session is on screen and the plugin unloads
    injected.closeGuard.setActive('s-2', 'tab-2', true)
    const interceptedOffScreen = closeHandler?.('s-2', { id: 'tab-2', kind: BROWSER_VIEW_TAB_KIND })
    shell.unload()

    // Then off-screen interception skips focus and unload unregisters the handler and clears guard state
    expect(interceptedOffScreen).toBe(false)
    expect(focusCalls).toHaveLength(1)
    expect(unregisters).toBe(1)
    expect(injected.closeGuard.isAsking('s-1', 'tab-1')).toBe(false)
  })

  it('user switches language and the tab chip text follows without a second registration', () => {
    // Given the plugin applied with one set of copy
    // When the bound translate starts resolving a different language and the chip text is read again
    // Then the thunk returns the new copy and no tab type was registered twice
    shell = createShell()
    shell.setCopy({ 'tab.title': 'Browser view' })
    apply(shell.ctx)
    const definition = shell.tabs.definitions[0]
    expect(definition.title(BROWSER_VIEW_TAB_KIND)).toBe('Browser view')

    shell.setCopy({ 'tab.title': 'Vista del navegador' })

    expect(definition.title(BROWSER_VIEW_TAB_KIND)).toBe('Vista del navegador')
    expect(shell.tabs.definitions).toHaveLength(1)
  })

  it('operator loads the plugin where the locale face cannot bind and the chip keeps its source copy', () => {
    // Given a shell whose locale face refuses to bind a namespace
    // When the plugin applies and the chip text is read
    // Then the tab type is still registered and falls back to the source dictionary
    shell = createShell({ bindThrows: true })

    apply(shell.ctx)

    expect(shell.tabs.definitions).toHaveLength(1)
    expect(shell.tabs.definitions[0].title(BROWSER_VIEW_TAB_KIND)).toBe(zh['tab.title'])
  })

  it('user opens the right sidebar guide and finds a browser view capsule', () => {
    // Given a shell that declares the sidebar and its tab registry
    // When the plugin applies and the guide asks the type for its entries
    // Then one capsule carries this plugin's own title, its one-line purpose, a stable id and a position of its own
    shell = createShell()
    shell.setCopy({ 'tab.title': zh['tab.title'], 'guide.description': zh['guide.description'] })

    apply(shell.ctx)

    const entries = shell.tabs.definitions[0].guide ?? []
    expect(entries).toHaveLength(1)
    const entry = entries[0]
    expect(entry.id).toBe(BROWSER_VIEW_GUIDE_ENTRY_ID)
    expect(entry.order).toBe(BROWSER_VIEW_GUIDE_ENTRY_ORDER)
    expect(entry.title()).toBe(zh['tab.title'])
    expect(entry.description?.()).toBe(zh['guide.description'])
    expect(entry.commandId).toBeUndefined()
  })

  it('user switches language and the guide capsule copy follows without a second registration', () => {
    // Given the plugin applied with one set of copy
    // When the bound translate starts resolving a different language and the capsule is read again
    // Then both the title and the description return the new copy and the type was registered once
    shell = createShell()
    shell.setCopy({ 'tab.title': 'Browser view', 'guide.description': 'Watch the page the agent is driving' })
    apply(shell.ctx)
    const entry = (shell.tabs.definitions[0].guide ?? [])[0]

    shell.setCopy({ 'tab.title': 'Vista del navegador', 'guide.description': 'Mira la pagina que maneja el agente' })

    expect(entry.title()).toBe('Vista del navegador')
    expect(entry.description?.()).toBe('Mira la pagina que maneja el agente')
    expect(shell.tabs.definitions).toHaveLength(1)
  })

  it('operator sees the guide capsule draw the plugin own glyph at the size the guide asks for', () => {
    // Given the tab type's guide entry as the registry received it
    // When the guide renders that entry's icon at its described-capsule size
    // Then a decorative svg carries the requested square edge
    shell = createShell()
    apply(shell.ctx)
    const Icon = (shell.tabs.definitions[0].guide ?? [])[0].icon
    if (Icon === undefined) throw new Error('the guide entry declares no glyph')

    const mounted = render(<Icon size={26} />)
    tree = mounted

    const glyph = mounted.container.querySelector('svg')
    expect(glyph?.getAttribute('width')).toBe('26')
    expect(glyph?.getAttribute('height')).toBe('26')
    expect(glyph?.getAttribute('aria-hidden')).toBe('true')
  })
})
