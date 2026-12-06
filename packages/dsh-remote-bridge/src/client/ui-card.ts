
import { UI_HTML_MAX_BYTES, type UiState } from '../core/ui.ts'

export type PresentPhase = 'preparing' | 'start' | 'result'

export interface PresentCard {
  readonly html: string
  readonly state: UiState
  readonly title?: string
  readonly height?: number
  readonly key?: string
}

export type PresentRead =
  | { readonly kind: 'card'; readonly card: PresentCard }
  | { readonly kind: 'oversize' }
  | { readonly kind: 'empty' }

interface PresentBlock {
  readonly args?: unknown
  readonly argsRaw?: unknown
  readonly meta?: unknown
}

export type ThemeToken = readonly [name: string, value: string]

export const CARD_THEME_TOKENS = [
  '--dsw-alias-label-primary',
  '--dsw-alias-label-secondary',
  '--dsw-alias-bg-layer-1',
  '--dsw-alias-border-l2',
] as const

export const FRAME_SANDBOX = 'allow-scripts'

// Deny device capabilities explicitly because the sandboxed frame has an opaque origin.
export const FRAME_PERMISSIONS = [
  "camera 'none'",
  "microphone 'none'",
  "geolocation 'none'",
  "clipboard-read 'none'",
].join('; ')

export const FRAME_HEIGHT_CHANNEL = 'dsh-ui-card-height'

export const CARD_DEFAULT_HEIGHT = 320

export const CARD_MIN_HEIGHT = 96
export const CARD_MAX_HEIGHT = 720

function fieldText(args: unknown, name: string): string | undefined {
  if (typeof args === 'string') {
    const parsed = parseJson(args)
    return parsed === undefined ? undefined : fieldText(parsed, name)
  }
  if (typeof args !== 'object' || args === null) return undefined
  const view = args as Record<string, unknown> & { text?: unknown }
  if (typeof view.text === 'function') {
    const read: unknown = (view.text as (key: string) => unknown).call(args, name)
    return typeof read === 'string' ? read : undefined
  }
  const direct = view[name]
  return typeof direct === 'string' ? direct : undefined
}

function fieldValue(args: unknown, name: string): unknown {
  if (typeof args === 'string') {
    const parsed = parseJson(args)
    return parsed === undefined ? undefined : fieldValue(parsed, name)
  }
  if (typeof args !== 'object' || args === null) return undefined
  const view = args as Record<string, unknown> & { value?: unknown }
  if (typeof view.value === 'function') return (view.value as (key: string) => unknown).call(args, name)
  return view[name]
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown
  } catch {
    return undefined
  }
}

function heightOf(raw: unknown): number | undefined {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) return undefined
  return Math.ceil(raw)
}

export function readPresentation(meta: unknown): PresentCard | undefined {
  if (typeof meta !== 'object' || meta === null) return undefined
  const ui = (meta as { ui?: unknown }).ui
  if (typeof ui !== 'object' || ui === null) return undefined
  const record = ui as Record<string, unknown>
  const html = record.html
  if (typeof html !== 'string') return undefined
  const title = record.title
  const key = record.key
  const height = heightOf(record.height)
  return {
    html,
    state: record.state === 'open' ? 'open' : 'settled',
    ...(typeof title === 'string' ? { title } : {}),
    ...(height === undefined ? {} : { height }),
    ...(typeof key === 'string' ? { key } : {}),
  }
}

function argumentCard(block: PresentBlock): PresentCard | undefined {
  const html = fieldText(block.args, 'html') ?? fieldText(block.argsRaw, 'html')
  if (html === undefined) return undefined
  const title = fieldText(block.args, 'title') ?? fieldText(block.argsRaw, 'title')
  const height = heightOf(fieldValue(block.args, 'height') ?? fieldValue(block.argsRaw, 'height'))
  return {
    html,
    state: 'open',
    ...(title === undefined ? {} : { title }),
    ...(height === undefined ? {} : { height }),
  }
}

export function cardHtmlFits(html: string): boolean {
  return new TextEncoder().encode(html).length <= UI_HTML_MAX_BYTES
}

export function presentReadOf(phase: unknown, block: unknown): PresentRead {
  if (typeof block !== 'object' || block === null) return { kind: 'empty' }
  const material = block as PresentBlock
  const card = phase === 'result'
    ? readPresentation(material.meta) ?? settledFromArguments(material)
    : argumentCard(material)
  if (card === undefined) return { kind: 'empty' }
  return cardHtmlFits(card.html) ? { kind: 'card', card } : { kind: 'oversize' }
}

function settledFromArguments(material: PresentBlock): PresentCard | undefined {
  const card = argumentCard(material)
  return card === undefined ? undefined : { ...card, state: 'settled' }
}

export function cardThemeTokens(style: { getPropertyValue(name: string): string }): readonly ThemeToken[] {
  const tokens: ThemeToken[] = []
  for (const name of CARD_THEME_TOKENS) {
    let value = ''
    try {
      value = style.getPropertyValue(name)
    } catch {
      value = ''
    }
    const trimmed = value.trim()
    if (trimmed !== '') tokens.push([name, trimmed])
  }
  return tokens
}

function themeStyle(tokens: readonly ThemeToken[]): string {
  if (tokens.length === 0) return ''
  const body = tokens.map(([name, value]) => `${name}:${value}`).join(';')
  return `<style data-dsh-card-theme>:root{${body}}</style>`
}

// The opaque cross-origin frame cannot be measured by its parent, so it reports its height.









function heightReporter(channel: string): string {
  const parts = [
    '<script data-dsh-card-frame>(function(){',
    'function post(){try{',
    'var d=document.documentElement,b=document.body;',
    'var h=Math.max(d?d.scrollHeight:0,b?b.scrollHeight:0);',
    'if(h>0){parent.postMessage({type:' + JSON.stringify(channel) + ',height:h},"*")}',
    '}catch(e){}}',
    'window.addEventListener("load",post);',
    'document.addEventListener("DOMContentLoaded",post);',
    'try{if(typeof ResizeObserver==="function"){var ro=new ResizeObserver(post);',
    'if(document.documentElement)ro.observe(document.documentElement);',
    'if(document.body)ro.observe(document.body)}}catch(e){}',
    'post()})()</script>',
  ]
  return parts.join('')
}








function injectBefore(html: string, closingTag: string, snippet: string): string {
  if (snippet === '') return html
  const at = html.toLowerCase().lastIndexOf(closingTag)
  return at < 0 ? html + snippet : html.slice(0, at) + snippet + html.slice(at)
}

// Inject before closing tags so added markup never precedes <!doctype html> and triggers quirks mode.











export function frameDocument(html: string, tokens: readonly ThemeToken[], channel: string = FRAME_HEIGHT_CHANNEL): string {
  const style = themeStyle(tokens)
  const withTheme = style === '' ? html : injectBefore(html, '</head>', style)
  return injectBefore(withTheme, '</body>', heightReporter(channel))
}


export type FrameEvent =
  | { readonly kind: 'height'; readonly height: number }

  | { readonly kind: 'interaction' }

// Identify the sender by the owned frame element; the frame origin is opaque.









export function frameEventOf(data: unknown): FrameEvent | undefined {
  if (typeof data !== 'object' || data === null || Array.isArray(data)) return undefined
  const record = data as Record<string, unknown>
  if (record.type === FRAME_HEIGHT_CHANNEL) {
    const height = record.height
    if (typeof height !== 'number' || !Number.isFinite(height) || height <= 0) return undefined
    return { kind: 'height', height: Math.ceil(height) }
  }
  return typeof record.type === 'string' && record.type !== '' ? { kind: 'interaction' } : undefined
}






export function clampCardHeight(height: number): number {
  if (!Number.isFinite(height)) return CARD_DEFAULT_HEIGHT
  return Math.min(CARD_MAX_HEIGHT, Math.max(CARD_MIN_HEIGHT, Math.ceil(height)))
}
