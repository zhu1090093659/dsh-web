import { useEffect, useMemo, useRef, useState } from 'react'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots/client'
import {
  CARD_DEFAULT_HEIGHT,
  FRAME_HEIGHT_CHANNEL,
  FRAME_PERMISSIONS,
  FRAME_SANDBOX,
  cardThemeTokens,
  clampCardHeight,
  frameDocument,
  frameEventOf,
  presentReadOf,
  type ThemeToken,
} from './ui-card.ts'
import { PLUGIN_ATTR } from './semantic.ts'
import css from './ui-present.module.css'

export type UiPresentRowProps = PropsLocale<'remote-bridge'> & {
  readonly phase?: unknown
  readonly block?: unknown
}

function readThemeTokens(): readonly ThemeToken[] {
  try {
    return cardThemeTokens(getComputedStyle(document.documentElement))
  } catch {
    return []
  }
}

export function UiPresentRow({ phase, block, t }: UiPresentRowProps) {
  const read = useMemo(() => presentReadOf(phase, block), [phase, block])
  const card = read.kind === 'card' ? read.card : undefined
  const frame = useRef<HTMLIFrameElement | null>(null)
  const [tokens, setTokens] = useState<readonly ThemeToken[]>(readThemeTokens)
  const [measured, setMeasured] = useState<number | undefined>(undefined)
  const [interacted, setInteracted] = useState(false)

  useEffect(() => {
    let media: MediaQueryList | undefined
    try {
      media = window.matchMedia('(prefers-color-scheme: dark)')
    } catch {
      return
    }
    const sync = (): void => { setTokens(readThemeTokens()) }
    if (typeof media.addEventListener === 'function') {
      media.addEventListener('change', sync)
      return () => { media.removeEventListener('change', sync) }
    }
    media.addListener(sync)
    return () => { media.removeListener(sync) }
  }, [])

  const html = card?.html
  useEffect(() => {
    setMeasured(undefined)
    setInteracted(false)
  }, [html])

  useEffect(() => {
    const onMessage = (event: MessageEvent): void => {
      const element = frame.current
      // Trust the owned frame element because the sandboxed frame has an opaque origin.
      if (element === null || element.contentWindow === null || event.source !== element.contentWindow) return
      const frameEvent = frameEventOf(event.data)
      if (frameEvent === undefined) return
      if (frameEvent.kind === 'height') {
        setMeasured(clampCardHeight(frameEvent.height))
        return
      }
      setInteracted(true)
    }
    window.addEventListener('message', onMessage)
    return () => { window.removeEventListener('message', onMessage) }
  }, [])

  const srcdoc = useMemo(
    () => (card === undefined ? '' : frameDocument(card.html, tokens, FRAME_HEIGHT_CHANNEL)),
    [card, tokens],
  )

  if (card === undefined) {
    return (
      <div className={css.row} data-dsh-plugin={PLUGIN_ATTR} data-tone={read.kind}>
        <p className={css.notice} role="status">{read.kind === 'oversize' ? t('card.oversize') : t('card.empty')}</p>
      </div>
    )
  }

  const height = measured ?? clampCardHeight(card.height ?? CARD_DEFAULT_HEIGHT)

  return (
    <section className={css.card} data-dsh-plugin={PLUGIN_ATTR} data-state={card.state}>
      <header className={css.head}>
        {card.title !== undefined && <span className={css.title}>{card.title}</span>}
        <span className={css.badge}>{card.state === 'open' ? t('card.waiting') : t('card.settled')}</span>
      </header>
      <iframe
        ref={frame}
        className={css.frame}
        style={{ height: `${height}px` }}
        title={card.title ?? t('card.frameLabel')}
        srcDoc={srcdoc}
        sandbox={FRAME_SANDBOX}
        allow={FRAME_PERMISSIONS}
        referrerPolicy="no-referrer"
      />
      <p className={css.notice} role="status">
        {interacted ? t('card.interacted') : t('card.answerOnPhone')}
      </p>
    </section>
  )
}
