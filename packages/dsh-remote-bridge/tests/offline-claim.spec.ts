import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DeviceRoster, ROSTER_VERSION } from '../src/core/devices.ts'
import { PushNotifier, type PushAddress, type PushNotification, type PushSendResult, type PushSender } from '../src/core/push.ts'
import type { QuestionAnswer, UserQuestionRequestLike } from '../src/core/questions.ts'
import { answerOf, makeBareHub, RecordingTransport, requestFrame, settle, type BareHubHarness } from './support/harness.ts'

/**
 * Fake only timeouts: the heartbeat interval and Date.now() stay real, and
 * clearTimeout must follow setTimeout or cancelled windows still fire.
 */
function useClaimClock(): void {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
}

interface SentAlert {
  readonly target: PushAddress
  readonly notification: PushNotification
}

interface PushSink {
  readonly sent: SentAlert[]
  readonly sender: PushSender
}

/**
 * Advance the notifier clock between reads so dedupe and rate limits cannot
 * suppress an alert the bridge is expected to send.
 */
function pushSink(answer: (target: PushAddress) => PushSendResult = () => ({ ok: true, status: 200 })): PushSink {
  const sent: SentAlert[] = []
  return {
    sent,
    sender: {
      async send(target, notification) {
        sent.push({ target, notification })
        return answer(target)
      },
    },
  }
}

class CleanupRoster extends DeviceRoster {
  readonly #removals: Promise<boolean>[] = []

  get removals(): readonly Promise<boolean>[] {
    return this.#removals
  }

  override removePush(deviceToken: string): Promise<boolean> {
    const removal = super.removePush(deviceToken)
    this.#removals.push(removal)
    return removal
  }
}

/**
 * Load the roster before the hub sees it so assertions observe decisions, not
 * a pending disk read.
 */
async function rosterWith(tokens: readonly string[]): Promise<CleanupRoster> {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-remote-bridge-offline-'))
  const file = join(directory, 'remote-bridge', 'devices.json')
  await mkdir(dirname(file), { recursive: true })
  await writeFile(file, JSON.stringify({
    version: ROSTER_VERSION,
    devices: tokens.map((deviceToken, index) => ({
      deviceId: `dev_${index}`,
      pubKey: `MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE${index}`,
      fingerprint: `fingerprint-${index}`,
      createdAt: 1_700_000_000_000 + index,
      lastSeenAt: 1_700_000_000_000 + index,
      tokenHash: `hash-${index}`,
      push: { deviceToken, environment: 'sandbox', bundle: 'dev.dsh.Whale', registeredAt: 1_700_000_000_000 },
    })),
  }), 'utf8')
  const roster = new CleanupRoster({ file })
  await roster.load()
  return roster
}

interface OfflineHarness extends BareHubHarness {
  readonly roster: CleanupRoster
  readonly sink: PushSink
}

interface OfflineOptions {
  readonly tokens?: readonly string[]
  readonly answer?: (target: PushAddress) => PushSendResult
  readonly send?: boolean
  readonly mintedId?: string
}

async function offlineHarness(options: OfflineOptions = {}): Promise<OfflineHarness> {
  const roster = await rosterWith(options.tokens ?? [])
  const sink = pushSink(options.answer)
  let clock = 1_700_000_000_000
  const push = new PushNotifier({
    targets: () => roster.pushTargets().map(({ push: registration }) => ({
      deviceToken: registration.deviceToken,
      environment: registration.environment,
      bundle: registration.bundle,
    })),
    ...(options.send === false ? {} : { sender: sink.sender }),
    now: () => {
      clock += 60_000
      return clock
    },
    log: () => undefined,
  })
  const bare = makeBareHub({
    roster,
    push,
    ...(options.mintedId === undefined ? {} : { questionIds: () => options.mintedId as string }),
  })
  return { ...bare, roster, sink }
}

function hostRequest(overrides: Partial<UserQuestionRequestLike> = {}): UserQuestionRequestLike {
  return {
    agent: { id: 's-1' },
    wait: { callId: 'c-1', timed: true },
    questions: [{ id: 'q-1', question: 'Which deck?', header: 'Deck', options: [{ label: 'Alpha' }, { label: 'Beta' }] }],
    ...overrides,
  }
}

const ANSWER: QuestionAnswer = { answers: [{ id: 'q-1', selected: ['Alpha'] }] }

async function declare(connection: { handleText(text: string): Promise<void> }, capability: string, id = 1): Promise<void> {
  await connection.handleText(requestFrame(id, 'hello', { proto: 1, cap: [capability] }))
}

function questionCards(transport: RecordingTransport): Record<string, unknown>[] {
  return transport.ofType('ev').filter(frame => frame.m === 'question.request').map(frame => frame.p as Record<string, unknown>)
}

/**
 * Await each fire-and-forget removal and re-read after every wait so the next
 * write is observed without counting event-loop turns.
 */
async function untilRegistrations(roster: CleanupRoster, expected: number): Promise<void> {
  for (let seen = 0; seen < roster.removals.length; seen += 1) await roster.removals[seen]?.catch(() => undefined)
  expect(roster.pushTargets()).toHaveLength(expected)
}

interface DesktopCard {
  readonly next: () => Promise<QuestionAnswer>
  readonly calls: () => number
  readonly answer: (value: QuestionAnswer) => void
}

function desktopCard(): DesktopCard {
  let clicks = 0
  let settle: (value: QuestionAnswer) => void = () => undefined
  const pending = new Promise<QuestionAnswer>(resolve => { settle = resolve })
  return {
    next: () => {
      clicks += 1
      return pending
    },
    calls: () => clicks,
    answer: (value) => { settle(value) },
  }
}

function releaseLines(logs: readonly string[]): string[] {
  return logs.filter(line => line.includes('was released'))
}

describe('offline question claim: the phone that is not on the wire', () => {
  afterEach(() => { vi.useRealTimers() })

  it('operator claims a question for the away phone, alerts it once and offers the panel the same card', async () => {
    // Given a bridge with no phone on the wire and one paired device that registered for notifications
    useClaimClock()
    const harness = await offlineHarness({ tokens: ['token-1'] })
    const desktop = desktopCard()
    // When the host asks a question
    void harness.hub.question(hostRequest(), desktop.next)
    await settle()
    // Then the bridge holds the claim itself instead of handing the ask on, and
    expect(harness.questions.stateOf('c-1')).toBe('open')
    expect(harness.questions.size).toBe(1)
    expect(desktop.calls()).toBe(1)
    expect(harness.sink.sent).toHaveLength(1)
    expect(harness.sink.sent[0]?.target.deviceToken).toBe('token-1')
    expect(harness.sink.sent[0]?.notification).toEqual({
      aps: { alert: { title: 'DSH' }, sound: 'default', category: 'dev.dsh.Whale.category.question.ee8dcfd4f2014210' },
      s: 's-1',
      st: 'question',
      url: 'whale://session/s-1',
      questionKey: 's-1/c-1',
    })
  })

  it('operator delegates the question at once when no device ever registered for notifications', async () => {
    // Given a bridge with no phone on the wire and a roster whose devices asked for nothing
    useClaimClock()
    const harness = await offlineHarness()
    let delegated = 0
    // When the host asks
    const answer = await harness.hub.question(hostRequest(), async (): Promise<QuestionAnswer> => {
      delegated += 1
      return { answers: [] }
    })
    // Then the next answerer decided, and this bridge held nothing and told nobody
    expect(answer).toEqual({ answers: [] })
    expect(delegated).toBe(1)
    expect(harness.questions.size).toBe(0)
    expect(harness.sink.sent).toEqual([])
  })

  it('operator delegates when the roster holds a token but this bridge has no signing key', async () => {
    // Given a roster with a registration and a bridge whose push channel is inert
    useClaimClock()
    const harness = await offlineHarness({ tokens: ['token-1'], send: false })
    let delegated = 0
    // When the host asks
    const answer = await harness.hub.question(hostRequest(), async (): Promise<QuestionAnswer> => {
      delegated += 1
      return { answers: [] }
    })
    // Then the question is not claimed for a phone that could never be told about it
    expect(answer).toEqual({ answers: [] })
    expect(delegated).toBe(1)
    expect(harness.questions.size).toBe(0)
    expect(harness.sink.sent).toEqual([])
  })

  it('user opens the app and is handed the card, with no second alert', async () => {
    // Given a held offline claim and the panel holding the same card
    useClaimClock()
    const harness = await offlineHarness({ tokens: ['token-1'] })
    const desktop = desktopCard()
    void harness.hub.question(hostRequest(), desktop.next)
    await settle()
    // When a phone that declares the question channel comes online
    const transport = new RecordingTransport()
    const returned = harness.hub.attach(transport, { deviceId: 'dev_returned' })
    await declare(returned, 'questions.v1')
    await settle()
    // Then it was handed the live claim, the way the original broadcast would have
    expect(questionCards(transport)).toHaveLength(1)
    expect(questionCards(transport)[0]).toMatchObject({ sessionId: 's-1', callId: 'c-1', state: 'open' })
    expect(harness.sink.sent).toHaveLength(1)
    await returned.handleText(requestFrame(2, 'question.answer', { sessionId: 's-1', callId: 'c-1', answers: ANSWER.answers }))
    expect(answerOf({ transport }, 2)).toEqual({ ok: true, r: { ok: true } })
    expect(harness.questions.size).toBe(0)
    expect(desktop.calls()).toBe(1)
  })

  it('user the away phone answers first and the panel answer landing afterwards is ignored', async () => {
    // Given a held offline claim and a phone that came back for it
    useClaimClock()
    const harness = await offlineHarness({ tokens: ['token-1'] })
    const desktop = desktopCard()
    const pending = harness.hub.question(hostRequest(), desktop.next)
    await settle()
    const transport = new RecordingTransport()
    const returned = harness.hub.attach(transport, { deviceId: 'dev_returned' })
    await declare(returned, 'questions.v1')
    // When that phone answers, and the panel's click lands afterwards
    await returned.handleText(requestFrame(2, 'question.answer', { sessionId: 's-1', callId: 'c-1', answers: ANSWER.answers }))
    expect(await pending).toEqual(ANSWER)
    const cards = questionCards(transport).length
    desktop.answer({ answers: [{ id: 'q-1', selected: ['Beta'] }] })
    await settle()
    // Then the phone's answer is the one the host received, and the late panel
    expect(questionCards(transport)).toHaveLength(cards)
    expect(harness.questions.size).toBe(0)
  })

  it('user the panel answers an away phone question and the claim is released', async () => {
    // Given a held offline claim
    useClaimClock()
    const harness = await offlineHarness({ tokens: ['token-1'] })
    const desktop = desktopCard()
    const pending = harness.hub.question(hostRequest(), desktop.next)
    await settle()
    // When the panel's click lands first
    const fromPanel: QuestionAnswer = { answers: [{ id: 'q-1', selected: ['Beta'] }] }
    desktop.answer(fromPanel)
    // Then the host is answered with that, and a phone that reconnects afterwards
    expect(await pending).toEqual(fromPanel)
    expect(harness.questions.size).toBe(0)
    expect(harness.sink.sent).toHaveLength(1)
    const transport = new RecordingTransport()
    const returned = harness.hub.attach(transport, { deviceId: 'dev_returned' })
    await declare(returned, 'questions.v1')
    await settle()
    expect(questionCards(transport)).toEqual([])
  })

  it('operator arms no window for the claim and no claim time releases it', async () => {
    // Given a bridge that already had these timers and a held offline claim
    useClaimClock()
    const harness = await offlineHarness({ tokens: ['token-1'] })
    const desktop = desktopCard()
    const timersBefore = vi.getTimerCount()
    // When the host asks with no phone on the wire
    void harness.hub.question(hostRequest(), desktop.next)
    await settle()
    // Then no window was armed for it: there is nothing to hold on the phone's
    expect(vi.getTimerCount()).toBe(timersBefore)
    await vi.advanceTimersByTimeAsync(6 * 60 * 60 * 1000)
    expect(harness.questions.stateOf('c-1')).toBe('open')
    expect(harness.questions.size).toBe(1)
    expect(desktop.calls()).toBe(1)
    expect(releaseLines(harness.logs)).toEqual([])
    expect(harness.sink.sent).toHaveLength(1)
  })

  it('operator the host itself ends the ask and nothing is left scheduled', async () => {
    // Given a held offline claim and the timers this process already had
    useClaimClock()
    const harness = await offlineHarness({ tokens: ['token-1'] })
    const timersBefore = vi.getTimerCount()
    const controller = new AbortController()
    const desktop = desktopCard()
    const pending = harness.hub.question(hostRequest({ signal: controller.signal }), desktop.next)
    await settle()
    expect(vi.getTimerCount()).toBe(timersBefore)
    // When the host's own lifetime ends the ask before any phone comes back
    const cancelled = Object.assign(new Error('the ask was cancelled'), { code: 'ASK_CANCELLED' })
    controller.abort(cancelled)
    await expect(pending).rejects.toBe(cancelled)
    // Then the claim is gone and nothing is left scheduled behind it
    expect(harness.questions.size).toBe(0)
    expect(vi.getTimerCount()).toBe(timersBefore)
  })

  it('user a client that cannot receive the card is shown nothing and the claim stays', async () => {
    // Given a held offline claim
    useClaimClock()
    const harness = await offlineHarness({ tokens: ['token-1'] })
    const desktop = desktopCard()
    const pending = harness.hub.question(hostRequest(), desktop.next)
    await settle()
    // When a client written before the question channel completes its hello
    const transport = new RecordingTransport()
    const legacy = harness.hub.attach(transport, { deviceId: 'dev_legacy' })
    await declare(legacy, 'session.snapshot.trim.v1')
    await settle()
    // Then it was shown no card, and the claim is untouched: it belongs to the
    expect(questionCards(transport)).toEqual([])
    expect(harness.questions.stateOf('c-1')).toBe('open')
    expect(harness.questions.size).toBe(1)
    expect(desktop.calls()).toBe(1)
    expect(releaseLines(harness.logs)).toEqual([])
    expect(harness.sink.sent).toHaveLength(1)
    desktop.answer(ANSWER)
    expect(await pending).toEqual(ANSWER)
  })

  it('operator gives the claim up when APNs refuses the only registered token', async () => {
    // Given one registered device whose token APNs will never accept again
    useClaimClock()
    const harness = await offlineHarness({ tokens: ['token-dead'], answer: () => ({ ok: false, status: 410, reason: 'Unregistered' }) })
    const desktop = desktopCard()
    const pending = harness.hub.question(hostRequest(), desktop.next)
    // When the alert comes back as unregistered
    await settle()
    await untilRegistrations(harness.roster, 0)
    // Then the claim was given up, because no phone is left that could be told
    expect(harness.questions.size).toBe(0)
    expect(releaseLines(harness.logs)).toHaveLength(1)
    desktop.answer({ answers: [] })
    expect(await pending).toEqual({ answers: [] })
    expect(harness.sink.sent).toHaveLength(1)
  })

  it('operator gives the claim up once when APNs refuses every registered token', async () => {
    // Given two registered devices, both refused with the same final answer
    useClaimClock()
    const harness = await offlineHarness({ tokens: ['token-a', 'token-b'], answer: () => ({ ok: false, status: 400, reason: 'BadDeviceToken' }) })
    const desktop = desktopCard()
    const pending = harness.hub.question(hostRequest(), desktop.next)
    // When both alerts come back dead
    await settle()
    await untilRegistrations(harness.roster, 0)
    // Then the question reached no phone, the claim was given up once, and the
    expect(harness.questions.size).toBe(0)
    expect(releaseLines(harness.logs)).toHaveLength(1)
    desktop.answer({ answers: [] })
    expect(await pending).toEqual({ answers: [] })
    expect(harness.sink.sent).toHaveLength(2)
  })

  it('user on the second phone is still reached when the first token is refused', async () => {
    // Given two registered devices, only the first one dead
    useClaimClock()
    const harness = await offlineHarness({
      tokens: ['token-dead', 'token-live'],
      answer: target => (target.deviceToken === 'token-dead' ? { ok: false, status: 410, reason: 'Unregistered' } : { ok: true, status: 200 }),
    })
    const desktop = desktopCard()
    // When the host asks a question with no phone on the wire
    void harness.hub.question(hostRequest(), desktop.next)
    await settle()
    // Then both were attempted, and the claim is kept because one phone was told
    expect(harness.sink.sent.map(alert => alert.target.deviceToken)).toEqual(['token-dead', 'token-live'])
    expect(harness.questions.stateOf('c-1')).toBe('open')
    expect(desktop.calls()).toBe(1)
    await untilRegistrations(harness.roster, 1)
    expect(harness.roster.pushTargets()[0]?.push.deviceToken).toBe('token-live')
  })

  it('operator claims a blocking ask for the away phone too, and the phone answers it', async () => {
    // Given a blocking ask: the host named no call id and declared no deadline
    useClaimClock()
    const harness = await offlineHarness({ tokens: ['token-1'], mintedId: 'minted-1' })
    const desktop = desktopCard()
    // When the host asks it with no phone on the wire
    const pending = harness.hub.question(hostRequest({ wait: undefined }), desktop.next)
    await settle()
    // Then it is claimed under the id this bridge minted, the alert went out, and
    expect(harness.questions.stateOf('bridge:minted-1')).toBe('open')
    expect(desktop.calls()).toBe(1)
    expect(harness.sink.sent).toHaveLength(1)
    const transport = new RecordingTransport()
    const returned = harness.hub.attach(transport, { deviceId: 'dev_returned' })
    await declare(returned, 'questions.v1')
    await returned.handleText(requestFrame(2, 'question.answer', { sessionId: 's-1', callId: 'bridge:minted-1', answers: ANSWER.answers }))
    expect(await pending).toEqual(ANSWER)
    expect(harness.questions.size).toBe(0)
  })
})
