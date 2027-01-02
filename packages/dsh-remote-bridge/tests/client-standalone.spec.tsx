// @vitest-environment jsdom
import React from 'react'
import { afterEach, describe, expect, it } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots/client'
import { PairPanel, type PairPanelState, type StandalonePanelView } from '../src/client/PairPanel.tsx'
import { usePairPanel, isLoopbackPageHostname, type UsePairPanelStandaloneDeps } from '../src/client/usePairPanel.ts'
import { en, zh, type RemoteBridgeKey } from '../src/client/locales.ts'
import { PART_COPY, QR_VALUE_ATTR } from '../src/client/semantic.ts'
import {
  postStandaloneAction, readStandaloneStatus, parseStandalonePublicState,
  type StandaloneActionOutcome, type StandalonePublicState, type StandaloneStatusOutcome, type StandaloneFetch,
} from '../src/client/standalone-api.ts'
import type { PairTokenOutcome } from '../src/client/pair-token.ts'

afterEach(() => { cleanup() })

function makeT(dict: Record<RemoteBridgeKey, string>): PropsLocale<'remote-bridge'>['t'] {
  return (key, params) => {
    let text: string = dict[key as RemoteBridgeKey] ?? String(key)
    for (const [name, value] of Object.entries(params ?? {})) text = text.replaceAll('{' + name + '}', String(value))
    return text
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((res) => { resolve = res })
  return { promise, resolve }
}

const ORIGIN = 'wss://relay.example.org:8848'
const INST = 'a'.repeat(32)
const ROUTE = 'R'.repeat(22)
const SECRET_INVITE_CANARY = 'CANARY_INVITE_' + 'k'.repeat(60)

function leaseView(attached: boolean): Record<string, unknown> {
  return { publicOrigin: ORIGIN, instanceId: INST, expiresAt: Date.now() + 3600_000, attached, leaseValid: true, routeId: ROUTE }
}

function publicState(overrides: Record<string, unknown> = {}): StandalonePublicState {
  return {
    provider: 'official', phase: 'idle', scheduleEnabled: true, releasePending: false, writePending: false,
    ...overrides,
  } as StandalonePublicState
}

function officialCode(): PairTokenOutcome {
  const now = Date.now()
  return {
    kind: 'ok', token: 'OfficialToken_43chars_' + 'x'.repeat(20), expiresAt: now + 30_000,
    origin: 'wss://official.example.test', originSource: 'realtime',
    pairingUrl: 'wss://official.example.test/ios/v1#token=OfficialToken',
  }
}

function standaloneCode(url: string): PairTokenOutcome {
  const now = Date.now()
  return {
    kind: 'ok', token: 'StandaloneTicketToken', expiresAt: now + 30_000,
    origin: ORIGIN, originSource: 'realtime', pairingUrl: url,
    relayProvider: 'standalone-v1', standaloneOrigin: ORIGIN, standaloneReady: true,
  }
}

function buttonByLabel(t: PropsLocale<'remote-bridge'>['t'], key: RemoteBridgeKey): HTMLButtonElement {
  return screen.getByRole('button', { name: t(key) }) as HTMLButtonElement
}

function buttonByText(t: PropsLocale<'remote-bridge'>['t'], key: RemoteBridgeKey): HTMLButtonElement {
  const label = t(key)
  const found = Array.from(document.querySelectorAll('button')).find(b => b.textContent?.trim() === label)
  if (found === undefined) throw new Error('button not found: ' + key)
  return found as HTMLButtonElement
}

function qrSlot(): Element {
  const el = document.querySelector('[' + QR_VALUE_ATTR + ']')
  if (el === null) throw new Error('qr slot not found')
  return el
}

function Harness(props: {
  t: PropsLocale<'remote-bridge'>['t']
  read: () => Promise<PairTokenOutcome>
  standalone: UsePairPanelStandaloneDeps
}) {
  const hook = usePairPanel({ read: props.read, copy: async () => true, t: props.t, standalone: props.standalone })
  return (
    <div>
      <button type='button' onClick={hook.openPanel}>{'OPEN_PANEL'}</button>
      <PairPanel {...hook.panelProps} />
    </div>
  )
}

describe('standalone client API transport contract', () => {
  it('operator sends same-origin non-redirecting fetches and parses status and action outcomes without leaking hostile strings', async () => {
    // Given a fake fetch recording init options and returning scripted responses
    const inits: RequestInit[] = []
    const urls: string[] = []
    const fakeFetch: StandaloneFetch = async (url, init) => {
      urls.push(url)
      inits.push(init)
      return { ok: true, status: 200, json: async () => ({ ok: true, state: publicState({ provider: 'official', phase: 'idle' }) }) } as unknown as Response
    }
    // When reading status and posting stage action
    const status = await readStandaloneStatus({ fetchImpl: fakeFetch })
    const action = await postStandaloneAction('stage', { publicOrigin: ORIGIN, invite: 'x' }, { fetchImpl: fakeFetch })
    // Then both requests enforce redirect error and same-origin mode and pass allowlisted URLs
    expect(status.kind).toBe('ok')
    expect(action.kind).toBe('ok')
    expect(urls).toEqual(['remote-bridge/standalone', 'remote-bridge/standalone/stage'])
    expect(inits.map(i => [i.redirect, i.mode, i.cache])).toEqual([['error', 'same-origin', 'no-store'], ['error', 'same-origin', 'no-store']])

    // And hostile server codes, 403 statuses, bad shapes and network failures map to safe bounded outcomes
    const hostileCode = await postStandaloneAction('confirm', {}, {
      fetchImpl: async () => ({ ok: false, status: 400, json: async () => ({ ok: false, code: 'bad code with SECRET ' + 'z'.repeat(80), detail: 'not safe detail!' }) }) as unknown as Response,
    })
    const writePending403 = await postStandaloneAction('confirm', {}, {
      fetchImpl: async () => ({ ok: false, status: 403, json: async () => ({ ok: false, code: 'write-pending' }) }) as unknown as Response,
    })
    const plainForbidden = await postStandaloneAction('unbind', {}, {
      fetchImpl: async () => ({ ok: false, status: 403, json: async () => ({ ok: false, code: 'forbidden' }) }) as unknown as Response,
    })
    const readForbidden = await readStandaloneStatus({ fetchImpl: async () => ({ ok: false, status: 403, json: async () => ({}) }) as unknown as Response })
    const badStateShape = await readStandaloneStatus({ fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ ok: true, state: { provider: 'weird' } }) }) as unknown as Response })
    const activeNoRoute = parseStandalonePublicState({ ...publicState(), active: { ...leaseView(true), routeId: undefined } })
    const netFail = await readStandaloneStatus({ fetchImpl: async () => { throw new Error('socket down secret=' + SECRET_INVITE_CANARY) } })
    const netFailPost = await postStandaloneAction('stage', {}, { fetchImpl: async () => { throw new Error('offline ' + SECRET_INVITE_CANARY) } })
    expect(hostileCode).toMatchObject({ kind: 'rejected', code: 'http-400', detail: 'upstream' })
    expect(JSON.stringify(hostileCode)).not.toContain('SECRET')
    expect(writePending403).toMatchObject({ kind: 'rejected', code: 'write-pending' })
    expect(plainForbidden).toEqual({ kind: 'forbidden' })
    expect(readForbidden).toEqual({ kind: 'forbidden' })
    expect(badStateShape).toEqual({ kind: 'failed', status: 200 })
    expect(activeNoRoute).toBeUndefined()
    expect(netFail).toEqual({ kind: 'unreachable' })
    expect(netFailPost).toEqual({ kind: 'unreachable' })
  })
})

describe('standalone PairPanel rendering and loopback restrictions', () => {
  it('user renders no invite inputs and local-only hint on non-loopback pages for both locales and maps every loopback host accurately', () => {
    // Given selectedProvider standalone-v1 but loopbackPage false on a synthetic standalone view
    expect(isLoopbackPageHostname('127.0.0.1')).toBe(true)
    expect(isLoopbackPageHostname('LOCALHOST')).toBe(true)
    expect(isLoopbackPageHostname('[::1]')).toBe(true)
    expect(isLoopbackPageHostname('192.168.1.20')).toBe(false)
    expect(isLoopbackPageHostname('relay.example.org')).toBe(false)
    const base: PairPanelState = { kind: 'ready', token: 'tok', issuedAt: Date.now(), expiresAt: Date.now() + 30_000, origin: null, originSource: null, pairingUrl: 'wss://official.example.test/ios/v1#token=tok' }
    for (const dict of [zh, en]) {
      const t = makeT(dict)
      const view: StandalonePanelView = {
        selectedProvider: 'standalone-v1', loopbackPage: false, busy: false, originDraft: ORIGIN, inviteDraft: SECRET_INVITE_CANARY,
        releaseNotice: false, confirmSwitchOpen: false, confirmUnbindOpen: false, switchAcknowledged: false, unbindAcknowledged: false,
        onSelectProvider() {}, onOriginChange() {}, onInviteChange() {}, onStage() {}, onConfirm() {}, onCancel() {}, onUnbind() {},
        onRequestConfirmSwitch() {}, onCancelConfirmSwitch() {}, onRequestUnbind() {}, onCancelUnbind() {}, onSwitchAcknowledgedChange() {}, onUnbindAcknowledgedChange() {}, onRefreshStatus() {},
      }
      // When rendering PairPanel with that view
      render(<PairPanel t={t} state={base} now={Date.now()} host='127.0.0.1:3080' copy='idle' showing={true} closing={false} id='p-test' onClose={() => {}} onExited={() => {}} onRefresh={() => {}} onCopy={() => {}} standalone={view} />)
      // Then password input and origin input and stage button are absent and localOnlyHint is shown
      expect(document.querySelector('input[type="password"]')).toBeNull()
      expect(document.querySelector('input[type="text"]')).toBeNull()
      expect(screen.queryByText(t('relay.localOnlyHint')) !== null).toBe(true)
      expect(document.body.textContent ?? '').not.toContain(SECRET_INVITE_CANARY)
      cleanup()
    }
  })

  for (const localeCase of [{ name: 'zh', dict: zh }, { name: 'en', dict: en }]) {
    it('user completes standalone bind switch and unready-to-ready QR lifecycle in ' + localeCase.name + ' without ever displaying the invite', async () => {
      // Given hook-backed PairPanel starting with official provider and a scripted standalone lifecycle
      const t = makeT(localeCase.dict)
      const official = officialCode()
      const saUrl = ORIGIN + '/ios/v1#token=Tk&relay=standalone-v1&route=' + ROUTE
      let readCount = 0
      let currentRead: PairTokenOutcome = official
      const read = async (): Promise<PairTokenOutcome> => { readCount += 1; return currentRead }
      const stageDeferred = deferred<StandaloneActionOutcome>()
      const calls: Array<{ action: string; body: Record<string, unknown> }> = []
      let stageStarted = false
      const runAction: NonNullable<UsePairPanelStandaloneDeps['runAction']> = async (action, body) => {
        calls.push({ action, body })
        if (action === 'stage') { stageStarted = true; return await stageDeferred.promise }
        if (action === 'confirm') {
          currentRead = standaloneCode(saUrl)
          return { kind: 'ok', state: publicState({ provider: 'standalone-v1', phase: 'connected', active: leaseView(true) }) }
        }
        if (action === 'unbind') {
          currentRead = official
          return { kind: 'ok', released: false, state: publicState({ provider: 'official', phase: 'idle', releasePending: true }) }
        }
        return { kind: 'ok', released: true, state: publicState({}) }
      }
      const readStatus = async (): Promise<StandaloneStatusOutcome> => ({ kind: 'ok', state: publicState({}) })
      render(<Harness t={t} read={read} standalone={{ readStatus, runAction }} />)
      // When opening panel and switching to standalone provider
      await act(async () => { fireEvent.click(screen.getByText('OPEN_PANEL')); await Promise.resolve() })
      const standaloneBtn = buttonByLabel(t, 'relay.providerStandalone')
      expect(buttonByLabel(t, 'relay.providerOfficial').getAttribute('aria-pressed')).toBe('true')
      await act(async () => { fireEvent.click(standaloneBtn); await Promise.resolve() })
      // Then standalone inputs appear and invite input is password-masked
      const originInput = screen.getByLabelText(t('relay.originLabel')) as HTMLInputElement
      const inviteInput = screen.getByLabelText(t('relay.inviteLabel')) as HTMLInputElement
      expect(originInput.getAttribute('type')).toBe('text')
      expect(inviteInput.getAttribute('type')).toBe('password')
      expect(standaloneBtn.getAttribute('aria-pressed')).toBe('true')

      await act(async () => {
        fireEvent.change(originInput, { target: { value: ORIGIN } })
        fireEvent.change(inviteInput, { target: { value: SECRET_INVITE_CANARY } })
        await Promise.resolve()
      })
      expect(inviteInput.value).toBe(SECRET_INVITE_CANARY)
      // When clicking stage, invite field clears immediately before network resolves and busy blocks duplicate submits
      await act(async () => { fireEvent.click(buttonByText(t, 'relay.action.stage')); await Promise.resolve() })
      expect(stageStarted).toBe(true)
      expect(inviteInput.value).toBe('')
      expect(inviteInput.disabled).toBe(true)
      expect(document.body.textContent ?? '').not.toContain(SECRET_INVITE_CANARY)
      await act(async () => { fireEvent.click(buttonByText(t, 'relay.action.stage')); await Promise.resolve() })
      expect(calls.filter(c => c.action === 'stage')).toHaveLength(1)

      // When stage resolves attached, staged status appears with confirm and cancel actions
      const stagedSnap = publicState({
        provider: 'official', phase: 'staged',
        staged: { publicOrigin: ORIGIN, instanceId: INST, expiresAt: Date.now() + 3600_000, attached: true, leaseValid: true },
      })
      await act(async () => { stageDeferred.resolve({ kind: 'ok', state: stagedSnap }); await stageDeferred.promise })
      expect(screen.getByText(t('relay.phase.staged')) !== null).toBe(true)
      expect(document.body.textContent ?? '').not.toContain(SECRET_INVITE_CANARY)

      // When opening switch confirmation box, confirm button is gated by acknowledgement checkbox
      await act(async () => { fireEvent.click(buttonByText(t, 'relay.action.confirm')); await Promise.resolve() })
      const confirmBox = document.querySelector('[data-confirm="switch"]')
      expect(confirmBox !== null).toBe(true)
      const checkbox = confirmBox!.querySelector('input[type="checkbox"]') as HTMLInputElement
      const submitConfirm = () => Array.from(confirmBox!.querySelectorAll('button')).find(b => b.textContent?.trim() === t('relay.action.confirm')) as HTMLButtonElement
      expect(submitConfirm().disabled).toBe(true)
      await act(async () => { fireEvent.click(submitConfirm()); await Promise.resolve() })
      expect(calls.some(c => c.action === 'confirm')).toBe(false)
      await act(async () => { fireEvent.click(checkbox); await Promise.resolve() })
      expect(submitConfirm().disabled).toBe(false)
      const readsBeforeConfirm = readCount
      await act(async () => { fireEvent.click(submitConfirm()); await Promise.resolve(); await Promise.resolve() })
      // Then confirm ran, minted a fresh QR, and rendered standalone QR URL with official origin not in QR slot
      expect(calls.some(c => c.action === 'confirm')).toBe(true)
      expect(readCount).toBeGreaterThan(readsBeforeConfirm)
      expect(qrSlot().getAttribute(QR_VALUE_ATTR)).toBe(saUrl)
      expect(qrSlot().querySelector('svg') !== null).toBe(true)

      // When switching to official provider tab and running unbind with checkbox, released:false shows release notice
      await act(async () => { fireEvent.click(buttonByLabel(t, 'relay.providerOfficial')); await Promise.resolve() })
      await act(async () => { fireEvent.click(buttonByText(t, 'relay.action.unbind')); await Promise.resolve() })
      const unbindBox = document.querySelector('[data-confirm="unbind"]')!
      expect(unbindBox !== null).toBe(true)
      const uCheck = unbindBox.querySelector('input[type="checkbox"]') as HTMLInputElement
      const uSubmit = () => Array.from(unbindBox.querySelectorAll('button')).find(b => b.textContent?.trim() === t('relay.action.confirmUnbind')) as HTMLButtonElement
      expect(uSubmit().disabled).toBe(true)
      await act(async () => { fireEvent.click(uCheck); await Promise.resolve() })
      expect(uSubmit().disabled).toBe(false)
      await act(async () => { fireEvent.click(uSubmit()); await Promise.resolve(); await Promise.resolve() })
      expect(calls.some(c => c.action === 'unbind')).toBe(true)
      expect(screen.getByText(t('relay.unbindUnconfirmed')) !== null).toBe(true)
    })

    it('user withholds scannable QR and Copy for unready standalone codes and shows qrNotReady in ' + localeCase.name, async () => {
      // Given active standalone provider where pairing code is not ready yet
      const t = makeT(localeCase.dict)
      const unreadyCode: PairTokenOutcome = {
        kind: 'ok', token: '', expiresAt: 0, origin: ORIGIN, originSource: 'realtime',
        pairingUrl: null, relayProvider: 'standalone-v1', standaloneOrigin: ORIGIN, standaloneReady: false,
      }
      const readStatus = async (): Promise<StandaloneStatusOutcome> => ({
        kind: 'ok', state: publicState({ provider: 'standalone-v1', phase: 'reconnecting', active: { ...leaseView(false), attached: false } }),
      })
      render(<Harness t={t} read={async () => unreadyCode} standalone={{ readStatus }} />)
      // When opening the panel and receiving the unready pairing outcome
      await act(async () => { fireEvent.click(screen.getByText('OPEN_PANEL')); await Promise.resolve(); await Promise.resolve() })
      // Then no QR SVG, empty QR value, Copy disabled, qrNotReady shown and official public hostname not in QR slot
      expect(qrSlot().getAttribute(QR_VALUE_ATTR)).toBe('')
      expect(qrSlot().querySelector('svg')).toBeNull()
      const copyBtn = document.querySelector('[data-dsh-part="' + PART_COPY + '"]') as HTMLButtonElement
      expect(copyBtn.disabled).toBe(true)
      expect(screen.getByText(t('relay.qrNotReady')) !== null).toBe(true)
      expect(document.body.textContent ?? '').not.toContain('official.example.test')
    })
  }

  it('user local cancel without draft never calls server and write-pending error renders localized hint', async () => {
    // Given hook-backed panel with pure local edits and a write-pending error from confirm
    const t = makeT(en)
    let readCalls = 0
    const read = async (): Promise<PairTokenOutcome> => { readCalls += 1; return officialCode() }
    const calls: string[] = []
    const stagedSnap = publicState({
      provider: 'official', phase: 'staged',
      staged: { publicOrigin: ORIGIN, instanceId: INST, expiresAt: Date.now() + 3600_000, attached: true, leaseValid: true },
    })
    const runAction: NonNullable<UsePairPanelStandaloneDeps['runAction']> = async (action) => {
      calls.push(action)
      if (action === 'stage') return { kind: 'ok', state: stagedSnap }
      if (action === 'confirm') return { kind: 'rejected', code: 'write-pending', state: stagedSnap }
      return { kind: 'ok', released: true, state: publicState({}) }
    }
    render(<Harness t={t} read={read} standalone={{ readStatus: async () => ({ kind: 'ok', state: publicState({}) }), runAction }} />)
    await act(async () => { fireEvent.click(screen.getByText('OPEN_PANEL')); await Promise.resolve() })
    await act(async () => { fireEvent.click(buttonByLabel(t, 'relay.providerStandalone')); await Promise.resolve() })
    const originInput = screen.getByLabelText(t('relay.originLabel')) as HTMLInputElement
    const inviteInput = screen.getByLabelText(t('relay.inviteLabel')) as HTMLInputElement
    await act(async () => {
      fireEvent.change(originInput, { target: { value: ORIGIN } })
      fireEvent.change(inviteInput, { target: { value: 'draft-secret' } })
      await Promise.resolve()
    })
    // When cancelling a pure local draft, zero runAction calls occur and provider returns to official
    const beforeCancelActions = calls.length
    await act(async () => { fireEvent.click(buttonByText(t, 'relay.action.cancel')); await Promise.resolve() })
    expect(calls.length).toBe(beforeCancelActions)
    expect(buttonByLabel(t, 'relay.providerOfficial').getAttribute('aria-pressed')).toBe('true')

    // When staging and confirming with write-pending rejection, writePendingHint is displayed
    await act(async () => { fireEvent.click(buttonByLabel(t, 'relay.providerStandalone')); await Promise.resolve() })
    await act(async () => {
      fireEvent.change(screen.getByLabelText(t('relay.originLabel')), { target: { value: ORIGIN } })
      fireEvent.change(screen.getByLabelText(t('relay.inviteLabel')), { target: { value: 'draft-secret-2' } })
      await Promise.resolve()
    })
    await act(async () => { fireEvent.click(buttonByText(t, 'relay.action.stage')); await Promise.resolve() })
    await act(async () => { fireEvent.click(buttonByText(t, 'relay.action.confirm')); await Promise.resolve() })
    const confirmBox = document.querySelector('[data-confirm="switch"]')!
    const cb = confirmBox.querySelector('input[type="checkbox"]') as HTMLInputElement
    await act(async () => { fireEvent.click(cb); await Promise.resolve() })
    const submitConfirm = Array.from(confirmBox.querySelectorAll('button')).find(b => b.textContent?.trim() === t('relay.action.confirm')) as HTMLButtonElement
    await act(async () => { fireEvent.click(submitConfirm); await Promise.resolve(); await Promise.resolve() })
    expect(screen.getByText(t('relay.writePendingHint')) !== null).toBe(true)

    // When closing the panel while staged lease still exists, close triggers cancel of staged lease
    await act(async () => { fireEvent.click(buttonByLabel(t, 'action.close')); await Promise.resolve(); await Promise.resolve() })
    // Then close triggers cancel for the staged lease
    expect(calls).toContain('cancel')
    expect(readCalls).toBeGreaterThan(0)
  })
})
