
import {
  createCipheriv,
  createDecipheriv,
  createECDH,
  createHash,
  createPublicKey,
  hkdfSync,
  randomBytes,
  timingSafeEqual,
  verify as cryptoVerify,
} from 'node:crypto'

export const ES256_SIGNATURE_BYTES = 64

export function base64UrlEncode(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('base64url')
}

export function base64UrlDecode(text: string): Buffer | undefined {
  // A multi-MiB image envelope can exhaust the regexp stack. The exact round trip
  // already rejects all non-URL characters, padding and non-canonical trailing bits.
  if (text === '' || text.length % 4 === 1) return undefined
  const bytes = Buffer.from(text, 'base64url')
  return bytes.toString('base64url') === text ? bytes : undefined
}

export function sha256Hex(input: Uint8Array | string): string {
  return createHash('sha256').update(input).digest('hex')
}

export function randomBase64Url(byteLength: number): string {
  return base64UrlEncode(randomBytes(byteLength))
}

// Hash both sides before timingSafeEqual so unequal input lengths cannot leak through an early exit.
export function constantTimeEqualText(left: string, right: string): boolean {
  const a = createHash('sha256').update(left).digest()
  const b = createHash('sha256').update(right).digest()
  return timingSafeEqual(a, b)
}

export function tokenHash(token: string): string {
  return sha256Hex(token)
}

export function fingerprintOfSpki(spkiBase64Url: string): string | undefined {
  const der = base64UrlDecode(spkiBase64Url)
  if (der === undefined) return undefined
  return sha256Hex(der)
}

export function isP256Spki(spkiBase64Url: string): boolean {
  return importP256Spki(spkiBase64Url) !== undefined
}

// Refuse non-P-256 keys so verification cannot admit a device the protocol cannot interoperate with.
function importP256Spki(spkiBase64Url: string): ReturnType<typeof createPublicKey> | undefined {
  const der = base64UrlDecode(spkiBase64Url)
  if (der === undefined) return undefined
  let key: ReturnType<typeof createPublicKey>
  try {
    key = createPublicKey({ key: der, format: 'der', type: 'spki' })
  } catch {
    return undefined
  }
  if (key.asymmetricKeyType !== 'ec') return undefined
  return key.asymmetricKeyDetails?.namedCurve === 'prime256v1' ? key : undefined
}

export function verifyEs256(spkiBase64Url: string, signatureBase64Url: string, message: Uint8Array): boolean {
  const key = importP256Spki(spkiBase64Url)
  if (key === undefined) return false
  const signature = base64UrlDecode(signatureBase64Url)
  // ES256 producers emit raw r||s; reject DER by length instead of relying on node's default encoding.
  if (signature === undefined || signature.length !== ES256_SIGNATURE_BYTES) return false
  return cryptoVerify('sha256', message, { key, dsaEncoding: 'ieee-p1363' }, signature)
}

export const P256_UNCOMPRESSED_BYTES = 65
export const AEAD_NONCE_BYTES = 16
export const AEAD_KEY_BYTES = 32
export const AEAD_TAG_BYTES = 16
export const AEAD_VERSION = 1
export const AEAD_HEADER_BYTES = 9
export const AEAD_FRAME_OVERHEAD = AEAD_HEADER_BYTES + AEAD_TAG_BYTES
export const REPLAY_WINDOW = 1024
export const AEAD_PROTOCOL_LABEL = 'dsh-remote-bridge/aead/v1'

export type AeadDirection = 'c2s' | 's2c'

export interface P256EcdhKeyPair {
  readonly publicKey: Buffer
  readonly sharedSecret: (peerPublicKey: Uint8Array) => Buffer | undefined
}

export function isP256UncompressedPoint(value: Uint8Array): boolean {
  return value.length === P256_UNCOMPRESSED_BYTES && value[0] === 4
}

export function generateP256KeyPair(): P256EcdhKeyPair {
  const ecdh = createECDH('prime256v1')
  ecdh.generateKeys()
  const publicKey = ecdh.getPublicKey()
  return {
    publicKey,
    sharedSecret: (peerPublicKey: Uint8Array): Buffer | undefined => {
      if (!isP256UncompressedPoint(peerPublicKey)) return undefined
      try {
        return Buffer.from(ecdh.computeSecret(Buffer.from(peerPublicKey)))
      } catch {
        return undefined
      }
    },
  }
}

export function randomNonce(bytes: number = AEAD_NONCE_BYTES): Buffer {
  return randomBytes(bytes)
}

export function constantTimeBytesEqual(left: Uint8Array, right: Uint8Array): boolean {
  if (left.length !== right.length) return false
  return timingSafeEqual(Buffer.from(left), Buffer.from(right))
}

function hkdf32(ikm: Uint8Array, salt: Uint8Array, info: Uint8Array): Buffer {
  return Buffer.from(hkdfSync('sha256', ikm, salt, info, AEAD_KEY_BYTES))
}

function transcriptHashOf(parts: {
  readonly initiatorPub: Uint8Array
  readonly responderPub: Uint8Array
  readonly initiatorNonce: Uint8Array
  readonly responderNonce: Uint8Array
  readonly identity?: string
}): Buffer {
  const identity = Buffer.from(parts.identity ?? '', 'utf8')
  const length = Buffer.alloc(4)
  length.writeUInt32BE(identity.length, 0)
  return createHash('sha256').update(Buffer.concat([
    Buffer.from(AEAD_PROTOCOL_LABEL, 'utf8'),
    Buffer.from(parts.initiatorPub),
    Buffer.from(parts.responderPub),
    Buffer.from(parts.initiatorNonce),
    Buffer.from(parts.responderNonce),
    length,
    identity,
  ])).digest()
}

export interface AeadKeyMaterial {
  readonly c2s: Buffer
  readonly s2c: Buffer
  readonly confirmInitiator: Buffer
  readonly confirmResponder: Buffer
  readonly transcript: Buffer
}

export function deriveAeadKeys(input: {
  readonly sharedSecret: Uint8Array
  readonly saltSecret: string | Uint8Array
  readonly initiatorPub: Uint8Array
  readonly responderPub: Uint8Array
  readonly initiatorNonce: Uint8Array
  readonly responderNonce: Uint8Array
  readonly identity?: string
}): AeadKeyMaterial {
  const transcript = transcriptHashOf(input)
  const salt = createHash('sha256').update(input.saltSecret).digest()
  const ikm = Buffer.from(input.sharedSecret)
  const label = Buffer.from(AEAD_PROTOCOL_LABEL, 'utf8')
  return {
    c2s: hkdf32(ikm, salt, Buffer.concat([label, Buffer.from('c2s'), transcript])),
    s2c: hkdf32(ikm, salt, Buffer.concat([label, Buffer.from('s2c'), transcript])),
    confirmInitiator: hkdf32(ikm, salt, Buffer.concat([label, Buffer.from('confirm-i'), transcript])),
    confirmResponder: hkdf32(ikm, salt, Buffer.concat([label, Buffer.from('confirm-r'), transcript])),
    transcript,
  }
}

export function aeadRoutingId(secret: string | Uint8Array): string {
  const ikm = createHash('sha256').update(secret).digest()
  const salt = Buffer.from(AEAD_PROTOCOL_LABEL + '/routing', 'utf8')
  const bytes = hkdfSync('sha256', ikm, salt, Buffer.from('routing-id', 'utf8'), 16)
  return base64UrlEncode(Buffer.from(bytes))
}

function counterBytes(counter: bigint): Buffer {
  const bytes = Buffer.alloc(8)
  bytes.writeBigUInt64BE(counter, 0)
  return bytes
}

function nonceForCounter(counter: bigint): Buffer {
  const nonce = Buffer.alloc(12)
  counterBytes(counter).copy(nonce, 4)
  return nonce
}

function aadFor(direction: AeadDirection, transcript: Uint8Array, counter: bigint): Buffer {
  return Buffer.concat([
    Buffer.from(AEAD_PROTOCOL_LABEL, 'utf8'),
    Buffer.from(transcript),
    Buffer.from([direction === 'c2s' ? 1 : 2]),
    counterBytes(counter),
  ])
}

export class ReplayWindow {
  #next = 0n
  readonly #seen = new Uint32Array(REPLAY_WINDOW >>> 5)

  status(counter: bigint): 'fresh' | 'replay' | 'stale' {
    if (counter < 0n) return 'stale'
    if (counter >= this.#next) return 'fresh'
    if (this.#next - counter > BigInt(REPLAY_WINDOW)) return 'stale'
    const index = Number(counter % BigInt(REPLAY_WINDOW))
    return ((this.#seen[index >>> 5]! >>> (index & 31)) & 1) === 0 ? 'fresh' : 'replay'
  }

  fresh(counter: bigint): boolean {
    return this.status(counter) === 'fresh'
  }

  accept(counter: bigint): void {
    if (counter >= this.#next) {
      const skipped = counter - this.#next
      if (skipped >= BigInt(REPLAY_WINDOW)) {
        this.#seen.fill(0)
      } else {
        let slot = Number(this.#next % BigInt(REPLAY_WINDOW))
        for (let remaining = Number(skipped); remaining > 0; remaining -= 1) {
          this.#seen[slot >>> 5]! &= ~(1 << (slot & 31))
          slot = (slot + 1) % REPLAY_WINDOW
        }
      }
      this.#next = counter + 1n
    }
    const index = Number(counter % BigInt(REPLAY_WINDOW))
    this.#seen[index >>> 5]! |= (1 << (index & 31))
  }
}

export class AeadSender {
  readonly #key: Buffer
  readonly #direction: AeadDirection
  readonly #transcript: Buffer
  #counter = 0n

  constructor(key: Uint8Array, direction: AeadDirection, transcript: Uint8Array) {
    if (key.length !== AEAD_KEY_BYTES) throw new Error('AEAD key must be 32 bytes')
    this.#key = Buffer.from(key)
    this.#direction = direction
    this.#transcript = Buffer.from(transcript)
  }

  seal(plaintext: Uint8Array): Buffer {
    const counter = this.#counter
    const header = Buffer.alloc(AEAD_HEADER_BYTES)
    header[0] = AEAD_VERSION
    header.writeBigUInt64BE(counter, 1)
    const cipher = createCipheriv('aes-256-gcm', this.#key, nonceForCounter(counter))
    cipher.setAAD(aadFor(this.#direction, this.#transcript, counter))
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()])
    this.#counter = counter + 1n
    return Buffer.concat([header, ciphertext, cipher.getAuthTag()])
  }
}

export type AeadRejectReason = 'too-short' | 'version' | 'replay' | 'stale' | 'tampered'

export type AeadOpenResult =
  | { readonly ok: true; readonly plaintext: Buffer }
  | { readonly ok: false; readonly reason: AeadRejectReason }

export class AeadReceiver {
  readonly #key: Buffer
  readonly #direction: AeadDirection
  readonly #transcript: Buffer
  readonly #window = new ReplayWindow()

  constructor(key: Uint8Array, direction: AeadDirection, transcript: Uint8Array) {
    if (key.length !== AEAD_KEY_BYTES) throw new Error('AEAD key must be 32 bytes')
    this.#key = Buffer.from(key)
    this.#direction = direction
    this.#transcript = Buffer.from(transcript)
  }

  open(frame: Uint8Array): AeadOpenResult {
    const bytes = Buffer.from(frame)
    if (bytes.length < AEAD_FRAME_OVERHEAD) return { ok: false, reason: 'too-short' }
    if (bytes[0] !== AEAD_VERSION) return { ok: false, reason: 'version' }
    const counter = bytes.readBigUInt64BE(1)
    const freshness = this.#window.status(counter)
    if (freshness !== 'fresh') return { ok: false, reason: freshness }
    const ciphertext = bytes.subarray(AEAD_HEADER_BYTES, bytes.length - AEAD_TAG_BYTES)
    const tag = bytes.subarray(bytes.length - AEAD_TAG_BYTES)
    let plaintext: Buffer
    try {
      const decipher = createDecipheriv('aes-256-gcm', this.#key, nonceForCounter(counter))
      decipher.setAAD(aadFor(this.#direction, this.#transcript, counter))
      decipher.setAuthTag(tag)
      plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()])
    } catch {
      return { ok: false, reason: 'tampered' }
    }
    this.#window.accept(counter)
    return { ok: true, plaintext }
  }
}
