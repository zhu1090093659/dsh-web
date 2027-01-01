import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, sign } from 'node:crypto'
import type { KeyObject } from 'node:crypto'
import { lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { isIP } from 'node:net'
import { dirname } from 'node:path'
import { privateIPv4 } from './lan.ts'
import { CAP_TRANSPORT_P2P, METHOD_TRANSPORT_ROUTES } from '../core/protocol.ts'

type LanEndpoint = { address: string; port: number }

function sha256(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('base64url')
}

function signingKey(file: string): KeyObject {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  const existing = lstatSync(file, { throwIfNoEntry: false })
  if (existing === undefined) {
    const key = generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey
    writeFileSync(file, key.export({ type: 'pkcs8', format: 'der' }), { flag: 'wx', mode: 0o600 })
    return key
  }
  if (!existing.isFile() || existing.size > 4096 || (process.platform !== 'win32' && (existing.mode & 0o077) !== 0)) {
    throw new Error('unsafe transport identity file')
  }
  const key = createPrivateKey({ key: readFileSync(file), format: 'der', type: 'pkcs8' })
  if (key.asymmetricKeyType !== 'ec' || key.asymmetricKeyDetails?.namedCurve !== 'prime256v1') {
    throw new Error('invalid transport identity')
  }
  return key
}

function isPrivateIP(host: string): boolean {
  return privateIPv4(host) || host.startsWith('169.254.')
    || (host.includes(':') && /^(?:f[cd]|fe[89ab])/.test(host))
}

function candidate(raw: string, local: boolean, liveTunnel = false) {
  if (!raw || raw.length > 512 || /[\s@?#\\%]/.test(raw)) return undefined
  let url: URL
  try { url = new URL(raw) } catch { return undefined }
  if (url.pathname !== '/' || url.protocol !== (local ? 'ws:' : 'wss:')) return undefined
  const host = url.hostname.replace(/^\[|\]$/g, '')
  const family = isIP(host)
  if (family === 4 && /^(?:0|127|22[4-9]|2[3-5]\d)\./.test(host)) return undefined
  if (family === 6 && /^(?:::|ff)/.test(host)) return undefined
  if (family === 0 && (!/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]*$/.test(host)
    || /(?:^|\.)(?:local|localhost|dsh-market\.com|relay\.chatwithai\.icu)$/.test(host)
    || (!liveTunnel && /(?:^|\.)trycloudflare\.com$/.test(host)))) return undefined
  if (local !== (family !== 0 && isPrivateIP(host))) return undefined
  const addressFamily = family === 4 ? 'ipv4' : family === 6 ? 'ipv6' : 'any'
  const base = url.protocol + '//' + url.hostname
  const port = Number(url.port || (local ? 80 : 443))
  if (port < 1 || port > 65535) return undefined
  const tier = local ? 0 : 1
  const id = sha256(JSON.stringify(['host', addressFamily, 'tcp', 'websocket', 'passive', base, port, tier])).slice(0, 22)
  return { addressFamily, candidateId: id, candidateType: 'host', carrier: 'websocket', origin: base + ':' + String(port), tier, tcpMode: 'passive', transport: 'tcp' }
}

function liveTunnelCandidate(raw: string | undefined) {
  if (raw === undefined) return undefined
  let url: URL
  try { url = new URL(raw) } catch { return undefined }
  if (url.protocol !== 'https:') return undefined
  // TunnelManager reports its public HTTPS base URL. A direct candidate carries WSS.
  return candidate('wss:' + raw.slice('https:'.length), false, true)
}

export function directCandidates(lan: LanEndpoint | undefined, configured: string, tunnelOrigins: readonly string[] = []) {
  const result = new Map<string, NonNullable<ReturnType<typeof candidate>>>()
  if (lan !== undefined && isIP(lan.address) === 4) {
    const endpoint = candidate('ws://' + lan.address + ':' + String(lan.port), true)
    if (endpoint !== undefined) result.set(endpoint.origin, endpoint)
  }
  for (const raw of configured.split(',', 16)) {
    const endpoint = candidate(raw.trim(), false)
    if (endpoint !== undefined) result.set(endpoint.origin, endpoint)
  }
  for (const raw of tunnelOrigins.slice(0, 3)) {
    const endpoint = liveTunnelCandidate(raw)
    if (endpoint !== undefined) result.set(endpoint.origin, endpoint)
  }
  return [...result.values()]
}

export function createRouteCatalog(options: {
  file: string
  lan: () => LanEndpoint | undefined
  directOrigins: string
  tunnelOrigins?: () => readonly string[]
  log: (message: string) => void
  now?: () => number
}) {
  const bootId = randomBytes(16).toString('base64url')
  let key: KeyObject | undefined
  let generation = 0
  let previous = ''
  let cached: { expiresAt: number; bundle: Record<string, unknown> } | undefined
  let retryAt = 0
  return (): Record<string, unknown> | undefined => {
    const now = options.now?.() ?? Date.now()
    if (now < retryAt) return undefined
    try {
      const candidates = directCandidates(options.lan(), options.directOrigins, options.tunnelOrigins?.())
      const directory = JSON.stringify(candidates)
      if (directory !== previous) {
        previous = directory
        generation++
        cached = undefined
      }
      if (cached !== undefined && cached.expiresAt - now > 60_000) return cached.bundle
      key ??= signingKey(options.file)
      const spki = createPublicKey(key).export({ type: 'spki', format: 'der' })
      const expiresAt = now + 90_000
      const data = {
        bootId, candidates, capabilities: [CAP_TRANSPORT_P2P, METHOD_TRANSPORT_ROUTES], expiresAt, generation,
        hostIdentity: sha256(spki), hostPublicKey: spki.toString('base64url'), issuedAt: now,
        nonce: randomBytes(16).toString('base64url'), version: 1,
      }
      // The envelope and flat candidates contain only ASCII strings and safe integers.
      const keys = [...new Set([...Object.keys(data), ...Object.keys(candidates[0] ?? {})])].sort()
      const input = Buffer.from('WhaleTransportBundleV1\n' + JSON.stringify(data, keys))
      const sig = sign('sha256', input, { key, dsaEncoding: 'ieee-p1363' }).toString('base64url')
      cached = { expiresAt, bundle: { ...data, sig } }
      return cached.bundle
    } catch {
      retryAt = now + 60_000
      options.log('transport identity unavailable; route advertisement is paused')
      return undefined
    }
  }
}
