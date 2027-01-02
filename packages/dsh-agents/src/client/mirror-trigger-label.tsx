import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { createPortal } from 'react-dom'
import type { MentionStateCache } from './agent-mention.ts'
import type { AgentsTransport } from './host-api.ts'
import { AgentModelMenuPane, mirrorLabelText, subscribeMirrorInvalidation } from './model-menu.tsx'
import type { AgentTargetStore } from './native-mirror.ts'
import type { MirrorBridge } from './native-mirror.ts'
import type { SessionFacesStore } from './session-faces.ts'
import { t } from './locales.ts'
import css from './model-menu.module.css'

export interface MirrorTriggerMenuProps {
  readonly faces: SessionFacesStore
  readonly cache: MentionStateCache
  readonly targets?: AgentTargetStore
  readonly getCwd: (sessionId: string | undefined) => string | undefined
  readonly ensureSessionListed: (sessionId: string) => Promise<void>
}

export interface MirrorTriggerLabelBridgeProps {
  readonly sessionId?: string
  readonly bridge: MirrorBridge
  readonly transport?: AgentsTransport
  readonly menu?: MirrorTriggerMenuProps
}

const MIRROR_CAPTION_ATTR = 'data-dsh-agents-mirror-caption'

interface TriggerRect {
  readonly rightOffset: number
  readonly top: number
  readonly height: number
  readonly maxWidth: number
  readonly fontSize: string
  readonly color: string
}

// The native model label slot renders our [data-dsh-part="mirror-model-label"] inside the official trigger label span.
function modelTriggerSpansIn(root: ParentNode): HTMLElement[] {
  const out: HTMLElement[] = []
  for (const marker of root.querySelectorAll('[data-dsh-part="mirror-model-label"]')) {
    const slot = marker.closest('[data-slot="conversation.input.model.label"]')
    const label = slot?.parentElement ?? marker.parentElement
    if (label === null || !(label instanceof HTMLElement)) continue
    const button = label.closest('button')
    if (button !== null && button.getAttribute('aria-haspopup') === 'menu' && label.getBoundingClientRect().width > 0) out.push(label)
  }
  return out
}

/** Locate the unique model trigger belonging to this bridge's conversation subtree; never guess across sibling panes. */
function findScopedModelTriggerSpan(anchor: HTMLElement | null): HTMLElement | undefined {
  if (anchor === null || typeof document === 'undefined') return undefined
  for (let el = anchor.parentElement; el !== null; el = el.parentElement) {
    const spans = modelTriggerSpansIn(el)
    if (spans.length === 1) return spans[0]
    if (spans.length > 1) return undefined
    if (el === document.body) break
  }
  return undefined
}

function safeLeftBound(button: HTMLButtonElement | null, box: DOMRect): number {
  if (button === null) return box.left
  const btnBox = button.getBoundingClientRect()
  const scope = button.closest('[data-composer-card]') ?? button.parentElement
  if (scope === null) return box.left
  let maxRightBefore = 0
  for (const other of scope.querySelectorAll('button')) {
    if (other === button) continue
    const r = other.getBoundingClientRect()
    if (r.width > 0 && r.right <= btnBox.left - 2 && r.top < box.top + box.height && r.bottom > box.top) maxRightBefore = Math.max(maxRightBefore, r.right)
  }
  return maxRightBefore > 0 ? maxRightBefore + 8 : box.left
}

export function MirrorTriggerLabelBridge({ sessionId, bridge, transport, menu }: MirrorTriggerLabelBridgeProps): ReactNode {
  const [label, setLabel] = useState('Harness')
  const [open, setOpen] = useState(false)
  const [rect, setRect] = useState<TriggerRect | undefined>(undefined)
  const [, setBridgeTick] = useState(0)
  const anchorRef = useRef<HTMLSpanElement | null>(null)
  const buttonRef = useRef<HTMLButtonElement | null>(null)
  const popoverRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => bridge.subscribe(() => setBridgeTick(tick => tick + 1)), [bridge])
  const isMirror = sessionId !== undefined && bridge.isMirrorSessionId(sessionId)

  useEffect(() => {
    if (!isMirror) setOpen(false)
  }, [isMirror])

  useEffect(() => {
    if (!isMirror || sessionId === undefined || transport === undefined) return
    let active = true
    const load = async (): Promise<void> => {
      try {
        const view = await transport.nativeMirrorStatus({ localSessionId: sessionId })
        if (active) setLabel(mirrorLabelText(view))
      } catch { /* Keep previous label on transient transport errors. */ }
    }
    void load()
    const unsubscribe = subscribeMirrorInvalidation((changed) => { if (changed === sessionId) void load() })
    const onFocus = (): void => { void load() }
    window.addEventListener('focus', onFocus)
    return () => { active = false; unsubscribe(); window.removeEventListener('focus', onFocus) }
  }, [isMirror, sessionId, transport])

  useLayoutEffect(() => {
    if (!isMirror || typeof document === 'undefined') return
    let bound: { el: HTMLElement; prevColor: string; captions: HTMLElement[] } | undefined
    const release = (value: typeof bound): void => {
      if (value === undefined) return
      value.el.style.color = value.prevColor
      for (const caption of value.captions) caption.removeAttribute(MIRROR_CAPTION_ATTR)
    }
    let raf = 0
    const measure = (): void => {
      const span = findScopedModelTriggerSpan(anchorRef.current)
      if (span !== bound?.el) {
        release(bound)
        bound = span === undefined ? undefined : { el: span, prevColor: span.style.color, captions: [] }
      }
      if (bound === undefined) { setRect(prev => prev === undefined ? prev : undefined); return }
      const button = bound.el.closest('button')
      if (button !== null) {
        // The host effort caption is the only text-only direct span beside the label span.
        for (const child of Array.from(button.children)) {
          if (!(child instanceof HTMLElement) || child === bound.el) continue
          if (child.tagName !== 'SPAN' || child.children.length > 0) continue
          if ((child.textContent ?? '').trim() === '') continue
          if (!bound.captions.includes(child)) bound.captions.push(child)
          if (!child.hasAttribute(MIRROR_CAPTION_ATTR)) child.setAttribute(MIRROR_CAPTION_ATTR, '')
        }
      }
      const computed = getComputedStyle(button ?? bound.el)
      if (bound.el.style.color !== 'transparent') bound.el.style.color = 'transparent'
      const box = bound.el.getBoundingClientRect()
      if (box.width <= 0) { setRect(prev => prev === undefined ? prev : undefined); return }
      const safeLeft = safeLeftBound(button, box)
      const next: TriggerRect = {
        rightOffset: Math.max(0, window.innerWidth - box.right),
        top: Math.round(box.top),
        height: Math.max(24, Math.round(box.height)),
        maxWidth: Math.max(48, Math.min(360, Math.round(box.right - safeLeft))),
        fontSize: computed.fontSize,
        color: computed.color,
      }
      setRect(prev => prev !== undefined
        && prev.rightOffset === next.rightOffset && prev.top === next.top && prev.height === next.height
        && prev.maxWidth === next.maxWidth && prev.fontSize === next.fontSize && prev.color === next.color ? prev : next)
    }
    const schedule = (): void => {
      if (raf !== 0) return
      raf = requestAnimationFrame(() => { raf = 0; measure() })
    }
    measure()
    const observer = new MutationObserver((records) => {
      if (records.some(record => !(record.target instanceof Element && record.target.closest('[data-dsh-part="mirror-trigger-label"], [data-dsh-part="mirror-switcher-popover"]') !== null))) schedule()
    })
    observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['class', 'style', 'aria-expanded'] })
    window.addEventListener('resize', schedule)
    document.addEventListener('scroll', schedule, true)
    return () => {
      if (raf !== 0) cancelAnimationFrame(raf)
      observer.disconnect()
      window.removeEventListener('resize', schedule)
      document.removeEventListener('scroll', schedule, true)
      release(bound)
    }
  }, [isMirror, sessionId])

  useEffect(() => {
    if (!open) return
    const onPointerDown = (event: PointerEvent): void => {
      const target = event.target
      if (!(target instanceof Node)) return
      if (popoverRef.current?.contains(target) === true || buttonRef.current?.contains(target) === true) return
      setOpen(false)
    }
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') setOpen(false)
    }
    document.addEventListener('pointerdown', onPointerDown, true)
    document.addEventListener('keydown', onKeyDown, true)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true)
      document.removeEventListener('keydown', onKeyDown, true)
    }
  }, [open])

  if (!isMirror) return null

  return (
    <>
      <span ref={anchorRef} data-dsh-part="mirror-trigger-anchor" style={{ display: 'none' }} />
      {rect !== undefined && typeof document !== 'undefined' ? createPortal(
        <>
          <button
            ref={buttonRef}
            type="button"
            className={css.triggerMirrorButton}
            data-dsh-plugin="agents"
            data-dsh-part="mirror-trigger-label"
            aria-expanded={open}
            title={label}
            style={{
              right: rect.rightOffset,
              top: rect.top,
              height: rect.height,
              maxWidth: rect.maxWidth,
              fontSize: rect.fontSize,
              color: rect.color,
            }}
            onClick={() => setOpen(prev => !prev)}
          >
            <span className={css.triggerMirrorText}>{label}</span>
          </button>
          {open ? (
            <div
              ref={popoverRef}
              className={css.triggerMirrorPopover}
              data-dsh-plugin="agents"
              data-dsh-part="mirror-switcher-popover"
              role="dialog"
              aria-label={t('modelMenu.runtimeTitle')}
              style={{ bottom: Math.max(8, Math.round(window.innerHeight - rect.top) + 8), right: Math.max(8, rect.rightOffset - 12) }}
            >
              {transport !== undefined && menu !== undefined ? (
                <div className={css.triggerMirrorPaneScroll}>
                  <AgentModelMenuPane
                    sessionId={sessionId}
                    transport={transport}
                    faces={menu.faces}
                    cache={menu.cache}
                    bridge={bridge}
                    {...(menu.targets !== undefined ? { targets: menu.targets } : {})}
                    getCwd={menu.getCwd}
                    ensureSessionListed={menu.ensureSessionListed}
                    dismiss={() => setOpen(false)}
                  />
                </div>
              ) : null}
            </div>
          ) : null}
        </>,
        document.body,
      ) : null}
    </>
  )
}
