import { generateKeyPairSync, sign as cryptoSign } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { inflateRawSync } from 'node:zlib'
import { Duplex, PassThrough } from 'node:stream'
import { afterEach, describe, expect, it } from 'vitest'
import {
  AeadSession,
  CLOSE_AEAD_POLICY,
  decodeAeadEnvelopeText,
  encodeAeadEnvelope,
} from '../src/core/envelope.ts'
import { REPLAY_WINDOW, aeadRoutingId, base64UrlDecode, base64UrlEncode, tokenHash } from '../src/core/crypto.ts'
import { createAeadSecretResolver } from '../src/core/pairing.ts'
import { OPCODE_TEXT } from '../src/core/ws-frames.ts'
import { createIngressGate, type IngressGate } from '../src/host/ingress-gate.ts'
import { bridgeUpstreamHeaders } from '../src/host/relay-bridge-connector.ts'
import {
  EDGE_ORIGIN_HEADER,
  EDGE_TOKEN_HEADER,
  edgeMarkerHeaders,
  edgeOriginOfHeaders,
  isUntrustedRelayOrigin,
} from '../src/host/edge-origin.ts'
import { serveUpgrade, type WebSocketCarrier } from '../src/host/websocket.ts'
import { makeBareHub, requestFrame } from './support/harness.ts'

const WS_KEY = 'dGhlIHNhbXBsZSBub25jZQ=='
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'
const cleanups: Array<() => void | Promise<void>> = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

function maskedTextFrame(text: string): Buffer {
  const payload = Buffer.from(text, 'utf8')
  const mask = Buffer.from([0x21, 0x43, 0x65, 0x87])
  const head = payload.length < 126
    ? Buffer.from([0x81, 0x80 | payload.length])
    : Buffer.from([0x81, 0x80 | 126, (payload.length >> 8) & 0xff, payload.length & 0xff])
  const masked = Buffer.alloc(payload.length)
  for (let index = 0; index < payload.length; index += 1) masked[index] = payload[index]! ^ mask[index % 4]!
  return Buffer.concat([head, mask, masked])
}

interface ServerWsFrame {
  readonly opcode: number
  readonly payload: Buffer
}

function parseServerFrames(bytes: Buffer): ServerWsFrame[] {
  const boundary = bytes.indexOf(Buffer.from('\r\n\r\n'))
  let rest = boundary === -1 ? bytes : bytes.subarray(boundary + 4)
  const frames: ServerWsFrame[] = []
  while (rest.length >= 2) {
    const opcode = (rest[0] ?? 0) & 0x0f
    let length = rest[1] ?? 0
    let offset = 2
    if (length === 126) {
      if (rest.length < 4) break
      length = rest.readUInt16BE(2)
      offset = 4
    } else if (length === 127) {
      if (rest.length < 10) break
      length = Number(rest.readBigUInt64BE(2))
      offset = 10
    }
    if (rest.length < offset + length) break
    frames.push({ opcode, payload: rest.subarray(offset, offset + length) })
    rest = rest.subarray(offset + length)
  }
  return frames
}

interface PurePair {
  readonly initiator: AeadSession
  readonly responder: AeadSession
  readonly toHost: string[]
  readonly toClient: string[]
  readonly hostPlaintext: string[]
  readonly clientPlaintext: string[]
}

function pureSessionPair(secret = 'secret-code-for-pure-session', requireAead = true): PurePair {
  const toHost: string[] = []
  const toClient: string[] = []
  const hostPlaintext: string[] = []
  const clientPlaintext: string[] = []
  const initiator = new AeadSession({
    role: 'initiator',
    secret,
    requireAead,
    sendText: text => { toHost.push(text) },
    onPlaintext: text => { clientPlaintext.push(text) },
    onClose: () => undefined,
  })
  const responder = new AeadSession({
    role: 'responder',
    resolveSecret: rid => (rid === aeadRoutingId(secret) ? secret : undefined),
    requireAead,
    sendText: text => { toClient.push(text) },
    onPlaintext: text => { hostPlaintext.push(text) },
    onClose: () => undefined,
  })
  return { initiator, responder, toHost, toClient, hostPlaintext, clientPlaintext }
}

function pumpPure(pair: PurePair, until: () => boolean, maxRounds = 20): void {
  for (let round = 0; round < maxRounds && !until(); round += 1) {
    for (const text of pair.toHost.splice(0)) pair.responder.handleText(text)
    for (const text of pair.toClient.splice(0)) pair.initiator.handleText(text)
  }
}

describe('relay AEAD session: handshake authentication and splice refusal', () => {
  it('operator receives a multi-image prompt and the following heartbeat on the same sealed session', () => {
    // Given six uploads in one request, large enough to exercise the unsliced relay path
    const pair = pureSessionPair()
    pair.initiator.start()
    pumpPure(pair, () => pair.initiator.ready && pair.responder.ready)
    const prompt = requestFrame(7, 'session.prompt', {
      sessionId: 's-1', requestId: 'r-1', text: 'Review the screenshots',
      attachments: Array.from({ length: 6 }, (_, i) => ({
        mediaType: 'image/jpeg', data: Buffer.alloc(768 * 1024, i).toString('base64'),
      })),
    })
    const ping = '{"t":"ping","ts":120}'
    // When the phone delivers the sealed frames in order
    pair.initiator.send(prompt)
    pair.initiator.send(ping)
    expect(pair.toHost[0]?.length).toBeGreaterThan(8 * 1024 * 1024)
    pumpPure(pair, () => pair.hostPlaintext.length === 2)
    // Then neither the delivery nor the subsequent request needs a reconnect
    expect(pair.hostPlaintext).toEqual([prompt, ping])
    expect(pair.responder.ready).toBe(true)
  })

  it('operator rejects malformed long or non-canonical encodings without delivering a prefix', () => {
    // Given a valid long prefix and tails that a permissive Node decoder accepts
    const prefix = 'abcd'.repeat(256 * 1024)
    const tails = ['', 'A', 'AB', 'AA=', 'AA==', '+/', '/w', 'AA\n', 'AA ', 'ñ', '==']
    // When the envelope carries padding, invalid tail bits, a wrong alphabet or a truncated quartet
    const invalid = tails.map(suffix => decodeAeadEnvelopeText(JSON.stringify({ t: 'aead', d: suffix ? prefix + suffix : '' })))
    // Then all are invalid; each legal remainder still decodes exactly
    expect(invalid.map(frame => frame.kind)).toEqual(tails.map(() => 'invalid'))
    for (const size of [1, 2, 3, 4096, 4097, 4098]) {
      const bytes = Buffer.alloc(size, 255)
      expect(base64UrlDecode(bytes.toString('base64url'))?.equals(bytes)).toBe(true)
    }
  })

  it('operator establishes keys, flushes queued outbox sealed and exchanges inner frames both ways', () => {
    // Given an initiator that queues an inner request before starting the handshake
    const pair = pureSessionPair()
    pair.initiator.send('{"t":"req","id":1,"m":"hello","p":{}}')
    // When the initiator starts and both sides pump handshake frames to completion
    pair.initiator.start()
    pumpPure(pair, () => pair.initiator.ready && pair.responder.ready && pair.hostPlaintext.length === 1)
    pair.responder.send('{"t":"res","id":1,"ok":true}')
    for (const text of pair.toClient.splice(0)) pair.initiator.handleText(text)
    // Then every queued frame crossed sealed, arrived once and reverse traffic decrypts
    expect(pair.initiator.ready).toBe(true)
    expect(pair.responder.ready).toBe(true)
    expect(pair.hostPlaintext).toEqual(['{"t":"req","id":1,"m":"hello","p":{}}'])
    expect(pair.clientPlaintext).toEqual(['{"t":"res","id":1,"ok":true}'])
  })

  it('operator aborts before any inner plaintext when the initiator holds a different secret than the host', () => {
    // Given two session endpoints deriving from different pairing secrets
    const initiatorTexts: string[] = []
    const responderTexts: string[] = []
    const hostPlaintext: string[] = []
    const clientPlaintext: string[] = []
    const initiator = new AeadSession({
      role: 'initiator',
      secret: 'wrong-code-on-phone',
      sendText: text => { initiatorTexts.push(text) },
      onPlaintext: text => { clientPlaintext.push(text) },
      onClose: () => undefined,
    })
    const responder = new AeadSession({
      role: 'responder',
      resolveSecret: () => 'right-code-on-host',
      requireAead: true,
      sendText: text => { responderTexts.push(text) },
      onPlaintext: text => { hostPlaintext.push(text) },
      onClose: () => undefined,
    })
    // When phone starts with wrong code and both pump frames until failure
    initiator.send('secret payload')
    initiator.start()
    for (let round = 0; round < 6 && !initiator.failed && !responder.failed; round += 1) {
      for (const text of initiatorTexts.splice(0)) responder.handleText(text)
      for (const text of responderTexts.splice(0)) initiator.handleText(text)
    }
    // Then key confirmation failed and neither side delivered inner plaintext
    expect(initiator.ready).toBe(false)
    expect(responder.ready).toBe(false)
    expect(initiator.failed || responder.failed).toBe(true)
    expect(hostPlaintext).toEqual([])
    expect(clientPlaintext).toEqual([])
  })

  it('operator refuses an active man-in-the-middle that swaps ephemeral keys during the handshake', () => {
    // Given a phone session that an attacker tries to bridge by substituting handshake fields
    const pair = pureSessionPair('real-pairing-code')
    pair.initiator.start()
    const hiText = pair.toHost.shift() as string
    const decoded = decodeAeadEnvelopeText(hiText)
    if (decoded.kind !== 'hi') throw new Error('expected aead.hi')
    // When an attacker hands phone a fake aead.accept with attacker-chosen epk and garbage confirm tag
    const attackerAccept = JSON.stringify({
      t: 'aead.accept',
      v: 1,
      epk: base64UrlEncode(Buffer.concat([Buffer.from([4]), Buffer.alloc(64, 7)])),
      n: base64UrlEncode(Buffer.alloc(16, 9)),
      cr: base64UrlEncode(Buffer.alloc(32, 1)),
    })
    pair.initiator.handleText(attackerAccept)
    pair.initiator.send('command after mitm')
    // Then the phone fails key confirmation, never reaches ready and releases nothing
    expect(pair.initiator.failed).toBe(true)
    expect(pair.initiator.ready).toBe(false)
    expect(pair.toHost.filter(text => text.includes('command after mitm'))).toEqual([])
    expect(decoded.rid).not.toContain('real-pairing-code')
  })

  it('operator drops replayed and out-of-window sequence numbers without killing the live session', () => {
    // Given an established session where frames 0..REPLAY_WINDOW+3 are captured on the wire
    const pair = pureSessionPair()
    pair.initiator.start()
    pumpPure(pair, () => pair.initiator.ready && pair.responder.ready)
    for (let index = 0; index < REPLAY_WINDOW + 4; index += 1) pair.initiator.send(`frame-${String(index)}`)
    const captured = pair.toHost.splice(0)
    // When frame 0 arrives, replays, then highest frame jumps window and old frame 1 arrives
    pair.responder.handleText(captured[0]!)
    pair.responder.handleText(captured[0]!)
    pair.responder.handleText(captured[REPLAY_WINDOW + 3]!)
    pair.responder.handleText(captured[1]!)
    pair.responder.handleText(captured[REPLAY_WINDOW + 3]!)
    // Then only non-replayed non-stale frames reached plaintext and the session stays ready
    expect(pair.hostPlaintext).toEqual(['frame-0', `frame-${String(REPLAY_WINDOW + 3)}`])
    expect(pair.responder.rejectedFrames).toBe(3)
    expect(pair.responder.ready).toBe(true)
    expect(pair.responder.failed).toBe(false)
  })

  it('operator rejects a frame spliced from another session and a c2s frame looped back as s2c', () => {
    // Given two sessions with the same salt secret but distinct ephemeral transcripts
    const a = pureSessionPair('shared-salt')
    const b = pureSessionPair('shared-salt')
    a.initiator.start()
    b.initiator.start()
    pumpPure(a, () => a.initiator.ready && a.responder.ready)
    pumpPure(b, () => b.initiator.ready && b.responder.ready)
    // When a sealed frame from session b is spliced into session a's responder
    a.initiator.send('for a only')
    const sealedA = a.toHost.shift() as string
    b.initiator.send('for b only')
    const sealedB = b.toHost.shift() as string
    b.responder.handleText(sealedB)
    a.responder.handleText(sealedB)
    // Then session a refuses the spliced ciphertext before plaintext and never opened it
    expect(a.responder.failed).toBe(true)
    expect(a.responder.ready).toBe(false)
    expect(a.hostPlaintext).toEqual([])
    // And a c2s frame looped back into its own initiator is refused as wrong direction
    a.initiator.handleText(sealedA)
    expect(a.initiator.failed).toBe(true)
    expect(a.clientPlaintext).toEqual([])
  })
})

interface ClientHandle {
  readonly client: AeadSession
  readonly inner: string[]
  readonly flushOut: () => void
  readonly drain: () => void
  readonly waitForInner: (count: number) => Promise<void>
  readonly waitForReply: (id: number) => Promise<void>
}

interface CarrierRig {
  readonly hub: ReturnType<typeof makeBareHub>
  readonly carrier: WebSocketCarrier
  readonly bootstrap: string
  readonly sentByClient: string[]
  readonly serverTexts: () => string[]
  readonly closeCodes: () => number[]
  readonly bytes: () => Buffer
  readonly rawSend: (text: string) => void
  readonly attachClient: (secret: string) => ClientHandle
}

function carrierRig(options: { required: boolean; auth?: { deviceId: string } }): CarrierRig {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-rb-aead-'))
  cleanups.push(() => { rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }) })
  const bare = makeBareHub({ rosterFile: join(dir, 'devices.json') })
  const inbound = new PassThrough()
  const outbound = new PassThrough()
  const chunks: Buffer[] = []
  outbound.on('data', (chunk: Buffer) => { chunks.push(chunk) })
  const socket = Duplex.from({ readable: inbound, writable: outbound }) as unknown as Duplex
  cleanups.push(() => { socket.destroy() })
  const bootstrap = bare.pairing.issueToken().value
  const resolveSecret = createAeadSecretResolver(bare.pairing, bare.roster)
  const carrier = serveUpgrade({
    socket,
    secWebSocketKey: WS_KEY,
    head: Buffer.alloc(0),
    hub: bare.hub,
    ...(options.auth === undefined ? {} : { auth: options.auth }),
    aead: { required: options.required, resolveSecret },
  })
  cleanups.push(() => { carrier.close(1000, 'done') })
  const sentByClient: string[] = []
  const serverTexts = (): string[] => parseServerFrames(Buffer.concat(chunks))
    .filter(frame => frame.opcode === OPCODE_TEXT)
    .map(frame => frame.payload.toString('utf8'))
  const rawSend = (text: string): void => { inbound.write(maskedTextFrame(text)) }
  return {
    hub: bare,
    carrier,
    bootstrap,
    sentByClient,
    serverTexts,
    bytes: () => Buffer.concat(chunks),
    closeCodes: () => parseServerFrames(Buffer.concat(chunks))
      .filter(frame => frame.opcode === 0x8)
      .map(frame => (frame.payload.length >= 2 ? frame.payload.readUInt16BE(0) : 1005)),
    rawSend,
    attachClient: (secret) => {
      const inner: string[] = []
      const cursor = { index: 0 }
      const flushed = { count: 0 }
      const client = new AeadSession({
        role: 'initiator',
        secret,
        sendText: text => { sentByClient.push(text) },
        onPlaintext: text => { inner.push(text) },
        onClose: () => undefined,
      })
      const drain = (): void => {
        const all = serverTexts()
        while (cursor.index < all.length) {
          const next = all[cursor.index] as string
          cursor.index += 1
          client.handleText(next)
        }
      }
      const flushOut = (): void => {
        while (flushed.count < sentByClient.length) {
          rawSend(sentByClient[flushed.count] as string)
          flushed.count += 1
        }
      }
      return {
        client,
        inner,
        drain,
        flushOut,
        waitForInner: async (count: number): Promise<void> => {
          const deadline = Date.now() + 10_000
          while (inner.length < count && Date.now() < deadline) {
            drain()
            await new Promise<void>(resolve => { setImmediate(resolve) })
          }
          drain()
          if (inner.length < count) throw new Error(`relay-aead: timed out waiting for ${String(count)} inner frames, got ${String(inner.length)}`)
        },
        waitForReply: async (id: number): Promise<void> => {
          const hasReply = (): boolean => inner.some(text => (JSON.parse(text) as { id?: number }).id === id)
          const deadline = Date.now() + 10_000
          while (!hasReply() && Date.now() < deadline) {
            drain()
            await new Promise<void>(resolve => { setImmediate(resolve) })
          }
          drain()
          if (!hasReply()) throw new Error(`relay-aead: timed out waiting for reply id ${String(id)}`)
        },
      }
    },
  }
}

async function establishClient(rig: CarrierRig, secret: string): Promise<ClientHandle> {
  const handle = rig.attachClient(secret)
  handle.client.start()
  const deadline = Date.now() + 10_000
  while (!handle.client.ready && Date.now() < deadline) {
    handle.flushOut()
    handle.drain()
    await new Promise<void>(resolve => { setImmediate(resolve) })
  }
  handle.flushOut()
  handle.drain()
  if (!handle.client.ready) throw new Error('relay-aead: timed out waiting for AEAD client ready')
  return handle
}

describe('relay AEAD over WebSocket carrier: public ingress enforcement', () => {
  it('operator refuses plaintext protocol frames on an untrusted public relay route before AEAD keys exist', async () => {
    // Given a carrier mounted with required AEAD as an untrusted relay route has
    const rig = carrierRig({ required: true })
    // When a raw plaintext pair.begin frame is injected before any aead.hi handshake
    rig.rawSend(requestFrame(7, 'pair.begin', { token: rig.bootstrap }))
    await new Promise<void>(resolve => { setImmediate(resolve) })
    // Then the bridge answered only an AEAD refusal and closed with 1008 without running pair.begin
    const outer = rig.serverTexts().map(text => JSON.parse(text) as { t: string; code?: string })
    expect(outer.some(frame => frame.t === 'aead.refused' && frame.code === 'aead-required')).toBe(true)
    expect(outer.some(frame => frame.t === 'res')).toBe(false)
    expect(rig.closeCodes()).toEqual([CLOSE_AEAD_POLICY])
  })

  it('user completes P-256 pairing and reads private replies inside AEAD while relay wire strings stay opaque', async () => {
    // Given an untrusted public relay route and a fresh one-shot bootstrap token
    const rig = carrierRig({ required: true })
    const { client, inner, flushOut, waitForReply } = await establishClient(rig, rig.bootstrap)
    expect(client.ready).toBe(true)
    // When phone sends hello, pair.begin and pair.finish inside AEAD frames
    client.send(requestFrame(1, 'hello', { proto: 1 }))
    client.send(requestFrame(2, 'pair.begin', { token: rig.bootstrap }))
    flushOut()
    await waitForReply(2)
    const beginReply = inner.map(text => JSON.parse(text) as { t: string; id?: number; r?: { nonce?: string } }).find(frame => frame.id === 2)
    const nonce = beginReply?.r?.nonce
    if (nonce === undefined) throw new Error('pair.begin did not answer a nonce inside AEAD')
    const keyPair = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
    const spki = base64UrlEncode(keyPair.publicKey.export({ type: 'spki', format: 'der' }))
    const rawNonce = base64UrlDecode(nonce)
    if (rawNonce === undefined) throw new Error('expected base64url nonce')
    const signature = base64UrlEncode(cryptoSign('sha256', rawNonce, { key: keyPair.privateKey, dsaEncoding: 'ieee-p1363' }))
    client.send(requestFrame(3, 'pair.finish', { devicePubKey: spki, signature }))
    flushOut()
    await waitForReply(3)
    // Then pairing enrolled the device and no outer wire string leaked token, nonce, pubkey, signature or deviceToken
    const finishReply = inner.map(text => JSON.parse(text) as { id?: number; ok?: boolean; r?: { deviceToken?: string } }).find(frame => frame.id === 3)
    const deviceToken = finishReply?.r?.deviceToken as string
    expect(finishReply?.ok).toBe(true)
    expect(typeof deviceToken).toBe('string')
    expect(rig.hub.roster.devices()).toHaveLength(1)
    const outerAll = rig.serverTexts()
    for (const secretPart of [rig.bootstrap, nonce, spki, signature, deviceToken]) {
      expect(outerAll.some(text => text.includes(secretPart))).toBe(false)
    }
    expect(rig.sentByClient.some(text => text.includes(rig.bootstrap))).toBe(false)
  })

  it('operator drops a replayed carrier frame without a second delivery and closes on an in-transit tampered frame', async () => {
    // Given an established AEAD session where one ping is delivered
    const rig = carrierRig({ required: true })
    const { client, inner, flushOut, waitForInner } = await establishClient(rig, rig.bootstrap)
    client.send(JSON.stringify({ t: 'ping', ts: 777 }))
    flushOut()
    await waitForInner(1)
    const capturedClientPing = rig.sentByClient.at(-1) as string
    // When the relay replays the exact captured client-to-server frame back into the socket
    rig.rawSend(capturedClientPing)
    await new Promise<void>(resolve => { setImmediate(resolve) })
    // Then the replay never reached the connection: still exactly one inner pong and session stays open
    expect(inner).toHaveLength(1)
    expect(JSON.parse(inner[0] as string)).toEqual({ t: 'pong', ts: 777 })
    expect(rig.carrier.rejectedAeadFrames).toBe(1)
    expect(rig.carrier.aeadReady).toBe(true)
    expect(rig.closeCodes()).toEqual([])
    // And when the relay intercepts a fresh next ping in transit and tampers its bytes before first delivery
    client.send(JSON.stringify({ t: 'ping', ts: 888 }))
    const inTransit = decodeAeadEnvelopeText(rig.sentByClient.at(-1) as string)
    if (inTransit.kind !== 'sealed') throw new Error('expected sealed')
    const tampered = Buffer.from(inTransit.bytes)
    tampered[tampered.length - 1] = tampered[tampered.length - 1]! ^ 0xff
    rig.rawSend(encodeAeadEnvelope(tampered))
    await new Promise<void>(resolve => { setImmediate(resolve) })
    // Then the fresh tampered frame fails GCM and closes the carrier without delivering a pong for ts 888
    expect(rig.closeCodes()).toEqual([CLOSE_AEAD_POLICY])
    expect(inner).toHaveLength(1)
  })

  it('operator drops stale sequence numbers on the live carrier while keeping the window edge fresh', async () => {
    // Given an established session where the relay holds all outbound client frames
    const rig = carrierRig({ required: true })
    const { client, inner, waitForInner } = await establishClient(rig, rig.bootstrap)
    const startIndex = rig.sentByClient.length
    for (let index = 0; index < REPLAY_WINDOW + 3; index += 1) client.send(JSON.stringify({ t: 'ping', ts: index }))
    const frames = rig.sentByClient.slice(startIndex)
    // When relay forwards every frame except counters 2 and 3, sliding window past counter 2 but not 3
    for (let index = 0; index < frames.length; index += 1) {
      if (index === 2 || index === 3) continue
      rig.rawSend(frames[index]!)
    }
    await new Promise<void>(resolve => { setImmediate(resolve) })
    // Then delivering withheld counter 2 is refused as stale while counter 3 on the window edge opens
    rig.rawSend(frames[2]!)
    await new Promise<void>(resolve => { setImmediate(resolve) })
    expect(rig.carrier.rejectedAeadFrames).toBe(1)
    rig.rawSend(frames[3]!)
    await waitForInner(REPLAY_WINDOW + 2)
    expect(rig.carrier.aeadReady).toBe(true)
    expect(rig.carrier.rejectedAeadFrames).toBe(1)
    expect(inner.some(text => (JSON.parse(text) as { ts?: number }).ts === 2)).toBe(false)
    expect(inner.some(text => (JSON.parse(text) as { ts?: number }).ts === 3)).toBe(true)
    expect(rig.closeCodes()).toEqual([])
  })

  it('operator refuses a header-counter-rewritten ciphertext as tampering rather than accepting it at counter zero', () => {
    // Given an established pure session with two sealed frames on the wire
    const pair = pureSessionPair()
    pair.initiator.start()
    pumpPure(pair, () => pair.initiator.ready && pair.responder.ready)
    pair.initiator.send('first')
    pair.initiator.send('second')
    const frames = pair.toHost.splice(0)
    // When attacker rewrites counter header of second frame to 0 and delivers before the genuine frame
    const decoded = decodeAeadEnvelopeText(frames[1]!)
    if (decoded.kind !== 'sealed') throw new Error('expected sealed')
    const rewritten = Buffer.from(decoded.bytes)
    rewritten.writeBigUInt64BE(0n, 1)
    pair.responder.handleText(encodeAeadEnvelope(rewritten))
    // Then GCM authentication rejects it instead of accepting under counter 0
    expect(pair.responder.failed).toBe(true)
    expect(pair.hostPlaintext).toEqual([])
  })

  it('user reconnects a paired device by its pairing token hash over public relay with auth paired and encrypted frames', async () => {
    // Given a device already enrolled through P-256 pairing and holding its issued deviceToken
    const rig = carrierRig({ required: true, auth: { deviceId: 'dev_reconnect' } })
    const keyPair = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
    const spki = base64UrlEncode(keyPair.publicKey.export({ type: 'spki', format: 'der' }))
    const enrollment = await rig.hub.roster.enroll(spki)
    if (enrollment === undefined) throw new Error('expected enrollment')
    const secret = tokenHash(enrollment.deviceToken)
    // When phone reconnects using tokenHash(deviceToken) as its AEAD pairing secret
    const { client, inner, flushOut, waitForInner } = await establishClient(rig, secret)
    client.send(requestFrame(11, 'hello', { proto: 1, cap: [] }))
    flushOut()
    await waitForInner(1)
    // Then handshake and inner hello succeed encrypted and the device token never appeared on wire
    expect(client.ready).toBe(true)
    const hello = JSON.parse(inner[0] as string) as { ok: boolean; r?: { auth?: string } }
    expect(hello.ok).toBe(true)
    expect(hello.r?.auth).toBe('paired')
    expect(rig.serverTexts().some(text => text.includes(enrollment.deviceToken))).toBe(false)
  })

  it('operator keeps direct loopback plaintext clients working with deflate when AEAD is optional', async () => {
    // Given a non-relay route where AEAD is optional and a gateway returning a large roster
    const rig = carrierRig({ required: false, auth: { deviceId: 'dev_plain' } })
    rig.hub.gateway.handler = async () => ({
      items: Array.from({ length: 30 }, (_, index) => ({
        sessionId: 'sess_' + String(index),
        updatedAt: 1_735_689_600_000 + index,
        running: index % 3 === 0,
        cwd: '/tmp/workspace/session-' + String(index) + '-with-a-long-directory-name',
        blank: false,
      })),
    })
    // When a legacy plaintext client declares frame.deflate.v1 in hello and lists sessions without aead.hi
    rig.rawSend(requestFrame(5, 'hello', { proto: 1, cap: ['frame.deflate.v1'] }))
    for (let round = 0; round < 200 && rig.serverTexts().length < 1; round += 1) await new Promise<void>(resolve => { setImmediate(resolve) })
    rig.rawSend(requestFrame(6, 'session.list', {}))
    for (let round = 0; round < 200; round += 1) {
      await new Promise<void>(resolve => { setImmediate(resolve) })
      if (rig.closeCodes().length > 0) break
      const raw = parseServerFrames(rig.bytes())
      if (raw.some(frame => frame.opcode === 0x2)) break
    }
    // Then hello was answered in plain JSON and session.list used a binary deflate frame
    const answers = rig.serverTexts().map(text => JSON.parse(text) as { t: string; id?: number; ok?: boolean })
    expect(answers.filter(frame => frame.t === 'res').map(frame => ({ id: frame.id, ok: frame.ok }))).toEqual([
      { id: 5, ok: true },
    ])
    const binary = parseServerFrames(rig.bytes()).find(frame => frame.opcode === 0x2)
    if (binary === undefined) throw new Error('expected a binary deflate frame for session.list')
    const inflated = JSON.parse(inflateRawSync(binary.payload).toString('utf8')) as { id?: number; ok?: boolean }
    expect({ id: inflated.id, ok: inflated.ok }).toEqual({ id: 6, ok: true })
  })
})

describe('edge origin markers: classification cannot be forged by callers', () => {
  it('operator treats headers without the per-process edge token as direct and ignores spoofed edge origins', () => {
    // Given headers a remote caller forged with edge-origin names and values
    const forged = { [EDGE_TOKEN_HEADER]: 'attacker-guess', [EDGE_ORIGIN_HEADER]: 'lan' }
    // When the receiver classifies them
    const origin = edgeOriginOfHeaders(forged)
    // Then they are direct, and only genuine process tokens classify as tunnel or relay-bridge
    expect(origin).toBe('direct')
    expect(isUntrustedRelayOrigin(origin)).toBe(false)
    expect(edgeOriginOfHeaders(edgeMarkerHeaders('tunnel'))).toBe('tunnel')
    expect(edgeOriginOfHeaders(edgeMarkerHeaders('relay-bridge'))).toBe('relay-bridge')
    expect(isUntrustedRelayOrigin('relay-bridge')).toBe(true)
    expect(isUntrustedRelayOrigin('tunnel')).toBe(true)
    expect(isUntrustedRelayOrigin(edgeOriginOfHeaders(edgeMarkerHeaders('lan')))).toBe(false)
  })

  it('operator strips caller-supplied edge marker headers from relay bridge upstream headers', () => {
    // Given a relay bridge frame whose caller tried to inject LAN edge markers
    const spoofed: Array<[string, string]> = [['x-dsh-edge-token', 'fake'], ['x-dsh-edge-origin', 'lan'], ['cookie', 'ok=1']]
    // When bridgeUpstreamHeaders builds the upstream header map
    const headers = bridgeUpstreamHeaders(spoofed, 'relay.example')
    // Then neither spoofed marker survives
    expect(headers[EDGE_TOKEN_HEADER]).toBeUndefined()
    expect(headers[EDGE_ORIGIN_HEADER]).toBeUndefined()
    expect(headers.cookie).toBe('ok=1')
  })

  it('operator rewrites spoofed gate headers to tunnel and preserves only authenticated lan or relay-bridge origins across ingress gate', async () => {
    // Given a real ingress gate forwarding to a recording HTTP upgrade upstream
    const seen: Array<{ headers: http.IncomingHttpHeaders }> = []
    const sockets: Duplex[] = []
    const upstream = http.createServer((_req, res) => { res.statusCode = 400; res.end() })
    upstream.on('upgrade', (req, socket) => {
      seen.push({ headers: req.headers })
      const accept = Buffer.from(String(req.headers['sec-websocket-key']) + WS_GUID).toString('base64')
      socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`)
      sockets.push(socket)
    })
    await new Promise<void>(resolve => { upstream.listen(0, '127.0.0.1', resolve) })
    const gate: IngressGate = createIngressGate({ upstreamHost: '127.0.0.1', upstreamPort: (upstream.address() as AddressInfo).port })
    cleanups.push(async () => {
      for (const s of sockets) s.destroy()
      upstream.closeAllConnections?.()
      await new Promise<void>(resolve => { upstream.close(() => resolve()) })
    })
    const gatePort = (await gate.start()).port
    cleanups.push(() => { gate.stop() })

    const sendUpgrade = (extraHeaders: Record<string, string>): Promise<number> => new Promise(resolve => {
      const req = http.request({
        host: '127.0.0.1',
        port: gatePort,
        path: '/ios/v1',
        headers: {
          host: 'public.example',
          connection: 'Upgrade',
          upgrade: 'websocket',
          'sec-websocket-key': WS_KEY,
          'sec-websocket-version': '13',
          ...extraHeaders,
        },
      })
      req.on('upgrade', (res, socket) => { sockets.push(socket); socket.destroy(); resolve(res.statusCode ?? 0) })
      req.on('response', res => { res.resume(); resolve(res.statusCode ?? 0) })
      req.on('error', () => { resolve(0) })
      req.end()
    })
    // When three upgrades cross the gate: spoofed lan headers, genuine lan marker, genuine relay-bridge marker
    await sendUpgrade({ [EDGE_TOKEN_HEADER]: 'spoof', [EDGE_ORIGIN_HEADER]: 'lan' })
    await sendUpgrade(edgeMarkerHeaders('lan'))
    await sendUpgrade(edgeMarkerHeaders('relay-bridge'))
    // Then the gate stamped tunnel for the spoofed one and kept only the authenticated origins
    expect(seen.map(entry => edgeOriginOfHeaders(entry.headers))).toEqual(['tunnel', 'lan', 'relay-bridge'])
  })
})
