import { useCallback, useEffect, useId, useRef, useState } from 'react'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { PairCopyState, PairPanelProps, PairPanelState, StandalonePanelView } from './PairPanel.tsx'
import type { PairTokenOutcome } from './pair-token.ts'
import {
  postStandaloneAction,
  readStandaloneStatus,
  type StandaloneActionKind,
  type StandaloneActionOutcome,
  type StandaloneProviderKind,
  type StandalonePublicState,
  type StandaloneStatusOutcome,
} from './standalone-api.ts'

const COPY_FEEDBACK_MS = 1_500
const TICK_MS = 1_000
const EXIT_TIMEOUT_MS = 260
const STANDALONE_POLL_MS = 2_000

type Presence = 'closed' | 'open' | 'closing'

export function isLoopbackPageHostname(hostname: string): boolean {
  const normalized = hostname.trim().toLowerCase()
  return normalized === '127.0.0.1' || normalized === 'localhost' || normalized === '[::1]' || normalized === '::1'
}

export interface UsePairPanelStandaloneDeps {
  readonly readStatus?: () => Promise<StandaloneStatusOutcome>
  readonly runAction?: (action: StandaloneActionKind, body: Record<string, unknown>) => Promise<StandaloneActionOutcome>
}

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
        ...(outcome.relayProvider === undefined ? {} : { relayProvider: outcome.relayProvider }),
        ...(outcome.standaloneOrigin === undefined ? {} : { standaloneOrigin: outcome.standaloneOrigin }),
        ...(outcome.standaloneReady === undefined ? {} : { standaloneReady: outcome.standaloneReady }),
      }
    case 'forbidden': return { kind: 'forbidden' }
    case 'unreachable': return { kind: 'unreachable' }
    case 'failed': return { kind: 'failed', status: outcome.status }
  }
}

function statusOriginOf(status: StandalonePublicState | undefined): string {
  return status?.active?.publicOrigin ?? status?.staged?.publicOrigin ?? status?.pending?.publicOrigin ?? ''
}

export interface UsePairPanelArgs {
  read: () => Promise<PairTokenOutcome>
  copy: (text: string) => Promise<boolean>
  t: PropsLocale<'remote-bridge'>['t']
  standalone?: UsePairPanelStandaloneDeps
}

export interface UsePairPanelResult {
  panelId: string
  showing: boolean
  openPanel: () => void
  panelProps: PairPanelProps
}

export function usePairPanel({ read, copy, t, standalone }: UsePairPanelArgs): UsePairPanelResult {
  const [presence, setPresence] = useState<Presence>('closed')
  const [state, setState] = useState<PairPanelState>({ kind: 'reading' })
  const [copyState, setCopyState] = useState<PairCopyState>('idle')
  const [now, setNow] = useState<number>(() => Date.now())
  const [standaloneState, setStandaloneState] = useState<StandalonePublicState | undefined>(undefined)
  const [selectedProvider, setSelectedProvider] = useState<StandaloneProviderKind>('official')
  const [originDraft, setOriginDraft] = useState('')
  const [inviteDraft, setInviteDraft] = useState('')
  const [standaloneBusy, setStandaloneBusy] = useState(false)
  const [actionError, setActionError] = useState<{ readonly code: string; readonly detail?: string } | undefined>(undefined)
  const [releaseNotice, setReleaseNotice] = useState(false)
  const [confirmSwitchOpen, setConfirmSwitchOpen] = useState(false)
  const [confirmUnbindOpen, setConfirmUnbindOpen] = useState(false)
  const [switchAcknowledged, setSwitchAcknowledged] = useState(false)
  const [unbindAcknowledged, setUnbindAcknowledged] = useState(false)
  const panelId = useId()
  const generation = useRef(0)
  const actionGen = useRef(0)
  const closeSeqRef = useRef(0)
  const inFlightStageRef = useRef<{ promise: Promise<{ outcome: StandaloneActionOutcome; current: boolean }> } | null>(null)
  const copyTimer = useRef<number | undefined>(undefined)
  const busyRef = useRef(false)
  const providerTouched = useRef(false)
  const originTouched = useRef(false)

  const readStatus = standalone?.readStatus ?? readStandaloneStatus
  const runAction = standalone?.runAction ?? postStandaloneAction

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

  const applySnapshot = useCallback((next: StandalonePublicState, forceDrafts: boolean): void => {
    setStandaloneState(next)
    if (forceDrafts || !providerTouched.current) setSelectedProvider(next.provider)
    if (forceDrafts || !originTouched.current) setOriginDraft(statusOriginOf(next))
  }, [])

  const refreshStandalone = useCallback(async (forceDrafts: boolean): Promise<StandalonePublicState | undefined> => {
    let outcome: StandaloneStatusOutcome
    try { outcome = await readStatus() } catch { outcome = { kind: 'unreachable' } }
    if (outcome.kind === 'ok' && !busyRef.current) {
      applySnapshot(outcome.state, forceDrafts)
      return outcome.state
    }
    return undefined
  }, [applySnapshot, readStatus])

  const openPanel = useCallback((): void => {
    providerTouched.current = false
    originTouched.current = false
    busyRef.current = false
    actionGen.current += 1
    setStandaloneBusy(false)
    setActionError(undefined)
    setReleaseNotice(false)
    setInviteDraft('')
    setConfirmSwitchOpen(false)
    setConfirmUnbindOpen(false)
    setSwitchAcknowledged(false)
    setUnbindAcknowledged(false)
    setSelectedProvider(standaloneState?.provider ?? 'official')
    setOriginDraft(statusOriginOf(standaloneState))
    setPresence('open')
    setCopyState('idle')
    mint()
    void refreshStandalone(false)
  }, [mint, refreshStandalone, standaloneState])

  const requestClose = useCallback((): void => {
    generation.current += 1
    actionGen.current += 1
    closeSeqRef.current += 1
    setInviteDraft('')
    if (standaloneState?.staged !== undefined || standaloneState?.pending !== undefined) {
      void Promise.resolve().then(async () => { await runAction('cancel', {}) }).catch(() => undefined)
    }
    setPresence((current) => (current === 'closed' ? 'closed' : 'closing'))
  }, [runAction, standaloneState?.pending, standaloneState?.staged])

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

  const shouldPollStandalone = presence === 'open' && (
    selectedProvider === 'standalone-v1'
    || standaloneState?.provider === 'standalone-v1'
    || standaloneState?.staged !== undefined
  )
  useEffect(() => {
    if (!shouldPollStandalone) return
    const timer = window.setInterval(() => { void refreshStandalone(false) }, STANDALONE_POLL_MS)
    return () => { window.clearInterval(timer) }
  }, [refreshStandalone, shouldPollStandalone])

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

  const selectProvider = useCallback((next: StandaloneProviderKind): void => {
    providerTouched.current = true
    setSelectedProvider(next)
    setActionError(undefined)
    setConfirmSwitchOpen(false)
    setConfirmUnbindOpen(false)
    if (next === 'standalone-v1' && standaloneState === undefined) void refreshStandalone(false)
  }, [refreshStandalone, standaloneState])

  const changeOrigin = useCallback((value: string): void => {
    originTouched.current = true
    setOriginDraft(value)
    setActionError(undefined)
  }, [])

  const changeInvite = useCallback((value: string): void => {
    setInviteDraft(value)
    setActionError(undefined)
  }, [])

  const executeAction = useCallback(async (
    action: StandaloneActionKind,
    body: Record<string, unknown>,
  ): Promise<{ outcome: StandaloneActionOutcome; current: boolean }> => {
    if (busyRef.current) return { outcome: { kind: 'unreachable' }, current: false }
    busyRef.current = true
    setStandaloneBusy(true)
    setActionError(undefined)
    setReleaseNotice(false)
    const token = ++actionGen.current
    let outcome: StandaloneActionOutcome
    try { outcome = await runAction(action, body) } catch { outcome = { kind: 'unreachable' } }
    const current = token === actionGen.current
    if (current) {
      busyRef.current = false
      setStandaloneBusy(false)
    }
    return { outcome, current }
  }, [runAction])

  const loopbackPage = isLoopbackPageHostname(window.location.hostname)

  const stageStandalone = useCallback((): void => {
    if (!isLoopbackPageHostname(window.location.hostname)) {
      setInviteDraft('')
      setActionError({ code: 'forbidden' })
      return
    }
    const closeSeqAtStart = closeSeqRef.current
    void (async () => {
      const tracked = { promise: executeAction('stage', { publicOrigin: originDraft.trim(), invite: inviteDraft }) }
      inFlightStageRef.current = tracked
      setInviteDraft('')
      const { outcome, current } = await tracked.promise
      const stillOwner = inFlightStageRef.current === tracked
      if (stillOwner) inFlightStageRef.current = null
      if (!current) {
        // Close (or disposal of this draft) happened while stage was still in flight: cancel ONLY this stage's draft
        // once stage settles, never touching committed binding and never cancelling a newer stage started later.
        if (closeSeqRef.current !== closeSeqAtStart && stillOwner) {
          const mayHaveDraft = outcome.kind === 'ok'
            || (outcome.kind === 'rejected' && (outcome.state?.staged !== undefined || outcome.state?.pending !== undefined))
          if (mayHaveDraft) void runAction('cancel', {}).catch(() => undefined)
        }
        return
      }
      if (outcome.kind === 'ok') {
        setInviteDraft('')
        if (outcome.state !== undefined) applySnapshot(outcome.state, false)
        else await refreshStandalone(false)
        return
      }
      if (outcome.kind === 'rejected' && outcome.state !== undefined) setStandaloneState(outcome.state)
      if (outcome.kind === 'forbidden') setActionError({ code: 'forbidden' })
      else if (outcome.kind === 'unreachable') setActionError({ code: 'unreachable' })
      else if (outcome.kind === 'rejected') setActionError({ code: outcome.code, ...(outcome.detail === undefined ? {} : { detail: outcome.detail }) })
    })()
  }, [applySnapshot, executeAction, inviteDraft, originDraft, refreshStandalone, runAction])

  const confirmStandalone = useCallback((): void => {
    if (!switchAcknowledged) return
    void (async () => {
      const { outcome, current } = await executeAction('confirm', {})
      if (!current) return
      if (outcome.kind === 'ok') {
        providerTouched.current = false
        originTouched.current = false
        if (outcome.state !== undefined) applySnapshot(outcome.state, true)
        else await refreshStandalone(true)
        setInviteDraft('')
        setConfirmSwitchOpen(false)
        setSwitchAcknowledged(false)
        setActionError(undefined)
        setReleaseNotice(outcome.released === false)
        mint()
        return
      }
      if (outcome.kind === 'forbidden') setActionError({ code: 'forbidden' })
      else if (outcome.kind === 'unreachable') setActionError({ code: 'unreachable' })
      else setActionError({ code: outcome.code, ...(outcome.detail === undefined ? {} : { detail: outcome.detail }) })
    })()
  }, [applySnapshot, executeAction, mint, refreshStandalone, switchAcknowledged])

  const cancelDraft = useCallback((): void => {
    const hasRemoteDraft = standaloneState?.staged !== undefined || standaloneState?.pending !== undefined
    if (!hasRemoteDraft) {
      providerTouched.current = false
      originTouched.current = false
      setSelectedProvider(standaloneState?.provider ?? 'official')
      setOriginDraft(statusOriginOf(standaloneState))
      setInviteDraft('')
      setActionError(undefined)
      setReleaseNotice(false)
      setConfirmSwitchOpen(false)
      setConfirmUnbindOpen(false)
      return
    }
    void (async () => {
      const { outcome, current } = await executeAction('cancel', {})
      if (!current) return
      providerTouched.current = false
      originTouched.current = false
      setInviteDraft('')
      setConfirmSwitchOpen(false)
      setSwitchAcknowledged(false)
      if (outcome.kind === 'ok') {
        if (outcome.released === false) setReleaseNotice(true)
        if (outcome.state !== undefined) applySnapshot(outcome.state, true)
        else await refreshStandalone(true)
      } else {
        await refreshStandalone(true)
        if (outcome.kind === 'forbidden') setActionError({ code: 'forbidden' })
        else if (outcome.kind === 'unreachable') setActionError({ code: 'unreachable' })
        else setActionError({ code: outcome.code, ...(outcome.detail === undefined ? {} : { detail: outcome.detail }) })
      }
    })()
  }, [applySnapshot, executeAction, refreshStandalone, standaloneState])

  const unbindStandalone = useCallback((): void => {
    if (!unbindAcknowledged) return
    void (async () => {
      const { outcome, current } = await executeAction('unbind', {})
      if (!current) return
      if (outcome.kind === 'ok') {
        providerTouched.current = false
        originTouched.current = false
        if (outcome.state !== undefined) {
          applySnapshot(outcome.state, true)
          setSelectedProvider(outcome.state.provider)
        } else {
          await refreshStandalone(true)
          setSelectedProvider('official')
        }
        setInviteDraft('')
        setConfirmUnbindOpen(false)
        setUnbindAcknowledged(false)
        setReleaseNotice(outcome.released === false)
        mint()
        return
      }
      if (outcome.kind === 'forbidden') setActionError({ code: 'forbidden' })
      else if (outcome.kind === 'unreachable') setActionError({ code: 'unreachable' })
      else setActionError({ code: outcome.code, ...(outcome.detail === undefined ? {} : { detail: outcome.detail }) })
    })()
  }, [applySnapshot, executeAction, mint, refreshStandalone, unbindAcknowledged])

  const refreshStatusManual = useCallback((): void => {
    void refreshStandalone(false)
  }, [refreshStandalone])

  const requestConfirmSwitch = useCallback((): void => {
    setSwitchAcknowledged(false)
    setConfirmSwitchOpen(true)
  }, [])
  const cancelConfirmSwitch = useCallback((): void => {
    setConfirmSwitchOpen(false)
    setSwitchAcknowledged(false)
  }, [])
  const requestUnbind = useCallback((): void => {
    setUnbindAcknowledged(false)
    setConfirmUnbindOpen(true)
  }, [])
  const cancelUnbind = useCallback((): void => {
    setConfirmUnbindOpen(false)
    setUnbindAcknowledged(false)
  }, [])

  const standaloneView: StandalonePanelView = {
    selectedProvider,
    loopbackPage,
    ...(standaloneState === undefined ? {} : { status: standaloneState }),
    busy: standaloneBusy,
    originDraft,
    inviteDraft,
    ...(actionError === undefined ? {} : { errorCode: actionError.code, ...(actionError.detail === undefined ? {} : { errorDetail: actionError.detail }) }),
    releaseNotice,
    confirmSwitchOpen,
    confirmUnbindOpen,
    switchAcknowledged,
    unbindAcknowledged,
    onSelectProvider: selectProvider,
    onOriginChange: changeOrigin,
    onInviteChange: changeInvite,
    onStage: stageStandalone,
    onConfirm: confirmStandalone,
    onCancel: cancelDraft,
    onUnbind: unbindStandalone,
    onRequestConfirmSwitch: requestConfirmSwitch,
    onCancelConfirmSwitch: cancelConfirmSwitch,
    onRequestUnbind: requestUnbind,
    onCancelUnbind: cancelUnbind,
    onSwitchAcknowledgedChange: setSwitchAcknowledged,
    onUnbindAcknowledgedChange: setUnbindAcknowledged,
    onRefreshStatus: refreshStatusManual,
  }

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
      standalone: standaloneView,
    },
  }
}
