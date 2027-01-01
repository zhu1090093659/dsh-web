import { useState, type ReactNode } from 'react'
import * as uiPrimitives from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots/client'
import css from './browser-screenshot-tool-view.module.css'

const { DisclosureRow } = uiPrimitives

const SCREENSHOT_ICON = (
  <svg width={14} height={14} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.3} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <rect x={2} y={3} width={12} height={10} rx={1.5} />
    <circle cx={6} cy={6.5} r={1.2} />
    <path d="M2.5 11.5l3.2-3 2.4 2.2 2-1.8 3.2 3" />
  </svg>
)

export interface ScreenshotAttachmentRef {
  readonly attachmentId: string
  readonly mediaType: string
  readonly bytes: number
  readonly width: number
  readonly height: number
  readonly name?: string
}

export interface BrowserScreenshotDisclosureState {
  readonly expanded: boolean
  readonly toggle: () => void
}

export type BrowserScreenshotToolViewProps = PropsLocale<'browser-view'> & {
  readonly phase?: unknown
  readonly block?: unknown
  readonly useDisclosure?: () => BrowserScreenshotDisclosureState
  readonly renderFactorySlot?: (name: string, props: Record<string, unknown>) => ReactNode
  readonly loadImage?: (attachment: ScreenshotAttachmentRef) => Promise<string>
  readonly supportsInlineImages?: boolean
}

const IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])

/** Host ui-primitives >=0.4.1-alpha.2 exports `webImagePreviews` alongside `inline: true` layout support. */
export function detectInlineImageSupport(): boolean {
  return typeof (uiPrimitives as Record<string, unknown>).webImagePreviews === 'function'
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null
}

function positiveInt(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : null
}

export interface ParsedScreenshot {
  readonly images: ReadonlyArray<{ readonly attachment: ScreenshotAttachmentRef }>
  readonly url?: string
  readonly title?: string
  readonly fallbackText: string
}

export function parseScreenshotBlock(block: unknown): ParsedScreenshot {
  const root = asRecord(block)
  const content = Array.isArray(root?.content) ? root.content : []
  const images: Array<{ attachment: ScreenshotAttachmentRef }> = []
  const textParts: string[] = []
  for (const item of content) {
    const entry = asRecord(item)
    if (entry === null) continue
    if (entry.type === 'text' && typeof entry.text === 'string') {
      textParts.push(entry.text)
      continue
    }
    if (entry.type !== 'image') continue
    const att = asRecord(entry.attachment)
    if (att === null) continue
    const attachmentId = typeof att.attachmentId === 'string' ? att.attachmentId.trim() : ''
    const mediaType = typeof att.mediaType === 'string' ? att.mediaType.trim().toLowerCase() : ''
    const bytes = positiveInt(att.bytes)
    const width = positiveInt(att.width)
    const height = positiveInt(att.height)
    if (attachmentId === '' || !IMAGE_MIMES.has(mediaType) || bytes === null || width === null || height === null) {
      continue
    }
    const name = typeof att.name === 'string' && att.name.trim() !== '' ? att.name.trim() : undefined
    images.push({
      attachment: {
        attachmentId,
        mediaType,
        bytes,
        width,
        height,
        ...(name !== undefined ? { name } : {}),
      },
    })
  }
  const fallbackText = textParts.join('\n').trim()
  const urlMatch = /^url:\s*(.+)$/m.exec(fallbackText)
  const titleMatch = /^title:\s*(.+)$/m.exec(fallbackText)
  return {
    images,
    ...(urlMatch !== null && urlMatch[1]!.trim() !== '' ? { url: urlMatch[1]!.trim() } : {}),
    ...(titleMatch !== null && titleMatch[1]!.trim() !== '' ? { title: titleMatch[1]!.trim() } : {}),
    fallbackText,
  }
}

export function BrowserScreenshotToolView(props: BrowserScreenshotToolViewProps): ReactNode {
  const { t, phase, block, useDisclosure, renderFactorySlot, loadImage } = props
  const [localExpanded, setLocalExpanded] = useState(false)
  const hostDisclosure = useDisclosure?.()
  const expanded = hostDisclosure !== undefined ? hostDisclosure.expanded : localExpanded
  const toggle = hostDisclosure !== undefined ? hostDisclosure.toggle : () => { setLocalExpanded(prev => !prev) }
  const blockRecord = asRecord(block)
  const isRunning = phase === 'preparing' || phase === 'start' || (blockRecord !== null && blockRecord.kind === undefined)
  const parsed = parseScreenshotBlock(block)
  const firstImage = parsed.images[0]?.attachment
  const inlineSupported = props.supportsInlineImages ?? detectInlineImageSupport()
  const canRenderImages = parsed.images.length > 0 && typeof renderFactorySlot === 'function' && typeof loadImage === 'function'

  const dimsText = firstImage !== undefined ? `${firstImage.width}x${firstImage.height}` : undefined
  const headerAccessory = !expanded && canRenderImages
    ? (inlineSupported
      ? (
        <span className={css.inlinePreview}>
          {renderFactorySlot('conversation.images.content', {
            images: parsed.images,
            loadImage,
            align: 'start',
            inline: true,
          })}
        </span>
      )
      : (dimsText !== undefined ? <span className={css.dims}>{dimsText}</span> : undefined))
    : undefined

  const metaLine = firstImage !== undefined
    ? t('tool.screenshot.meta', { width: firstImage.width, height: firstImage.height, bytes: firstImage.bytes })
    : undefined

  const title = isRunning
    ? t('tool.screenshot.capturing')
    : t('tool.screenshot.title')

  return (
    <DisclosureRow
      icon={SCREENSHOT_ICON}
      title={title}
      running={isRunning}
      open={expanded}
      expandable
      expandOnRowClick
      keepContentWhenOpen
      onToggle={toggle}
      collapsedContent={(parsed.title ?? parsed.url) !== undefined ? <span>{parsed.title ?? parsed.url}</span> : undefined}
      headerAccessory={headerAccessory}
    >
      <div className={css.body}>
        {canRenderImages && renderFactorySlot('conversation.images.content', {
          images: parsed.images,
          loadImage,
          align: 'start',
        })}
        {(parsed.title !== undefined || parsed.url !== undefined || metaLine !== undefined) && (
          <div className={css.meta}>
            {parsed.title !== undefined && <span>{parsed.title}</span>}
            {parsed.url !== undefined && <span>{parsed.url}</span>}
            {metaLine !== undefined && <span>{metaLine}</span>}
          </div>
        )}
        {parsed.images.length === 0 && parsed.fallbackText !== '' && (
          <pre className={css.fallback}>{parsed.fallbackText}</pre>
        )}
      </div>
    </DisclosureRow>
  )
}
