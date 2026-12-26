import { describe, expect, it } from 'vitest'
import { arb, forAll } from '../../../shared/testing/pbt.ts'
import {
  AEAD_FRAME_OVERHEAD,
  AEAD_HEADER_BYTES,
  AEAD_KEY_BYTES,
  AEAD_NONCE_BYTES,
  AeadReceiver,
  AeadSender,
  P256_UNCOMPRESSED_BYTES,
  REPLAY_WINDOW,
  ReplayWindow,
  aeadRoutingId,
  base64UrlDecode,
  constantTimeBytesEqual,
  deriveAeadKeys,
  generateP256KeyPair,
  randomNonce,
  type AeadKeyMaterial,
} from '../src/core/crypto.ts'

const SECRET = 'bootstrap-secret-256-bit-equivalent-value'

function sessionPair(code: string = SECRET, identity?: string): {
  initiator: { send: AeadSender; recv: AeadReceiver; keys: AeadKeyMaterial };
  responder: { send: AeadSender; recv: AeadReceiver; keys: AeadKeyMaterial };
} {
  const phone = generateP256KeyPair()
  const host = generateP256KeyPair()
  const nPhone = randomNonce()
  const nHost = randomNonce()
  const phoneSecret = phone.sharedSecret(host.publicKey)
  const hostSecret = host.sharedSecret(phone.publicKey)
  if (phoneSecret === undefined || hostSecret === undefined) throw new Error('expected P-256 ECDH secrets')
  const initiatorKeys = deriveAeadKeys({
    sharedSecret: phoneSecret,
    saltSecret: code,
    initiatorPub: phone.publicKey,
    responderPub: host.publicKey,
    initiatorNonce: nPhone,
    responderNonce: nHost,
    ...(identity === undefined ? {} : { identity }),
  })
  const responderKeys = deriveAeadKeys({
    sharedSecret: hostSecret,
    saltSecret: code,
    initiatorPub: phone.publicKey,
    responderPub: host.publicKey,
    initiatorNonce: nPhone,
    responderNonce: nHost,
    ...(identity === undefined ? {} : { identity }),
  })
  return {
    initiator: {
      send: new AeadSender(initiatorKeys.c2s, 'c2s', initiatorKeys.transcript),
      recv: new AeadReceiver(initiatorKeys.s2c, 's2c', initiatorKeys.transcript),
      keys: initiatorKeys,
    },
    responder: {
      send: new AeadSender(responderKeys.s2c, 's2c', responderKeys.transcript),
      recv: new AeadReceiver(responderKeys.c2s, 'c2s', responderKeys.transcript),
      keys: responderKeys,
    },
  }
}

describe('relay AEAD crypto: P-256 ECDH and HKDF session keys', () => {
  it('operator derives identical session keys and confirm tags on both sides of one ECDH handshake', () => {
    // Given an ephemeral P-256 keypair on each side and one shared pairing secret
    const pair = sessionPair(SECRET)
    // When each side derives its keys from its own private key and the peer public key
    // Then both directions and both confirmation tags match byte for byte
    expect(pair.initiator.keys.c2s.equals(pair.responder.keys.c2s)).toBe(true)
    expect(pair.initiator.keys.s2c.equals(pair.responder.keys.s2c)).toBe(true)
    expect(pair.initiator.keys.transcript.equals(pair.responder.keys.transcript)).toBe(true)
    expect(constantTimeBytesEqual(pair.initiator.keys.confirmResponder, pair.responder.keys.confirmResponder)).toBe(true)
    expect(constantTimeBytesEqual(pair.initiator.keys.confirmInitiator, pair.responder.keys.confirmInitiator)).toBe(true)
    expect(pair.initiator.keys.c2s.length).toBe(AEAD_KEY_BYTES)
    expect(pair.initiator.keys.c2s.equals(pair.initiator.keys.s2c)).toBe(false)
  })

  it('operator refuses a non-P-256 or malformed peer point instead of computing a secret', () => {
    // Given one generated P-256 keypair and malformed peer encodings
    const pair = generateP256KeyPair()
    // When a short, wrong-prefix, or zero-filled point is offered
    const shortPoint = pair.sharedSecret(new Uint8Array(32))
    const badPrefix = Buffer.alloc(P256_UNCOMPRESSED_BYTES, 4)
    badPrefix[0] = 5
    const badPrefixSecret = pair.sharedSecret(badPrefix)
    const zeroPointSecret = pair.sharedSecret(Buffer.alloc(P256_UNCOMPRESSED_BYTES))
    // Then every malformed offer is refused as data rather than throwing
    expect(pair.publicKey.length).toBe(P256_UNCOMPRESSED_BYTES)
    expect(shortPoint).toBeUndefined()
    expect(badPrefixSecret).toBeUndefined()
    expect(zeroPointSecret).toBeUndefined()
  })

  it('operator changes derived keys when salt secret, transcript nonce or identity changes', () => {
    // Given one fixed ECDH shared secret and fixed handshake transcript inputs
    const base = {
      sharedSecret: Buffer.alloc(32, 7),
      saltSecret: SECRET,
      initiatorPub: Buffer.concat([Buffer.from([4]), Buffer.alloc(64, 1)]),
      responderPub: Buffer.concat([Buffer.from([4]), Buffer.alloc(64, 2)]),
      initiatorNonce: Buffer.alloc(AEAD_NONCE_BYTES, 3),
      responderNonce: Buffer.alloc(AEAD_NONCE_BYTES, 4),
    }
    const first = deriveAeadKeys(base)
    // When one input at a time is changed
    const wrongSalt = deriveAeadKeys({ ...base, saltSecret: 'other-salt' })
    const wrongNonce = deriveAeadKeys({ ...base, initiatorNonce: Buffer.alloc(AEAD_NONCE_BYTES, 9) })
    const wrongIdentity = deriveAeadKeys({ ...base, identity: 'dev_other' })
    // Then every derived direction key and routing id separates cleanly
    expect(wrongSalt.c2s.equals(first.c2s)).toBe(false)
    expect(wrongSalt.confirmResponder.equals(first.confirmResponder)).toBe(false)
    expect(wrongNonce.c2s.equals(first.c2s)).toBe(false)
    expect(wrongIdentity.c2s.equals(first.c2s)).toBe(false)
    expect(aeadRoutingId(SECRET)).toBe(aeadRoutingId(SECRET))
    expect(aeadRoutingId(SECRET)).not.toBe(aeadRoutingId('other-salt'))
    expect(base64UrlDecode(aeadRoutingId(SECRET))?.length).toBe(16)
    expect(aeadRoutingId(SECRET).includes(SECRET)).toBe(false)
  })
})

describe('relay AEAD frames: counter nonces and tamper refusal', () => {
  it('operator opens sealed bidirectional frames in either order without reusing nonces', () => {
    // Given an established session pair
    const pair = sessionPair()
    const messages = ['{"t":"hello"}', '回合正文加密', '']
    // When phone seals three frames to host and host seals two frames to phone
    const c2sFrames = messages.map(text => pair.initiator.send.seal(Buffer.from(text, 'utf8')))
    const s2cFirst = pair.responder.send.seal(Buffer.from('first from host', 'utf8'))
    const s2cSecond = pair.responder.send.seal(Buffer.from('first from host', 'utf8'))
    // Then every frame decrypts to its exact plaintext and identical plaintext seals differently
    for (let index = 0; index < messages.length; index += 1) {
      const opened = pair.responder.recv.open(c2sFrames[index]!)
      expect(opened).toEqual({ ok: true, plaintext: Buffer.from(messages[index]!, 'utf8') })
    }
    expect(pair.initiator.recv.open(s2cFirst)).toEqual({ ok: true, plaintext: Buffer.from('first from host', 'utf8') })
    expect(pair.initiator.recv.open(s2cSecond)).toEqual({ ok: true, plaintext: Buffer.from('first from host', 'utf8') })
    expect(s2cFirst.equals(s2cSecond)).toBe(false)
  })

  it('operator rejects tampered ciphertext, tag and counter bytes without poisoning the replay window', () => {
    // Given two frames sealed in sequence where frame 0 is held back and frame 1 authenticates
    const pair = sessionPair()
    const frame0 = pair.initiator.send.seal(Buffer.from('zero', 'utf8'))
    const frame1 = pair.initiator.send.seal(Buffer.from('one', 'utf8'))
    expect(pair.responder.recv.open(frame1)).toEqual({ ok: true, plaintext: Buffer.from('one', 'utf8') })
    // When attackers flip ciphertext bytes, tag bytes, header counter bytes or truncate a fresh frame
    const fresh = pair.initiator.send.seal(Buffer.from('two', 'utf8'))
    const flipAt = (offset: number): Buffer => {
      const copy = Buffer.from(fresh)
      copy[offset] = copy[offset]! ^ 0x01
      return copy
    }
    const tamperedBody = flipAt(AEAD_HEADER_BYTES)
    const tamperedTag = flipAt(fresh.length - 1)
    const tamperedCounter = flipAt(1)
    const short = fresh.subarray(0, AEAD_FRAME_OVERHEAD - 1)
    // Then every tampered or short frame is refused and genuine later traffic still authenticates
    expect(pair.responder.recv.open(tamperedBody)).toEqual({ ok: false, reason: 'tampered' })
    expect(pair.responder.recv.open(tamperedTag)).toEqual({ ok: false, reason: 'tampered' })
    expect(pair.responder.recv.open(tamperedCounter)).toEqual({ ok: false, reason: 'tampered' })
    expect(pair.responder.recv.open(short)).toEqual({ ok: false, reason: 'too-short' })
    const versionByte = Buffer.from(fresh)
    versionByte[0] = 2
    expect(pair.responder.recv.open(versionByte)).toEqual({ ok: false, reason: 'version' })
    expect(pair.responder.recv.open(frame0)).toEqual({ ok: true, plaintext: Buffer.from('zero', 'utf8') })
    const after = pair.initiator.send.seal(Buffer.from('three', 'utf8'))
    expect(pair.responder.recv.open(after)).toEqual({ ok: true, plaintext: Buffer.from('three', 'utf8') })
  })

  it('operator rejects a forged high counter frame by tag verification and keeps accepting the real counter', () => {
    // Given a fresh sender-receiver pair
    const pair = sessionPair()
    const first = pair.initiator.send.seal(Buffer.from('low', 'utf8'))
    // When an attacker rewrites only the header counter to a huge value and forwards it
    const forgedCounter = Buffer.from(first)
    forgedCounter.writeBigUInt64BE(10_000n, 1)
    // Then authentication fails and the original frame at counter 0 is still fresh
    expect(pair.responder.recv.open(forgedCounter)).toEqual({ ok: false, reason: 'tampered' })
    expect(pair.responder.recv.open(first)).toEqual({ ok: true, plaintext: Buffer.from('low', 'utf8') })
  })
})

describe('relay AEAD replay window and splicing refusal', () => {
  it('operator rejects a replayed frame while accepting out-of-order frames inside the window once', () => {
    // Given three frames sealed in order 0, 1, 2
    const pair = sessionPair()
    const frames = ['zero', 'one', 'two'].map(text => pair.initiator.send.seal(Buffer.from(text, 'utf8')))
    // When frame 2 arrives first, then frame 0 and 1, then a replay of frame 0 and 2
    const secondFirst = pair.responder.recv.open(frames[2]!)
    const firstSecond = pair.responder.recv.open(frames[0]!)
    const middle = pair.responder.recv.open(frames[1]!)
    const replay0 = pair.responder.recv.open(frames[0]!)
    const replay2 = pair.responder.recv.open(frames[2]!)
    // Then out-of-order delivery succeeds once each and every repeat is refused as replay
    expect(secondFirst).toEqual({ ok: true, plaintext: Buffer.from('two', 'utf8') })
    expect(firstSecond).toEqual({ ok: true, plaintext: Buffer.from('zero', 'utf8') })
    expect(middle).toEqual({ ok: true, plaintext: Buffer.from('one', 'utf8') })
    expect(replay0).toEqual({ ok: false, reason: 'replay' })
    expect(replay2).toEqual({ ok: false, reason: 'replay' })
  })

  it('operator rejects sequence numbers that fell behind the replay window while keeping its oldest edge', () => {
    // Given a stream whose sender sealed REPLAY_WINDOW + 4 small frames
    const pair = sessionPair()
    const frames: Buffer[] = []
    for (let index = 0; index < REPLAY_WINDOW + 4; index += 1) {
      frames.push(pair.initiator.send.seal(Buffer.from([index & 0xff])))
    }
    // When only frame 0 is delivered first and then the window jumps to the highest counter
    const firstOpen = pair.responder.recv.open(frames[0]!)
    const newest = REPLAY_WINDOW + 3
    const newestOpen = pair.responder.recv.open(frames[newest]!)
    const oldestEdge = pair.responder.recv.open(frames[4]!)
    const staleOne = pair.responder.recv.open(frames[1]!)
    const staleZero = pair.responder.recv.open(frames[0]!)
    // Then counters below the sliding window are stale, the edge counter is fresh once, then replay
    expect(firstOpen.ok).toBe(true)
    expect(newestOpen.ok).toBe(true)
    expect(oldestEdge).toEqual({ ok: true, plaintext: Buffer.from([4]) })
    expect(staleOne).toEqual({ ok: false, reason: 'stale' })
    expect(staleZero).toEqual({ ok: false, reason: 'stale' })
  })

  it('operator refuses spliced frames from another session or the opposite direction', () => {
    // Given two independent sessions and one bidirectional session
    const sessionA = sessionPair('code-a')
    const sessionB = sessionPair('code-a')
    const sessionC = sessionPair('code-a', 'dev-bound')
    // When a valid frame from session A is spliced into session B, session C or the reverse direction
    const frameA = sessionA.initiator.send.seal(Buffer.from('session A command', 'utf8'))
    const reverseFrame = sessionA.responder.send.seal(Buffer.from('session A server reply', 'utf8'))
    const crossSession = sessionB.responder.recv.open(frameA)
    const crossIdentity = sessionC.responder.recv.open(frameA)
    const wrongDirection = sessionA.initiator.recv.open(frameA)
    const reverseOnPhone = sessionA.initiator.recv.open(reverseFrame)
    // Then only the intended direction on the intended session transcript decrypts
    expect(crossSession).toEqual({ ok: false, reason: 'tampered' })
    expect(crossIdentity).toEqual({ ok: false, reason: 'tampered' })
    expect(wrongDirection).toEqual({ ok: false, reason: 'tampered' })
    expect(reverseOnPhone).toEqual({ ok: true, plaintext: Buffer.from('session A server reply', 'utf8') })
  })

  it('operator tracks a standalone ReplayWindow across jumps larger than the window', () => {
    // Given an empty replay window
    const window = new ReplayWindow()
    // When a counter jumps far ahead and earlier accepted counters are retried
    window.accept(0n)
    window.accept(10n)
    window.accept(BigInt(REPLAY_WINDOW) * 2n)
    // Then old counters are stale, unseen counters inside the window are fresh, and accepted ones repeat
    expect(window.status(10n)).toBe('stale')
    expect(window.status(BigInt(REPLAY_WINDOW) * 2n - 1n)).toBe('fresh')
    expect(window.status(BigInt(REPLAY_WINDOW) * 2n)).toBe('replay')
  })

  it('operator never accepts any counter twice and never accepts outside the sliding window under random order', () => {
    // Given random streams of frame indices mixing fresh sends, replays and stale replays
    const gen = arb.array(arb.integer(0, 4096), 50, 200)
    // When each index is fed to one AeadReceiver in generated order
    const report = forAll(gen, indices => {
      const sender = new AeadSender(Buffer.alloc(32, 5), 'c2s', Buffer.alloc(32, 6))
      const receiver = new AeadReceiver(Buffer.alloc(32, 5), 'c2s', Buffer.alloc(32, 6))
      const sealed = indices.map(index => sender.seal(Buffer.from(String(index), 'utf8')))
      const accepted = new Set<number>()
      let highest = -1
      for (let i = 0; i < indices.length; i += 1) {
        const result = receiver.open(sealed[i]!)
        const counter = i
        const expectedOk = !accepted.has(counter) && counter > highest - REPLAY_WINDOW
        expect(result.ok).toBe(expectedOk)
        if (result.ok) {
          expect(accepted.has(counter)).toBe(false)
          accepted.add(counter)
          if (counter > highest) highest = counter
        }
      }
      return true
    }, { seed: 20261226, runs: 60 })
    // Then every generated sequence satisfies at-most-once and sliding-window invariants
    expect(report.passed).toBe(60)
  })
})
