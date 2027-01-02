import { createHash, generateKeyPairSync, sign, X509Certificate, type KeyObject } from 'node:crypto'

function lengthBytes(length: number): Buffer {
  if (length < 128) return Buffer.from([length])
  const out: number[] = []
  let rest = length
  while (rest > 0) {
    out.unshift(rest & 0xff)
    rest = Math.floor(rest / 256)
  }
  return Buffer.from([0x80 | out.length, ...out])
}

function tagged(tag: number, content: Buffer): Buffer {
  return Buffer.concat([Buffer.from([tag]), lengthBytes(content.length), content])
}

function sequence(...parts: Buffer[]): Buffer { return tagged(0x30, Buffer.concat(parts)) }
function setOf(...parts: Buffer[]): Buffer { return tagged(0x31, Buffer.concat(parts)) }

function integerValue(value: number): Buffer {
  const bytes: number[] = [value & 0xff]
  let rest = Math.floor(value / 256)
  while (rest > 0) {
    bytes.unshift(rest & 0xff)
    rest = Math.floor(rest / 256)
  }
  if ((bytes[0]! & 0x80) !== 0) bytes.unshift(0)
  return tagged(0x02, Buffer.from(bytes))
}

function oid(dotted: string): Buffer {
  const arcs = dotted.split('.').map(part => Number(part))
  const body: number[] = [40 * arcs[0]! + arcs[1]!]
  for (const arc of arcs.slice(2)) {
    const stack = [arc & 0x7f]
    let rest = Math.floor(arc / 128)
    while (rest > 0) {
      stack.unshift((rest & 0x7f) | 0x80)
      rest = Math.floor(rest / 128)
    }
    body.push(...stack)
  }
  return tagged(0x06, Buffer.from(body))
}

function commonName(name: string): Buffer {
  return sequence(setOf(sequence(oid('2.5.4.3'), tagged(0x0c, Buffer.from(name, 'utf8')))))
}

function utctime(date: Date): Buffer {
  const pad = (n: number): string => String(n).padStart(2, '0')
  const stamp = pad(date.getUTCFullYear() % 100) + pad(date.getUTCMonth() + 1) + pad(date.getUTCDate())
    + pad(date.getUTCHours()) + pad(date.getUTCMinutes()) + pad(date.getUTCSeconds()) + 'Z'
  return tagged(0x17, Buffer.from(stamp, 'ascii'))
}

export function ipSanBytes(ip: string): Buffer {
  if (ip.includes('.')) {
    return Buffer.from(ip.split('.').map(part => Number(part)))
  }
  const lower = ip.toLowerCase()
  const halves = lower.split('::')
  const parseSide = (side: string): number[] => {
    if (side === '') return []
    const tokens = side.split(':')
    const out: number[] = []
    for (let index = 0; index < tokens.length; index += 1) {
      const token = tokens[index]!
      if (token.includes('.')) {
        const v4 = ipSanBytes(token)
        out.push((v4[0]! << 8) | v4[1]!, (v4[2]! << 8) | v4[3]!)
      } else {
        out.push(Number.parseInt(token, 16))
      }
    }
    return out
  }
  const left = parseSide(halves[0] ?? '')
  const right = halves.length > 1 ? parseSide(halves[1] ?? '') : []
  const zeros = Math.max(0, 8 - left.length - right.length)
  const groups = [...left, ...Array.from({ length: zeros }, () => 0), ...right]
  const bytes: number[] = []
  for (const group of groups.slice(0, 8)) bytes.push((group >> 8) & 0xff, group & 0xff)
  return Buffer.from(bytes)
}

export interface TestCertificateOptions {
  readonly commonName?: string
  readonly ipSans?: readonly string[]
  readonly dnsSans?: readonly string[]
  readonly keyPair?: { readonly privateKey: import('node:crypto').KeyObject; readonly publicKey: import('node:crypto').KeyObject }
  readonly curve?: 'prime256v1' | 'secp384r1'
  readonly notBeforeMs?: number
  readonly notAfterMs?: number
  readonly caKey?: KeyObject
  readonly caName?: string
  readonly caCertDer?: Buffer
  readonly serial?: number
}

export interface TestCertificate {
  readonly privateKey: KeyObject
  readonly publicKey: KeyObject
  readonly certDer: Buffer
  readonly certPem: string
  readonly subjectDer: Buffer
  readonly pin: string
}

export function makeTestCertificate(options: TestCertificateOptions = {}): TestCertificate {
  const pair = options.keyPair ?? generateKeyPairSync('ec', { namedCurve: options.curve ?? 'prime256v1' })
  const privateKey = pair.privateKey
  const publicKey = pair.publicKey
  const now = Date.now()
  const notBefore = new Date(options.notBeforeMs ?? now - 60_000)
  const notAfter = new Date(options.notAfterMs ?? now + 86_400_000)
  const cn = options.commonName ?? 'relay.example.test'
  const subjectDer = commonName(cn)
  const issuerDer = options.caName !== undefined ? commonName(options.caName) : subjectDer
  const signingKey = options.caKey ?? privateKey
  const sigAlg = sequence(oid('1.2.840.10045.4.3.2'))
  const spki = publicKey.export({ type: 'spki', format: 'der' })

  const extensions: Buffer[] = [
    sequence(oid('2.5.29.19'), tagged(0x01, Buffer.from([0xff])), tagged(0x04, sequence(tagged(0x01, Buffer.from([0xff]))))),
  ]
  const sans: Buffer[] = []
  for (const ip of options.ipSans ?? []) sans.push(tagged(0x87, ipSanBytes(ip)))
  for (const dns of options.dnsSans ?? []) sans.push(tagged(0x82, Buffer.from(dns, 'ascii')))
  if (sans.length > 0) {
    extensions.push(sequence(oid('2.5.29.17'), tagged(0x04, sequence(...sans))))
  }

  const serial = tagged(0x02, Buffer.from([(options.serial ?? 1) & 0x7f || 1, 2, 3, 4]))
  const tbs = sequence(
    tagged(0xa0, integerValue(2)),
    serial,
    sigAlg,
    issuerDer,
    sequence(utctime(notBefore), utctime(notAfter)),
    subjectDer,
    spki,
    tagged(0xa3, sequence(...extensions)),
  )
  const signature = sign('sha256', tbs, { key: signingKey, dsaEncoding: 'der' })
  const certDer = sequence(tbs, sigAlg, tagged(0x03, Buffer.concat([Buffer.from([0]), signature])))
  const certPem = '-----BEGIN CERTIFICATE-----\n' + certDer.toString('base64').match(/.{1,64}/g)!.join('\n') + '\n-----END CERTIFICATE-----\n'
  const pin = createHash('sha256').update(spki).digest('base64url')
  return { privateKey, publicKey, certDer, certPem, subjectDer, pin }
}

export function parseTestCert(raw: Buffer): X509Certificate {
  return new X509Certificate(raw)
}
