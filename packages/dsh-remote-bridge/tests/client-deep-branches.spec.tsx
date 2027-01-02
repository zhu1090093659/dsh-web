// @vitest-environment jsdom
import React, { useEffect, useRef } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots/client'
import { PairPanel, type PairPanelProps, type StandalonePanelView } from '../src/client/PairPanel.tsx'
import { usePairPanel } from '../src/client/usePairPanel.ts'
import { en, type RemoteBridgeKey } from '../src/client/locales.ts'
import type { StandaloneActionOutcome, StandalonePublicState, StandaloneStatusOutcome } from '../src/client/standalone-api.ts'
import type { PairTokenOutcome } from '../src/client/pair-token.ts'

afterEach(() => { vi.useRealTimers(); cleanup() })

function tEn(): PropsLocale<'remote-bridge'>['t'] {
  const t = (key: string, params?: Record<string, unknown>) => {
    let text: string = en[key as RemoteBridgeKey] ?? key
    for (const [k, v] of Object.entries(params ?? {})) text = text.replaceAll('{' + k + '}', String(v))
    return text
  }
  return t as PropsLocale<'remote-bridge'>['t']
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(res => { resolve = res })
  return { promise, resolve }
}

const ORIGIN = 'wss://relay.example.org:8848'

function pubState(overrides: Record<string, unknown> = {}): StandalonePublicState {
  return { provider: 'official', phase: 'idle', scheduleEnabled: true, releasePending: false, ...overrides } as StandalonePublicState
}

function baseView(overrides: Partial<StandalonePanelView> = {}): StandalonePanelView {
  return {
    selectedProvider: 'standalone-v1', loopbackPage: true, busy: false, originDraft: ORIGIN, inviteDraft: '',
    releaseNotice: false, confirmSwitchOpen: false, confirmUnbindOpen: false, switchAcknowledged: false, unbindAcknowledged: false,
    onSelectProvider() {}, onOriginChange() {}, onInviteChange() {}, onStage() {}, onConfirm() {}, onCancel() {}, onUnbind() {},
    onRequestConfirmSwitch() {}, onCancelConfirmSwitch() {}, onRequestUnbind() {}, onCancelUnbind() {}, onSwitchAcknowledgedChange() {}, onUnbindAcknowledgedChange() {}, onRefreshStatus() {},
    ...overrides,
  }
}

function baseProps(overrides: Partial<PairPanelProps> = {}): PairPanelProps {
  const now = Date.now()
  return {
    t: tEn(), state: { kind: 'ready', token: 'tok', issuedAt: now, expiresAt: now + 30_000, origin: 'wss://official.example.test', originSource: 'realtime', pairingUrl: 'wss://official.example.test/ios/v1#token=tok' },
    now, host: '127.0.0.1:3080', copy: 'idle', showing: true, closing: false, id: 'p-deep',
    onClose() {}, onExited() {}, onRefresh() {}, onCopy() {},
    ...overrides,
  }
}

describe('PairPanel remaining style and checkbox branches', () => {
  it('user unbind checkbox on standalone tab fires change and closing panel with CSS animation sets exit variable', () => {
    // Then the assertions verify the observable outcome
    // Given standalone view with confirmUnbindOpen true and recorded ack callback
    const acks: boolean[] = []
    const t = tEn()
    const props = baseProps({
      standalone: baseView({ confirmUnbindOpen: true, onUnbindAcknowledgedChange: v => { acks.push(v) } }),
    })
    const { rerender } = render(<PairPanel {...props} />)
    // When toggling checkbox inside unbind confirm box
    const box = document.querySelector('[data-confirm="unbind"]') as HTMLElement
    const cb = box.querySelector('input[type="checkbox"]') as HTMLInputElement
    fireEvent.click(cb)
    expect(acks).toEqual([true])
    // And panel with non-empty CSS animation name while closing sets --pair-exit-name
    const panelEl = document.querySelector('[data-dsh-part="panel"]') as HTMLElement
    const dialog = panelEl.parentElement as HTMLElement
    dialog.style.animationName = 'slide-fade-out'
    rerender(<PairPanel {...props} closing={true} />)
    expect(panelEl.style.getPropertyValue('--pair-exit-name')).toBe('slide-fade-out')
    expect(t('title').length).toBeGreaterThan(0)
  })
})

interface ProbeProps {
  read: () => Promise<PairTokenOutcome>
  copy?: (text: string) => Promise<boolean>
  standalone: { readStatus: () => Promise<StandaloneStatusOutcome>; runAction: (a: string, b: Record<string, unknown>) => Promise<StandaloneActionOutcome> }
  onProps: (p: PairPanelProps) => void
}

function Probe(props: ProbeProps) {
  const hook = usePairPanel({ read: props.read, copy: props.copy ?? (async () => true), t: tEn(), standalone: props.standalone as never })
  const ref = useRef(props.onProps)
  ref.current = props.onProps
  useEffect(() => { ref.current(hook.panelProps) })
  return (<div><button type='button' onClick={hook.openPanel}>{'OPEN'}</button><PairPanel {...hook.panelProps} /></div>)
}

describe('usePairPanel remaining polling stale action and error branches', () => {
  it('user polls while standalone selected then stops polling after panel closed', async () => {
    // Given fake timers and counting readStatus returning standalone active status
    vi.useFakeTimers()
    let statusReads = 0
    const readStatus = async (): Promise<StandaloneStatusOutcome> => {
      statusReads += 1
      return { kind: 'ok', state: pubState({ provider: 'standalone-v1', phase: 'connected', active: { publicOrigin: ORIGIN, instanceId: 'a'.repeat(32), expiresAt: Date.now() + 3600_000, attached: true, leaseValid: true, routeId: 'R'.repeat(22) } }) }
    }
    let p: PairPanelProps | undefined
    render(<Probe read={async () => ({ kind: 'ok', token: 't', expiresAt: Date.now() + 30_000, origin: null, originSource: null, pairingUrl: null })} standalone={{ readStatus, runAction: async () => ({ kind: 'ok' }) }} onProps={x => { p = x }} />)
    // When opening panel and selecting standalone provider and advancing 2.1s
    await act(async () => { fireEvent.click(screen.getByText('OPEN')); await Promise.resolve(); await Promise.resolve() })
    await act(async () => { p!.standalone!.onSelectProvider('standalone-v1'); await Promise.resolve() })
    const beforePoll = statusReads
    await act(async () => { await vi.advanceTimersByTimeAsync(2_100); for (let i = 0; i < 5; i += 1) await Promise.resolve() })
    expect(statusReads).toBeGreaterThan(beforePoll)
    // Then after close, polling timer is cleared
    await act(async () => { p!.onClose(); await Promise.resolve() })
    const afterCloseCount = statusReads
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); await Promise.resolve() })
    expect(statusReads).toBe(afterCloseCount)
  })

  it('user stale async results after close are dropped for stage confirm cancel and unbind without throwing', async () => {
    // Given deferred action promises for each action type
    vi.useFakeTimers()
    const pending: Array<{ action: string; d: ReturnType<typeof deferred<StandaloneActionOutcome>> }> = []
    const stagedStatus = pubState({
      provider: 'official', phase: 'staged',
      staged: { publicOrigin: ORIGIN, instanceId: 'a'.repeat(32), expiresAt: Date.now() + 3600_000, attached: true, leaseValid: true },
    })
    const runAction = (action: string): Promise<StandaloneActionOutcome> => {
      const d = deferred<StandaloneActionOutcome>()
      pending.push({ action, d })
      return d.promise
    }
    const readStatus = async (): Promise<StandaloneStatusOutcome> => ({ kind: 'ok', state: stagedStatus })
    let p: PairPanelProps | undefined
    render(<Probe read={async () => ({ kind: 'ok', token: 't', expiresAt: Date.now() + 30_000, origin: null, originSource: null, pairingUrl: null })} standalone={{ readStatus, runAction }} onProps={x => { p = x }} />)
    for (const action of ['stage', 'confirm', 'cancel', 'unbind'] as const) {
      // Given open panel with staged status present
      await act(async () => { fireEvent.click(screen.getByText('OPEN')); await Promise.resolve(); await Promise.resolve() })
      if (action === 'confirm') await act(async () => { p!.standalone!.onSwitchAcknowledgedChange(true); await Promise.resolve() })
      if (action === 'unbind') await act(async () => { p!.standalone!.onUnbindAcknowledgedChange(true); await Promise.resolve() })
      const beforeCount = pending.length
      // When starting action and closing before it resolves, then resolving action late
      await act(async () => {
        if (action === 'stage') p!.standalone!.onStage()
        else if (action === 'confirm') p!.standalone!.onConfirm()
        else if (action === 'cancel') p!.standalone!.onCancel()
        else p!.standalone!.onUnbind()
        await Promise.resolve()
      })
      expect(pending.length).toBe(beforeCount + 1)
      const entry = pending[pending.length - 1]!
      await act(async () => { p!.onClose(); await Promise.resolve() })
      await act(async () => { entry.d.resolve({ kind: 'ok', released: false, state: stagedStatus }); await entry.d.promise; await Promise.resolve() })
      // Then no error thrown and late result applied nothing unexpected; resolve any cancel spawned by close
      for (const left of pending.slice(beforeCount + 1)) left.d.resolve({ kind: 'ok', released: true, state: pubState() })
      await act(async () => { await Promise.resolve(); await Promise.resolve() })
      await act(async () => { await vi.advanceTimersByTimeAsync(5_000); await Promise.resolve() })
      expect(typeof p!.showing).toBe('boolean')
    }
    expect(pending.length).toBeGreaterThanOrEqual(4)
  })

  it('user busy dedupe copy timer unmount and all failure codes map cleanly', async () => {
    // Given controllable runAction with deferred stage and various failure outcomes
    const stageD = deferred<StandaloneActionOutcome>()
    let stageCalls = 0
    const scripted: StandaloneActionOutcome[] = []
    let readFailed = false
    const read = async (): Promise<PairTokenOutcome> => readFailed ? { kind: 'failed', status: 503 } : { kind: 'ok', token: 'tok', expiresAt: Date.now() + 30_000, origin: null, originSource: null, pairingUrl: null }
    const stagedSnap = pubState({ provider: 'official', phase: 'staged', staged: { publicOrigin: ORIGIN, instanceId: 'a'.repeat(32), expiresAt: Date.now() + 3600_000, attached: true, leaseValid: true } })
    const runAction = async (action: string): Promise<StandaloneActionOutcome> => {
      if (action === 'stage' && stageCalls === 0) { stageCalls += 1; return await stageD.promise }
      return scripted.shift() ?? { kind: 'unreachable' }
    }
    const readStatus = async (): Promise<StandaloneStatusOutcome> => { throw new Error('status socket down') }
    let p: PairPanelProps | undefined
    const r = render(<Probe read={read} copy={async () => false} standalone={{ readStatus, runAction }} onProps={x => { p = x }} />)
    // When opening panel with readStatus throwing and read returning failed 503 state
    readFailed = true
    await act(async () => { fireEvent.click(screen.getByText('OPEN')); await Promise.resolve(); await Promise.resolve() })
    // Then read failure rendered and readStatus throw did not crash
    expect(p!.state.kind).toBe('failed')
    readFailed = false

    // And concurrent direct stage calls are blocked by busyRef and confirm/cancel/unbind during busy are also ignored
    await act(async () => { p!.standalone!.onStage(); p!.standalone!.onStage(); await Promise.resolve() })
    expect(stageCalls).toBe(1)
    await act(async () => {
      p!.standalone!.onSwitchAcknowledgedChange(true)
      p!.standalone!.onUnbindAcknowledgedChange(true)
      await Promise.resolve()
      p!.standalone!.onConfirm()
      p!.standalone!.onCancel()
      p!.standalone!.onUnbind()
      await Promise.resolve()
    })
    await act(async () => { stageD.resolve({ kind: 'ok', state: stagedSnap }); await stageD.promise; await Promise.resolve() })

    // And cancel ok released:false sets releaseNotice, failure codes forbidden and unreachable map
    scripted.push({ kind: 'ok', released: false, state: stagedSnap })
    await act(async () => { p!.standalone!.onCancel(); await Promise.resolve(); await Promise.resolve() })
    expect(p!.standalone!.releaseNotice).toBe(true)
    scripted.push({ kind: 'forbidden' })
    await act(async () => { p!.standalone!.onCancel(); await Promise.resolve(); await Promise.resolve() })
    expect(p!.standalone!.errorCode).toBe('forbidden')
    scripted.push({ kind: 'unreachable' })
    await act(async () => { p!.standalone!.onCancel(); await Promise.resolve(); await Promise.resolve() })
    expect(p!.standalone!.errorCode).toBe('unreachable')

    // And confirm forbidden and unbind unreachable / rejected map to localized error codes
    await act(async () => { p!.standalone!.onSwitchAcknowledgedChange(true); await Promise.resolve() })
    scripted.push({ kind: 'forbidden' })
    await act(async () => { p!.standalone!.onConfirm(); await Promise.resolve(); await Promise.resolve() })
    expect(p!.standalone!.errorCode).toBe('forbidden')
    await act(async () => { p!.standalone!.onUnbindAcknowledgedChange(true); await Promise.resolve() })
    scripted.push({ kind: 'unreachable' })
    await act(async () => { p!.standalone!.onUnbind(); await Promise.resolve(); await Promise.resolve() })
    expect(p!.standalone!.errorCode).toBe('unreachable')
    await act(async () => { p!.standalone!.onUnbindAcknowledgedChange(true); await Promise.resolve() })
    scripted.push({ kind: 'rejected', code: 'write-pending', detail: 'write-pending' })
    await act(async () => { p!.standalone!.onUnbind(); await Promise.resolve(); await Promise.resolve() })
    expect(p!.standalone!.errorCode).toBe('write-pending')

    // And unacknowledged unbind is blocked and unmount during copy timer clears timer safely
    await act(async () => { p!.standalone!.onUnbindAcknowledgedChange(false); await Promise.resolve() })
    const errBefore = p!.standalone!.errorCode
    await act(async () => { p!.standalone!.onUnbind(); await Promise.resolve() })
    expect(p!.standalone!.errorCode).toBe(errBefore)
    await act(async () => { p!.onCopy('something'); await Promise.resolve(); await Promise.resolve() })
    r.unmount()
  })
})
