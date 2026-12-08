import { useCallback, useEffect, useId, useRef, useState } from 'react'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { PairCopyState, PairPanelProps, PairPanelState } from './PairPanel.tsx'
import type { PairTokenOutcome } from './pair-token.ts'

const COPY_FEEDBACK_MS = 1_500
const TICK_MS = 1_000
const EXIT_TIMEOUT_MS = 260

type Presence = 'closed' | 'open' | 'closing'

function panelStateOf(outcome: PairTokenOutcome, issuedAt: number): PairPanelState {
  switch (outcome.kind) {
    case 'ok':
      return {
        kind: 'ready',
        token: outcome.token,
        issuedAt,
        expiresAt: outcome.expiresAt,
        origin: outcome.origin,
        originSource: outcome.originSource,
        pairingUrl: outcome.pairingUrl,
      }
    case 'forbidden': return { kind: 'forbidden' }
    case 'unreachable': return { kind: 'unreachable' }
    case 'failed': return { kind: 'failed', status: outcome.status }
  }
}

export interface UsePairPanelArgs {
  read: () => Promise<PairTokenOutcome>
  copy: (text: string) => Promise<boolean>
  t: PropsLocale<'remote-bridge'>['t']
}

export interface UsePairPanelResult {
  panelId: string
  showing: boolean
  openPanel: () => void
  panelProps: PairPanelProps
}

export function usePairPanel({ read, copy, t }: UsePairPanelArgs): UsePairPanelResult {
  const [presence, setPresence] = useState<Presence>('closed')
  const [state, setState] = useState<PairPanelState>({ kind: 'reading' })
  const [copyState, setCopyState] = useState<PairCopyState>('idle')
  const [now, setNow] = useState<number>(() => Date.now())
  const panelId = useId()
  const generation = useRef(0)
  const copyTimer = useRef<number | undefined>(undefined)

  const mint = useCallback((): void => {
    const request = ++generation.current
    setState({ kind: 'reading' })
    void read().then((outcome) => {
      if (request !== generation.current) return
      const issuedAt = Date.now()
      setNow(issuedAt)
      setState(panelStateOf(outcome, issuedAt))
    })
  }, [read])

  const openPanel = useCallback((): void => {
    setPresence('open')
    setCopyState('idle')
    mint()
  }, [mint])

  const requestClose = useCallback((): void => {
    generation.current += 1
    setPresence((current) => (current === 'closed' ? 'closed' : 'closing'))
  }, [])

  const finishClose = useCallback((): void => {
    setPresence((current) => (current === 'closing' ? 'closed' : current))
  }, [])

  const closing = presence === 'closing'
  const showing = presence !== 'closed'

  useEffect(() => {
    if (!closing) return
    const timer = window.setTimeout(() => { finishClose() }, EXIT_TIMEOUT_MS)
    return () => { window.clearTimeout(timer) }
  }, [closing, finishClose])

  useEffect(() => {
    if (presence !== 'open' || state.kind !== 'ready') return
    const deadline = state.expiresAt
    const timer = window.setInterval(() => {
      const current = Date.now()
      setNow(current)
      if (current >= deadline) window.clearInterval(timer)
    }, TICK_MS)
    return () => { window.clearInterval(timer) }
  }, [presence, state])

  useEffect(() => () => {
    if (copyTimer.current !== undefined) window.clearTimeout(copyTimer.current)
  }, [])

  const handleCopy = useCallback((payload: string): void => {
    void copy(payload).then((ok) => {
      setCopyState(ok ? 'copied' : 'failed')
      if (copyTimer.current !== undefined) window.clearTimeout(copyTimer.current)
      copyTimer.current = window.setTimeout(() => {
        copyTimer.current = undefined
        setCopyState('idle')
      }, COPY_FEEDBACK_MS)
    })
  }, [copy])

  return {
    panelId,
    showing,
    openPanel,
    panelProps: {
      id: panelId,
      t,
      state,
      now,
      host: window.location.host,
      copy: copyState,
      showing,
      closing,
      onClose: requestClose,
      onExited: finishClose,
      onRefresh: mint,
      onCopy: handleCopy,
    },
  }
}
