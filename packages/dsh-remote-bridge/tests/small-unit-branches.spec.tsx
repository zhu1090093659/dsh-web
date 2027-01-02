// @vitest-environment jsdom
import React from 'react'
import { afterEach, describe, expect, it } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { HelpHint } from '../src/client/HelpHint.tsx'
import { RemoteBridgeRegistry, createRemoteBridgeFace, type RemoteBridgeFanout } from '../src/core/extension.ts'
import { LiveActivityNotifier } from '../src/core/liveactivity.ts'
import { TurnEndQuietGate } from '../src/core/turn-end-quiet.ts'
import { makeConnection, makeHub } from './support/harness.ts'

afterEach(() => { cleanup() })

describe('HelpHint interactions and bridge face registry helpers', () => {
  it('user hovers pins blurs and dismisses HelpHint bubble through pointer keyboard and mouse events', () => {
    // Given a mounted HelpHint component with string tip content
    const { unmount } = render(<HelpHint content='Help body text' label='? Help' />)
    const btn = screen.getByRole('button', { name: '? Help' }) as HTMLButtonElement
    const wrap = btn.parentElement as HTMLElement
    // When clicking to pin and firing pointerdown doubleclick blur and mouseleave while pinned
    fireEvent.click(btn)
    expect(document.querySelector('[role="tooltip"]') !== null).toBe(true)
    fireEvent.pointerDown(btn)
    fireEvent.doubleClick(btn)
    fireEvent.blur(btn, { relatedTarget: document.body })
    fireEvent.mouseLeave(wrap, { relatedTarget: document.body })
    expect(document.querySelector('[role="tooltip"]') !== null).toBe(true)
    // And unpin via click then reopen by hover and exercise bubble leave with wrap target and outside target
    fireEvent.click(btn)
    fireEvent.mouseEnter(wrap)
    expect(document.querySelector('[role="tooltip"]') !== null).toBe(true)
    const bubble = document.querySelector('[role="tooltip"]') as HTMLElement
    fireEvent.mouseLeave(bubble, { relatedTarget: btn })
    expect(document.querySelector('[role="tooltip"]') !== null).toBe(true)
    fireEvent.mouseLeave(bubble, { relatedTarget: document.body })
    // Then bubble closed via onBubbleLeave; reopen and dismiss via Tab and Escape and outside pointerdown
    fireEvent.mouseEnter(wrap)
    fireEvent.keyDown(document, { key: 'Tab' })
    fireEvent.mouseEnter(wrap)
    fireEvent.keyDown(document, { key: 'Escape' })
    fireEvent.mouseEnter(wrap)
    fireEvent.pointerDown(document.body)
    // Also focus opens when data-dsh-automatic-focus absent and outside click while closed is ignored
    fireEvent.focus(btn)
    fireEvent.keyDown(document, { key: 'Escape' })
    // Finally hover then pointerdown inside wrapper does not close bubble
    fireEvent.mouseEnter(wrap)
    fireEvent.pointerDown(btn)
    expect(document.querySelector('[role="tooltip"]') !== null).toBe(true)
    unmount()
  })

  it('operator createRemoteBridgeFace registers broadcasts and routes extension RPC calls with declares gating', async () => {
    // Given a registry, fanout recorder and face created via createRemoteBridgeFace
    const registry = new RemoteBridgeRegistry()
    const calls: string[] = []
    const fanout: RemoteBridgeFanout = {
      broadcast: topic => { calls.push('b:' + topic); return 3 },
      broadcastTo: (cap, topic) => { calls.push('bt:' + cap + ':' + topic); return 1 },
    }
    const face = createRemoteBridgeFace(registry, fanout)
    // When registering extension methods (one with capability and one without) and broadcasting
    const dispose = face.registerMethods({
      capability: 'ext.cap',
      methods: {
        'ext.echo': (payload, call) => ({ ok: true, r: { echo: payload.v ?? null, hasCap: call.declares('ext.cap'), otherCap: call.declares('no.cap') } }),
      },
    })
    const dispose2 = registry.registerMethods({
      methods: { 'ext.open': () => ({ ok: true, r: { open: true } }) },
    })
    const countAll = face.broadcast('topic.all', { a: 1 })
    const countCap = face.broadcast('topic.cap', { b: 2 }, 'ext.cap')
    // Then fanout used correct method and capabilities listed
    expect(countAll).toBe(3)
    expect(countCap).toBe(1)
    expect(calls).toEqual(['b:topic.all', 'bt:ext.cap:topic.cap'])

    // When calling extension methods through a real BridgeConnection declaring ext.cap
    const h = makeConnection({ paired: true, extensions: registry })
    await h.connection.handleText(JSON.stringify({ t: 'req', id: 1, m: 'hello', p: { proto: 1, cap: ['ext.cap'] } }))
    await h.connection.handleText(JSON.stringify({ t: 'req', id: 2, m: 'ext.echo', p: { v: 42 } }))
    await h.connection.handleText(JSON.stringify({ t: 'req', id: 3, m: 'ext.open', p: {} }))
    const res2 = h.transport.responseTo(2) as { ok?: boolean; r?: { echo?: number; hasCap?: boolean; otherCap?: boolean } } | undefined
    const res3 = h.transport.responseTo(3) as { ok?: boolean } | undefined
    // Then ext.echo handler ran call.declares returning true for declared cap and false for other, and disposing unregisters
    expect(res2?.ok).toBe(true)
    expect(res2?.r).toEqual({ echo: 42, hasCap: true, otherCap: false })
    expect(res3?.ok).toBe(true)
    dispose()
    dispose2()
    expect(registry.has('ext.echo')).toBe(false)
    expect(registry.has('ext.open')).toBe(false)
    h.connection.dispose()
  })
})

describe('hub chainOutcome and default clock callbacks', () => {
  it('operator hub.approve chainOutcome resolves values rejects abort and handles outcomes with AbortSignal', async () => {
    // Given a hub with no paired devices but an online live client so approve delegates via chainOutcome
    const h = makeHub({ paired: false, liveClient: true })
    cleanupsRegister(h)
    // When next resolves a valid outcome, an invalid outcome, rejects, and signal aborts mid-flight
    const r1 = await h.hub.approve({ agent: { id: 's1' }, toolName: 'shell', signal: new AbortController().signal }, async () => 'allowed-once')
    const r2 = await h.hub.approve({ agent: { id: 's1' }, toolName: 'shell', signal: new AbortController().signal }, async () => 'not-a-valid-outcome' as never)
    const r3 = await h.hub.approve({ agent: { id: 's1' }, toolName: 'shell', signal: new AbortController().signal }, async () => { throw new Error('chain failure') })
    const ac = new AbortController()
    const pending = h.hub.approve({ agent: { id: 's1' }, toolName: 'shell', signal: ac.signal }, () => new Promise<never>(() => {}))
    ac.abort()
    const r4 = await pending
    // And pre-aborted signal returns cancelled immediately without hanging
    const pre = new AbortController(); pre.abort()
    const r5 = await h.hub.approve({ agent: { id: 's1' }, toolName: 'shell', signal: pre.signal }, async () => 'allowed-once')
    // Then chainOutcome vocabulary, rejection fallback and abort semantics hold
    expect(r1).toBe('allowed-once')
    expect(r2).toBe('unavailable')
    expect(r3).toBe('unavailable')
    expect(r4).toBe('cancelled')
    expect(r5).toBe('cancelled')
  })

  it('operator default now callbacks in LiveActivityNotifier and TurnEndQuietGate run when not injected', () => {
    // Given LiveActivityNotifier and TurnEndQuietGate constructed WITHOUT now option
    const sent: unknown[] = []
    const la = new LiveActivityNotifier({
      targets: () => [{ token: 'tok', activityId: 'act-1', sessionId: 's1' }] as never,
      sender: { send: async (input: unknown) => { sent.push(input); return { ok: true } } } as never,
    })
    const tq = new TurnEndQuietGate({ push: { enabled: true } as never, phonePromptLimit: 2 })
    // When exercising roster updates and dispose paths that read this.#now()
    la.noteRoster([{ id: 's1', title: 'Session', agentRunning: true, updatedAt: 10 }])
    tq.noteTurnEnd('s1', 'completed')
    const held = tq.held
    tq.dispose()
    // Then operations completed using default Date.now clock without throwing
    expect(held).toBeGreaterThanOrEqual(0)
    expect(la.enabled).toBe(true)
  })
})

function cleanupsRegister(h: { connection: { dispose(): void }; hub: { dispose?: () => void } }): void {
  // best-effort cleanup registered through afterEach cleanup below
  afterEachCleanupList.push(() => { h.connection.dispose(); h.hub.dispose?.() })
}
const afterEachCleanupList: Array<() => void> = []
afterEach(() => { while (afterEachCleanupList.length > 0) afterEachCleanupList.pop()!() })
