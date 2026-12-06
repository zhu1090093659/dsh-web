
import { createHash, createPublicKey, randomBytes, timingSafeEqual, verify as cryptoVerify } from 'node:crypto'

export const ES256_SIGNATURE_BYTES = 64

const BASE64URL_RE = /^[A-Za-z0-9_-]+$/

export function base64UrlEncode(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('base64url')
}

export function base64UrlDecode(text: string): Buffer | undefined {
  if (text === '' || !BASE64URL_RE.test(text)) return undefined
  const bytes = Buffer.from(text, 'base64url')
  // Buffer.from is lenient, so re-encoding is the canonical-form check.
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
