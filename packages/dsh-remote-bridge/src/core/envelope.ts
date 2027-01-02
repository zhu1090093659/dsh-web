
import { deflateRawSync } from 'node:zlib'
import {
  AEAD_NONCE_BYTES,
  AeadReceiver,
  AeadSender,
  aeadRoutingId,
  base64UrlDecode,
  base64UrlEncode,
  constantTimeBytesEqual,
  deriveAeadKeys,
  generateP256KeyPair,
  isP256UncompressedPoint,
  randomNonce,
  type AeadKeyMaterial,
  type P256EcdhKeyPair,
} from './crypto.ts'

export const MAX_FRAME_BYTES = 10 * 1024 * 1024

export const FRAME_DEFLATE_MIN_BYTES = 1024

export const UNIDENTIFIED_FRAME_ID = 0

export interface ReqFrame {
  readonly t: 'req'
  readonly id: number
  readonly m: string
  readonly p: Readonly<Record<string, unknown>>
}

export interface PingFrame {
  readonly t: 'ping'
  readonly ts: number
}

export interface PongFrame {
  readonly t: 'pong'
  readonly ts: number
}

export type ClientFrame = ReqFrame | PingFrame | PongFrame

export interface ResFrame {
  readonly t: 'res'
  readonly id: number
  readonly ok: boolean
  readonly r?: unknown
  readonly e?: { readonly code: string; readonly msg: string }
}

export interface EvFrame {
  readonly t: 'ev'
  readonly seq: number
  readonly m: string
  readonly p: unknown
}

export type ServerFrame = ResFrame | EvFrame | PingFrame | PongFrame

export interface FrameFailure {
  readonly ok: false
  readonly id: number
  readonly code: string
  readonly msg: string
}

export type DecodeOutcome = { readonly ok: true; readonly frame: ClientFrame } | FrameFailure

export const FRAME_TOO_LARGE = 'frame-too-large'
export const MALFORMED_FRAME = 'malformed'
export const DIRECTION_VIOLATION = 'direction-violation'

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isFrameId(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

export function decodeClientFrame(text: string): DecodeOutcome {
  if (Buffer.byteLength(text, 'utf8') > MAX_FRAME_BYTES) {
    return { ok: false, id: UNIDENTIFIED_FRAME_ID, code: FRAME_TOO_LARGE, msg: `frame exceeds ${MAX_FRAME_BYTES} bytes` }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return { ok: false, id: UNIDENTIFIED_FRAME_ID, code: MALFORMED_FRAME, msg: 'frame is not JSON' }
  }
  if (!isRecord(parsed)) {
    return { ok: false, id: UNIDENTIFIED_FRAME_ID, code: MALFORMED_FRAME, msg: 'frame is not a JSON object' }
  }
  const kind = parsed.t
  if (kind === 'ping' || kind === 'pong') {
    if (typeof parsed.ts !== 'number' || !Number.isFinite(parsed.ts)) {
      return { ok: false, id: UNIDENTIFIED_FRAME_ID, code: MALFORMED_FRAME, msg: `${kind} requires a numeric ts` }
    }
    return { ok: true, frame: { t: kind, ts: parsed.ts } }
  }
  if (kind === 'res' || kind === 'ev') {
    return {
      ok: false,
      id: isFrameId(parsed.id) ? parsed.id : UNIDENTIFIED_FRAME_ID,
      code: DIRECTION_VIOLATION,
      msg: `a client must not send a ${kind} frame`,
    }
  }
  if (kind !== 'req') {
    return { ok: false, id: UNIDENTIFIED_FRAME_ID, code: MALFORMED_FRAME, msg: 'frame has no known t discriminator' }
  }
  if (!isFrameId(parsed.id)) {
    return { ok: false, id: UNIDENTIFIED_FRAME_ID, code: MALFORMED_FRAME, msg: 'req requires a non-negative integer id' }
  }
  if (typeof parsed.m !== 'string' || parsed.m === '') {
    return { ok: false, id: parsed.id, code: MALFORMED_FRAME, msg: 'req requires a method name' }
  }
  if (parsed.p !== undefined && !isRecord(parsed.p)) {
    return { ok: false, id: parsed.id, code: MALFORMED_FRAME, msg: 'req payload must be a JSON object' }
  }
  return { ok: true, frame: { t: 'req', id: parsed.id, m: parsed.m, p: parsed.p ?? {} } }
}


export function encodeFrame(frame: ServerFrame): string {
  return JSON.stringify(frame)
}





export type OutboundPayload =
  | { readonly binary: false; readonly text: string }
  | { readonly binary: true; readonly deflated: Buffer }


















export function outboundPayloadOf(
  text: string,
  compress: boolean,
  deflate: (source: Buffer) => Buffer = deflateRawSync,
): OutboundPayload {
  if (!compress) return { binary: false, text }
  const source = Buffer.from(text, 'utf8')
  if (source.length < FRAME_DEFLATE_MIN_BYTES) return { binary: false, text }
  const deflated = deflate(source)
  if (deflated.length >= source.length) return { binary: false, text }
  return { binary: true, deflated }
}


export function responseFrame(id: number, result: unknown): ResFrame {
  return { t: 'res', id, ok: true, r: result }
}


export function errorFrame(id: number, code: string, msg: string): ResFrame {
  return { t: 'res', id, ok: false, e: { code, msg } }
}






export class EventSequence {
  #next = 1


  take(): number {
    const value = this.#next
    this.#next += 1
    return value
  }


  peek(): number {
    return this.#next
  }
}

export const AEAD_HI_TYPE = 'aead.hi'
export const AEAD_ACCEPT_TYPE = 'aead.accept'
export const AEAD_CONFIRM_TYPE = 'aead.confirm'
export const AEAD_FRAME_TYPE = 'aead'
export const AEAD_REFUSED_TYPE = 'aead.refused'

export const CLOSE_AEAD_POLICY = 1008
export const CLOSE_AEAD_OUTBOX_FULL = 1009
export const AEAD_OUTBOX_LIMIT = 64
export const AEAD_OUTBOX_MAX_BYTES = 4 * 1024 * 1024
export const AEAD_CODE_HANDSHAKE_FAILED = 'handshake-failed'
export const AEAD_CODE_REQUIRED = 'aead-required'

export type AeadEnvelopeDecoded =
  | { readonly kind: 'hi'; readonly rid: string; readonly epk: Buffer; readonly nonce: Buffer }
  | { readonly kind: 'accept'; readonly epk: Buffer; readonly nonce: Buffer; readonly cr: Buffer }
  | { readonly kind: 'confirm'; readonly ci: Buffer }
  | { readonly kind: 'sealed'; readonly bytes: Buffer }
  | { readonly kind: 'refused'; readonly code: string }
  | { readonly kind: 'plain' }
  | { readonly kind: 'invalid' }

function nonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value !== ''
}

export function encodeAeadEnvelope(sealed: Uint8Array): string {
  return JSON.stringify({ t: AEAD_FRAME_TYPE, d: base64UrlEncode(sealed) })
}

export function decodeAeadEnvelopeText(text: string): AeadEnvelopeDecoded {
  if (Buffer.byteLength(text, 'utf8') > MAX_FRAME_BYTES) return { kind: 'invalid' }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return { kind: 'invalid' }
  }
  if (!isRecord(parsed)) return { kind: 'invalid' }
  const t = parsed.t
  if (typeof t !== 'string') return { kind: 'invalid' }
  if (t === AEAD_HI_TYPE) {
    const epk = typeof parsed.epk === 'string' ? base64UrlDecode(parsed.epk) : undefined
    const nonce = typeof parsed.n === 'string' ? base64UrlDecode(parsed.n) : undefined
    if (parsed.v !== 1 || !nonEmptyString(parsed.rid) || epk === undefined || !isP256UncompressedPoint(epk)
      || nonce === undefined || nonce.length !== AEAD_NONCE_BYTES) {
      return { kind: 'invalid' }
    }
    return { kind: 'hi', rid: parsed.rid, epk, nonce }
  }
  if (t === AEAD_ACCEPT_TYPE) {
    const epk = typeof parsed.epk === 'string' ? base64UrlDecode(parsed.epk) : undefined
    const nonce = typeof parsed.n === 'string' ? base64UrlDecode(parsed.n) : undefined
    const cr = typeof parsed.cr === 'string' ? base64UrlDecode(parsed.cr) : undefined
    if (parsed.v !== 1 || epk === undefined || !isP256UncompressedPoint(epk)
      || nonce === undefined || nonce.length !== AEAD_NONCE_BYTES || cr === undefined || cr.length !== 32) {
      return { kind: 'invalid' }
    }
    return { kind: 'accept', epk, nonce, cr }
  }
  if (t === AEAD_CONFIRM_TYPE) {
    const ci = typeof parsed.ci === 'string' ? base64UrlDecode(parsed.ci) : undefined
    if (ci === undefined || ci.length !== 32) return { kind: 'invalid' }
    return { kind: 'confirm', ci }
  }
  if (t === AEAD_FRAME_TYPE) {
    const bytes = typeof parsed.d === 'string' ? base64UrlDecode(parsed.d) : undefined
    return bytes === undefined ? { kind: 'invalid' } : { kind: 'sealed', bytes }
  }
  if (t === AEAD_REFUSED_TYPE) {
    return { kind: 'refused', code: typeof parsed.code === 'string' ? parsed.code : '' }
  }
  if (t.startsWith('aead')) return { kind: 'invalid' }
  return { kind: 'plain' }
}

export type AeadRole = 'initiator' | 'responder'
type AeadSessionMode = 'undecided' | 'plaintext' | 'aead'
type AeadHandshakeState = 'init' | 'await-accept' | 'await-confirm' | 'ready' | 'failed'

export interface AeadSessionOptions {
  readonly role: AeadRole
  readonly secret?: string
  readonly resolveSecret?: (rid: string) => string | undefined
  readonly requireAead?: boolean
  readonly sendText: (text: string) => void
  readonly sendPlaintext?: (text: string) => void
  readonly onPlaintext: (text: string) => void
  readonly onClose: (code: number, reason: string) => void
  readonly onReady?: () => void
}

export class AeadSession {
  readonly #options: AeadSessionOptions
  readonly #myEph: P256EcdhKeyPair | undefined
  readonly #myNonce: Buffer | undefined
  #mode: AeadSessionMode
  #state: AeadHandshakeState = 'init'
  #keys: AeadKeyMaterial | undefined
  #sender: AeadSender | undefined
  #receiver: AeadReceiver | undefined
  #outbox: string[] = []
  #outboxBytes = 0
  #rejectedFrames = 0

  constructor(options: AeadSessionOptions) {
    this.#options = options
    if (options.role === 'initiator') {
      if (options.secret === undefined || options.secret === '') throw new Error('AEAD initiator requires a pairing secret')
      this.#myEph = generateP256KeyPair()
      this.#myNonce = randomNonce()
      this.#mode = 'aead'
    } else {
      if (options.resolveSecret === undefined) throw new Error('AEAD responder requires a secret resolver')
      this.#mode = 'undecided'
    }
  }

  get ready(): boolean {
    return this.#state === 'ready'
  }

  get failed(): boolean {
    return this.#state === 'failed'
  }

  get rejectedFrames(): number {
    return this.#rejectedFrames
  }

  start(): void {
    if (this.#options.role !== 'initiator' || this.#state !== 'init' || this.#myEph === undefined || this.#myNonce === undefined) return
    this.#state = 'await-accept'
    this.#options.sendText(JSON.stringify({
      t: AEAD_HI_TYPE,
      v: 1,
      rid: aeadRoutingId(this.#options.secret as string),
      epk: base64UrlEncode(this.#myEph.publicKey),
      n: base64UrlEncode(this.#myNonce),
    }))
  }

  send(text: string): void {
    if (this.#state === 'failed') return
    if (this.#mode === 'plaintext') {
      this.#emitPlaintext(text)
      return
    }
    if (this.#state === 'ready') {
      this.#sealAndSend(text)
      return
    }
    if (this.#outbox.length >= AEAD_OUTBOX_LIMIT || this.#outboxBytes + Buffer.byteLength(text, 'utf8') > AEAD_OUTBOX_MAX_BYTES) {
      this.#fail(CLOSE_AEAD_OUTBOX_FULL, 'AEAD handshake queue overflowed')
      return
    }
    this.#outbox.push(text)
    this.#outboxBytes += Buffer.byteLength(text, 'utf8')
  }

  handleText(text: string): void {
    if (this.#state === 'failed') return
    let decoded: AeadEnvelopeDecoded
    try {
      decoded = decodeAeadEnvelopeText(text)
    } catch {
      this.#fail(CLOSE_AEAD_POLICY, 'malformed AEAD control frame')
      return
    }
    if (decoded.kind === 'plain') {
      if (this.#mode === 'plaintext') {
        this.#options.onPlaintext(text)
        return
      }
      if (this.#state === 'ready') {
        this.#fail(CLOSE_AEAD_POLICY, 'plaintext frame on an established AEAD session')
        return
      }
      if (this.#options.requireAead === true) {
        this.#refuseAndFail(AEAD_CODE_REQUIRED)
        return
      }
      this.#mode = 'plaintext'
      this.#flushPlaintext()
      this.#options.onPlaintext(text)
      return
    }
    if (decoded.kind === 'hi') {
      this.#onInitiatorHello(decoded)
      return
    }
    if (decoded.kind === 'accept') {
      this.#onResponderAccept(decoded)
      return
    }
    if (decoded.kind === 'confirm') {
      this.#onInitiatorConfirm(decoded)
      return
    }
    if (decoded.kind === 'sealed') {
      this.#onSealed(decoded.bytes)
      return
    }
    if (decoded.kind === 'refused') {
      this.#fail(CLOSE_AEAD_POLICY, 'peer refused AEAD handshake')
      return
    }
    this.#fail(CLOSE_AEAD_POLICY, 'malformed AEAD control frame')
  }

  #onInitiatorHello(message: Extract<AeadEnvelopeDecoded, { readonly kind: 'hi' }>): void {
    if (this.#options.role !== 'responder' || this.#state !== 'init' || this.#mode !== 'undecided') {
      this.#fail(CLOSE_AEAD_POLICY, 'unexpected aead.hi on this connection')
      return
    }
    this.#mode = 'aead'
    const secret = this.#options.resolveSecret?.(message.rid)
    if (secret === undefined) {
      this.#refuseAndFail(AEAD_CODE_HANDSHAKE_FAILED)
      return
    }
    const eph = generateP256KeyPair()
    const nonce = randomNonce()
    const shared = eph.sharedSecret(message.epk)
    if (shared === undefined) {
      this.#refuseAndFail(AEAD_CODE_HANDSHAKE_FAILED)
      return
    }
    const keys = deriveAeadKeys({
      sharedSecret: shared,
      saltSecret: secret,
      initiatorPub: message.epk,
      responderPub: eph.publicKey,
      initiatorNonce: message.nonce,
      responderNonce: nonce,
    })
    this.#keys = keys
    this.#state = 'await-confirm'
    this.#options.sendText(JSON.stringify({
      t: AEAD_ACCEPT_TYPE,
      v: 1,
      epk: base64UrlEncode(eph.publicKey),
      n: base64UrlEncode(nonce),
      cr: base64UrlEncode(keys.confirmResponder),
    }))
  }

  #onResponderAccept(message: Extract<AeadEnvelopeDecoded, { readonly kind: 'accept' }>): void {
    if (this.#options.role !== 'initiator' || this.#state !== 'await-accept'
      || this.#myEph === undefined || this.#myNonce === undefined) {
      this.#fail(CLOSE_AEAD_POLICY, 'unexpected aead.accept on this connection')
      return
    }
    const shared = this.#myEph.sharedSecret(message.epk)
    if (shared === undefined) {
      this.#fail(CLOSE_AEAD_POLICY, AEAD_CODE_HANDSHAKE_FAILED)
      return
    }
    const keys = deriveAeadKeys({
      sharedSecret: shared,
      saltSecret: this.#options.secret as string,
      initiatorPub: this.#myEph.publicKey,
      responderPub: message.epk,
      initiatorNonce: this.#myNonce,
      responderNonce: message.nonce,
    })
    if (!constantTimeBytesEqual(message.cr, keys.confirmResponder)) {
      this.#refuseAndFail(AEAD_CODE_HANDSHAKE_FAILED)
      return
    }
    this.#keys = keys
    this.#options.sendText(JSON.stringify({ t: AEAD_CONFIRM_TYPE, ci: base64UrlEncode(keys.confirmInitiator) }))
    this.#enterReady(keys, 'c2s', 's2c')
  }

  #onInitiatorConfirm(message: Extract<AeadEnvelopeDecoded, { readonly kind: 'confirm' }>): void {
    if (this.#options.role !== 'responder' || this.#state !== 'await-confirm' || this.#keys === undefined) {
      this.#fail(CLOSE_AEAD_POLICY, 'unexpected aead.confirm on this connection')
      return
    }
    if (!constantTimeBytesEqual(message.ci, this.#keys.confirmInitiator)) {
      this.#refuseAndFail(AEAD_CODE_HANDSHAKE_FAILED)
      return
    }
    this.#enterReady(this.#keys, 's2c', 'c2s')
  }

  #enterReady(keys: AeadKeyMaterial, sendDirection: 'c2s' | 's2c', recvDirection: 'c2s' | 's2c'): void {
    this.#sender = new AeadSender(sendDirection === 'c2s' ? keys.c2s : keys.s2c, sendDirection, keys.transcript)
    this.#receiver = new AeadReceiver(recvDirection === 'c2s' ? keys.c2s : keys.s2c, recvDirection, keys.transcript)
    this.#state = 'ready'
    this.#options.onReady?.()
    const queued = this.#outbox.splice(0)
    this.#outboxBytes = 0
    for (const text of queued) this.#sealAndSend(text)
  }

  #onSealed(bytes: Buffer): void {
    if (this.#state !== 'ready' || this.#receiver === undefined) {
      this.#fail(CLOSE_AEAD_POLICY, 'sealed frame outside an established AEAD session')
      return
    }
    const opened = this.#receiver.open(bytes)
    if (opened.ok) {
      this.#options.onPlaintext(opened.plaintext.toString('utf8'))
      return
    }
    if (opened.reason === 'replay' || opened.reason === 'stale') {
      this.#rejectedFrames += 1
      return
    }
    this.#fail(CLOSE_AEAD_POLICY, 'AEAD frame integrity check failed')
  }

  #sealAndSend(text: string): void {
    if (this.#sender === undefined || this.#state !== 'ready') return
    const sealed = this.#sender.seal(Buffer.from(text, 'utf8'))
    this.#options.sendText(encodeAeadEnvelope(sealed))
  }

  #emitPlaintext(text: string): void {
    if (this.#options.sendPlaintext !== undefined) this.#options.sendPlaintext(text)
    else this.#options.sendText(text)
  }

  #flushPlaintext(): void {
    const queued = this.#outbox.splice(0)
    this.#outboxBytes = 0
    for (const text of queued) this.#emitPlaintext(text)
  }

  #refuseAndFail(code: string): void {
    this.#options.sendText(JSON.stringify({ t: AEAD_REFUSED_TYPE, code }))
    this.#fail(CLOSE_AEAD_POLICY, code)
  }

  #fail(code: number, reason: string): void {
    if (this.#state === 'failed') return
    this.#state = 'failed'
    this.#outbox = []
    this.#outboxBytes = 0
    this.#options.onClose(code, reason)
  }
}
