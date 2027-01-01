import { RTCPeerConnection, type RTCDataChannel } from 'werift'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Hooks, Lane } from '../src/host/bond-paths.ts'
import { DEFAULT_PUBLIC_STUN } from '../src/host/public-stun.ts'
import { preferredSTUNMapping } from '../src/host/auto-direct.ts'
import { WebRtcFrames, WebRtcHost, WEBRTC_LABEL, encodeWebRtcFrames, isWebRtcOffer, webRtcOptions } from '../src/host/webrtc.ts'

const peers: RTCPeerConnection[] = []
afterEach(() => { for (const pc of peers.splice(0)) try { pc.close() } catch { /* already closed */ } })

describe('WebRTC W1 carrier', () => {
  it('user round-trips short, UTF-8 and oversized messages through ordered fragments', () => {
    // Given representative W1 texts at short, multibyte and above-SCTP-cap sizes
    // When the sender splits them and the receiver consumes each ordered binary frame
    // Then the complete UTF-8 message is restored without loss
    for (const text of ['W1.small.1.x', 'W1.中文.1.' + '汉字'.repeat(25_000), 'W1.large.1.' + 'a'.repeat(180_123)]) {
      const frames = encodeWebRtcFrames(text)
      expect(frames.length).toBeGreaterThan(0)
      const receiver = new WebRtcFrames()
      let result: string | undefined
      for (const frame of frames) result = receiver.accept(frame) ?? result
      expect(result).toBe(text)
    }
  })

  it('user rejects malformed headers and bounds unfinished reassembly', () => {
    // Given a fresh assembler and a frame with a non-0/1 boundary header
    // When malformed input arrives, then a valid unfragmented frame follows after reset
    // Then the lane is marked broken until reset and the reassembled size stays bounded
    const receiver = new WebRtcFrames()
    expect(receiver.accept(Buffer.from([2, 65]))).toBeUndefined()
    expect(receiver.accept(Buffer.from([1, 65]))).toBeUndefined()
    expect(receiver.accept(Buffer.from([0, 66]))).toBeUndefined()
    expect(receiver.broken).toBe(true)
    receiver.reset()
    expect(receiver.accept(Buffer.from([0, 66]))).toBe('B')
    const oversized = Buffer.concat([Buffer.from([1]), Buffer.alloc(60_000, 65)])
    for (let i = 0; i < 180; i += 1) receiver.accept(oversized)
    expect(receiver.accept(Buffer.from([0, 67]))).toBeUndefined()
  })

  it('user parses only SDP offers with bounded identifiers', () => {
    // Given an application SDP offer with a 22-character URL-safe identifier
    // When short identifiers, answer operations and over-limit SDP are offered
    // Then only the valid paired SDP offer is accepted
    expect(isWebRtcOffer({ op: 'offer', id: 'a'.repeat(22), sdp: 'v=0\r\nfoo\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n' })).toBe(true)
    expect(isWebRtcOffer({ op: 'offer', id: 'short', sdp: 'v=0\r\nm=application 9 x' })).toBe(false)
    expect(isWebRtcOffer({ op: 'answer', id: 'a'.repeat(22), sdp: 'v=0\r\nm=application 9 x' })).toBe(false)
    expect(isWebRtcOffer({ op: 'offer', id: 'a'.repeat(22), sdp: 'x'.repeat(129 * 1024) })).toBe(false)
  })

  it('operator keeps ICE configuration explicit and rejects malformed WebRTC options', () => {
    // Given the built-in public STUN pool and an explicit empty override
    // When WebRTC is disabled, misspelled, given malformed JSON or an incomplete TURN entry
    // Then defaults stay bounded and invalid operator input disables the extension
    expect(webRtcOptions(undefined, undefined)?.iceServers).toHaveLength(12)
    expect(webRtcOptions(undefined, undefined)?.iceServers).toContainEqual({ urls: 'stun:stun.nextcloud.com:443' })
    expect(webRtcOptions('off')).toBeUndefined()
    expect(webRtcOptions('maybe')).toBeUndefined()
    expect(webRtcOptions('on', 'not-json')).toBeUndefined()
    expect(webRtcOptions('on', '[]')?.iceServers).toEqual([])
    expect(webRtcOptions('on', JSON.stringify([{ urls: 'turn:example.test:3478' }]))).toBeUndefined()
    expect(DEFAULT_PUBLIC_STUN).toHaveLength(12)
    expect(new Set(DEFAULT_PUBLIC_STUN.map(server => server.host + ':' + server.port)).size).toBe(12)
    expect(preferredSTUNMapping([
      { ip: '203.0.113.1', port: 5000 }, { ip: '203.0.113.2', port: 6000 }, { ip: '203.0.113.1', port: 5000 },
    ])).toEqual({ ip: '203.0.113.1', port: 5000 })
    expect(preferredSTUNMapping([{ ip: '203.0.113.1', port: 5000 }, { ip: '203.0.113.2', port: 6000 }]))
      .toEqual({ ip: '203.0.113.1', port: 5000 })
  })

  it('user receives the gathered SDP before the deadline when a STUN server does not answer', async () => {
    // Given a host configured with an unreachable STUN endpoint and a 200 ms gathering budget
    const host = new WebRtcHost({ iceServers: [{ urls: 'stun:192.0.2.1:3478' }], gatherTimeoutMs: 200 }, {
      up: () => {}, down: () => {}, receive: () => {},
    })
    const phone = new RTCPeerConnection({ iceServers: [], iceUseDefaultStunServer: false, maxMessageSize: 60_001 })
    peers.push(phone)
    try {
      phone.createDataChannel(WEBRTC_LABEL, { ordered: true })
      await phone.setLocalDescription(await phone.createOffer())
      await vi.waitFor(() => { expect(phone.iceGatheringState).toBe('complete') })
      // When the phone offer is exchanged despite the unresponsive STUN server
      const started = Date.now()
      const answer = await host.exchange({ op: 'offer', id: 'deadline-test-offer-001', sdp: phone.localDescription?.sdp })
      // Then an SDP answer is returned within the bounded deadline
      expect(typeof answer.sdp).toBe('string')
      expect(Date.now() - started).toBeLessThan(2_000)
    } finally { host.stop(); phone.close() }
  }, 10_000)

  it('user registers an authenticated lane only after the data channel opens and carries a large frame', async () => {
    // Given a host adapter and a phone PeerConnection with one ordered data channel
    const up: Lane[] = [], received: string[] = []
    const hooks: Hooks = {
      up: lane => up.push(lane), down: lane => { const i = up.indexOf(lane); if (i >= 0) up.splice(i, 1) },
      receive: (_lane, packet) => received.push(packet),
    }
    const host = new WebRtcHost({ iceServers: [], gatherTimeoutMs: 5_000 }, hooks)
    const phone = new RTCPeerConnection({ iceServers: [], iceUseDefaultStunServer: false, maxMessageSize: 60_001 })
    peers.push(phone)
    try {
      const channel: RTCDataChannel = phone.createDataChannel(WEBRTC_LABEL, { ordered: true })
      const phoneMessages: Buffer[] = [], opened = (): boolean => channel.readyState === 'open'
      channel.onMessage.subscribe(message => { if (Buffer.isBuffer(message)) phoneMessages.push(message) })
      await phone.setLocalDescription(await phone.createOffer())
      await vi.waitFor(() => { expect(phone.iceGatheringState).toBe('complete') })
      // When the offer is exchanged and the channel has not opened yet
      expect(opened()).toBe(false)
      const offer = phone.localDescription?.sdp
      expect(typeof offer).toBe('string')
      const answer = await host.exchange({ op: 'offer', id: 'local-test-offer-000001', sdp: offer as string })
      expect(typeof answer.sdp).toBe('string')
      await phone.setRemoteDescription({ type: 'answer', sdp: answer.sdp as string })
      // Then the lane is registered only after the ordered channel opens
      await vi.waitFor(() => {
        expect(channel.readyState).toBe('open')
        expect(up).toHaveLength(1)
      }, { timeout: 10_000 })
      expect(up[0]?.kind).toBe('webrtc')
      const large = 'W1.lane-test.' + 'x'.repeat(130_000)
      for (const frame of encodeWebRtcFrames(large)) channel.send(frame)
      await vi.waitFor(() => { expect(received).toContain(large) }, { timeout: 10_000 })
      const reply = 'W1.reply.' + 'y'.repeat(90_000)
      expect(up[0]?.send(reply)).toBe(true)
      await vi.waitFor(() => {
        expect(phoneMessages.reduce((n, f) => n + f.length, 0)).toBeGreaterThan(reply.length)
      }, { timeout: 10_000 })
      const replyFrames = new WebRtcFrames()
      let got: string | undefined
      for (const frame of phoneMessages) got = replyFrames.accept(frame) ?? got
      expect(got).toBe(reply)
    } finally { host.stop(); phone.close() }
  }, 20_000)
})
