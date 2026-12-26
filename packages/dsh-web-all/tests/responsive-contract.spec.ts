/** @vitest-environment jsdom */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { apply, RESPONSIVE_CSS } from '../src/client/index.ts'

afterEach(() => {
  vi.unstubAllGlobals()
  document.body.innerHTML = ''
  document.documentElement.removeAttribute('data-dsh-frame-active')
  document.documentElement.removeAttribute('data-windows-titlebar')
  document.head.querySelectorAll('style[data-dsh-compat="responsive"]').forEach(style => style.remove())
})

const zIndexOf = (declarations: string): number => Number(/z-index:\s*(\d+)/.exec(declarations)?.[1])

const TITLEBAR_GUARD = ':where(html:not([data-windows-titlebar]))'

function mobileBlocks(css: string): string[] {
  const clean = css.replace(/\/\*[\s\S]*?\*\//g, '')
  const head = '@media (max-width: 767.98px) {'
  const blocks: string[] = []
  let from = 0
  for (;;) {
    const start = clean.indexOf(head, from)
    if (start === -1) break
    let depth = 1
    let i = start + head.length
    while (i < clean.length && depth > 0) {
      if (clean[i] === '{') depth++
      else if (clean[i] === '}') depth--
      i++
    }
    blocks.push(clean.slice(start + head.length, i - 1))
    from = i
  }
  return blocks
}

function selectorHeads(selector: string): string[] {
  const heads: string[] = []
  let depth = 0
  let current = ''
  for (const ch of selector) {
    if (ch === '(') depth++
    if (ch === ')') depth--
    if (ch === ',' && depth === 0) { heads.push(current); current = '' } else current += ch
  }
  if (current.trim().length > 0) heads.push(current)
  return heads
}

describe('aggregate responsive compat contract', () => {
  it('stamps new content in the shared frame without queueing a second frame', async () => {
    const frames = new Map<number, FrameRequestCallback>()
    let id = 0
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => { frames.set(++id, callback); return id })
    vi.stubGlobal('cancelAnimationFrame', (frame: number) => { frames.delete(frame) })
    document.body.innerHTML = '<main><aside class="sidebarCol"></aside><section class="centerCol"></section></main>'
    let cleanup: (() => void) | undefined
    apply({ effect: (effect: () => (() => void) | void) => { cleanup = effect() ?? undefined } } as never)
    try {
      const code = document.createElement('pre')
      document.querySelector('.centerCol')!.appendChild(code)
      await Promise.resolve()
      expect(frames.size).toBe(1)
      const callbacks = [...frames.values()]
      frames.clear()
      callbacks.forEach(callback => callback(0))
      expect(code.getAttribute('data-dsh-responsive-part')).toBe('code')
      expect(frames.size).toBe(0)

      document.querySelector('.centerCol')!.appendChild(document.createElement('pre'))
      await Promise.resolve()
      expect(frames.size).toBe(1)
      cleanup?.()
      cleanup = undefined
      expect(frames.size).toBe(0)
    } finally {
      cleanup?.()
    }
  })

  it('user toggling a conversation disclosure bar keeps the page inside the viewport', () => {
    // Every conversation disclosure bar calls focus() on itself when toggled
    // (ui-chat ChatGroupSeat's ProcessGroupHeader, TurnProcessNodeView). A
    // focused element below document overflow scrolls the page down by that
    // overflow, which reads as the page being stretched downward. The
    // skin-center copy of this lock is inert with no active visual, so the
    // aggregate owns the unconditional one.
    // Given the aggregate responsive stylesheet, when the shell frame is up,
    // then the scrolling root is locked so focus() has no overflow to scroll.
    const lock = RESPONSIVE_CSS.match(/html\[data-dsh-frame-active\][^{]*\{([^}]*)\}/)?.[1] ?? ''
    expect(lock).toContain('overflow: hidden')
    expect(lock).toContain('height: 100%')
    expect(RESPONSIVE_CSS).toContain('html[data-dsh-frame-active] > body')
    expect(RESPONSIVE_CSS).not.toContain(':has([data-dsh-frame])')
    expect(RESPONSIVE_CSS).not.toContain('[id="root"]')
    expect(RESPONSIVE_CSS).not.toMatch(/#root\b/)
  })

  it('user scrolling the page is locked only while the shell frame exists', async () => {
    const frames = new Map<number, FrameRequestCallback>()
    let id = 0
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => { frames.set(++id, callback); return id })
    vi.stubGlobal('cancelAnimationFrame', (frame: number) => { frames.delete(frame) })
    const flushFrames = (): void => {
      const batch = [...frames.values()]
      frames.clear()
      batch.forEach(callback => callback(0))
    }
    // Given a mounted shell, when the shim stamps its frame, then the lock is on.
    document.body.innerHTML = '<main><aside class="sidebarCol"></aside><section class="centerCol"></section></main>'
    let cleanup: (() => void) | undefined
    apply({ effect: (effect: () => (() => void) | void) => { cleanup = effect() ?? undefined } } as never)
    try {
      expect(document.documentElement.getAttribute('data-dsh-frame-active')).toBe('')
      // When React replaces the shell and the next pass finds no frame, then
      // the lock is released again.
      document.body.innerHTML = '<div>no shell yet</div>'
      await Promise.resolve()
      flushFrames()
      expect(document.documentElement.hasAttribute('data-dsh-frame-active')).toBe(false)
    } finally {
      cleanup?.()
    }
  })

  it('user on the macOS desktop keeps window dragging and double-click zoom', () => {
    // The official base stylesheet marks every direct body child as
    // `-webkit-app-region: no-drag` ("html[data-platform=darwin]
    // body>:not(#root)"). A body-level element spanning the viewport therefore
    // subtracts the whole window from the macOS draggable region and cancels the
    // official [data-window-drag] chrome rows along with it - the window stops
    // dragging by its title bar and macOS stops running the system double-click
    // action (zoom to fit the screen). `pointer-events: none` does not exempt an
    // element from that computation, so the family's non-interactive body-level
    // decorations (the skin center's fixed decoration layers and backdrop-blur
    // veil, the aggregate's boot splash) must opt out declaratively.
    // Given the aggregate compat stylesheet, when it is served on the desktop,
    // then every non-interactive family overlay directly under body leaves the
    // app-region computation alone.
    const rule = RESPONSIVE_CSS.match(/html\[data-platform="darwin"\] body > :is\(([\s\S]*?)\)\s*\{([^}]*)\}/)
    const selectors = rule?.[1] ?? ''
    const declarations = rule?.[2] ?? ''
    expect(selectors).toContain('[data-dsh-skin-layer]')
    expect(selectors).toContain('[data-dsh-boot-splash]')
    expect(selectors).toContain('[aria-hidden="true"]')
    expect(declarations).toContain('-webkit-app-region: initial !important')
    expect(RESPONSIVE_CSS.match(/body > :is\(/g)).toHaveLength(1)
    expect(RESPONSIVE_CSS).toContain('html[data-platform="darwin"] body > :is(')
  })

  it('user on a phone with a home indicator keeps the frame inside the viewport', () => {
    // Given env(safe-area-inset-bottom) is content-box padding by default, when
    // it is non-zero, then 100dvh of CONTENT plus the inset would overflow the
    // viewport and stretch the page downward by the inset.
    const mobile = RESPONSIVE_CSS.match(/@media \(max-width: 767\.98px\) \{\s*:where\(html:not\(\[data-windows-titlebar\]\)\) \[data-dsh-frame\] \[data-dsh-responsive-part="sidebar-toggle"\][^@]*?:where\(html:not\(\[data-windows-titlebar\]\)\) \[data-dsh-frame\] \{([^}]*)\}/s)?.[1] ?? ''
    expect(mobile).toContain('box-sizing: border-box')
    expect(mobile).toContain('height: 100dvh')
    expect(mobile).toContain('max-height: 100dvh')
    expect(mobile).toContain('padding-bottom: env(safe-area-inset-bottom)')
  })

  it('user on a phone gets the details pane only in explicit rightbar fullscreen (#2126)', () => {
    // Given the official layout renamed the collapsed state from
    // data-details-collapsed to data-rightbar-collapsed and marks the mobile
    // overlay with data-rightbar-fullscreen, when the details pane is closed
    // then it must not become a transparent full-viewport hit layer.
    expect(RESPONSIVE_CSS).not.toContain('data-details-collapsed')
    const collapsed = RESPONSIVE_CSS.match(/\[data-dsh-frame\]\[data-rightbar-collapsed\]:not\(\[data-rightbar-fullscreen\]\) \[data-pane="details"\]\s*\{([^}]*)\}/)?.[1] ?? ''
    expect(collapsed).toContain('display: none')
    const fullscreen = RESPONSIVE_CSS.match(/\[data-dsh-frame\]\[data-rightbar-fullscreen\] \[data-pane="details"\]\s*\{([^}]*)\}/)?.[1] ?? ''
    expect(fullscreen).toContain('display: block')
    expect(fullscreen).toContain('position: absolute')
    expect(fullscreen).toContain('inset: 0')
    expect(fullscreen).toContain('z-index: 1000')
    expect(fullscreen).toContain('width: 100%')
  })

  it('uses stable semantic hooks and a bounded mobile breakpoint', () => {
    expect(RESPONSIVE_CSS).toContain('[data-dsh-frame]')
    expect(RESPONSIVE_CSS).toContain('[data-pane="sidebar"]')
    expect(RESPONSIVE_CSS).toContain('[data-pane="conversation"]')
    expect(RESPONSIVE_CSS).toContain('@media (max-width: 767.98px)')
    expect(RESPONSIVE_CSS.match(/@media \(max-width: 767\.98px\)/g)).toHaveLength(2)
    expect(RESPONSIVE_CSS).not.toContain('@media (max-width: 768px)')
    expect(RESPONSIVE_CSS).not.toContain('@media (max-width: 480px)')
    expect(RESPONSIVE_CSS).toContain('100dvh')
    expect(RESPONSIVE_CSS).toContain('env(safe-area-inset-bottom)')
    expect(RESPONSIVE_CSS).not.toMatch(/class\*=/)
  })

  it('keeps an open settings dialog reachable in the collapsed narrow rail (#1510)', () => {
    expect(RESPONSIVE_CSS).toContain(':has([role="dialog"], [aria-modal="true"])')
    const rule = RESPONSIVE_CSS.match(/:has\(\[role="dialog"\], \[aria-modal="true"\]\)\s*\{([^}]*)\}/)?.[1] ?? ''
    expect(rule).toContain('display: flex !important')
    expect(rule).toContain('pointer-events: auto')
  })

  it('stamps the session header from its stable slot wrapper', () => {
    document.body.innerHTML = `
      <main class="shell_frame">
        <aside class="hash_sidebarCol"><div data-slot="sidebar"><div><div><button>toggle</button></div></div></div></aside>
        <section class="hash_centerCol">
          <div data-slot="conversation.session">
            <div data-slot="conversation.session.header">
              <header>
                <div><div><nav aria-label="Hierarchy"><button>Session title</button></nav><div></div></div><div><button aria-label="Session utility"></button></div></div>
                <div role="tablist"><button role="tab">Chat</button><button role="tab">Files</button></div>
              </header>
            </div>
            <div data-conversation-scroll></div>
          </div>
        </section>
        <aside class="hash_detailsCol"></aside>
      </main>`
    let cleanup: (() => void) | undefined
    apply({ effect: (effect: () => (() => void) | void) => { cleanup = effect() ?? undefined } } as never)
    const conversation = document.querySelector('[data-pane="conversation"]')
    expect(conversation?.querySelector('[data-dsh-responsive-part="conversation-header"]')).not.toBeNull()
    expect(conversation?.querySelector('[data-dsh-responsive-part="session-title-row"]')).not.toBeNull()
    expect(conversation?.querySelector('[data-dsh-responsive-part="session-title-cluster"] nav')?.textContent).toBe('Session title')
    expect(conversation?.querySelector('[data-dsh-responsive-part="session-utilities"] button')?.getAttribute('aria-label')).toBe('Session utility')
    expect(conversation?.querySelector('[data-dsh-responsive-part="session-tablist"]')?.getAttribute('role')).toBe('tablist')
    cleanup?.()
  })

  it('allocates disjoint mobile rows and reserves the collapsed rail at 360px', () => {
    expect(RESPONSIVE_CSS).toContain('padding: 8px 8px 0 60px !important')
    expect(RESPONSIVE_CSS).toMatch(/\[data-dsh-responsive-part="session-title-row"\]\s*\{\s*display:\s*contents;/)
    expect(RESPONSIVE_CSS).toMatch(/\[data-dsh-responsive-part="session-title-cluster"\]\s*\{[^}]*box-sizing:\s*border-box;[^}]*padding-inline-end:\s*44px;/s)
    expect(RESPONSIVE_CSS).toMatch(/\[data-dsh-responsive-part="session-tablist"\]\s*\{[^}]*grid-column:\s*1;[^}]*grid-row:\s*2;/s)
    expect(RESPONSIVE_CSS).toMatch(/\[data-dsh-responsive-part="session-utilities"\]\s*\{[^}]*grid-column:\s*2;[^}]*grid-row:\s*2;/s)
    expect(RESPONSIVE_CSS).toContain('max-width: 42vw')

    const viewportWidth = 360
    const collapsedRailEnd = 52
    const headerContentStart = 60
    const headerContentEnd = viewportWidth - 8
    const gridGap = 8
    const utilitiesMaxWidth = viewportWidth * 0.42
    const utilitiesStart = headerContentEnd - utilitiesMaxWidth
    const tabsEnd = utilitiesStart - gridGap
    expect(headerContentStart).toBeGreaterThan(collapsedRailEnd)
    expect(tabsEnd).toBeLessThan(utilitiesStart)
  })

  it('keeps the collapsed rail toggle reachable and cleans up on dispose', () => {
    expect(RESPONSIVE_CSS).toContain('[data-dsh-frame][data-sidebar-collapsed]')
    expect(RESPONSIVE_CSS).toContain('[data-dsh-responsive-part="sidebar-toggle"]')
    expect(RESPONSIVE_CSS).toContain('min-width: 44px')
    expect(RESPONSIVE_CSS).toContain('pointer-events: none')
    expect(RESPONSIVE_CSS).toContain('background: transparent !important')
    expect(RESPONSIVE_CSS).toContain(':not(:first-child)')
    expect(RESPONSIVE_CSS).toContain('[data-dsh-part="summon-button"] {')
    expect(RESPONSIVE_CSS).toContain('z-index: 40 !important')
    expect(RESPONSIVE_CSS).toMatch(/\[data-dsh-frame\]:where\(:not\(\[data-mobile-nav\]\)\):not\(\[data-sidebar-collapsed\]\)::after\s*\{[^}]*z-index:\s*1050;[^}]*background:/s)
    expect(RESPONSIVE_CSS).toMatch(/\[data-dsh-frame\]\[data-sidebar-collapsed\] \[data-dsh-center-view-back\]\s*\{[^}]*margin-inline-start:\s*52px;/s)
    document.body.innerHTML = `
      <main class="shell_frame" data-sidebar-collapsed>
        <aside class="hash_sidebarCol"><div data-slot="sidebar"><div><div><button>brand</button><button>toggle</button></div><nav><button>nav</button></nav><footer><button>footer</button></footer></div></div></aside>
        <section class="hash_centerCol"><div data-slot="conversation.composer"><textarea data-phase="input"></textarea></div><pre>code</pre></section>
        <aside class="hash_detailsCol"><div>details</div></aside>
      </main>`
    let cleanup: (() => void) | undefined
    apply({ effect: (effect: () => (() => void) | void) => { cleanup = effect() ?? undefined } } as never)
    const frame = document.querySelector('[data-dsh-frame]')
    expect(frame?.querySelector('[data-pane="sidebar"] [data-dsh-responsive-part="sidebar-toggle"]')?.textContent).toBe('toggle')
    expect(frame?.querySelector('[data-pane="sidebar"] nav button')?.hasAttribute('data-dsh-part')).toBe(false)
    expect(frame?.querySelector('[data-pane="conversation"] [data-dsh-responsive-part="composer"]')).not.toBeNull()
    expect(frame?.querySelector('[data-pane="conversation"] [data-dsh-responsive-part="code"]')).not.toBeNull()
    cleanup?.()
    expect(document.head.querySelector('style[data-dsh-compat="responsive"]')).toBeNull()
  })

  it('dismisses the mobile drawer after a sidebar entry click only', async () => {
    document.body.innerHTML = `<main data-dsh-frame><aside data-pane="sidebar"><div data-slot="sidebar"><div><div><button data-dsh-responsive-part="sidebar-toggle">toggle</button></div><button data-dsh-part="sidebar-entry">task board</button></div></div></aside><section data-pane="conversation"></section></main>`
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => { callback(0); return 1 })
    vi.stubGlobal('cancelAnimationFrame', () => {})
    vi.stubGlobal('matchMedia', () => ({ matches: true }))
    const toggle = document.querySelector<HTMLButtonElement>('[data-dsh-responsive-part="sidebar-toggle"]')!
    const clicked = vi.fn(() => document.querySelector('[data-dsh-frame]')?.setAttribute('data-sidebar-collapsed', ''))
    toggle.addEventListener('click', clicked)
    let cleanup: (() => void) | undefined
    apply({ effect: (effect: () => (() => void) | void) => { cleanup = effect() ?? undefined } } as never)
    document.querySelector<HTMLElement>('[data-dsh-part="sidebar-entry"]')!.click()
    expect(clicked).toHaveBeenCalledOnce()
    document.querySelector('[data-dsh-frame]')?.removeAttribute('data-sidebar-collapsed')
    toggle.click()
    expect(clicked).toHaveBeenCalledTimes(2)
    cleanup?.()
  })

  it('operator using session or group row actions keeps the mobile drawer open until navigation', () => {
    // Given an open narrow-viewport drawer whose group and session rows carry rowActions controls
    document.body.innerHTML = `<main data-dsh-frame><aside data-pane="sidebar"><div data-slot="sidebar"><div><div><button data-dsh-responsive-part="sidebar-toggle">toggle</button></div></div>
      <div class="hash_groupSection">
        <div class="hash_projectRow" role="treeitem" aria-expanded="true"><span>workspace</span>
          <span class="hash_rowActions"><button data-context-menu-trigger="" aria-label="workspace actions"><svg></svg></button><button aria-label="new session">plus</button></span>
        </div>
        <div class="hash_sessionRow" role="treeitem"><span>session inside</span>
          <span class="hash_rowActions"><button data-context-menu-trigger="" aria-label="session actions"><svg></svg></button><button aria-label="pin session">pin</button></span>
        </div>
      </div>
      <div class="hash_sessionRow" role="treeitem" data-row-key="session:top"><span>top session</span>
        <span class="hash_rowActions"><button data-context-menu-trigger="" aria-label="top session actions">dots</button></span>
      </div>
      <div class="hash_projectRow" role="treeitem" aria-expanded="false"><span>ungrouped</span>
        <span class="hash_rowActions"><button aria-label="ungrouped new session">plus</button></span>
      </div>
      <div class="hash_projectRow" role="treeitem" aria-expanded="false"><span>menu-only group</span>
        <span class="hash_rowActions"><button data-context-menu-trigger="" aria-label="lone group menu">dots</button></span>
      </div>
    </div></aside><section data-pane="conversation"></section></main>`
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => { callback(0); return 1 })
    vi.stubGlobal('cancelAnimationFrame', () => {})
    vi.stubGlobal('matchMedia', () => ({ matches: true }))
    const frame = document.querySelector<HTMLElement>('[data-dsh-frame]')!
    const toggle = document.querySelector<HTMLButtonElement>('[data-dsh-responsive-part="sidebar-toggle"]')!
    toggle.addEventListener('click', () => { frame.toggleAttribute('data-sidebar-collapsed') })
    let cleanup: (() => void) | undefined
    apply({ effect: (effect: () => (() => void) | void) => { cleanup = effect() ?? undefined } } as never)

    try {
      // When the operator taps a group label or its ellipsis icon child
      document.querySelector<HTMLElement>('[class*="projectRow"] > span')!.click()
      expect(frame.hasAttribute('data-sidebar-collapsed')).toBe(false)
      document.querySelector<SVGElement>('[class*="projectRow"] [data-context-menu-trigger] svg')!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
      // Then in-place group and menu-trigger taps keep the drawer open
      expect(frame.hasAttribute('data-sidebar-collapsed')).toBe(false)

      // When the operator taps session ellipsis triggers and quick actions
      document.querySelector<HTMLElement>('[class*="groupSection"] [class*="sessionRow"] [data-context-menu-trigger]')!.click()
      document.querySelector<HTMLElement>('[aria-label="top session actions"]')!.click()
      document.querySelector<HTMLElement>('[aria-label="pin session"]')!.click()
      // Then session row action taps keep the drawer open
      expect(frame.hasAttribute('data-sidebar-collapsed')).toBe(false)

      // When the operator taps a lone menu trigger or a lone ungrouped new-session button
      document.querySelector<HTMLElement>('[aria-label="lone group menu"]')!.click()
      // Then a lone ellipsis still keeps the drawer open
      expect(frame.hasAttribute('data-sidebar-collapsed')).toBe(false)

      // When the operator taps new-session buttons on a full group and the ungrouped bucket
      document.querySelector<HTMLElement>('[aria-label="new session"]')!.click()
      // Then group new-session folds the drawer
      expect(frame.hasAttribute('data-sidebar-collapsed')).toBe(true)
      frame.removeAttribute('data-sidebar-collapsed')
      document.querySelector<HTMLElement>('[aria-label="ungrouped new session"]')!.click()
      // Then an ungrouped single new-session button still folds the drawer
      expect(frame.hasAttribute('data-sidebar-collapsed')).toBe(true)
      frame.removeAttribute('data-sidebar-collapsed')

      // When the operator taps a session row label to open that session
      document.querySelector<HTMLElement>('[class*="groupSection"] [class*="sessionRow"] > span')!.click()
      // Then opening a session folds the drawer
      expect(frame.hasAttribute('data-sidebar-collapsed')).toBe(true)
      frame.removeAttribute('data-sidebar-collapsed')
      document.querySelector<HTMLElement>('[data-row-key="session:top"] > span')!.click()
      expect(frame.hasAttribute('data-sidebar-collapsed')).toBe(true)
    } finally {
      cleanup?.()
    }
  })

  it('operator clicking menu or dialog surfaces does not trigger outside-drawer dismissal', () => {
    // Given an open drawer with inline overlay dialogs inside the frame and body-portaled menus outside it
    document.body.innerHTML = `<main data-dsh-frame><aside data-pane="sidebar"><div data-slot="sidebar"><div><div><button data-dsh-responsive-part="sidebar-toggle">toggle</button></div></div></div></aside><section data-pane="conversation"><button id="underlay">underlay</button></section><div data-shell-overlay><div role="dialog"><button id="dialog-ok">ok</button></div></div></main><div role="menu"><button role="menuitem">rename</button></div>`
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => { callback(0); return 1 })
    vi.stubGlobal('cancelAnimationFrame', () => {})
    vi.stubGlobal('matchMedia', () => ({ matches: true }))
    const frame = document.querySelector<HTMLElement>('[data-dsh-frame]')!
    const toggle = document.querySelector<HTMLButtonElement>('[data-dsh-responsive-part="sidebar-toggle"]')!
    toggle.addEventListener('click', () => { frame.toggleAttribute('data-sidebar-collapsed') })
    let cleanup: (() => void) | undefined
    apply({ effect: (effect: () => (() => void) | void) => { cleanup = effect() ?? undefined } } as never)

    try {
      // When the operator taps a dialog control inside the frame overlay layer or a body-portaled menu item
      const dialogEvent = new MouseEvent('click', { bubbles: true, cancelable: true })
      const menuEvent = new MouseEvent('click', { bubbles: true, cancelable: true })
      const dialogAllowed = document.querySelector<HTMLElement>('#dialog-ok')!.dispatchEvent(dialogEvent)
      const menuAllowed = document.querySelector<HTMLElement>('[role="menuitem"]')!.dispatchEvent(menuEvent)
      // Then neither tap is swallowed nor folds the drawer underneath the surface
      expect(dialogAllowed).toBe(true)
      expect(menuAllowed).toBe(true)
      expect(frame.hasAttribute('data-sidebar-collapsed')).toBe(false)
    } finally {
      cleanup?.()
    }
  })

  it('captures an outside drawer click without activating the underlay', () => {
    document.body.innerHTML = `<main data-dsh-frame><aside data-pane="sidebar"><div data-slot="sidebar"><div><div><button data-dsh-responsive-part="sidebar-toggle">toggle</button></div></div></div></aside><section data-pane="conversation"><button id="underlay">underlay</button></section></main>`
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => { callback(0); return 1 })
    vi.stubGlobal('cancelAnimationFrame', () => {})
    vi.stubGlobal('matchMedia', () => ({ matches: true }))
    const frame = document.querySelector<HTMLElement>('[data-dsh-frame]')!
    const toggle = document.querySelector<HTMLButtonElement>('[data-dsh-responsive-part="sidebar-toggle"]')!
    const underlay = document.querySelector<HTMLButtonElement>('#underlay')!
    const toggleHandler = vi.fn(() => { frame.toggleAttribute('data-sidebar-collapsed') })
    const underlayHandler = vi.fn()
    toggle.addEventListener('click', toggleHandler)
    underlay.addEventListener('click', underlayHandler)
    let cleanup: (() => void) | undefined
    apply({ effect: (effect: () => (() => void) | void) => { cleanup = effect() ?? undefined } } as never)

    const outsideClick = new MouseEvent('click', { bubbles: true, cancelable: true })
    expect(underlay.dispatchEvent(outsideClick)).toBe(false)
    expect(outsideClick.defaultPrevented).toBe(true)
    expect(toggleHandler).toHaveBeenCalledOnce()
    expect(underlayHandler).not.toHaveBeenCalled()
    expect(frame.hasAttribute('data-sidebar-collapsed')).toBe(true)

    underlay.click()
    expect(toggleHandler).toHaveBeenCalledOnce()
    expect(underlayHandler).toHaveBeenCalledOnce()
    cleanup?.()
  })

  it('mounts boot shield overlay and dismisses once frame is stamped (#1301)', () => {
    expect(RESPONSIVE_CSS).toContain('[data-dsh-boot-splash]')
    expect(RESPONSIVE_CSS).toContain('[data-dsh-boot-splash][data-ready]')
    document.body.innerHTML = `
      <main class="shell_frame">
        <aside class="hash_sidebarCol"><div data-slot="sidebar"><div><div><button>toggle</button></div></div></div></aside>
        <section class="hash_centerCol"><div data-slot="conversation.session"></div></section>
      </main>`
    let cleanup: (() => void) | undefined
    apply({ effect: (effect: () => (() => void) | void) => { cleanup = effect() ?? undefined } } as never)
    const splash = document.querySelector<HTMLElement>('[data-dsh-boot-splash]')
    expect(splash).not.toBeNull()
    expect(splash?.hasAttribute('data-ready')).toBe(true)
    cleanup?.()
    expect(document.querySelector('[data-dsh-boot-splash]')).toBeNull()
  })

  it('user on a narrow viewport keeps the drawer contract above any skin override', () => {
    // Given the mobile breakpoint block declares the sidebar pane as a drawer
    const mobile = RESPONSIVE_CSS.slice(RESPONSIVE_CSS.indexOf('@media (max-width: 767.98px)'))
    const drawerRuleMatch = mobile.match(/(\[data-dsh-frame\]:where\(:not\(\[data-mobile-nav\]\)\) \[data-pane="sidebar"\][^{]*)\{([^}]*)\}/)
    const selector = drawerRuleMatch?.[1] ?? ''
    const drawer = drawerRuleMatch?.[2] ?? ''

    // When a skin ships its sidebar rule under the loader's scope, then the
    // drawer must outrank BOTH shapes it can take: 0-2-2 (a plain skin
    // declaration, beaten by !important) and 0-2-3 (an important skin
    // declaration, beaten only on specificity)
    expect(drawer).toContain('position: absolute !important')

    expect(selector).toContain(':is(')
    expect(selector).toContain(':where(:not([data-mobile-nav]))')
    const stripWhere = (s: string): string => s.replace(/:where\(:not\(\[[^\]]+\]\)\)/g, '').replace(/:where\(html:not\(\[[^\]]+\]\)\)/g, '')
    const attributeCount = (stripWhere(selector).match(/\[[^\]]+\]/g) ?? []).length
    expect(attributeCount).toBe(3)

    expect(RESPONSIVE_CSS).toContain('[data-dsh-frame]:where(:not([data-mobile-nav])) [data-pane="sidebar"]')

    expect(drawer).toContain('inset-block: 0')
    expect(drawer).toContain('z-index: 1100')
    expect(drawer).toContain('width: min(88vw, 320px) !important')
  })

  it('user tapping an open drawer on a narrow viewport hits the drawer, not the frame', () => {
    // Given the mobile breakpoint declares the drawer and its dimming
    const mobile = RESPONSIVE_CSS.slice(RESPONSIVE_CSS.indexOf('@media (max-width: 767.98px)'))
    const drawer = mobile.match(/\[data-dsh-frame\][^{]*\[data-pane="sidebar"\][^{]*\{([^}]*)\}/)?.[1] ?? ''
    const mask = mobile.match(/\[data-dsh-frame\]:where\(:not\(\[data-mobile-nav\]\)\):not\(\[data-sidebar-collapsed\]\)::after\s*\{([^}]*)\}/)?.[1] ?? ''
    expect(drawer).not.toBe('')
    expect(mask).not.toBe('')

    // When the official drawer stylesheet is served after this one, then the
    // drawer's layer must not be decided by that order.
    expect(drawer).toContain('z-index: 1100 !important')

    expect(mask).toContain('pointer-events: none')
    expect(mask).not.toMatch(/pointer-events:\s*auto/)

    expect(zIndexOf(mask)).toBeLessThan(zIndexOf(drawer))
    expect(zIndexOf(mask)).toBeGreaterThan(0)
  })

  it('user on mobile sees compat drawer rules and capture-phase dismissal yield when dsh-web-mobile owns the frame (#2050)', () => {
    // Given a narrow viewport frame stamped with data-mobile-nav="frame" by dsh-web-mobile
    document.body.innerHTML = `<main data-dsh-frame data-mobile-nav="frame"><aside data-pane="sidebar"><div data-slot="sidebar"><div><div><button data-dsh-responsive-part="sidebar-toggle">toggle</button></div></div></div></aside><section data-pane="conversation"><button id="underlay">underlay</button></section></main>`
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => { callback(0); return 1 })
    vi.stubGlobal('cancelAnimationFrame', () => {})
    vi.stubGlobal('matchMedia', () => ({ matches: true }))
    const frame = document.querySelector<HTMLElement>('[data-dsh-frame]')!
    const toggle = document.querySelector<HTMLButtonElement>('[data-dsh-responsive-part="sidebar-toggle"]')!
    const underlay = document.querySelector<HTMLButtonElement>('#underlay')!
    const toggleHandler = vi.fn(() => { frame.toggleAttribute('data-sidebar-collapsed') })
    const underlayHandler = vi.fn()
    toggle.addEventListener('click', toggleHandler)
    underlay.addEventListener('click', underlayHandler)
    let cleanup: (() => void) | undefined
    apply({ effect: (effect: () => (() => void) | void) => { cleanup = effect() ?? undefined } } as never)

    // When clicking the conversation underlay outside the sidebar
    const outsideClick = new MouseEvent('click', { bubbles: true, cancelable: true })
    const dispatched = underlay.dispatchEvent(outsideClick)

    // Then the compat capture listener yields without cancelling or folding the drawer
    expect(dispatched).toBe(true)
    expect(outsideClick.defaultPrevented).toBe(false)
    expect(toggleHandler).not.toHaveBeenCalled()
    expect(underlayHandler).toHaveBeenCalledOnce()
    expect(frame.hasAttribute('data-sidebar-collapsed')).toBe(false)
    cleanup?.()
  })

  it('user on a Windows desktop split window at exactly 768px keeps the official three-column layout (#2054)', () => {
    // Given the compat sheet's two mobile media blocks
    const blocks = mobileBlocks(RESPONSIVE_CSS)
    // When the boundary query and the desktop-titlebar guard are read
    // Then both blocks exist and use the strict sub-768 query, never the inclusive one
    expect(blocks).toHaveLength(2)
    expect(RESPONSIVE_CSS).not.toContain('@media (max-width: 768px)')
    for (const block of blocks) {
      const selectors = block.split('}').map(chunk => chunk.split('{')[0]?.trim() ?? '').filter(sel => sel.length > 0)
      expect(selectors.length).toBeGreaterThan(0)
      for (const selector of selectors) {
        for (const head of selectorHeads(selector)) {
          expect(head.trim()).toContain(TITLEBAR_GUARD)
        }
      }
    }
  })

  it('user on the Windows desktop shell keeps the sidebar open on outside clicks at narrow width (#2054)', () => {
    // Given a narrow viewport under the Windows desktop titlebar, where the
    // official layout keeps the three-column desktop frame (no drawer)
    document.body.innerHTML = `<main data-dsh-frame><aside data-pane="sidebar"><div data-slot="sidebar"><div><div><button data-dsh-responsive-part="sidebar-toggle">toggle</button></div></div></div></aside><section data-pane="conversation"><button id="underlay">underlay</button></section></main>`
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => { callback(0); return 1 })
    vi.stubGlobal('cancelAnimationFrame', () => {})
    vi.stubGlobal('matchMedia', () => ({ matches: true }))
    document.documentElement.setAttribute('data-windows-titlebar', '')
    const frame = document.querySelector<HTMLElement>('[data-dsh-frame]')!
    const toggle = document.querySelector<HTMLButtonElement>('[data-dsh-responsive-part="sidebar-toggle"]')!
    const underlay = document.querySelector<HTMLButtonElement>('#underlay')!
    const toggleHandler = vi.fn(() => { frame.toggleAttribute('data-sidebar-collapsed') })
    const underlayHandler = vi.fn()
    toggle.addEventListener('click', toggleHandler)
    underlay.addEventListener('click', underlayHandler)
    let cleanup: (() => void) | undefined
    apply({ effect: (effect: () => (() => void) | void) => { cleanup = effect() ?? undefined } } as never)

    // When the user clicks the conversation outside the sidebar
    const outsideClick = new MouseEvent('click', { bubbles: true, cancelable: true })
    const dispatched = underlay.dispatchEvent(outsideClick)

    // Then the capture handler yields: no fold, no cancellation, the click lands
    expect(dispatched).toBe(true)
    expect(outsideClick.defaultPrevented).toBe(false)
    expect(toggleHandler).not.toHaveBeenCalled()
    expect(underlayHandler).toHaveBeenCalledOnce()
    expect(frame.hasAttribute('data-sidebar-collapsed')).toBe(false)
    cleanup?.()
  })

  it('user on a genuinely narrow viewport gets the drawer folded through the strict sub-768 gate (#2054)', () => {
    // Given a matchMedia that only matches the strict sub-768 form, so a handler
    // still asking the old inclusive 768px query would see matches: false
    document.body.innerHTML = `<main data-dsh-frame><aside data-pane="sidebar"><div data-slot="sidebar"><div><div><button data-dsh-responsive-part="sidebar-toggle">toggle</button></div></div></div></aside><section data-pane="conversation"><button id="underlay">underlay</button></section></main>`
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => { callback(0); return 1 })
    vi.stubGlobal('cancelAnimationFrame', () => {})
    const queries: string[] = []
    vi.stubGlobal('matchMedia', (query: string) => { queries.push(query); return { matches: query === '(max-width: 767.98px)' } })
    const frame = document.querySelector<HTMLElement>('[data-dsh-frame]')!
    const toggle = document.querySelector<HTMLButtonElement>('[data-dsh-responsive-part="sidebar-toggle"]')!
    const underlay = document.querySelector<HTMLButtonElement>('#underlay')!
    const toggleHandler = vi.fn(() => { frame.toggleAttribute('data-sidebar-collapsed') })
    toggle.addEventListener('click', toggleHandler)
    let cleanup: (() => void) | undefined
    apply({ effect: (effect: () => (() => void) | void) => { cleanup = effect() ?? undefined } } as never)

    // When the user clicks outside the sidebar on a genuinely narrow viewport
    underlay.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))

    // Then the drawer folds, and the gate asked the strict query
    expect(toggleHandler).toHaveBeenCalledOnce()
    expect(queries).toContain('(max-width: 767.98px)')
    expect(queries).not.toContain('(max-width: 768px)')
    cleanup?.()
  })

  it('user on a phone sees the conversation pane fill the single mobile track (#2088)', () => {
    // Given the first mobile block that forces the frame to one column
    const blocks = mobileBlocks(RESPONSIVE_CSS)
    const single = blocks.find(block => block.includes('grid-template-columns: minmax(0, 1fr) !important')) ?? ''
    // When the conversation pane rule is read
    const rule = single.match(/\[data-pane="conversation"\]\s*\{([^}]*)\}/)?.[1] ?? ''
    // Then it pins the pane to the first track with a 0-2-0 selector that needs no !important
    expect(rule).toContain('grid-area: 1 / 1')
    expect(rule).not.toContain('!important')
    expect(single).toMatch(/\[data-pane="conversation"\]\s*\{\s*grid-area:\s*1 \/ 1;/)
    expect(mobileBlocks(RESPONSIVE_CSS).filter(block => block.includes('grid-area: 1 / 1'))).toHaveLength(1)
  })

  it('user with the official rightbar layout sees the details pane tagged (#2088)', () => {
    // Given the official shell columns carry css-module class names, and the
    // current layout names the right column `rightbarCol` (older hosts keep
    // `detailsCol`)
    document.body.innerHTML = `
      <main class="shell_frame">
        <aside class="hash_sidebarCol"><div data-slot="sidebar"><div><div><button>toggle</button></div></div></div></aside>
        <section class="hash_centerCol"></section>
        <aside class="hash_rightbarCol"><div>details</div></aside>
      </main>`
    // When the compat shim stamps the columns
    let cleanup: (() => void) | undefined
    apply({ effect: (effect: () => (() => void) | void) => { cleanup = effect() ?? undefined } } as never)
    // Then the rightbar column is stamped as the details pane
    const details = document.querySelector('.hash_rightbarCol')
    expect(details?.getAttribute('data-pane')).toBe('details')
    cleanup?.()
  })
})

