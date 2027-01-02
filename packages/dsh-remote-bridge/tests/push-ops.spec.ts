import { generateKeyPairSync, verify, type KeyObject } from 'node:crypto'
import { mkdtemp, readFile, rmdir, unlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { DeviceRoster } from '../src/core/devices.ts'
import { base64UrlEncode } from '../src/core/crypto.ts'
import { CAP_PUSH, CAP_PUSH_FCM, CAP_PUSH_PREFS } from '../src/core/protocol.ts'
import { defaultPushPreferences, fnv1a64Hex, questionPushCategory, quietHoursActive, shouldDeliverPushTo } from '../src/core/push-prefs.ts'
import { buildPushNotification, PlatformPushSender, PUSH_APPROVAL_CATEGORY, PushNotifier, type PushAddress, type PushEvent, type PushNotification, type PushSender } from '../src/core/push.ts'
import { buildFcmPayload, FcmSender, fcmConfigFromEnv, FCM_OAUTH_SCOPE, FCM_OAUTH_TOKEN_URL, type FcmFetch } from '../src/host/fcm.ts'
import { RELAY_PATH, RelaySender, type RelayFetch } from '../src/host/relay.ts'
import { answerOf, makeHub, RecordingTransport, requestFrame, settle } from './support/harness.ts'

const cleanupFiles: string[] = []
const cleanupDirs: string[] = []
const disposers: Array<() => void> = []

afterEach(async () => {
  for (const fn of disposers.splice(0)) fn()
  for (const file of cleanupFiles.splice(0)) await unlink(file).catch(() => undefined)
  for (const dir of cleanupDirs.splice(0)) await rmdir(dir).catch(() => undefined)
})

function p256spki(): string {
  const pair = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  return base64UrlEncode(pair.publicKey.export({ format: 'der', type: 'spki' }))
}

async function tempRoster(): Promise<{ roster: DeviceRoster; file: string }> {
  const dir = await mkdtemp(join(tmpdir(), 'whale-push-ops-'))
  const file = join(dir, 'devices.json')
  cleanupDirs.push(dir)
  cleanupFiles.push(file)
  return { roster: new DeviceRoster({ file }), file }
}

async function attachEnrolled(roster: DeviceRoster, caps: readonly string[]): Promise<{ hub: ReturnType<typeof makeHub>['hub']; deviceId: string; transport: RecordingTransport; connection: { handleText(text: string): Promise<void> } }> {
  const enr = (await roster.enroll(p256spki()))!
  const hubHarness = makeHub({ roster })
  const transport = new RecordingTransport()
  const connection = hubHarness.hub.attach(transport, { deviceId: enr.deviceId })
  disposers.push(() => { hubHarness.hub.dispose() })
  await connection.handleText(requestFrame(1, 'hello', { proto: 1, cap: caps }))
  transport.sent.length = 0
  return { hub: hubHarness.hub, deviceId: enr.deviceId, transport, connection }
}

function recorder() {
  const sent: Array<{ target: PushAddress; notification: PushNotification }> = []
  const sender: PushSender = {
    send: async (target, notification) => {
      sent.push({ target, notification })
      return { ok: true }
    },
  }
  return { sent, sender }
}

function utcAt(hour: number, minute = 0): number {
  return Date.UTC(2026, 11, 27, hour, minute, 0)
}

describe('push.prefs.v1 device-level notification preferences', () => {
  it('operator reads defaults, persists partial updates per device, and round-trips from disk', async () => {
    // Given the host and client fixtures for: reads defaults, persists partial updates per device, and round-trips from disk
    // When the operator performs this scenario
    // Then the asserted protocol and client outcomes are verified
    const { roster, file } = await tempRoster()
    const { connection, deviceId, transport } = await attachEnrolled(roster, [CAP_PUSH_PREFS])

    await connection.handleText(requestFrame(2, 'push.prefs', {}))
    expect(answerOf({ transport }, 2).r).toEqual({ preferences: defaultPushPreferences() })

    await connection.handleText(requestFrame(3, 'push.prefs', {
      tier: 'decisions',
      mutedSessions: ['s-b', 's-a', 's-a'],
      quietHours: { enabled: true, startMinute: 23 * 60, endMinute: 7 * 60 },
      timeZone: 'Asia/Shanghai',
    }))
    expect(answerOf({ transport }, 3).ok).toBe(true)
    const prefs1 = roster.pushPrefsOf(deviceId)!
    expect(prefs1.tier).toBe('decisions')
    expect(prefs1.mutedSessions).toEqual(['s-a', 's-b'])

    await connection.handleText(requestFrame(4, 'push.prefs', { quietHours: { startMinute: 22 * 60 } }))
    const prefs2 = roster.pushPrefsOf(deviceId)!
    expect(prefs2.quietHours).toEqual({ enabled: true, startMinute: 22 * 60, endMinute: 7 * 60 })
    expect(prefs2.timeZone).toBe('Asia/Shanghai')

    const reloaded = new DeviceRoster({ file })
    await reloaded.load()
    expect(reloaded.pushPrefsOf(deviceId)).toEqual(prefs2)
    // Also accepts isEnabled spelling on input (iOS Codable key) and clears timeZone with null.
    await connection.handleText(requestFrame(5, 'push.prefs', { quietHours: { isEnabled: false }, timeZone: null }))
    const prefs3 = roster.pushPrefsOf(deviceId)!
    expect(prefs3.quietHours.enabled).toBe(false)
    expect('timeZone' in prefs3).toBe(false)
  })

  it('operator rejects updates for a missing device row with unpaired and validates fields without persisting', async () => {

    // Given the host and client fixtures for: rejects updates for a missing device row with unpaired and validates fields without persisting

    // When the operator performs this scenario

    // Then the asserted protocol and client outcomes are verified
    const { roster } = await tempRoster()
    const hubHarness = makeHub({ roster })
    const tMissing = new RecordingTransport()
    const missing = hubHarness.hub.attach(tMissing, { deviceId: 'dev_not_in_roster' })
    disposers.push(() => hubHarness.hub.dispose())
    await missing.handleText(requestFrame(1, 'hello', { proto: 1, cap: [CAP_PUSH_PREFS] }))
    await missing.handleText(requestFrame(2, 'push.prefs', { tier: 'decisions' }))
    expect(answerOf({ transport: tMissing }, 2).e?.code).toBe('unpaired')
    hubHarness.hub.dispose()

    const { roster: r2, file } = await tempRoster()
    const { connection, deviceId, transport } = await attachEnrolled(r2, [CAP_PUSH_PREFS])
    await connection.handleText(requestFrame(3, 'push.prefs', { tier: 'all' }))
    const before = await readFile(file, 'utf8')
    const invalid = [
      { tier: 'some' },
      { mutedSessions: 's-1' },
      { mutedSessions: [''] },
      { mutedSessions: ['  '] },
      { mutedSessions: ['x'.repeat(201)] },
      { mutedSessions: Array.from({ length: 513 }, (_, i) => 's' + String(i)) },
      { quietHours: { startMinute: -1 } },
      { quietHours: { startMinute: 1440 } },
      { quietHours: { endMinute: 12.5 } },
      { quietHours: { enabled: 'yes' } },
      { timeZone: 'Not/AZone' },
    ]
    let id = 10
    for (const patch of invalid) {
      await connection.handleText(requestFrame(id, 'push.prefs', patch))
      expect(answerOf({ transport }, id).e?.code).toBe('invalid-args')
      id += 1
    }
    expect(await readFile(file, 'utf8')).toBe(before)
    expect(r2.pushPrefsOf(deviceId)?.tier).toBe('all')
  })
})

describe('push filtering before send and deep-link/category payload fields', () => {
  it('operator quiet hours and tier gate only non-decision events while muted sessions silence everything (iOS parity)', () => {
    // Given the host and client fixtures for: quiet hours and tier gate only non-decision events while muted sessions silence everything (iOS parity)
    // When the operator performs this scenario
    // Then the asserted protocol and client outcomes are verified
    const base = defaultPushPreferences()
    const quiet = { ...base, quietHours: { enabled: true, startMinute: 22 * 60, endMinute: 7 * 60 }, timeZone: 'UTC' }
    const night = utcAt(23, 30)
    const day = utcAt(12, 0)
    expect(quietHoursActive(quiet.quietHours, night, 'UTC')).toBe(true)
    expect(quietHoursActive(quiet.quietHours, day, 'UTC')).toBe(false)
    expect(shouldDeliverPushTo('turn-end', 's1', quiet, night, 'UTC')).toBe('quietHours')
    expect(shouldDeliverPushTo('turn-error', 's1', quiet, night, 'UTC')).toBe('quietHours')
    expect(shouldDeliverPushTo('question', 's1', quiet, night, 'UTC')).toBeUndefined()
    expect(shouldDeliverPushTo('approval', 's1', quiet, night, 'UTC')).toBeUndefined()

    const decisionsOnly = { ...base, tier: 'decisions' as const, quietHours: { enabled: false, startMinute: 1320, endMinute: 420 } }
    expect(shouldDeliverPushTo('turn-end', 's1', decisionsOnly, day)).toBe('decisionsOnly')
    expect(shouldDeliverPushTo('question', 's1', decisionsOnly, day)).toBeUndefined()

    const muted = { ...base, mutedSessions: ['s1'] }
    for (const ev of ['turn-end', 'turn-error', 'question', 'approval'] as PushEvent[]) {
      expect(shouldDeliverPushTo(ev, 's1', muted, day)).toBe('mutedSession')
    }
    expect(quietHoursActive({ enabled: true, startMinute: 600, endMinute: 600 }, day, 'UTC')).toBe(false)
  })

  it('operator filters targets per device before sender.send and reports only attempted deliveries', async () => {

    // Given the host and client fixtures for: filters targets per device before sender.send and reports only attempted deliveries

    // When the operator performs this scenario

    // Then the asserted protocol and client outcomes are verified
    const mutedPrefs = { ...defaultPushPreferences(), mutedSessions: ['s-muted'] }
    const quietPrefs = { ...defaultPushPreferences(), quietHours: { enabled: true, startMinute: 0, endMinute: 23 * 60 + 59 }, timeZone: 'UTC' }
    const targets: PushAddress[] = [
      { deviceToken: 'tok-muted', environment: 'production', bundle: 'dev.dsh.Whale', pushPrefs: mutedPrefs },
      { deviceToken: 'tok-quiet', environment: 'production', bundle: 'dev.dsh.Whale', pushPrefs: quietPrefs },
      { deviceToken: 'tok-open', environment: 'production', bundle: 'dev.dsh.Whale' },
    ]
    const sink = recorder()
    const push = new PushNotifier({ targets: () => targets, sender: sink.sender, now: () => utcAt(12), dedupeMs: 0, sessionIntervalMs: 0, startupQuietMs: 0 })

    push.notify('turn-end', 's-muted')
    await settle()
    expect(sink.sent.map(s => s.target.deviceToken)).toEqual(['tok-open'])

    push.notify('approval', 's-muted')
    await settle()
    expect(sink.sent.slice(1).map(s => s.target.deviceToken)).toEqual(['tok-quiet', 'tok-open'])

    push.notify('turn-error', 's-loud', undefined, { turn: 1 })
    await settle()
    expect(sink.sent.slice(3).map(s => s.target.deviceToken)).toEqual(['tok-muted', 'tok-open'])
  })

  it('operator calls onReport once with counts over eligible targets only', async () => {

    // Given the host and client fixtures for: calls onReport once with counts over eligible targets only

    // When the operator performs this scenario

    // Then the asserted protocol and client outcomes are verified
    const mutedPrefs = { ...defaultPushPreferences(), mutedSessions: ['s-1'] }
    const targets: PushAddress[] = [
      { deviceToken: 'm', environment: 'production', bundle: 'b', pushPrefs: mutedPrefs },
      { deviceToken: 'o', environment: 'production', bundle: 'b' },
    ]
    const reports: unknown[] = []
    const push = new PushNotifier({
      targets: () => targets,
      sender: { send: async () => ({ ok: false, reason: 'apns down' }) },
      now: () => utcAt(12),
      dedupeMs: 0, sessionIntervalMs: 0,
    })
    push.notify('question', 's-1', report => reports.push(report))
    await settle()
    expect(reports).toEqual([{ delivered: 0, failures: [{ deviceToken: 'o', reason: 'apns down' }] }])
  })

  it('operator embeds hostTag and approvalId in payload while keeping session deep link, and names question category by iOS FNV digest', () => {

    // Given the host and client fixtures for: embeds hostTag and approvalId in payload while keeping session deep link, and names question category by iOS FNV digest

    // When the operator performs this scenario

    // Then the asserted protocol and client outcomes are verified
    expect(fnv1a64Hex('')).toBe('cbf29ce484222325')
    expect(fnv1a64Hex('a')).toBe('af63dc4c8601ec8c')
    expect(questionPushCategory('s-1/c-1')).toBe('dev.dsh.Whale.category.question.ee8dcfd4f2014210')

    const approval = buildPushNotification('approval', 's-1', { hostTag: 'mac-studio', approvalId: 'ap-123' })
    expect(approval).toEqual({
      aps: { alert: { title: 'DSH' }, sound: 'default', category: PUSH_APPROVAL_CATEGORY },
      s: 's-1', st: 'approval', url: 'whale://session/s-1', hostTag: 'mac-studio', approvalId: 'ap-123',
    })
    const question = buildPushNotification('question', 's-1', { questionKey: 's-1/c-1', hostTag: 'studio' })
    expect(question).toEqual({
      aps: { alert: { title: 'DSH' }, sound: 'default', category: 'dev.dsh.Whale.category.question.ee8dcfd4f2014210' },
      s: 's-1', st: 'question', url: 'whale://session/s-1', hostTag: 'studio', questionKey: 's-1/c-1',
    })
    expect(question.url).toBe('whale://session/s-1')
    const emptyQuestionKey = buildPushNotification('question', 's-1', { questionKey: '' })
    expect(emptyQuestionKey).not.toHaveProperty('questionKey')
    expect(emptyQuestionKey.aps).not.toHaveProperty('category')
  })

  it('operator PushNotifier passes meta approvalId/questionKey/hostTag onto notifications and hub emits matching deep links', async () => {

    // Given the host and client fixtures for: PushNotifier passes meta approvalId/questionKey/hostTag onto notifications and hub emits matching deep links

    // When the operator performs this scenario

    // Then the asserted protocol and client outcomes are verified
    const sink = recorder()
    const push = new PushNotifier({
      targets: () => [{ deviceToken: 'aa', environment: 'sandbox', bundle: 'dev.dsh.Whale' }],
      sender: sink.sender, now: () => Date.now(), dedupeMs: 0, sessionIntervalMs: 0, hostTag: 'studio-mac',
    })
    const hub = makeHub({ push, liveClient: false, paired: true })
    disposers.push(() => hub.hub.dispose())
    await hub.connection.handleText(requestFrame(1, 'hello', { proto: 1, cap: ['approvals.v1', 'questions.v1'] }))

    void hub.hub.approve({ agent: { id: 's-1' }, toolName: 'bash', displayReason: { en: 'Run' } }, () => new Promise(() => undefined))
    await settle()
    const openPrompts = hub.approvals.openPrompts()
    expect(openPrompts).toHaveLength(1)
    expect(sink.sent).toHaveLength(1)
    expect(sink.sent[0]?.notification).toMatchObject({
      st: 'approval', s: 's-1', url: 'whale://session/s-1', approvalId: openPrompts[0]!.id, hostTag: 'studio-mac',
    })

    void hub.hub.question({
      agent: { id: 's-2' },
      questions: [{ id: 'q-1', question: 'Pick one', options: [{ label: 'A' }], multiSelect: false }],
    }, () => new Promise(() => undefined) as never).catch(() => undefined)
    await settle()
    const listed = hub.questions.listed()
    const questionNote = sink.sent.find(entry => entry.notification.st === 'question')?.notification
    expect(questionNote?.st).toBe('question')
    expect(listed.length).toBeGreaterThanOrEqual(1)
    const qKey = listed[0]!.key
    expect(questionNote?.aps.category).toBe(questionPushCategory(qKey))
    expect(questionNote?.questionKey).toBe(qKey)
    expect(questionNote?.hostTag).toBe('studio-mac')
    hub.hub.dispose()
  })
})

describe('push.register platform and push.fcm.v1 capability (Protocol v1 §40)', () => {
  it('operator announces push.fcm.v1 and accepts real FcmPushRegistrar.kt Android registration verbatim', async () => {
    // Given the host and client fixtures for: announces push.fcm.v1 and accepts real FcmPushRegistrar.kt Android registration verbatim
    // When the operator performs this scenario
    // Then the asserted protocol and client outcomes are verified
    const { roster } = await tempRoster()
    const { transport, connection } = await attachEnrolled(roster, [CAP_PUSH, CAP_PUSH_FCM])
    await connection.handleText(requestFrame(2, 'hello', { proto: 1, cap: [CAP_PUSH, CAP_PUSH_FCM] }))
    const helloFrame = transport.frames().find(f => f.t === 'res') as unknown as { r: { capabilities: string[]; minor: number } }
    expect(helloFrame.r.capabilities).toContain('push.fcm.v1')
    expect(helloFrame.r.minor).toBe(24)
    transport.sent.length = 0

    const fcmToken = 'eXaMpLe:APA91bF-abc_DEF123.xyz-987'
    await connection.handleText(requestFrame(3, 'push.register', {
      deviceToken: fcmToken, environment: 'production', bundle: 'dev.dsh.whale', platform: 'android', locale: 'zh-CN', relayToken: 'relay-tok-1',
    }))
    expect(answerOf({ transport }, 3)).toEqual({ ok: true, r: { ok: true } })
    const row = roster.pushTargets()[0]?.push
    expect(row).toMatchObject({ deviceToken: fcmToken, platform: 'android', environment: 'production', bundle: 'dev.dsh.whale', locale: 'zh-CN', relayToken: 'relay-tok-1' })
    expect('liveActivityTokens' in (row ?? {})).toBe(false)

    // Persisted roster reload keeps android platform and token verbatim.
    const file = join(cleanupDirs[cleanupDirs.length - 1]!, 'devices.json')
    const reloaded = new DeviceRoster({ file })
    await reloaded.load()
    expect(reloaded.pushTargets()[0]?.push.deviceToken).toBe(fcmToken)
    expect(reloaded.pushTargets()[0]?.push.platform).toBe('android')
  })

  it('operator rejects invalid Android registrations without touching the roster file, and gates on push.fcm.v1', async () => {

    // Given the host and client fixtures for: rejects invalid Android registrations without touching the roster file, and gates on push.fcm.v1

    // When the operator performs this scenario

    // Then the asserted protocol and client outcomes are verified
    const { roster, file } = await tempRoster()
    const hubHarness = makeHub({ roster })
    const enr = (await roster.enroll(p256spki()))!
    const t = new RecordingTransport()
    const conn = hubHarness.hub.attach(t, { deviceId: enr.deviceId })
    disposers.push(() => hubHarness.hub.dispose())

    await conn.handleText(requestFrame(1, 'hello', { proto: 1, cap: [CAP_PUSH] }))
    await conn.handleText(requestFrame(2, 'push.register', { deviceToken: 'fcm-token-1', environment: 'production', bundle: 'dev.dsh.whale', platform: 'android' }))
    expect(answerOf({ transport: t }, 2).e?.code).toBe('invalid-args')
    expect(roster.pushTargets()).toHaveLength(0)

    await conn.handleText(requestFrame(3, 'hello', { proto: 1, cap: [CAP_PUSH, CAP_PUSH_FCM] }))
    const invalid = [
      { deviceToken: '', environment: 'production', bundle: 'dev.dsh.whale', platform: 'android' },
      { deviceToken: 'has space', environment: 'production', bundle: 'dev.dsh.whale', platform: 'android' },
      { deviceToken: 'has\nnewline', environment: 'production', bundle: 'dev.dsh.whale', platform: 'android' },
      { deviceToken: 'a'.repeat(4097), environment: 'production', bundle: 'dev.dsh.whale', platform: 'android' },
      { deviceToken: 'ok-token', environment: 'sandbox', bundle: 'dev.dsh.whale', platform: 'android' },
      { deviceToken: 'ok-token', environment: 'production', bundle: 'dev.dsh.whale', platform: 'android', liveActivityTokens: [] },
      { deviceToken: 'ok-token', environment: 'production', bundle: '', platform: 'android' },
      { deviceToken: 'ok-token', environment: 'production', bundle: 'b', platform: 'web' },
    ]
    for (const payload of invalid) {
      await conn.handleText(requestFrame(4, 'push.register', payload))
      expect(answerOf({ transport: t }, 4).e?.code).toBe('invalid-args')
    }
    expect(roster.pushTargets()).toHaveLength(0)
    expect(JSON.parse(await readFile(file, 'utf8')).devices.every((d: Record<string, unknown>) => !('push' in d))).toBe(true)

    await conn.handleText(requestFrame(5, 'push.register', { deviceToken: 'ABCDEF12', environment: 'sandbox', bundle: 'dev.dsh.Whale' }))
    expect(answerOf({ transport: t }, 5).r).toEqual({ ok: true })
    const iosRow = roster.pushTargets()[0]?.push
    expect(iosRow?.deviceToken).toBe('ABCDEF12')
    expect('platform' in (iosRow ?? {})).toBe(false)
    await conn.handleText(requestFrame(6, 'push.register', { deviceToken: 'not-hex', environment: 'sandbox', bundle: 'dev.dsh.Whale' }))
    expect(answerOf({ transport: t }, 6).e?.code).toBe('invalid-args')
    hubHarness.hub.dispose()
  })
})

describe('PlatformPushSender per-platform routing and FcmSender HTTP v1', () => {
  it('operator routes Android tokens to FCM/relay and iOS tokens to APNs/relay without cross-platform delivery', async () => {
    // Given the host and client fixtures for: routes Android tokens to FCM/relay and iOS tokens to APNs/relay without cross-platform delivery
    // When the operator performs this scenario
    // Then the asserted protocol and client outcomes are verified
    const calls: string[] = []
    const mk = (name: string): PushSender => ({ send: async () => { calls.push(name); return { ok: true } } })
    const both = new PlatformPushSender({ apns: mk('apns'), fcm: mk('fcm'), relay: mk('relay') })
    const note = buildPushNotification('turn-end', 's-1')
    await both.send({ deviceToken: 'android-tok', platform: 'android', environment: 'production', bundle: 'b' }, note)
    await both.send({ deviceToken: 'ios-tok', environment: 'production', bundle: 'b' }, note)
    expect(calls).toEqual(['fcm', 'apns'])

    const relayOnly = new PlatformPushSender({ apns: mk('apns'), relay: mk('relay') })
    await relayOnly.send({ deviceToken: 'android-tok', platform: 'android', environment: 'production', bundle: 'b' }, note)
    await relayOnly.send({ deviceToken: 'ios-tok', environment: 'production', bundle: 'b' }, note)
    expect(calls).toEqual(['fcm', 'apns', 'relay', 'apns'])

    const noneForAndroid = new PlatformPushSender({ apns: mk('apns-only') })
    const r = await noneForAndroid.send({ deviceToken: 'android-tok', platform: 'android', environment: 'production', bundle: 'b' }, note)
    expect(r.ok).toBe(false)
    expect(calls).toHaveLength(4)
  })

  it('operator FcmSender exchanges a verified RS256 OAuth JWT and sends data-only FCM v1 messages with cached token and deep-link fields', async () => {

    // Given the host and client fixtures for: FcmSender exchanges a verified RS256 OAuth JWT and sends data-only FCM v1 messages with cached token and deep-link fields

    // When the operator performs this scenario

    // Then the asserted protocol and client outcomes are verified
    const pair = generateKeyPairSync('rsa', { modulusLength: 2048 })
    const pem = pair.privateKey.export({ format: 'pem', type: 'pkcs8' }).toString()
    const config = { projectId: 'proj-1', clientEmail: 'svc@proj-1.iam.gserviceaccount.com', privateKey: pem }
    const requests: Array<{ url: string; init: { headers: Record<string, string>; body: string } }> = []
    const fetchStub: FcmFetch = async (url, init) => {
      requests.push({ url, init })
      if (url === FCM_OAUTH_TOKEN_URL) return { status: 200, text: async () => JSON.stringify({ access_token: 'oauth-access-xyz', expires_in: 3600 }) }
      return { status: 200, text: async () => JSON.stringify({ name: 'projects/proj-1/messages/m1' }) }
    }
    const sender = new FcmSender({ config, fetch: fetchStub })
    const target: PushAddress = { deviceToken: 'fcm-device-token', platform: 'android', environment: 'production', bundle: 'dev.dsh.whale' }
    const note = buildPushNotification('approval', 's-9', { hostTag: 'studio', approvalId: 'ap-42' })
    expect(await sender.send(target, note)).toEqual({ ok: true, status: 200 })
    expect(await sender.send(target, note)).toEqual({ ok: true, status: 200 })

    expect(requests).toHaveLength(3)
    expect(requests[0]?.url).toBe(FCM_OAUTH_TOKEN_URL)
    const form = new URLSearchParams(requests[0]!.init.body)
    expect(form.get('grant_type')).toBe('urn:ietf:params:oauth:grant-type:jwt-bearer')
    const jwt = form.get('assertion')!.split('.')
    expect(jwt).toHaveLength(3)
    const header = JSON.parse(Buffer.from(jwt[0]!, 'base64url').toString('utf8')) as { alg: string }
    expect(header.alg).toBe('RS256')
    const claims = JSON.parse(Buffer.from(jwt[1]!, 'base64url').toString('utf8')) as { iss: string; scope: string; aud: string }
    expect(claims).toMatchObject({ iss: config.clientEmail, scope: FCM_OAUTH_SCOPE, aud: FCM_OAUTH_TOKEN_URL })
    const verified = verify('sha256', Buffer.from(`${jwt[0]}.${jwt[1]}`, 'utf8'), pair.publicKey as KeyObject, Buffer.from(jwt[2]!, 'base64url'))
    expect(verified).toBe(true)

    const fcmReq = requests[1]!
    expect(fcmReq.url).toBe('https://fcm.googleapis.com/v1/projects/proj-1/messages:send')
    expect(fcmReq.init.headers.authorization).toBe('Bearer oauth-access-xyz')
    const body = JSON.parse(fcmReq.init.body) as { message: { token: string; data: Record<string, string>; android: { priority: string; ttl: string }; notification?: unknown } }
    const msg = body.message
    expect(msg.token).toBe('fcm-device-token')
    expect(msg.notification).toBeUndefined()
    expect(msg.android).toEqual({ priority: 'HIGH', ttl: '30s' })
    expect(msg.data).toEqual({
      s: 's-9', st: 'approval', url: 'whale://session/s-9', title: 'DSH', body: '有待确认的审批',
      hostTag: 'studio', approvalId: 'ap-42', category: PUSH_APPROVAL_CATEGORY,
    })
    for (const v of Object.values(msg.data)) expect(typeof v).toBe('string')
    expect(buildFcmPayload(target, note).message.data.s).toBe('s-9')

    const qNote = buildPushNotification('question', 's-9', { questionKey: 's-9/c-2', hostTag: 'studio' })
    const qData = buildFcmPayload(target, qNote).message.data
    expect(qData).toMatchObject({
      st: 'question', hostTag: 'studio', questionKey: 's-9/c-2', category: questionPushCategory('s-9/c-2'),
    })
    expect('approvalId' in qData).toBe(false)
    for (const v of Object.values(qData)) expect(typeof v).toBe('string')
    const plainTurn = buildFcmPayload(target, buildPushNotification('turn-end', 's-9')).message.data
    expect(plainTurn).not.toHaveProperty('questionKey')
    expect(plainTurn).not.toHaveProperty('category')
  })

  it('operator RelaySender POSTs the exact whitelist body with questionKey/category and strips sensitive fields', async () => {

    // Given the host and client fixtures for: RelaySender POSTs the exact whitelist body with questionKey/category and strips sensitive fields

    // When the operator performs this scenario

    // Then the asserted protocol and client outcomes are verified
    const posts: Array<{ url: string; authorization: string; body: Record<string, unknown> }> = []
    const fetchStub: RelayFetch = async (url, init) => {
      posts.push({ url, authorization: init.headers.authorization, body: JSON.parse(init.body) as Record<string, unknown> })
      return { status: 200, text: async () => JSON.stringify({ ok: true, delivered: 1, dead: 0 }) }
    }
    const sender = new RelaySender({ url: 'https://relay.test', fetch: fetchStub })
    const target: PushAddress = { deviceToken: 'apns-device-token', environment: 'production', bundle: 'dev.dsh.Whale', relayToken: 'relay-secret-token' }
    const note: PushNotification = {
      ...buildPushNotification('question', 's-7', { questionKey: 's-7/c-3', hostTag: 'mac-studio' }),
      aps: { alert: { title: '机密问题标题' }, sound: 'default', category: questionPushCategory('s-7/c-3') },
      w: 'secret-workspace',
      body: '机密正文',
      token: 'secret-token',
    } as PushNotification
    expect(await sender.send(target, note)).toEqual({ ok: true, status: 200 })
    expect(posts).toHaveLength(1)
    expect(posts[0]?.url).toBe(`https://relay.test${RELAY_PATH}`)
    expect(posts[0]?.authorization).toBe('Bearer relay-secret-token')
    expect(posts[0]?.body).toEqual({
      event: 'question',
      sessionId: 's-7',
      hostTag: 'mac-studio',
      questionKey: 's-7/c-3',
      category: questionPushCategory('s-7/c-3'),
    })
    const raw = JSON.stringify(posts[0]?.body)
    for (const forbidden of ['机密问题标题', 'secret-workspace', '机密正文', 'secret-token', 'apns-device-token', 'aps', 'url']) {
      expect(raw).not.toContain(forbidden)
    }
  })

  it('operator FcmSender maps UNREGISTERED / NOT_FOUND to dead:true without retrying 4xx/5xx and reports retire hook to PushNotifier', async () => {

    // Given the host and client fixtures for: FcmSender maps UNREGISTERED / NOT_FOUND to dead:true without retrying 4xx/5xx and reports retire hook to PushNotifier

    // When the operator performs this scenario

    // Then the asserted protocol and client outcomes are verified
    const pair = generateKeyPairSync('rsa', { modulusLength: 2048 })
    const config = { projectId: 'proj-1', clientEmail: 'svc@proj-1', privateKey: pair.privateKey.export({ format: 'pem', type: 'pkcs8' }).toString() }
    let mode: 'unregistered' | 'notfound' | 'server' = 'unregistered'
    let fcmCalls = 0
    const fetchStub: FcmFetch = async url => {
      if (url === FCM_OAUTH_TOKEN_URL) return { status: 200, text: async () => JSON.stringify({ access_token: 'tok', expires_in: 3600 }) }
      fcmCalls += 1
      if (mode === 'unregistered') return { status: 404, text: async () => JSON.stringify({ error: { status: 'NOT_FOUND', details: [{ errorCode: 'UNREGISTERED' }] } }) }
      if (mode === 'notfound') return { status: 404, text: async () => JSON.stringify({ error: { status: 'NOT_FOUND' } }) }
      return { status: 503, text: async () => JSON.stringify({ error: { status: 'UNAVAILABLE' } }) }
    }
    const fcm = new FcmSender({ config, fetch: fetchStub })
    const target: PushAddress = { deviceToken: 'fcm-tok', platform: 'android', environment: 'production', bundle: 'b' }
    expect(await fcm.send(target, buildPushNotification('turn-end', 's1'))).toMatchObject({ ok: false, status: 404, dead: true, reason: 'UNREGISTERED' })
    mode = 'notfound'
    expect(await fcm.send(target, buildPushNotification('turn-end', 's1'))).toMatchObject({ ok: false, dead: true, reason: 'NOT_FOUND' })
    mode = 'server'
    const serverFail = await fcm.send(target, buildPushNotification('turn-end', 's1'))
    expect(serverFail).toMatchObject({ ok: false, status: 503, reason: 'UNAVAILABLE' })
    expect(serverFail).not.toHaveProperty('dead')
    expect(fcmCalls).toBe(3)

    const retired: string[] = []
    const push = new PushNotifier({
      targets: () => [{ deviceToken: 'fcm-tok', platform: 'android', environment: 'production', bundle: 'b' }],
      sender: { send: async () => ({ ok: false, status: 404, reason: 'UNREGISTERED', dead: true }) },
      dedupeMs: 0, sessionIntervalMs: 0,
      retire: (t, failure) => { if (failure.dead) retired.push(t.deviceToken) },
    })
    push.notify('approval', 's-dead')
    await settle()
    expect(retired).toEqual(['fcm-tok'])
  })

  it('operator fcmConfigFromEnv reads private key from environment and normalizes escaped newlines', () => {

    // Given the host and client fixtures for: fcmConfigFromEnv reads private key from environment and normalizes escaped newlines

    // When the operator performs this scenario

    // Then the asserted protocol and client outcomes are verified
    const cfg = fcmConfigFromEnv({
      DSH_REMOTE_BRIDGE_FCM_PROJECT_ID: 'proj-x',
      DSH_REMOTE_BRIDGE_FCM_CLIENT_EMAIL: 'svc@x',
      DSH_REMOTE_BRIDGE_FCM_PRIVATE_KEY: 'line1\\nline2',
    })
    expect(cfg).toEqual({ projectId: 'proj-x', clientEmail: 'svc@x', privateKey: 'line1\nline2' })
    expect(fcmConfigFromEnv({})).toBeUndefined()
  })
})
