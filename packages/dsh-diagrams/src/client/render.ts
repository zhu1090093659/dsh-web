import { RUNTIME_ROUTE } from '../core/contract.ts'
import { loadRuntime, type MermaidRuntime } from './runtime.ts'
import { sanitizeSvg } from './sanitize.ts'

const CACHE_LIMIT = 32

// Mermaid keys its SVG by the supplied id, so ids must remain unique.
let renderSeq = 0

export interface RenderMermaidOptions {
  runtimeUrl?: string
  load?: (url: string) => Promise<MermaidRuntime>
  runtime?: MermaidRuntime
}

export interface MermaidRenderer {
  getCached(source: string, theme: string): string | undefined
  ensureInitialized(runtime: MermaidRuntime, theme: string): void
  render(source: string, theme: string, options?: RenderMermaidOptions): Promise<string>
}

export function createMermaidRenderer(): MermaidRenderer {
  const painted = new Map<string, string>()
  let initialized: { runtime: MermaidRuntime; theme: string } | undefined

  const cacheKey = (theme: string, source: string): string => `${theme}\u0000${source}`

  const remember = (key: string, svg: string): void => {
    if (painted.has(key)) painted.delete(key)
    painted.set(key, svg)
    for (const oldest of painted.keys()) {
      if (painted.size <= CACHE_LIMIT) break
      painted.delete(oldest)
    }
  }

  const ensureInitialized = (runtime: MermaidRuntime, theme: string): void => {
    if (initialized?.runtime === runtime && initialized.theme === theme) return
    runtime.initialize({
      startOnLoad: false,
      theme,
      securityLevel: 'strict',
      // Mermaid otherwise appends its own error diagram to <body> when rendering throws.
      suppressErrorRendering: true,
      // HTML labels use <foreignObject>, which sanitizing removes and leaves an empty box.
      htmlLabels: false,
      fontFamily: 'inherit',
    })
    initialized = { runtime, theme }
  }

  const getCached = (source: string, theme: string): string | undefined => painted.get(cacheKey(theme, source))

  const render = async (
    source: string,
    theme: string,
    options: RenderMermaidOptions = {},
  ): Promise<string> => {
    const key = cacheKey(theme, source)
    const cached = painted.get(key)
    if (cached !== undefined) return cached
    const runtime = options.runtime ?? await (options.load ?? loadRuntime)(options.runtimeUrl ?? RUNTIME_ROUTE)
    ensureInitialized(runtime, theme)
    const { svg } = await runtime.render(`dsh-diagrams-${(renderSeq += 1)}`, source)
    const cleaned = sanitizeSvg(svg)
    remember(key, cleaned)
    return cleaned
  }

  return { getCached, ensureInitialized, render }
}

export const sharedMermaidRenderer: MermaidRenderer = createMermaidRenderer()
