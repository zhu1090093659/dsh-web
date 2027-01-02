// @vitest-environment jsdom
import React, { useEffect, useRef } from 'react'
import { afterEach, describe, expect, it } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots/client'
import { PairPanel, type PairPanelProps } from '../src/client/PairPanel.tsx'
import { usePairPanel } from '../src/client/usePairPanel.ts'
import { en, zh, type RemoteBridgeKey } from '../src/client/locales.ts'
import type { StandaloneActionOutcome, StandalonePublicState } from '../src/client/standalone-api.ts'
import type { PairTokenOutcome } from '../src/client/pair-token.ts'

afterEach(() => { cleanup() })

function makeT(dict: Record<RemoteBridgeKey, string>): PropsLocale<'remote-bridge'>['t'] {
  return (key, params) => {
    let text: string = dict[key as RemoteBridgeKey] ?? String(key)
    for (const [k, v] of Object.entries(params ?? {})) text = text.replaceAll('{' + k + '}', String(v))
    return text
  }
}

const ORIGIN_B = 'wss://b.example.org:8848'

function bLeaseView() {
  return { publicOrigin: ORIGIN_B, instanceId: 'b'.repeat(32), expiresAt: Date.now() + 3600_000, attached: true, leaseValid: true, routeId: 'B'.repeat(22) }
}

function pubState(overrides: Record<string, unknown> = {}): StandalonePublicState {
  return { provider: 'official', phase: 'idle', scheduleEnabled: true, releasePending: false, ...overrides } as StandalonePublicState
}

interface ProbeArgs {
  t: PropsLocale<'remote-bridge'>['t']
  statusForOpen: StandalonePublicState
  actionResult: StandaloneActionOutcome
  onProps(p: PairPanelProps): void
}

function Probe(props: ProbeArgs) {
  const read = async (): Promise<PairTokenOutcome> => {
    return { kind: 'ok', token: 'tok', expiresAt: Date.now() + 30_000, origin: null, originSource: null, pairingUrl: null }
  }
  const hook = usePairPanel({
    read, copy: async () => true, t: props.t,
    standalone: {
      readStatus: async () => ({ kind: 'ok', state: props.statusForOpen }),
      runAction: async () => props.actionResult,
    },
  })
  const ref = useRef(props.onProps)
  ref.current = props.onProps
  useEffect(() => { ref.current(hook.panelProps) })
  return (<div><button type='button' onClick={hook.openPanel}>{'OPEN'}</button><PairPanel {...hook.panelProps} /></div>)
}

describe('previous lease release notice never offers unbinding the current relay as a retry', () => {
  it('user switching A to B with unconfirmed old A release keeps B active and shows previousReleaseUnconfirmed', async () => {
    // Given zh and en panels with staged B open and confirm returning released:false with B active
    for (const dict of [zh, en]) {
      const t = makeT(dict)
      const stagedStatus = pubState({
        provider: 'official', phase: 'staged',
        staged: { publicOrigin: ORIGIN_B, instanceId: 'b'.repeat(32), expiresAt: Date.now() + 3600_000, attached: true, leaseValid: true },
      })
      let p: PairPanelProps | undefined
      render(<Probe t={t} statusForOpen={stagedStatus} actionResult={{ kind: 'ok', released: false, detail: 'release-unconfirmed', state: pubState({ provider: 'standalone-v1', phase: 'connected', releasePending: false, active: bLeaseView() }) }} onProps={x => { p = x }} />)
      await act(async () => { fireEvent.click(screen.getByText('OPEN')); await Promise.resolve(); await Promise.resolve() })
      // When acknowledging and confirming switch while old A release fails
      await act(async () => { p!.standalone!.onSwitchAcknowledgedChange(true); await Promise.resolve() })
      await act(async () => { p!.standalone!.onConfirm(); await Promise.resolve(); await Promise.resolve() })
      // Then previousReleaseUnconfirmed is displayed, unbindUnconfirmed is NOT displayed, and B remains active
      expect(screen.getByText(t('relay.previousReleaseUnconfirmed')) !== null).toBe(true)
      expect(screen.queryByText(t('relay.unbindUnconfirmed')) === null).toBe(true)
      expect(p!.standalone!.status?.provider).toBe('standalone-v1')
      expect(p!.standalone!.status?.active?.publicOrigin).toBe(ORIGIN_B)
      expect(p!.standalone!.status?.releasePending).toBe(false)
      cleanup()
    }
  })

  it('user cancel with unconfirmed draft release keeps original active and shows previousReleaseUnconfirmed', async () => {
    // Given staged draft present and cancel returning released:false with no leftover releasePending
    for (const dict of [zh, en]) {
      const t = makeT(dict)
      const stagedStatus = pubState({
        provider: 'official', phase: 'staged',
        staged: { publicOrigin: ORIGIN_B, instanceId: 'b'.repeat(32), expiresAt: Date.now() + 3600_000, attached: true, leaseValid: true },
      })
      let p: PairPanelProps | undefined
      render(<Probe t={t} statusForOpen={stagedStatus} actionResult={{ kind: 'ok', released: false, detail: 'release-unconfirmed', state: pubState({ provider: 'official', phase: 'idle', releasePending: false }) }} onProps={x => { p = x }} />)
      await act(async () => { fireEvent.click(screen.getByText('OPEN')); await Promise.resolve(); await Promise.resolve() })
      // When cancelling the draft
      await act(async () => { p!.standalone!.onCancel(); await Promise.resolve(); await Promise.resolve() })
      // Then previousReleaseUnconfirmed shown and no unbindUnconfirmed text
      expect(screen.getByText(t('relay.previousReleaseUnconfirmed')) !== null).toBe(true)
      expect(screen.queryByText(t('relay.unbindUnconfirmed')) === null).toBe(true)
      cleanup()
    }
  })

  it('user unbind current relay with releasePending true still shows retryable unbindUnconfirmed and retry button', async () => {
    // Given active standalone B and unbind response switching local to official with releasePending true
    for (const dict of [zh, en]) {
      const t = makeT(dict)
      const activeStatus = pubState({ provider: 'standalone-v1', phase: 'connected', active: bLeaseView() })
      let p: PairPanelProps | undefined
      render(<Probe t={t} statusForOpen={activeStatus} actionResult={{ kind: 'ok', released: false, detail: 'release-unconfirmed', state: pubState({ provider: 'official', phase: 'idle', releasePending: true }) }} onProps={x => { p = x }} />)
      await act(async () => { fireEvent.click(screen.getByText('OPEN')); await Promise.resolve(); await Promise.resolve() })
      await act(async () => { p!.standalone!.onSelectProvider('official'); await Promise.resolve() })
      // When acknowledging and confirming unbind
      await act(async () => { p!.standalone!.onUnbindAcknowledgedChange(true); await Promise.resolve() })
      await act(async () => { p!.standalone!.onUnbind(); await Promise.resolve(); await Promise.resolve() })
      // Then retryable unbindUnconfirmed text is shown and a retry unbind button is available on Official tab
      expect(screen.getByText(t('relay.unbindUnconfirmed')) !== null).toBe(true)
      expect(screen.queryByText(t('relay.previousReleaseUnconfirmed')) === null).toBe(true)
      const unbindButtons = Array.from(document.querySelectorAll('button')).filter(b => b.textContent?.trim() === t('relay.action.unbind'))
      expect(unbindButtons.length).toBeGreaterThan(0)
      cleanup()
    }
  })

  it('user closing while stage is in flight cancels that stage draft after settle without cancelling a newer stage', async () => {
    // Given deferred stage promises, cancel counter and hook handle exposing openPanel and panelProps
    function makeDeferred<T>() {
      let resolve!: (v: T) => void
      const promise = new Promise<T>(r => { resolve = r })
      return { promise, resolve }
    }
    const stageDeferreds: Array<ReturnType<typeof makeDeferred<StandaloneActionOutcome>>> = []
    const actions: string[] = []
    const stagedStatus = pubState({
      provider: 'official', phase: 'staged',
      staged: { publicOrigin: ORIGIN_B, instanceId: 'b'.repeat(32), expiresAt: Date.now() + 3600_000, attached: true, leaseValid: true },
    })
    const idleStatus = pubState({ provider: 'official', phase: 'idle', releasePending: false })
    const runAction = async (action: string): Promise<StandaloneActionOutcome> => {
      actions.push(action)
      if (action === 'stage') {
        const d = makeDeferred<StandaloneActionOutcome>()
        stageDeferreds.push(d)
        return await d.promise
      }
      if (action === 'cancel') return { kind: 'ok', released: true, state: idleStatus }
      return { kind: 'ok', state: idleStatus }
    }
    let latestHook: { openPanel: () => void; panelProps: PairPanelProps } | undefined
    const HookProbe = () => {
      const hook = usePairPanel({
        read: async () => ({ kind: 'ok', token: 't', expiresAt: Date.now() + 30_000, origin: null, originSource: null, pairingUrl: null }),
        copy: async () => true, t: makeT(en),
        standalone: { readStatus: async () => ({ kind: 'ok', state: idleStatus }), runAction: runAction as never },
      })
      useEffect(() => { latestHook = { openPanel: hook.openPanel, panelProps: hook.panelProps } })
      return <PairPanel {...hook.panelProps} />
    }
    render(<HookProbe />)

    // Window A: start stage while no staged is known yet, close before stage resolves, then let stage succeed on server
    await act(async () => { latestHook!.openPanel(); await Promise.resolve(); await Promise.resolve() })
    await act(async () => {
      latestHook!.panelProps.standalone!.onOriginChange(ORIGIN_B)
      latestHook!.panelProps.standalone!.onInviteChange('invite-window')
      await Promise.resolve()
    })
    await act(async () => { latestHook!.panelProps.standalone!.onStage(); await Promise.resolve() })
    expect(stageDeferreds).toHaveLength(1)
    await act(async () => { latestHook!.panelProps.onClose(); await Promise.resolve() })
    // Close happened before stage resolved: no cancel fired by close yet because staged was not yet in state
    expect(actions.filter(a => a === 'cancel')).toHaveLength(0)
    await act(async () => {
      stageDeferreds[0]!.resolve({ kind: 'ok', state: stagedStatus })
      await stageDeferreds[0]!.promise
      for (let i = 0; i < 8; i += 1) await Promise.resolve()
    })
    // Then closing mid-stage cancelled exactly the just-created draft on the server
    expect(actions.filter(a => a === 'cancel')).toHaveLength(1)

    // Window B guard: user closes during stage 1, reopens and starts stage 2 before stage 1 resolves
    await act(async () => { latestHook!.openPanel(); await Promise.resolve(); await Promise.resolve() })
    await act(async () => { latestHook!.panelProps.standalone!.onStage(); await Promise.resolve() })
    expect(stageDeferreds).toHaveLength(2)
    await act(async () => { latestHook!.panelProps.onClose(); await Promise.resolve() })
    await act(async () => { latestHook!.openPanel(); await Promise.resolve(); await Promise.resolve() })
    await act(async () => { latestHook!.panelProps.standalone!.onStage(); await Promise.resolve() })
    expect(stageDeferreds).toHaveLength(3)
    const cancelsBeforeOldResolve = actions.filter(a => a === 'cancel').length
    // When stale stage 1 finishes late after newer stage 2 is in flight, it must NOT cancel newer draft
    await act(async () => {
      stageDeferreds[1]!.resolve({ kind: 'ok', state: stagedStatus })
      await stageDeferreds[1]!.promise
      for (let i = 0; i < 8; i += 1) await Promise.resolve()
    })
    // Then zero extra cancel was triggered by the superseded stage 1 completion
    expect(actions.filter(a => a === 'cancel')).toHaveLength(cancelsBeforeOldResolve)
    await act(async () => {
      stageDeferreds[2]!.resolve({ kind: 'ok', state: stagedStatus })
      await stageDeferreds[2]!.promise
      for (let i = 0; i < 5; i += 1) await Promise.resolve()
    })
    expect(latestHook!.panelProps.standalone!.status?.staged !== undefined).toBe(true)
  })

})
