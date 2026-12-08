import { CODE_BLOCK_CLASS, DIAGRAM_CLASS, DATA_STATE, FENCE_SLOT_SELECTOR, RUNTIME_ROUTE } from '../core/contract.ts'
import { claimBlock, findMermaidBlocks, finishedContainers, hideSourceBlock, restoreBlock } from './blocks.ts'
import { createMermaidRenderer, type MermaidRenderer } from './render.ts'
import { loadRuntime, type MermaidRuntime } from './runtime.ts'
import { mermaidTheme, shellIsDark, watchTheme } from './theme.ts'

export interface EnhancementOptions {
  runtimeUrl?: string
  root?: HTMLElement
  load?: (url: string) => Promise<MermaidRuntime>
  renderer?: MermaidRenderer
}

const RETRY_DELAY_MS = 400

// Only connected additions outside rendered figures and slot-owned fences can introduce fallback work.
export function scopesForRecords(records: MutationRecord[]): Element[] {
  const scopes = new Set<Element>()
  const consider = (element: Element | null): void => {
    if (element === null || !element.isConnected) return
    if (element.closest(`.${DIAGRAM_CLASS}`) !== null) return
    if (element.closest(FENCE_SLOT_SELECTOR) !== null) return
    scopes.add(element.closest(`.${CODE_BLOCK_CLASS}`) ?? element)
  }
  for (const record of records) {
    if (record.addedNodes.length === 0) continue
    if (record.target instanceof Element) consider(record.target)
    for (const node of Array.from(record.addedNodes)) {
      consider(node instanceof Element ? node : node.parentElement)
    }
  }
  return [...scopes]
}

function currentTheme(): string {
  return mermaidTheme(shellIsDark())
}

// Hidden tabs stop animation frames, so bound every scheduling hop.
const FRAME_BACKSTOP_MS = 48

function afterNextFrame(run: () => void): () => void {
  let frame = 0
  let timer: ReturnType<typeof setTimeout> | undefined
  let done = false
  const once = (): void => {
    if (done) return
    done = true
    if (timer !== undefined) clearTimeout(timer)
    if (frame !== 0 && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(frame)
    run()
  }
  if (typeof requestAnimationFrame === 'function') frame = requestAnimationFrame(once)
  timer = setTimeout(once, FRAME_BACKSTOP_MS)
  return once
}

// Mermaid parses synchronously; yield between diagrams to keep long documents responsive.
function nextPaint(): Promise<void> {
  return new Promise<void>((resolve) => { afterNextFrame(() => { resolve() }) })
}

// Markdown surfaces without renderCode expose no fence hook, so this fallback observes their rendered DOM.
export function startEnhancement(options: EnhancementOptions = {}): () => void {
  if (typeof document === 'undefined') return () => {}
  const root = options.root ?? document.body
  const runtimeUrl = options.runtimeUrl ?? RUNTIME_ROUTE
  const load = options.load ?? loadRuntime
  const renderer = options.renderer ?? createMermaidRenderer()

  let disposed = false
  let cancelFlush: (() => void) | undefined
  const queued = new Set<Element>()

  // Rollback mutates the DOM, so remember rejected sources to prevent observer retry loops.
  const rejected = new WeakMap<HTMLPreElement, string>()
  const retries = new Set<ReturnType<typeof setTimeout>>()

  const paint = async (container: HTMLElement, runtime: MermaidRuntime, theme: string): Promise<string> => {
    const source = container.getAttribute('data-diagram-source') ?? ''
    return renderer.render(source, theme, { runtime })
  }

  const scheduleRetry = (pre: HTMLPreElement): void => {
    const timer = setTimeout(() => {
      retries.delete(timer)
      if (disposed || !pre.isConnected || pre.hasAttribute('data-diagram-claimed')) return
      if (rejected.get(pre) === (pre.textContent ?? '')) return
      void (async () => {
        let runtime: MermaidRuntime
        try {
          runtime = await load(runtimeUrl)
        } catch {
          return
        }
        if (disposed || !pre.isConnected || pre.hasAttribute('data-diagram-claimed')) return
        const theme = currentTheme()
        renderer.ensureInitialized(runtime, theme)
        await renderBlock(pre, runtime, theme)
      })()
    }, RETRY_DELAY_MS)
    retries.add(timer)
  }

  const renderBlock = async (pre: HTMLPreElement, runtime: MermaidRuntime, theme: string): Promise<void> => {
    const container = claimBlock(pre)
    try {
      container.setAttribute(DATA_STATE, 'rendering')
      const cleaned = await paint(container, runtime, theme)
      if (disposed || !container.isConnected) return
      container.innerHTML = cleaned
      container.setAttribute(DATA_STATE, 'done')
      hideSourceBlock(pre)
    } catch {
      const source = container.getAttribute('data-diagram-source') ?? ''
      restoreBlock(pre, container)
      rejected.set(pre, source)
      scheduleRetry(pre)
    }
  }

  const enhanceScope = async (scope: ParentNode, runtime: MermaidRuntime, theme: string): Promise<void> => {
    const blocks = findMermaidBlocks(scope).filter(pre => rejected.get(pre) !== (pre.textContent ?? ''))
    if (blocks.length === 0) return
    renderer.ensureInitialized(runtime, theme)
    for (const pre of blocks) {
      if (disposed) return
      if (!pre.isConnected || pre.hasAttribute('data-diagram-claimed')) continue
      // oxlint-disable-next-line eslint/no-await-in-loop -- one diagram per frame is the point of this loop.
      await renderBlock(pre, runtime, theme)
      if (disposed) return
      // oxlint-disable-next-line eslint/no-await-in-loop -- the painted frame between diagrams is the point of this loop.
      await nextPaint()
    }
  }

  const retheme = async (): Promise<void> => {
    const containers = finishedContainers(root).filter(el => el.closest(FENCE_SLOT_SELECTOR) === null)
    if (containers.length === 0) return
    let runtime: MermaidRuntime
    try {
      runtime = await load(runtimeUrl)
    } catch {
      return
    }
    if (disposed) return
    const theme = currentTheme()
    renderer.ensureInitialized(runtime, theme)
    for (const container of containers) {
      if (disposed) return
      if (!container.isConnected) continue
      try {
        // oxlint-disable-next-line eslint/no-await-in-loop -- one repaint per frame is the point of this loop.
        const cleaned = await paint(container, runtime, theme)
        if (disposed || !container.isConnected) return
        container.innerHTML = cleaned
        container.setAttribute(DATA_STATE, 'done')
      } catch {
        // A theme flip must never blank a diagram that already rendered.
      }
      // oxlint-disable-next-line eslint/no-await-in-loop -- the painted frame between repaints is the point of this loop.
      await nextPaint()
    }
  }

  const flush = async (): Promise<void> => {
    cancelFlush = undefined
    const scopes = [...queued]
    queued.clear()
    if (disposed || scopes.length === 0) return
    let runtime: MermaidRuntime
    try {
      runtime = await load(runtimeUrl)
    } catch {
      return
    }
    const theme = currentTheme()
    for (const scope of scopes) {
      if (disposed) return
      // oxlint-disable-next-line eslint/no-await-in-loop -- scopes are scanned one at a time so each can yield.
      await enhanceScope(scope, runtime, theme)
    }
  }

  const schedule = (scopes: readonly Element[]): void => {
    for (const scope of scopes) queued.add(scope)
    if (queued.size === 0 || cancelFlush !== undefined) return
    cancelFlush = afterNextFrame(() => {
      cancelFlush = undefined
      void flush()
    })
  }

  if (typeof MutationObserver === 'function') {
    const observer = new MutationObserver((records) => { schedule(scopesForRecords(records)) })
    observer.observe(root, { childList: true, subtree: true })
  }
  const stopThemeWatch = watchTheme(() => { void retheme() })
  schedule([root])

  return () => {
    disposed = true
    cancelFlush?.()
    cancelFlush = undefined
    for (const timer of retries) clearTimeout(timer)
    retries.clear()
    stopThemeWatch()
  }
}
