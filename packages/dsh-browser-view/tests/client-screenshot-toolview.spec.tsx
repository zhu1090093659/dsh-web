// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { BrowserScreenshotToolView, parseScreenshotBlock } from '../src/client/BrowserScreenshotToolView.tsx'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots/client'
import { zh } from '../src/client/locales.ts'

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined
}

const t = ((key: string, params?: Record<string, unknown>): string => {
  let text: string = (zh as Record<string, string>)[key] ?? key
  if (params !== undefined) {
    for (const [k, v] of Object.entries(params)) text = text.replaceAll(`{${k}}`, String(v))
  }
  return text
}) as unknown as PropsLocale<'browser-view'>['t']

const VALID_IMAGE = {
  attachmentId: 'shot-1',
  mediaType: 'image/png',
  bytes: 2048,
  width: 1280,
  height: 720,
}

let mountedRoot: Root | null = null
let hostEl: HTMLDivElement | null = null

afterEach(() => {
  if (mountedRoot !== null) {
    act(() => { mountedRoot?.unmount() })
    mountedRoot = null
  }
  hostEl?.remove()
  hostEl = null
})

function renderView(props: Parameters<typeof BrowserScreenshotToolView>[0]) {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  hostEl = document.createElement('div')
  document.body.appendChild(hostEl)
  mountedRoot = createRoot(hostEl)
  act(() => { mountedRoot?.render(createElement(BrowserScreenshotToolView, props)) })
  return hostEl
}

describe('browser_screenshot toolview', () => {
  it('user parses valid attachment images and envelope metadata while dropping invalid entries', () => {
    // Given a screenshot tool result containing one valid image, one invalid image, and metadata text
    // When parsing the block
    const parsed = parseScreenshotBlock({
      kind: 'tool-result',
      content: [
        { type: 'image', attachment: VALID_IMAGE },
        { type: 'image', attachment: { ...VALID_IMAGE, attachmentId: 'bad', bytes: 0 } },
        { type: 'text', text: '<content>\nurl: https://example.com\ntitle: Example Home\n</content>' },
      ],
    })
    // Then only the valid image and extracted url/title survive
    expect(parsed.images).toEqual([{ attachment: VALID_IMAGE }])
    expect(parsed.url).toBe('https://example.com')
    expect(parsed.title).toBe('Example Home')
  })

  it('user sees inline preview in the collapsed header and full gallery when expanded', () => {
    // Given a settled screenshot block and a factory renderer marking inline occurrences
    const loadImage = vi.fn(async () => 'blob:shot-1')
    const renderFactorySlot = vi.fn((_name: string, props: Record<string, unknown>) =>
      createElement('span', { 'data-testid': 'gallery', 'data-inline': props.inline === true ? 'yes' : 'no' }, 'img'))
    const block = {
      kind: 'tool-result',
      content: [
        { type: 'image', attachment: VALID_IMAGE },
        { type: 'text', text: 'url: https://example.com\ntitle: Example' },
      ],
    }

    // When rendered collapsed
    const collapsedEl = renderView({ t, phase: 'result', block, loadImage, renderFactorySlot })
    // Then headerAccessory renders conversation.images.content with inline: true and no dimensions fallback
    expect(renderFactorySlot).toHaveBeenCalledWith('conversation.images.content', {
      images: [{ attachment: VALID_IMAGE }],
      loadImage,
      align: 'start',
      inline: true,
    })
    expect(collapsedEl.querySelector('[data-disclosure-header] [data-testid="gallery"]')?.getAttribute('data-inline')).toBe('yes')
    expect(collapsedEl.querySelector('[data-disclosure-header]')?.textContent).not.toContain('1280x720')

    // When expanded through host disclosure
    renderFactorySlot.mockClear()
    act(() => { mountedRoot?.unmount() })
    const expandedEl = renderView({
      t,
      phase: 'result',
      block,
      loadImage,
      renderFactorySlot,
      useDisclosure: () => ({ expanded: true, toggle: () => {} }),
    })
    // Then the expanded body renders the gallery without inline layout
    expect(renderFactorySlot).toHaveBeenCalledWith('conversation.images.content', {
      images: [{ attachment: VALID_IMAGE }],
      loadImage,
      align: 'start',
    })
    expect(expandedEl.querySelector('[data-testid="gallery"]')?.getAttribute('data-inline')).toBe('no')
  })
})
