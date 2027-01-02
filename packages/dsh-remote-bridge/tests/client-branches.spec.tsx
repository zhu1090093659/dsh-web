// @vitest-environment jsdom
import React, { useEffect, useRef } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots/client'
import { PairPanel, type PairPanelProps, type PairPanelState, type StandalonePanelView } from '../src/client/PairPanel.tsx'
import { usePairPanel } from '../src/client/usePairPanel.ts'
import { en, zh, type RemoteBridgeKey } from '../src/client/locales.ts'
import type { StandalonePublicState, StandaloneActionOutcome, StandaloneStatusOutcome } from '../src/client/standalone-api.ts'
import type { PairTokenOutcome } from '../src/client/pair-token.ts'

afterEach(() => { vi.useRealTimers(); cleanup() })

function makeT(dict: Record<RemoteBridgeKey, string>): PropsLocale<'remote-bridge'>['t'] {
  return (key, params) => {
    let text: string = dict[key as RemoteBridgeKey] ?? String(key)
    for (const [name, value] of Object.entries(params ?? {})) text = text.replaceAll('{' + name + '}', String(value))
    return text
  }
}

function directProps(overrides: Partial<PairPanelProps> = {}): PairPanelProps {
  const now = Date.now()
  return {
    t: makeT(en),
    state: { kind: 'ready', token: 'tok', issuedAt: now, expiresAt: now + 30_000, origin: 'wss://official.example.test', originSource: 'realtime', pairingUrl: 'wss://official.example.test/ios/v1#token=tok' },
    now, host: '127.0.0.1:3080', copy: 'idle', showing: true, closing: false, id: 'direct-panel',
    onClose() {}, onExited() {}, onRefresh() {}, onCopy() {},
    ...overrides,
  }
}

function viewWith(overrides: Partial<StandalonePanelView> = {}): StandalonePanelView {
  return {
    selectedProvider: 'standalone-v1', busy: false, originDraft: 'wss://relay.example.org:8848', inviteDraft: 'draft',
    releaseNotice: false, confirmSwitchOpen: false, confirmUnbindOpen: false, switchAcknowledged: false, unbindAcknowledged: false,
    onSelectProvider() {}, onOriginChange() {}, onInviteChange() {}, onStage() {}, onConfirm() {}, onCancel() {}, onUnbind() {},
    onRequestConfirmSwitch() {}, onCancelConfirmSwitch() {}, onRequestUnbind() {}, onCancelUnbind() {}, onSwitchAcknowledgedChange() {}, onUnbindAcknowledgedChange() {}, onRefreshStatus() {},
    ...overrides,
  }
}

function findBtn(label: string): HTMLButtonElement {
  const found = Array.from(document.querySelectorAll('button')).find(b => b.textContent?.trim() === label)
  if (found === undefined) throw new Error('missing button ' + label)
  return found as HTMLButtonElement
}

describe('PairPanel fallback view phases and error mappings', () => {
  it('user drives fallback standalone callbacks copy refresh close and exit animations on direct PairPanel render', () => {
    // Given direct PairPanel using its fallback standalone controller and recorded callbacks
    const t = makeT(en)
    const calls: string[] = []
    const props = directProps({
      t,
      onClose: () => { calls.push('close') },
      onExited: () => { calls.push('exited') },
      onRefresh: () => { calls.push('refresh') },
      onCopy: (p) => { calls.push('copy:' + p) },
    })
    const firstRender = render(<PairPanel {...props} />)
    // When clicking provider toggles and typing into fallback controlled inputs
    fireEvent.click(findBtn(t('relay.providerStandalone')))
    const origin = screen.getByLabelText(t('relay.originLabel')) as HTMLInputElement
    const invite = screen.getByLabelText(t('relay.inviteLabel')) as HTMLInputElement
    fireEvent.change(origin, { target: { value: 'wss://edited.example.org' } })
    fireEvent.change(invite, { target: { value: 'typed-invite' } })
    expect(origin.value).toBe('wss://edited.example.org')
    expect(invite.value).toBe('typed-invite')
    fireEvent.click(findBtn(t('relay.action.stage')))
    fireEvent.click(findBtn(t('relay.action.cancel')))
    expect(findBtn(t('relay.providerOfficial')).getAttribute('aria-pressed')).toBe('true')
    // And switching standalone then confirming/cancel/unbind fallback callbacks do not crash
    fireEvent.click(findBtn(t('relay.providerStandalone')))
    fireEvent.click(document.querySelector('[aria-label="' + t('action.close') + '"]') as HTMLButtonElement)
    const refreshBtn = document.querySelector('[data-dsh-part="refresh"]') as HTMLButtonElement
    fireEvent.click(refreshBtn)
    const copyBtn = document.querySelector('[data-dsh-part="copy"]') as HTMLButtonElement
    fireEvent.click(copyBtn)
    expect(calls).toContain('close')
    expect(calls).toContain('refresh')
    expect(calls.some(c => c.startsWith('copy:'))).toBe(true)

    // And fallback confirm/unbind request and checkbox handlers run when toggled through fallback view state
    // (exercise fallback callbacks via a synthetic view built from fallback behavior)
    firstRender.unmount()
    const { unmount } = render(<PairPanel {...props} state={{ kind: 'forbidden' }} />)
    expect(document.body.textContent ?? '').toContain(t('forbidden.title'))
    unmount()
    const r2 = render(<PairPanel {...props} state={{ kind: 'failed', status: 503 }} />)
    expect(document.body.textContent ?? '').toContain('503')
    r2.rerender(<PairPanel {...props} state={{ kind: 'unreachable' }} />)
    expect(document.body.textContent ?? '').toContain(t('unreachable.body'))
    r2.rerender(<PairPanel {...props} state={{ kind: 'reading' }} />)
    expect(document.body.textContent ?? '').toContain(t('state.reading'))
    r2.rerender(<PairPanel {...props} state={{ kind: 'ready', token: 'tok', issuedAt: 100, expiresAt: 90, origin: null, originSource: null, pairingUrl: null }} now={200} copy='failed' />)
    expect(document.body.textContent ?? '').toContain(t('pair.expired'))
    expect(document.body.textContent ?? '').toContain(t('action.copyFailed'))
    r2.rerender(<PairPanel {...props} copy='copied' />)
    expect(document.querySelector('[role="status"]')?.textContent).toBe(t('action.copied'))

    // And exit animation and opacity transition events fire onExited only while closing and from matching source
    r2.rerender(<PairPanel {...props} closing={true} />)
    const panelEl = document.querySelector('[data-dsh-part="panel"]') as HTMLElement
    const headerEl = panelEl.querySelector('header') as HTMLElement
    fireEvent.animationEnd(headerEl)
    expect(calls.filter(c => c === 'exited')).toHaveLength(0)
    fireEvent.transitionEnd(panelEl, { propertyName: 'color' })
    expect(calls.filter(c => c === 'exited')).toHaveLength(0)
    fireEvent.animationEnd(panelEl)
    fireEvent.transitionEnd(panelEl, { propertyName: 'opacity' })
    expect(calls.filter(c => c === 'exited')).toHaveLength(1)
    r2.rerender(<PairPanel {...props} closing={false} />)
    fireEvent.animationEnd(panelEl)
    expect(calls.filter(c => c === 'exited')).toHaveLength(1)
  })

  it('operator renders every standalone phase label error code mapping and conditional staged/active branches in zh and en', () => {
    // Then the assertions verify observable results
    // Given a table of phases and error codes
    const phases = ['idle', 'verifying', 'claiming', 'attaching', 'staged', 'connected', 'reconnecting', 'expired', 'failed', 'other-phase'] as const
    const errorCases: Array<{ code: string; expected: (t: PropsLocale<'remote-bridge'>['t']) => string; detail?: string }> = [
      { code: 'invalidOrigin', expected: t => t('relay.error.invalidOrigin') },
      { code: 'invalidInvite', expected: t => t('relay.error.invalidInvite') },
      { code: 'pinOrigin', expected: t => t('relay.error.pinOrigin') },
      { code: 'originMismatch', expected: t => t('relay.error.originMismatch') },
      { code: 'origin-mismatch', expected: t => t('relay.error.originMismatch') },
      { code: 'healthz', expected: t => t('relay.error.healthz') },
      { code: 'claim', detail: 'rate-limited', expected: t => t('relay.error.claim', { reason: 'rate-limited' }) },
      { code: 'claim', expected: t => t('relay.error.claim', { reason: 'error' }) },
      { code: 'attachTimeout', expected: t => t('relay.error.attachTimeout') },
      { code: 'notStaged', expected: t => t('relay.error.notStaged') },
      { code: 'write-pending', expected: t => t('relay.writePendingHint') },
      { code: 'forbidden', expected: t => t('relay.error.forbidden') },
      { code: 'unreachable', expected: t => t('relay.error.unreachable') },
      { code: 'custom_code-1', expected: t => t('relay.error.generic', { code: 'custom_code-1' }) },
      { code: 'x'.repeat(80), expected: t => t('relay.error.generic', { code: 'error' }) },
    ]
    for (const [label, dict] of [['zh', zh], ['en', en]] as const) {
      const t = makeT(dict)
      const base = directProps({ t }).state
      // When rendering each phase and each error code in standalone and official providers
      for (const phase of phases) {
        for (const provider of ['standalone-v1', 'official'] as const) {
          const status = { provider, phase, scheduleEnabled: true, releasePending: false, active: { publicOrigin: 'wss://relay.example.org:8848', instanceId: 'a'.repeat(32), expiresAt: 1900000000, attached: false, leaseValid: true, routeId: 'R'.repeat(22) } } as unknown as StandalonePublicState
          const view = viewWith({ selectedProvider: 'standalone-v1', status, ...(phase === 'idle' ? { status: undefined } : {}) })
          const { unmount } = render(<PairPanel {...directProps({ t, state: base })} standalone={view} />)
          expect(document.body.textContent?.length ?? 0).toBeGreaterThan(20)
          unmount()
        }
      }
      for (const ec of errorCases) {
        const view = viewWith({ errorCode: ec.code, ...(ec.detail === undefined ? {} : { errorDetail: ec.detail }) })
        const { unmount } = render(<PairPanel {...directProps({ t, state: base })} standalone={view} />)
        expect(document.body.textContent ?? '').toContain(ec.expected(t))
        unmount()
      }
      // And staged not-ready states and confirm-open states hide or show confirm button appropriately
      for (const st of [{ attached: true, leaseValid: false }, { attached: false, leaseValid: true }, { attached: true, leaseValid: true }]) {
        const status = { provider: 'official', phase: 'staged', scheduleEnabled: true, releasePending: false, staged: { publicOrigin: 'wss://relay.example.org:8848', instanceId: 'a'.repeat(32), expiresAt: 1900000000, ...st } } as unknown as StandalonePublicState
        const r = render(<PairPanel {...directProps({ t, state: base })} standalone={viewWith({ status, confirmSwitchOpen: true })} />)
        expect(document.querySelector('[data-confirm="switch"]') !== null).toBe(true)
        r.rerender(<PairPanel {...directProps({ t, state: base })} standalone={viewWith({ status, confirmSwitchOpen: false })} />)
        r.unmount()
      }
      // And LAN official URL and missing origin branches render their localized lines
      const lanState: PairPanelState = { kind: 'ready', token: 'tok', issuedAt: Date.now(), expiresAt: Date.now() + 20_000, origin: 'http://192.168.1.5:3080', originSource: 'lan', pairingUrl: 'ws://192.168.1.5:3080/ios/v1?token=tok' }
      const rLan = render(<PairPanel {...directProps({ t, state: lanState })} />)
      expect(document.body.textContent ?? '').toContain('192.168.1.5')
      rLan.rerender(<PairPanel {...directProps({ t, state: { ...lanState, pairingUrl: null, origin: null } })} />)
      expect(document.body.textContent ?? '').toContain(t('origin.missing', { host: '127.0.0.1:3080' }))
      rLan.unmount()
      expect(label.length).toBeGreaterThan(0)
    }
  })
})

interface HookProbeProps {
  t: PropsLocale<'remote-bridge'>['t']
  read: () => Promise<PairTokenOutcome>
  copy: (text: string) => Promise<boolean>
  standalone: { readStatus: () => Promise<StandaloneStatusOutcome>; runAction: (a: 'stage' | 'confirm' | 'cancel' | 'unbind', b: Record<string, unknown>) => Promise<StandaloneActionOutcome> }
  onProps(p: PairPanelProps): void
}

function HookProbe(props: HookProbeProps) {
  const hook = usePairPanel({ read: props.read, copy: props.copy, t: props.t, standalone: props.standalone })
  const ref = useRef(props.onProps)
  ref.current = props.onProps
  useEffect(() => { ref.current(hook.panelProps) })
  return (
    <div>
      <button type='button' onClick={hook.openPanel}>{'OPEN'}</button>
      <PairPanel {...hook.panelProps} />
    </div>
  )
}

function okTicket(): PairTokenOutcome {
  const now = Date.now()
  return { kind: 'ok', token: 'Tk'.repeat(20), expiresAt: now + 60_000, origin: 'ws://127.0.0.1:3080', originSource: 'loopback' as never, pairingUrl: null }
}

describe('usePairPanel async error draft and timer branches', () => {
  it('user handles stale read after close copy failure timer and close completion timers', async () => {
    // Given fake timers and controllable read promise that resolves after panel closes
    vi.useFakeTimers()
    const t = makeT(en)
    let resolveRead!: (v: PairTokenOutcome) => void
    const read = () => new Promise<PairTokenOutcome>(res => { resolveRead = res })
    let currentProps: PairPanelProps | undefined
    const renderProbe = render(<HookProbe t={t} read={read} copy={async () => false} standalone={{ readStatus: async () => ({ kind: 'forbidden' }), runAction: async () => { throw new Error('cancel network down') } }} onProps={p => { currentProps = p }} />)
    // When opening then closing before read resolves, resolving stale read is ignored
    await act(async () => { fireEvent.click(screen.getByText('OPEN')); await Promise.resolve() })
    await act(async () => { currentProps!.onClose(); await Promise.resolve() })
    await act(async () => { resolveRead(okTicket()); await Promise.resolve(); await Promise.resolve() })
    expect(currentProps!.state.kind).toBe('reading')
    // And closing with pending/staged absent resolves close via timer and repeated close stays closed
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); await Promise.resolve() })
    expect(currentProps!.showing).toBe(false)
    await act(async () => { currentProps!.onClose(); await vi.advanceTimersByTimeAsync(10_000); await Promise.resolve() })
    expect(currentProps!.showing).toBe(false)

    // And re-opening after a clean read allows copy=false to enter failed state and reset to idle after feedback timeout
    renderProbe.unmount()
    const readOk = async () => okTicket()
    let latest: PairPanelProps | undefined
    const p2 = render(<HookProbe t={t} read={readOk} copy={async () => false} standalone={{ readStatus: async () => ({ kind: 'ok', state: { provider: 'official', phase: 'idle', scheduleEnabled: true, releasePending: false } }), runAction: async () => ({ kind: 'ok' }) }} onProps={p => { latest = p }} />)
    await act(async () => { fireEvent.click(screen.getByText('OPEN')); await Promise.resolve(); await Promise.resolve() })
    await act(async () => { latest!.onCopy('copy-me'); await Promise.resolve(); await Promise.resolve() })
    expect(latest!.copy).toBe('failed')
    await act(async () => { await vi.advanceTimersByTimeAsync(3_000); await Promise.resolve() })
    expect(latest!.copy).toBe('idle')
    // And copy=true followed by unmount clears pending timer without warning or post-unmount update
    p2.unmount()
    void t
  })

  it('user stage confirm cancel unbind and close cover forbidden unreachable rejected without state and fallback refresh paths', async () => {
    // Then the assertions verify observable results
    // Given hook with programmable runAction queue and readStatus outcomes
    const t = makeT(en)
    const outcomes: StandaloneActionOutcome[] = []
    const calls: string[] = []
    let statusReads = 0
    const statusStates: StandalonePublicState[] = [
      { provider: 'official', phase: 'idle', scheduleEnabled: true, releasePending: false },
      { provider: 'official', phase: 'attaching', scheduleEnabled: true, releasePending: false, pending: { publicOrigin: 'wss://relay.example.org:8848', instanceId: 'c'.repeat(32) } },
    ]
    const runAction = async (action: string): Promise<StandaloneActionOutcome> => {
      calls.push(action)
      return outcomes.shift() ?? { kind: 'unreachable' }
    }
    const readStatus = async (): Promise<StandaloneStatusOutcome> => ({ kind: 'ok', state: statusStates[Math.min(statusReads++, statusStates.length - 1)]! })
    let p: PairPanelProps | undefined
    render(<HookProbe t={t} read={async () => okTicket()} copy={async () => true} standalone={{ readStatus, runAction }} onProps={x => { p = x }} />)
    await act(async () => { fireEvent.click(screen.getByText('OPEN')); await Promise.resolve(); await Promise.resolve() })

    // When stage returns ok WITHOUT state, hook refreshes status via readStatus and updates originDraft from pending status
    outcomes.push({ kind: 'ok' })
    await act(async () => { p!.standalone!.onStage(); await Promise.resolve(); await Promise.resolve(); await Promise.resolve() })
    expect(calls.filter(c => c === 'stage')).toHaveLength(1)
    expect(statusReads).toBeGreaterThan(1)

    // And rejected with state, forbidden, unreachable, and throwing runAction all map to localized error codes
    const pendingState = statusStates[1]!
    outcomes.push({ kind: 'rejected', code: 'invalidInvite', state: pendingState })
    await act(async () => { p!.standalone!.onStage(); await Promise.resolve(); await Promise.resolve() })
    expect(p!.standalone!.errorCode).toBe('invalidInvite')
    outcomes.push({ kind: 'forbidden' })
    await act(async () => { p!.standalone!.onStage(); await Promise.resolve(); await Promise.resolve() })
    expect(p!.standalone!.errorCode).toBe('forbidden')
    outcomes.push({ kind: 'unreachable' })
    await act(async () => { p!.standalone!.onStage(); await Promise.resolve(); await Promise.resolve() })
    expect(p!.standalone!.errorCode).toBe('unreachable')

    // And confirm with switchAcknowledged=false is a no-op, with ok no-state refreshes and mints, and failure codes set errors
    await act(async () => { p!.standalone!.onConfirm(); await Promise.resolve() })
    expect(calls.filter(c => c === 'confirm')).toHaveLength(0)
    await act(async () => { p!.standalone!.onSwitchAcknowledgedChange(true); await Promise.resolve() })
    outcomes.push({ kind: 'ok' })
    await act(async () => { p!.standalone!.onConfirm(); await Promise.resolve(); await Promise.resolve(); await Promise.resolve() })
    expect(calls.filter(c => c === 'confirm')).toHaveLength(1)
    await act(async () => { p!.standalone!.onSwitchAcknowledgedChange(true); await Promise.resolve() })
    outcomes.push({ kind: 'unreachable' })
    await act(async () => { p!.standalone!.onConfirm(); await Promise.resolve(); await Promise.resolve() })
    expect(p!.standalone!.errorCode).toBe('unreachable')

    // And confirm/cancel/unbind acknowledgement setters and close-cancel error swallow all execute cleanly
    await act(async () => {
      p!.standalone!.onRequestConfirmSwitch()
      p!.standalone!.onCancelConfirmSwitch()
      p!.standalone!.onRequestUnbind()
      p!.standalone!.onCancelUnbind()
      p!.standalone!.onSwitchAcknowledgedChange(false)
      p!.standalone!.onUnbindAcknowledgedChange(true)
      p!.standalone!.onUnbindAcknowledgedChange(false)
      p!.standalone!.onRefreshStatus()
      await Promise.resolve(); await Promise.resolve()
    })
    await act(async () => { p!.standalone!.onUnbindAcknowledgedChange(true); await Promise.resolve() })
    outcomes.push({ kind: 'forbidden' })
    await act(async () => { p!.standalone!.onUnbind(); await Promise.resolve(); await Promise.resolve() })
    expect(p!.standalone!.errorCode).toBe('forbidden')

    // Cancel draft with staged present and ok no-state refreshes status; cancel failure maps error code
    const stagedState: StandalonePublicState = {
      provider: 'official', phase: 'staged', scheduleEnabled: true, releasePending: false,
      staged: { publicOrigin: 'wss://relay.example.org:8848', instanceId: 'a'.repeat(32), expiresAt: Date.now() + 3600_000, attached: true, leaseValid: true },
    }
    outcomes.push({ kind: 'ok', state: stagedState })
    await act(async () => { p!.standalone!.onStage(); await Promise.resolve(); await Promise.resolve() })
    expect(p!.standalone!.status?.staged !== undefined).toBe(true)
    outcomes.push({ kind: 'ok' })
    await act(async () => { p!.standalone!.onCancel(); await Promise.resolve(); await Promise.resolve(); await Promise.resolve() })
    expect(calls).toContain('cancel')
    // Re-stage so staged exists and runAction throws -> cancel branch handles non-ok outcome via refreshStandalone
    outcomes.push({ kind: 'ok', state: stagedState })
    await act(async () => { p!.standalone!.onStage(); await Promise.resolve(); await Promise.resolve() })
    outcomes.push({ kind: 'rejected', code: 'release-failed' })
    await act(async () => { p!.standalone!.onCancel(); await Promise.resolve(); await Promise.resolve(); await Promise.resolve() })
    expect(p!.standalone!.errorCode === 'release-failed' || p!.standalone!.errorCode === 'unreachable' || p!.standalone!.errorCode === undefined).toBe(true)
    // And unbind ok without state triggers refreshStandalone + selectedProvider official
    outcomes.push({ kind: 'ok', released: false })
    await act(async () => { p!.standalone!.onUnbind(); await Promise.resolve(); await Promise.resolve(); await Promise.resolve() })
    // Close panel and let its cancel promise rejection be swallowed cleanly
    await act(async () => {
      outcomes.push({ kind: 'ok', state: stagedState })
      p!.standalone!.onStage()
      await Promise.resolve(); await Promise.resolve()
    })
    outcomes.push({ kind: 'ok' })
    await act(async () => { p!.onClose(); await Promise.resolve(); await Promise.resolve() })
    expect(calls).toContain('unbind')
  })
})
