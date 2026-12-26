// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, useState } from 'react'
import { AgentsPage } from '../src/client/AgentsPage.tsx'
import {
  createHarnessActivityFeed,
  harnessPanelItemOf,
  HarnessActivityContent,
} from '../src/client/HarnessActivityContent.tsx'
import { HarnessLiveTranscript } from '../src/client/HarnessLiveTranscript.tsx'
import { HarnessToolView } from '../src/client/HarnessToolView.tsx'
import { createHarnessStateMirror, createHarnessToolViewRegistry } from '../src/client/harness-tool-views.ts'
import { createAgentsTransport, AgentsApiError } from '../src/client/host-api.ts'
import type { AgentsTransport } from '../src/client/host-api.ts'
import { useHarnessLive } from '../src/client/harness-live.ts'
import type { HarnessLiveActions, HarnessLiveController } from '../src/client/harness-live.ts'
import { t } from '../src/client/locales.ts'
import { AGENTS_ACTIVITY_ID, createSquadRunMirror, registerAgentsSessionActivity } from '../src/client/session-activity.tsx'
import { derivedHarnessToolName } from '../src/protocol.ts'
import type {
  HarnessEntryKind,
  HarnessLiveQuery,
  HarnessPermissionOption,
  HarnessSessionStatus,
  HarnessTranscriptEntry,
} from '../src/protocol.ts'
import { activeTooltip, buttonByText, click, flush, helpButtonFor, mount, selectOption, typeInto, unmount, unmountAll } from './render.tsx'
import {
  fakeTransport,
  harnessAdapterOf,
  harnessOf,
  liveSessionOf,
  memberOf,
  runOf,
  stateOf,
  teamOf,
} from './agents-fixtures.ts'

afterEach(() => {
  vi.useRealTimers()
  unmountAll()
})

function must(container: ParentNode, selector: string): Element {
  const found = container.querySelector(selector)
  if (found === null) throw new Error('no element matching ' + selector)
  return found
}

function entryOf(seq: number, kind: HarnessEntryKind, text: string, extra: Partial<HarnessTranscriptEntry> = {}): HarnessTranscriptEntry {
  return { seq, kind, text, createdAt: seq, ...extra }
}

interface ProbeSink {
  current?: HarnessLiveController
}

function HookProbe({ transport, query, pollMs, sink }: {
  transport?: AgentsTransport
  query?: HarnessLiveQuery
  pollMs: number
  sink: ProbeSink
}): React.ReactElement {
  const live = useHarnessLive(transport, query, { pollMs })
  sink.current = live
  return <div data-dsh-part="hook-probe">{live.sessions.length}</div>
}

function fakeActions(): HarnessLiveActions & {
  send: ReturnType<typeof vi.fn>
  cancel: ReturnType<typeof vi.fn>
  respond: ReturnType<typeof vi.fn>
  close: ReturnType<typeof vi.fn>
} {
  return {
    send: vi.fn(async () => true),
    cancel: vi.fn(async () => true),
    respond: vi.fn(async () => true),
    close: vi.fn(async () => true),
  }
}

describe('useHarnessLive', () => {
  it('operator fetches on mount and refreshes on each polling interval', async () => {
    // Given the setup below, When the tested path runs, Then the assertions below capture the observable outcome.
    vi.useFakeTimers()
    let reads = 0
    const transport = fakeTransport({
      harnessLive: async () => {
        reads += 1
        return { sessions: [liveSessionOf({ id: 'live-1', updatedAt: reads })] }
      },
    })
    const sink: ProbeSink = {}
    const view = mount(<HookProbe transport={transport} query={{ id: 'live-1' }} pollMs={600} sink={sink} />)
    await flush()
    expect(transport.harnessLiveQueries).toEqual([{ id: 'live-1' }])
    expect(sink.current?.sessions[0]?.updatedAt).toBe(1)
    expect(sink.current?.loading).toBe(false)
    act(() => {
      view.root.render(<HookProbe transport={transport} query={{ id: 'live-1' }} pollMs={600} sink={sink} />)
    })
    await flush()
    expect(reads).toBe(1)
    await act(async () => { await vi.advanceTimersByTimeAsync(600) })
    expect(reads).toBe(2)
    expect(sink.current?.sessions[0]?.updatedAt).toBe(2)
    unmount(view)
  })

  it('operator does not poll with pollMs 0 and refreshes only on demand', async () => {
    // Given the setup below, When the tested path runs, Then the assertions below capture the observable outcome.
    vi.useFakeTimers()
    const transport = fakeTransport({
      harnessLive: async () => ({ sessions: [liveSessionOf({ id: 'live-1' })] }),
    })
    const sink: ProbeSink = {}
    mount(<HookProbe transport={transport} query={{ id: 'live-1' }} pollMs={0} sink={sink} />)
    await flush()
    expect(transport.harnessLiveQueries).toHaveLength(1)
    await act(async () => { await vi.advanceTimersByTimeAsync(5000) })
    expect(transport.harnessLiveQueries).toHaveLength(1)
    await act(async () => { await sink.current?.refresh() })
    expect(transport.harnessLiveQueries).toHaveLength(2)
  })

  it('operator updates the matching session from each action response and marks close as closed', async () => {
    // Given the setup below, When the tested path runs, Then the assertions below capture the observable outcome.
    let session = liveSessionOf({
      id: 'live-1',
      status: 'idle',
      canFollowUp: true,
      permission: {
        requestId: 'req-1',
        title: 'Run command?',
        options: [{ optionId: 'allow-1', name: 'Allow', kind: 'allow_once' }],
      },
    })
    const transport = fakeTransport({
      harnessLive: async () => ({ sessions: [session] }),
      harnessMessage: async (_id, text) => {
        session = { ...session, transcript: [entryOf(1, 'user', text)] }
        return { session }
      },
      harnessCancel: async () => {
        session = { ...session, status: 'idle', activeTurn: undefined }
        return { session }
      },
      harnessPermission: async () => {
        session = { ...session, status: 'running', permission: undefined }
        return { session }
      },
      harnessClose: async () => ({ ok: true }),
    })
    const sink: ProbeSink = {}
    mount(<HookProbe transport={transport} query={{ id: 'live-1' }} pollMs={0} sink={sink} />)
    await flush()
    await act(async () => { await sink.current?.send('live-1', 'follow up') })
    expect(transport.harnessMessages).toEqual([{ id: 'live-1', text: 'follow up' }])
    expect(sink.current?.sessions[0]?.transcript[0]?.text).toBe('follow up')
    await act(async () => { await sink.current?.respond('live-1', 'req-1', 'allow-1') })
    expect(transport.harnessPermissions).toEqual([{ id: 'live-1', requestId: 'req-1', optionId: 'allow-1' }])
    expect(sink.current?.sessions[0]?.status).toBe('running')
    await act(async () => { await sink.current?.cancel('live-1') })
    expect(transport.harnessCancels).toEqual(['live-1'])
    await act(async () => { await sink.current?.close('live-1') })
    expect(transport.harnessCloses).toEqual(['live-1'])
    expect(sink.current?.sessions[0]?.status).toBe('closed')
  })

  it('operator clears polling and aborts the in-flight fetch on unmount', async () => {
    // Given the setup below, When the tested path runs, Then the assertions below capture the observable outcome.
    vi.useFakeTimers()
    const signals: Array<AbortSignal | undefined> = []
    let reads = 0
    const transport = fakeTransport({
      harnessLive: async (_query, signal) => {
        reads += 1
        signals.push(signal)
        if (reads === 1) return { sessions: [liveSessionOf({ id: 'live-1' })] }
        return await new Promise(() => {})
      },
    })
    const view = mount(<HookProbe transport={transport} query={{ id: 'live-1' }} pollMs={100} sink={{}} />)
    await flush()
    expect(reads).toBe(1)
    unmount(view)
    expect(signals[0]?.aborted).toBe(true)
    await act(async () => { await vi.advanceTimersByTimeAsync(500) })
    expect(reads).toBe(1)
  })

  it('operator surfaces a fetch failure as a message without throwing', async () => {
    // Given the setup below, When the tested path runs, Then the assertions below capture the observable outcome.
    const transport = fakeTransport({
      harnessLive: async () => { throw new AgentsApiError('rejected', t('error.rejected', { detail: 'live offline' })) },
    })
    const sink: ProbeSink = {}
    mount(<HookProbe transport={transport} query={{ id: 'live-1' }} pollMs={0} sink={sink} />)
    await flush()
    expect(sink.current?.error).toBe(t('error.rejected', { detail: 'live offline' }))
    expect(sink.current?.loading).toBe(false)
    expect(sink.current?.sessions).toEqual([])
  })

  it('operator does not fetch when the query is undefined', async () => {
    // Given the setup below, When the tested path runs, Then the assertions below capture the observable outcome.
    const transport = fakeTransport({})
    const sink: ProbeSink = {}
    mount(<HookProbe transport={transport} pollMs={0} sink={sink} />)
    await flush()
    expect(transport.harnessLiveQueries).toEqual([])
    expect(sink.current?.sessions).toEqual([])
  })
})

describe('HarnessLiveTranscript', () => {
  it('operator renders status, transcript entries, tool content and localized permission choices', async () => {
    // Given the setup below, When the tested path runs, Then the assertions below capture the observable outcome.
    const actions = fakeActions()
    const options: HarnessPermissionOption[] = [
      { optionId: 'allow-1', name: 'Allow once', kind: 'allow_once' },
      { optionId: 'allow-all', name: 'Always allow', kind: 'allow_always' },
      { optionId: 'reject-1', name: 'Reject once', kind: 'reject_once' },
      { optionId: 'reject-all', name: 'Always reject', kind: 'reject_always' },
      { optionId: 'custom', name: 'Custom option', kind: 'custom' as HarnessPermissionOption['kind'] },
    ]
    const session = liveSessionOf({
      id: 'live-1',
      profileName: 'Codex CLI',
      protocol: 'claude-stream-json',
      status: 'waiting-permission',
      activeTurn: { id: 1, startedAt: 10 },
      transcript: [
        entryOf(1, 'user', 'Write the tests'),
        entryOf(2, 'assistant', 'Working on it'),
        entryOf(3, 'thought', 'Plan the cases first'),
        entryOf(4, 'tool', 'Run tests', {
          tool: { id: 'tool-1', title: 'Run tests', status: 'in_progress', summary: 'vitest run', content: 'PASS' },
        }),
        entryOf(5, 'status', 'Waiting for input'),
        entryOf(6, 'error', 'A tool failed'),
      ],
      permission: { requestId: 'req-1', title: 'Run the command?', summary: 'vitest run', options },
    })
    const view = mount(<HarnessLiveTranscript session={session} actions={actions} />)
    const root = must(view.container, '[data-dsh-part="harness-live"]')
    expect(root.getAttribute('data-status')).toBe('waiting-permission')
    expect(root.textContent).toContain('Codex CLI')
    expect(root.textContent).toContain(t('harness.status.waitingPermission'))
    expect(root.textContent).toContain(t('harness.protocol.claudeStreamJson'))
    expect(root.textContent).toContain('Working on it')
    const entries = view.container.querySelectorAll('[data-dsh-part="harness-live-entry"]')
    expect(entries).toHaveLength(6)
    const thought = must(view.container, 'details[data-kind="thought"]')
    expect(thought.textContent).toContain('Plan the cases first')
    const tool = must(view.container, '[data-kind="tool"]')
    expect(tool.textContent).toContain('Run tests')
    expect(tool.textContent).toContain('vitest run')
    expect(must(tool, 'pre').textContent).toBe('PASS')
    const permission = must(view.container, '[data-dsh-part="harness-permission"]') as HTMLElement
    expect(permission.textContent).toContain('Run the command?')
    expect(permission.textContent).toContain(t('harness.live.allowOnce'))
    expect(permission.textContent).toContain(t('harness.live.allowAlways'))
    expect(permission.textContent).toContain(t('harness.live.rejectOnce'))
    expect(permission.textContent).toContain(t('harness.live.rejectAlways'))
    expect(permission.textContent).toContain('Custom option')
    click(buttonByText(permission, t('harness.live.allowOnce')))
    await flush()
    expect(actions.respond).toHaveBeenCalledWith('live-1', 'req-1', 'allow-1')
    const controls = must(view.container, '[data-dsh-part="harness-live-controls"]') as HTMLElement
    click(buttonByText(controls, t('harness.live.cancel')))
    await flush()
    expect(actions.cancel).toHaveBeenCalledWith('live-1')
    click(buttonByText(controls, t('harness.live.close')))
    await flush()
    expect(actions.close).toHaveBeenCalledWith('live-1')
  })

  it('operator enables follow-up only for an idle session that can continue and clears the draft on success', async () => {
    // Given the setup below, When the tested path runs, Then the assertions below capture the observable outcome.
    const actions = fakeActions()
    const running = liveSessionOf({ id: 'live-1', status: 'running', canFollowUp: false, activeTurn: { id: 1, startedAt: 1 } })
    const first = mount(<HarnessLiveTranscript session={running} actions={actions} />)
    const runningInput = must(first.container, 'textarea') as HTMLTextAreaElement
    expect(runningInput.disabled).toBe(true)
    expect((buttonByText(first.container, t('harness.live.send')) as HTMLButtonElement).disabled).toBe(true)
    unmountAll()
    const idle = liveSessionOf({ id: 'live-1', status: 'idle', canFollowUp: true })
    const second = mount(<HarnessLiveTranscript session={idle} actions={actions} />)
    const input = must(second.container, 'textarea') as HTMLTextAreaElement
    expect(input.disabled).toBe(false)
    expect(input.maxLength).toBe(32000)
    const send = buttonByText(second.container, t('harness.live.send')) as HTMLButtonElement
    expect(send.disabled).toBe(true)
    typeInto(input, 'follow up')
    expect(send.disabled).toBe(false)
    click(send)
    await flush()
    expect(actions.send).toHaveBeenCalledWith('live-1', 'follow up')
    expect(input.value).toBe('')
    typeInto(input, 'second follow up')
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true }))
    })
    await flush()
    expect(actions.send).toHaveBeenCalledWith('live-1', 'second follow up')
  })

  it('operator hides close on a closed session and shows the inline error text', () => {
    // Given the setup below, When the tested path runs, Then the assertions below capture the observable outcome.
    const closed = liveSessionOf({ id: 'live-1', status: 'closed', canFollowUp: false })
    const view = mount(<HarnessLiveTranscript session={closed} actions={fakeActions()} error="request failed" />)
    expect((buttonByText(view.container, t('harness.live.send')) as HTMLButtonElement).disabled).toBe(true)
    expect([...view.container.querySelectorAll('button')].some(button => button.textContent === t('harness.live.close'))).toBe(false)
    expect(must(view.container, '[role="alert"]').textContent).toBe('request failed')
  })
})

function toolBlock(description?: string, prompt?: string): unknown {
  return {
    phase: 'start',
    args: {
      text: (name: string) => (name === 'description' ? description : name === 'prompt' ? prompt : undefined),
    },
  }
}

describe('HarnessToolView', () => {
  it('operator polls by callId and renders the transcript once a live session exists', async () => {
    // Given the setup below, When the tested path runs, Then the assertions below capture the observable outcome.
    const transport = fakeTransport({
      harnessLive: async (query) => ({
        sessions: query.callId === 'call-1'
          ? [liveSessionOf({ id: 'live-1', callId: 'call-1', status: 'running', transcript: [entryOf(1, 'assistant', 'Live output')] })]
          : [],
      }),
    })
    const view = mount(
      <HarnessToolView
        callId="call-1"
        toolName={derivedHarnessToolName('codex-cli')}
        phase="start"
        block={toolBlock('Inspect the repo')}
        transport={transport}
        pollMs={0}
      />,
    )
    await flush()
    expect(transport.harnessLiveQueries).toContainEqual({ callId: 'call-1' })
    const card = must(view.container, '[data-dsh-part="harness-tool-card"]')
    expect(card.textContent).toContain('Inspect the repo')
    must(card, '[data-dsh-part="harness-live"]')
    expect(card.textContent).toContain('Live output')
  })

  it('operator shows a compact preparing or starting row with the args description until a session appears', async () => {
    // Given the setup below, When the tested path runs, Then the assertions below capture the observable outcome.
    const transport = fakeTransport({})
    const view = mount(
      <HarnessToolView
        callId="call-2"
        toolName={derivedHarnessToolName('codex-cli')}
        phase="preparing"
        block={toolBlock('Draft a plan')}
        transport={transport}
        pollMs={0}
      />,
    )
    await flush()
    const card = must(view.container, '[data-dsh-part="harness-tool-card"]')
    expect(card.textContent).toContain('Draft a plan')
    expect(card.textContent).toContain(t('harness.tool.preparing'))
    expect(card.querySelector('[data-dsh-part="harness-live"]')).toBeNull()
    unmountAll()
    const fallback = mount(
      <HarnessToolView
        callId="call-3"
        toolName={derivedHarnessToolName('codex-cli')}
        phase="start"
        transport={transport}
        pollMs={0}
      />,
    )
    await flush()
    const second = must(fallback.container, '[data-dsh-part="harness-tool-card"]')
    expect(second.textContent).toContain(derivedHarnessToolName('codex-cli'))
    expect(second.textContent).toContain(t('harness.tool.starting'))
  })

  it('operator collapses the live body through the provided useDisclosure hook', async () => {
    // Given the setup below, When the tested path runs, Then the assertions below capture the observable outcome.
    const transport = fakeTransport({
      harnessLive: async () => ({ sessions: [liveSessionOf({ id: 'live-1', callId: 'call-4', transcript: [entryOf(1, 'assistant', 'Hidden body')] })] }),
    })
    function Host(): React.ReactElement {
      const [expanded, setExpanded] = useState(false)
      return (
        <HarnessToolView
          callId="call-4"
          toolName={derivedHarnessToolName('codex-cli')}
          phase="start"
          transport={transport}
          pollMs={0}
          useDisclosure={() => ({ expanded, setExpanded, toggle: () => { setExpanded(value => !value) } })}
        />
      )
    }
    const view = mount(<Host />)
    await flush()
    expect(view.container.querySelector('[data-dsh-part="harness-live"]')).toBeNull()
    click(must(view.container, 'button'))
    must(view.container, '[data-dsh-part="harness-live"]')
    expect(view.container.textContent).toContain('Hidden body')
  })
})

interface FakeSlotsRecord {
  readonly options: Record<string, unknown>
  readonly component: unknown
  released: boolean
}

function fakeSlots(): {
  slots: { inject: (name: string, callback: () => (() => void) | void) => () => void; register: (options: Record<string, unknown>, component: unknown) => () => void }
  injected: string[]
  registrations: FakeSlotsRecord[]
} {
  const injected: string[] = []
  const registrations: FakeSlotsRecord[] = []
  return {
    injected,
    registrations,
    slots: {
      inject(name, callback) {
        injected.push(name)
        const dispose = callback()
        return () => { dispose?.() }
      },
      register(options, component) {
        const record: FakeSlotsRecord = { options, component, released: false }
        registrations.push(record)
        return () => { record.released = true }
      },
    },
  }
}

describe('registerHarnessToolViews', () => {
  it('operator registers enabled profiles with installed adapters and disposes removed tools', () => {
    // Given the setup below, When the tested path runs, Then the assertions below capture the observable outcome.
    const transport = fakeTransport({})
    const { slots, injected, registrations } = fakeSlots()
    const registry = createHarnessToolViewRegistry({ slots }, transport)
    const adapters = [harnessAdapterOf({ id: 'codex' })]
    registry.sync([
      harnessOf({ id: 'codex-cli', adapter: 'codex', enabled: true }),
      harnessOf({ id: 'disabled-cli', adapter: 'codex', enabled: false }),
      harnessOf({ id: 'orphan-cli', adapter: 'missing', enabled: true }),
    ], adapters)
    expect(injected).toEqual(['tool.call.toolview'])
    expect(registrations.map(record => record.options.key)).toEqual(['subagent_codex_cli'])
    expect(registrations[0]?.options.name).toBe('tool.call.toolview')
    expect(registrations[0]?.component).toBe(HarnessToolView)
    const injectProps = registrations[0]?.options.inject as (() => { transport: AgentsTransport }) | undefined
    expect(injectProps?.()).toEqual({ transport })
    registry.sync([
      harnessOf({ id: 'codex-cli', adapter: 'codex', enabled: true }),
      harnessOf({ id: 'disabled-cli', adapter: 'codex', enabled: false }),
      harnessOf({ id: 'orphan-cli', adapter: 'missing', enabled: true }),
    ], adapters)
    expect(registrations).toHaveLength(1)
    registry.sync([harnessOf({ id: 'second-cli', adapter: 'codex', enabled: true })], adapters)
    expect(registrations.map(record => record.options.key)).toEqual(['subagent_codex_cli', 'subagent_second_cli'])
    expect(registrations[0]?.released).toBe(true)
    registry.dispose()
    expect(registrations[1]?.released).toBe(true)
  })

  it('operator stays quiet when slots are unavailable', () => {
    // Given the setup below, When the tested path runs, Then the assertions below capture the observable outcome.
    const transport = fakeTransport({})
    const registry = createHarnessToolViewRegistry({}, transport)
    expect(() => { registry.sync([harnessOf({ id: 'codex-cli', adapter: 'codex', enabled: true })], [harnessAdapterOf()]) }).not.toThrow()
    expect(() => { registry.dispose() }).not.toThrow()
  })

  it('operator mirrors profiles and adapters from a state view', () => {
    // Given the setup below, When the tested path runs, Then the assertions below capture the observable outcome.
    const mirror = createHarnessStateMirror()
    const view = mirror.setState({ ...stateOf([]), harnesses: [harnessOf()], harnessAdapters: [harnessAdapterOf()] })
    expect(view.profiles.map(profile => profile.id)).toEqual(['codex-cli'])
    expect(view.adapters.map(adapter => adapter.id)).toEqual(['codex'])
    expect(mirror.getSnapshot()).toBe(view)
  })
})

describe('harness session panel activity', () => {
  it('operator maps each live session to an expandable panel item with status, details and stop', async () => {
    // Given the setup below, When the tested path runs, Then the assertions below capture the observable outcome.
    const transport = fakeTransport({
      harnessCancel: async () => ({ session: liveSessionOf({ id: 'live-1', status: 'idle' }) }),
    })
    const running = liveSessionOf({
      id: 'live-1',
      status: 'running',
      updatedAt: 1234,
      activeTurn: { id: 1, startedAt: 10 },
      transcript: [entryOf(1, 'assistant', 'Line one\nline two')],
    })
    const item = harnessPanelItemOf(running, transport)
    expect(item.id).toBe('harness:live-1')
    expect(item.status).toBe('running')
    expect(item.text).toBe(t('harness.activity.text', { name: 'Codex CLI', state: t('harness.status.running') }))
    expect(item.time).toBe(10)
    expect(item.action).toEqual({ kind: 'expand' })
    expect(item.weight).toBe(2)
    expect(item.details?.title).toBe('Codex CLI')
    expect(item.details?.statusText).toBe(t('harness.status.running'))
    expect(item.details?.description?.[0]).toContain('Line one line two')
    expect(item.onStop).toBeTypeOf('function')
    await item.onStop?.()
    expect(transport.harnessCancels).toEqual(['live-1'])
  })

  it('operator maps every session status to its DSH panel status and only offers stop for an active turn', () => {
    // Given the setup below, When the tested path runs, Then the assertions below capture the observable outcome.
    const transport = fakeTransport({})
    const cases: Array<[HarnessSessionStatus, string]> = [
      ['starting', 'waiting'],
      ['running', 'running'],
      ['waiting-permission', 'attention'],
      ['idle', 'done'],
      ['failed', 'failed'],
      ['closed', 'canceled'],
    ]
    for (const [status, expected] of cases) {
      const session = liveSessionOf({ id: 'live-1', status })
      const item = harnessPanelItemOf(session, transport)
      expect(item.status).toBe(expected)
      expect(item.onStop).toBeUndefined()
    }
  })

  it('operator polls parentSessionId only while listeners exist and keeps the last list on errors', async () => {
    // Given the setup below, When the tested path runs, Then the assertions below capture the observable outcome.
    vi.useFakeTimers()
    let calls = 0
    let fail = false
    const transport = fakeTransport({
      harnessLive: async (query) => {
        calls += 1
        expect(query).toEqual({ parentSessionId: 'session-1' })
        if (fail) throw new Error('offline')
        return { sessions: [liveSessionOf({ id: 'live-1', updatedAt: calls })] }
      },
    })
    const feed = createHarnessActivityFeed(transport, 'session-1', 700)
    const onChange = vi.fn()
    const off = feed.subscribe(onChange)
    await flush()
    expect(calls).toBe(1)
    expect(feed.getSnapshot()[0]?.updatedAt).toBe(1)
    await act(async () => { await vi.advanceTimersByTimeAsync(700) })
    expect(calls).toBe(2)
    expect(onChange).toHaveBeenCalled()
    fail = true
    await act(async () => { await vi.advanceTimersByTimeAsync(700) })
    expect(calls).toBe(3)
    expect(feed.getSnapshot()[0]?.updatedAt).toBe(2)
    off()
    await act(async () => { await vi.advanceTimersByTimeAsync(2100) })
    expect(calls).toBe(3)
  })

  it('operator registers the panel content slot keyed by the agents activity id when a transport is present', () => {
    // Given the setup below, When the tested path runs, Then the assertions below capture the observable outcome.
    const transport = fakeTransport({})
    const injected: string[] = []
    const registrations: Array<{ options: Record<string, unknown>; component: unknown }> = []
    let released = 0
    const ctx = {
      slots: {
        inject(name: string, callback: () => () => void) {
          injected.push(name)
          return callback()
        },
        register(options: Record<string, unknown>, component: unknown) {
          registrations.push({ options, component })
          return () => { released += 1 }
        },
      },
    }
    const dispose = registerAgentsSessionActivity(ctx as never, createSquadRunMirror(), undefined, transport)
    expect(injected).toEqual(['conversation.session.panel.activity.icon', 'conversation.session.panel.activity.item.content'])
    const content = registrations.find(entry => entry.options.name === 'conversation.session.panel.activity.item.content')
    expect(content?.options.key).toBe(AGENTS_ACTIVITY_ID)
    const injectProps = content?.options.inject as (() => { transport: AgentsTransport }) | undefined
    expect(injectProps?.()).toEqual({ transport })
    expect(content?.component).toBe(HarnessActivityContent)
    dispose()
    expect(released).toBe(2)
  })

  it('operator renders the transcript for a harness item id and nothing for other item ids', async () => {
    // Given the setup below, When the tested path runs, Then the assertions below capture the observable outcome.
    const transport = fakeTransport({
      harnessLive: async () => ({
        sessions: [liveSessionOf({ id: 'live-1', status: 'running', transcript: [entryOf(1, 'assistant', 'Panel output')] })],
      }),
    })
    const view = mount(<HarnessActivityContent itemId="harness:live-1" transport={transport} pollMs={0} />)
    await flush()
    expect(transport.harnessLiveQueries).toEqual([{ id: 'live-1' }])
    const panel = must(view.container, '[data-dsh-part="harness-panel-item"]')
    must(panel, '[data-dsh-part="harness-live"]')
    expect(panel.textContent).toContain('Panel output')
    unmountAll()
    const skip = mount(<HarnessActivityContent itemId="other-id" transport={transport} pollMs={0} />)
    expect(skip.container.innerHTML).toBe('')
    expect(transport.harnessLiveQueries).toHaveLength(1)
  })
})

describe('harness permissions settings and live run view', () => {
  it('operator defaults an unset permissions field to auto, saves manual, and shows the mode on the card', async () => {
    // Given the setup below, When the tested path runs, Then the assertions below capture the observable outcome.
    const transport = fakeTransport({
      state: async () => ({
        ...stateOf([teamOf()]),
        harnesses: [harnessOf({ id: 'codex-cli', name: 'Codex CLI', adapter: 'codex' })],
        harnessAdapters: [harnessAdapterOf()],
      }),
      saveHarness: async draft => harnessOf({ ...draft, id: draft.id ?? 'codex-cli', enabled: draft.enabled ?? true }),
    })
    const view = mount(<AgentsPage transport={transport} />)
    await flush()
    click(buttonByText(view.container, t('agents.tab.harness')))
    const card = must(view.container, '[data-dsh-part="harness-card"]') as HTMLElement
    expect(card.textContent).toContain(t('harness.card.permissions'))
    expect(card.textContent).toContain(t('harness.card.permissionsAuto'))
    click(buttonByText(card, t('harness.card.edit')))
    const form = must(view.container, '[data-dsh-part="harness-form"]')
    const select = must(form, 'select[name="permissions"]') as HTMLSelectElement
    expect(select.value).toBe('auto')
    selectOption(select, 'manual')
    expect(form.textContent).not.toContain(t('harness.form.permissionsHint'))
    click(helpButtonFor(form, '? ' + t('harness.form.permissions')))
    expect(activeTooltip().textContent).toBe(t('harness.form.permissionsHint'))
    expect(form.textContent).not.toContain(t('harness.form.permissionsHint'))
    click(helpButtonFor(form, '? ' + t('harness.form.permissions')))
    expect(document.body.querySelector('[role="tooltip"]')).toBeNull()
    click(buttonByText(form as HTMLElement, t('form.save')))
    await flush()
    expect(transport.harnessSaves.map(draft => draft.permissions)).toEqual(['manual'])
  })

  it('operator renders a live transcript under a harness member run matched by runId', async () => {
    // Given the setup below, When the tested path runs, Then the assertions below capture the observable outcome.
    const member = memberOf({ harness: 'codex-cli', preset: undefined, permission: undefined, model: undefined })
    const run = runOf({ id: 'run-harness', sessionId: undefined, harness: 'codex-cli', status: 'running' })
    const transport = fakeTransport({
      state: async () => ({
        ...stateOf([teamOf({ members: [member] })], [run]),
        harnesses: [harnessOf({ id: 'codex-cli', name: 'Codex CLI' })],
      }),
      harnessLive: async () => ({
        sessions: [liveSessionOf({
          id: 'live-run-1',
          runId: 'run-harness',
          status: 'running',
          transcript: [entryOf(1, 'assistant', 'Live harness output')],
        })],
      }),
    })
    const view = mount(<AgentsPage transport={transport} />)
    await flush()
    click(must(view.container, '[aria-label="' + t('list.open', { name: 'Squad one' }) + '"]'))
    await flush()
    expect(transport.harnessLiveQueries).toContainEqual({})
    const live = must(view.container, '[data-dsh-part="harness-run-live"]')
    must(live, '[data-dsh-part="harness-live"]')
    expect(live.textContent).toContain('Live harness output')
  })
})

describe('harness live transport', () => {
  it('operator builds the live query string, posts each action body and parses the response', async () => {
    // Given the setup below, When the tested path runs, Then the assertions below capture the observable outcome.
    const seen: Array<{ url: string; method?: string; body?: unknown }> = []
    const fetchImpl = (async (input: string, init?: RequestInit) => {
      seen.push({
        url: String(input),
        method: init?.method,
        body: init?.body === undefined ? undefined : JSON.parse(String(init.body)),
      })
      if (String(input).includes('harness/live')) return new Response(JSON.stringify({ sessions: [liveSessionOf()] }), { status: 200 })
      if (String(input).endsWith('harness/close')) return new Response(JSON.stringify({ ok: true }), { status: 200 })
      return new Response(JSON.stringify({ session: liveSessionOf() }), { status: 200 })
    }) as unknown as typeof fetch
    const transport = createAgentsTransport(fetchImpl)
    const live = await transport.harnessLive({ callId: 'call 1', parentSessionId: 'session-1', id: undefined })
    await transport.harnessLive({})
    await transport.harnessMessage('live-1', 'hello')
    await transport.harnessCancel('live-1')
    await transport.harnessPermission('live-1', 'req-1', 'opt-1')
    const closed = await transport.harnessClose('live-1')
    expect(live.sessions).toHaveLength(1)
    expect(seen[0]?.url).toBe('dsh-agents/api/harness/live?callId=call+1&parentSessionId=session-1')
    expect(seen[1]?.url).toBe('dsh-agents/api/harness/live')
    expect(seen[2]).toMatchObject({ url: 'dsh-agents/api/harness/message', method: 'POST', body: { id: 'live-1', text: 'hello' } })
    expect(seen[3]).toMatchObject({ url: 'dsh-agents/api/harness/cancel', method: 'POST', body: { id: 'live-1' } })
    expect(seen[4]).toMatchObject({ url: 'dsh-agents/api/harness/permission', method: 'POST', body: { id: 'live-1', requestId: 'req-1', optionId: 'opt-1' } })
    expect(seen[5]).toMatchObject({ url: 'dsh-agents/api/harness/close', method: 'POST', body: { id: 'live-1' } })
    expect(closed).toEqual({ ok: true })
  })
})
