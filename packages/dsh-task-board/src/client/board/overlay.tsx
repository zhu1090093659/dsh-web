import { useCallback, useEffect, useRef, useState, type MouseEvent } from 'react'

export const OVERLAY_EXIT_MS = 140

export type OverlayPhase = 'open' | 'closing'

export interface OverlayPresence {
  mounted: boolean
  phase: OverlayPhase
}

export function usePresence(open: boolean, exitMs: number = OVERLAY_EXIT_MS): OverlayPresence {
  const [presence, setPresence] = useState<OverlayPresence>(
    () => ({ mounted: open, phase: open ? 'open' : 'closing' }),
  )
  useEffect(() => {
    if (open) {
      setPresence(current => (current.mounted && current.phase === 'open' ? current : { mounted: true, phase: 'open' }))
      return
    }
    setPresence(current => (current.mounted ? { mounted: true, phase: 'closing' } : current))
    const timer = setTimeout(() => { setPresence({ mounted: false, phase: 'closing' }) }, exitMs)
    return () => { clearTimeout(timer) }
  }, [open, exitMs])
  return presence
}

const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]), textarea:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])'

const MODAL_STACK: symbol[] = []

function topMostDialog(): symbol | undefined {
  return MODAL_STACK[MODAL_STACK.length - 1]
}

export interface DialogHandle<T extends HTMLElement> {
  attach: (node: T | null) => void
  onMouseDown: (event: MouseEvent<HTMLElement>) => void
}

export function useDialog<T extends HTMLElement>(onClose: () => void, phase: OverlayPhase): DialogHandle<T> {
  const nodeRef = useRef<T | null>(null)
  const openerRef = useRef<HTMLElement | null>(null)
  const [attached, setAttached] = useState(false)
  const closeRef = useRef(onClose)
  closeRef.current = onClose
  const [token] = useState(() => Symbol('board-dialog'))

  const attach = useCallback((node: T | null): void => {
    nodeRef.current = node
    setAttached(node !== null)
  }, [])

  useEffect(() => {
    if (!attached) return
    const opener = document.activeElement
    openerRef.current = opener instanceof HTMLElement ? opener : null
    const node = nodeRef.current
    if (node === null) return
    if (opener instanceof HTMLElement && node.contains(opener)) return
    const target = node.querySelector<HTMLElement>('[data-dsh-autofocus]')
    ;(target ?? node).focus()
  }, [attached])

  useEffect(() => {
    MODAL_STACK.push(token)
    return () => {
      const index = MODAL_STACK.indexOf(token)
      if (index >= 0) MODAL_STACK.splice(index, 1)
      const restore = openerRef.current
      if (restore !== null && restore.isConnected) restore.focus()
    }
  }, [token])

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (topMostDialog() !== token) return
      if (event.key === 'Escape') {
        if (phase === 'closing') return
        event.stopPropagation()
        closeRef.current()
        return
      }
      if (event.key !== 'Tab') return
      const node = nodeRef.current
      if (node === null) return
      const focusable = Array.from(node.querySelectorAll<HTMLElement>(FOCUSABLE))
      if (focusable.length === 0) return
      const first = focusable[0]
      const last = focusable[focusable.length - 1]
      const active = document.activeElement
      if (event.shiftKey) {
        if (active === first || active === node) {
          event.preventDefault()
          last.focus()
        }
        return
      }
      if (active === last) {
        event.preventDefault()
        first.focus()
      }
    }
    document.addEventListener('keydown', onKeyDown, true)
    return () => { document.removeEventListener('keydown', onKeyDown, true) }
  }, [phase, token])

  const onMouseDown = useCallback((event: MouseEvent<HTMLElement>): void => {
    if (event.target === event.currentTarget) closeRef.current()
  }, [])

  return { attach, onMouseDown }
}
