// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it } from 'vitest'
import { createPrng } from '../../../shared/testing/pbt.ts'
import { TerminalTab } from '../src/client/panel/TerminalTab.tsx'
import { PanelController } from '../src/client/panel/controller.ts'
import { tt } from '../src/client/panel/helpers.ts'
import type { SshApi, TerminalConnection } from '../src/client/api.ts'
import type { SshHostSummary } from '../src/protocol.ts'

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

if (typeof window !== 'undefined' && typeof window.matchMedia === 'undefined') {
  window.matchMedia = () => ({
    matches: false, media: '', onchange: null,
    addListener: () => {}, removeListener: () => {}, addEventListener: () => {}, removeEventListener: () => {}, dispatchEvent: () => false,
  }) as unknown as MediaQueryList
}

const roots: Root[] = []

afterEach(() => {
  for (const r of roots.splice(0)) act(() => { r.unmount() })
  document.body.replaceChildren()
})

function host(alias: string): SshHostSummary {
  return {
    alias, host: alias + '.test', port: 22, user: 'ops', auth: 'password', keyReady: false,
    proxyJump: [], tags: [], forwardAgent: false, createdAt: 0, updatedAt: 0,
  }
}

function makeDeferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(r => { resolve = r })
  return { promise, resolve }
}

interface FakeLink {
  connection: TerminalConnection
  state: { closeCalls: number; detachCalls: number; open: boolean }
}

function makeLink(open: boolean): FakeLink {
  const state = { closeCalls: 0, detachCalls: 0, open }
  const connection: TerminalConnection = {
    onReady: undefined, onOutput: undefined, onExit: undefined, onAuthPrompt: undefined,
    send() {}, resize() {}, sendAuthResponse() {},
    detach() { state.detachCalls += 1 },
    close() { state.closeCalls += 1 },
    isOpen: () => state.open,
  }
  return { connection, state }
}

interface ProbeItem { sid: string; deferred: ReturnType<typeof makeDeferred<boolean>> }

function makeApi() {
  const attached: Array<{ sid: string; link: FakeLink }> = []
  const probes: ProbeItem[] = []
  const api = {
    listHosts: async () => [host('edge'), host('other')],
    openTerminal: () => makeLink(true).connection,
    attachTerminal: (sessionId: string) => { const link = makeLink(false); attached.push({ sid: sessionId, link }); return link.connection },
    closeTerminalSession: (sessionId: string) => {
      const deferred = makeDeferred<boolean>()
      probes.push({ sid: sessionId, deferred })
      return deferred.promise
    },
  } as unknown as SshApi
  return { api, attached, probes }
}

async function mountView(api: SshApi, controller: PanelController) {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  roots.push(root)
  await act(async () => { root.render(createElement(TerminalTab, { api, controller, presetAlias: 'edge' })) })
  await flushView()
  return { container, root }
}

async function flushView(): Promise<void> {
  await act(async () => { for (let i = 0; i < 8; i += 1) await Promise.resolve() })
}

function closeControls(container: HTMLElement): HTMLButtonElement[] {
  return [...container.querySelectorAll('button')].filter(b => b.getAttribute('aria-label') === tt('terminal.closeTab')) as HTMLButtonElement[]
}

function closeOutcomeMatches(got: { present: boolean; closeError: string | undefined; sessionId: string | undefined }, exp: { present: boolean; closeError: string | undefined; sessionId: string | undefined }): boolean {
  return got.present === exp.present && got.closeError === exp.closeError && got.sessionId === exp.sessionId
}

function staleModelInvariant(tab: { status: string; sessionId?: string; closeError?: string } | undefined, lastFailureSession: string | null): boolean {
  if (lastFailureSession === null) return tab === undefined || tab.closeError === undefined
  return tab !== undefined && tab.status === 'connected' && tab.sessionId === lastFailureSession && tab.closeError === 'undelivered'
}

describe('Terminal tab close invariants (C-18, C-19, C-20)', () => {
  it('operator concurrent close requests join one in-flight probe and settle only the shared outcome', async () => {
    // Given a connected terminal tab and N concurrent close callers sharing one probe
    const RUNS = 100
    const rng = createPrng(0xc19001)
    const snapshots: Array<{ ok: boolean; got: Parameters<typeof closeOutcomeMatches>[0]; exp: Parameters<typeof closeOutcomeMatches>[0] }> = []
    // When callers invoke requestTerminalClose concurrently and the shared probe resolves
    for (let run = 0; run < RUNS; run += 1) {
      const controller = new PanelController()
      const id = controller.openTerminalTab('edge')
      controller.readyTerminalTab(id, 'sess-A')
      const d = makeDeferred<boolean>()
      let hostCalls = 0
      const fn = () => { hostCalls += 1; return d.promise }
      const first = controller.requestTerminalClose(id, fn)
      const extraCount = rng.int(1, 5)
      const others = Array.from({ length: extraCount }, () => controller.requestTerminalClose(id, fn))
      const allJoined = others.every(p => p === first)
      const stillPresentBeforeProbe = controller.terminalTab(id) !== undefined
      const gone = rng.bool()
      d.resolve(gone)
      await Promise.all([first, ...others])
      const tab = controller.terminalTab(id)
      const got = { present: tab !== undefined, closeError: tab?.closeError, sessionId: tab?.sessionId }
      const exp = gone ? { present: false, closeError: undefined, sessionId: undefined } : { present: true, closeError: 'undelivered', sessionId: 'sess-A' }
      const ok = allJoined && stillPresentBeforeProbe && hostCalls === 1 && controller.isClosingTerminalTab(id) === false
      snapshots.push({ ok, got, exp })
    }
    // Then every run joined a single call, kept the tab while pending and matched reference outcome
    expect(snapshots.every(s => s.ok && closeOutcomeMatches(s.got, s.exp))).toBe(true)
    const expSample = { present: true, closeError: 'undelivered', sessionId: 'sess-A' }
    expect(closeOutcomeMatches({ ...expSample, present: false }, expSample)).toBe(false)
    expect(closeOutcomeMatches({ ...expSample, closeError: undefined }, expSample)).toBe(false)
  })

  it('operator close failure results never write closeError onto exited or replaced session ids', async () => {
    // Given random interleavings of close starts, fail/ok settlements, exit and new-session ready events
    const RUNS = 80
    const rng = createPrng(0xc20001)
    const breaches: string[] = []
    // When applying each random step and draining that probe promise explicitly
    for (let run = 0; run < RUNS; run += 1) {
      const controller = new PanelController()
      const id = controller.openTerminalTab('edge')
      const currentSid = 'sess-start-' + run
      controller.readyTerminalTab(id, currentSid)
      let modelPresent = true
      let modelStatus = 'connected'
      let modelSessionId: string | undefined = currentSid
      let pending: { promise: Promise<void>; resolve: (b: boolean) => void; sessionId: string } | null = null
      let lastFailureSession: string | null = null
      const steps = rng.int(10, 24)
      for (let step = 0; step < steps; step += 1) {
        const op = rng.pick(['start', 'fail', 'ok', 'exit', 'newReady'])
        if (op === 'start') {
          const tab = controller.terminalTab(id)
          if (tab !== undefined && tab.status === 'connected' && tab.sessionId !== undefined) {
            const d = makeDeferred<boolean>()
            const sid = tab.sessionId
            const p = controller.requestTerminalClose(id, () => d.promise)
            if (pending === null) pending = { promise: p, resolve: d.resolve, sessionId: sid }
            else expect(p).toBe(pending.promise)
          }
        } else if (op === 'fail' && pending !== null) {
          const p = pending
          const applies = modelPresent && modelStatus === 'connected' && modelSessionId === p.sessionId
          pending = null
          p.resolve(false)
          await p.promise
          if (applies) lastFailureSession = p.sessionId
        } else if (op === 'ok' && pending !== null) {
          const p = pending
          pending = null
          p.resolve(true)
          await p.promise
          modelPresent = false
          lastFailureSession = null
        } else if (op === 'exit') {
          controller.exitTerminalTab(id, 'remote exit')
          if (modelPresent) { modelStatus = 'exited'; modelSessionId = undefined }
          lastFailureSession = null
        } else if (op === 'newReady') {
          const nextSid = 'sess-new-' + run + '-' + step
          controller.readyTerminalTab(id, nextSid)
          if (modelPresent) { modelStatus = 'connected'; modelSessionId = nextSid }
          lastFailureSession = null
        }
        const viewTab = controller.terminalTab(id)
        if (!staleModelInvariant(viewTab, lastFailureSession)) breaches.push(run + ':' + step + ':' + op)
      }
      if (pending !== null) { pending.resolve(false); await pending.promise }
    }
    // Then closeError is only ever present on the unchanged connected session of the latest failed close
    expect(breaches).toEqual([])
    expect(staleModelInvariant({ status: 'exited', closeError: 'undelivered', sessionId: 's1' }, null)).toBe(false)
    expect(staleModelInvariant({ status: 'connected', closeError: 'undelivered', sessionId: 'new-sid' }, 'old-sid')).toBe(false)
  })

  it('operator closing a connected tab during an unopened attach probes host close instead of orphaning S1', async () => {
    // Given a connected tab S1 rebound through an attach socket that is not OPEN yet (C-18 trace)
    const outcomes: boolean[] = []
    for (const delivered of [false, true]) {
      const controller = new PanelController()
      const f = makeApi()
      const view = await mountView(f.api, controller)
      const id = controller.openTerminalTab('edge')
      await act(async () => { controller.readyTerminalTab(id, 'S1-host') })
      await flushView()
      const boundAttach = f.attached[f.attached.length - 1]!
      const closeBtns = closeControls(view.container)
      // When the operator clicks close while the attach socket is still unopened
      await act(async () => { closeBtns[0]!.click() })
      await flushView()
      const pendingCountBeforeProbeSettles = controller.getSnapshot().terminalTabs.length
      f.probes[f.probes.length - 1]!.deferred.resolve(delivered)
      await flushView()
      const tabAfter = controller.terminalTab(id)
      // Then tab waits for the proven close probe and only disappears when Host close is delivered
      expect(probesSids(f.probes)).toEqual(['S1-host'])
      expect(pendingCountBeforeProbeSettles).toBe(1)
      expect(boundAttach.link.state.closeCalls).toBe(1)
      if (delivered) expect(tabAfter).toBe(undefined)
      else expect(tabAfter).toEqual(expect.objectContaining({ sessionId: 'S1-host', closeError: 'undelivered' }))
      outcomes.push(delivered ? controller.terminalTab(id) === undefined : controller.terminalTab(id)?.closeError === 'undelivered')
    }
    expect(outcomes).toEqual([true, true])
  })

  it('operator background close probe survives view unmount and foreground re-close joins it without dropping tab', async () => {
    // Given two tabs where background tab1 has an in-flight close probe that stays undelivered (C-19 trace)
    const controller = new PanelController()
    const f = makeApi()
    const firstView = await mountView(f.api, controller)
    const id1 = controller.openTerminalTab('edge')
    controller.readyTerminalTab(id1, 'S1')
    const id2 = controller.openTerminalTab('other')
    controller.readyTerminalTab(id2, 'S2')
    await act(async () => { controller.setActiveTerminalTab(id2) })
    await flushView()
    const bgIdx = controller.getSnapshot().terminalTabs.findIndex(t => t.id === id1)
    await act(async () => { closeControls(firstView.container)[bgIdx]!.click() })
    await flushView()
    // When switching away unmounts the view and a fresh view mounts and closes tab1 again in foreground
    const rootToUnmount = roots.pop()!
    act(() => { rootToUnmount.unmount() })
    const secondView = await mountView(f.api, controller)
    await act(async () => { controller.setActiveTerminalTab(id1) })
    await flushView()
    const fgIdx = controller.getSnapshot().terminalTabs.findIndex(t => t.id === id1)
    await act(async () => { closeControls(secondView.container)[fgIdx]!.click() })
    await flushView()
    const probeCountAfterSecondClose = f.probes.length
    const presentBeforeProbeSettles = controller.terminalTab(id1) !== undefined
    f.probes[0]!.deferred.resolve(false)
    await flushView()
    const finalTab = controller.terminalTab(id1)
    // Then foreground close joined the existing probe (1 probe only) and failed close kept tab with closeError
    expect(probeCountAfterSecondClose).toBe(1)
    expect(probesSids(f.probes)).toEqual(['S1'])
    expect(presentBeforeProbeSettles).toBe(true)
    expect(finalTab).toEqual(expect.objectContaining({ sessionId: 'S1', closeError: 'undelivered' }))
  })
})

function probesSids(probes: ProbeItem[]): string[] { return probes.map(p => p.sid) }
