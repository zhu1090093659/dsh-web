// Keep bootstrap tokens and nonces one-shot, short-lived and in memory so a restart invalidates pending pairing.

import { aeadRoutingId, constantTimeEqualText, randomBase64Url } from './crypto.ts'
import type { DeviceRoster } from './devices.ts'

export const BOOTSTRAP_TOKEN_TTL_MS = 30_000
export const PAIR_NONCE_TTL_MS = 60_000
export const BOOTSTRAP_TOKEN_BYTES = 32
export const PAIR_NONCE_BYTES = 16

export interface PairingTicket {
  readonly value: string
  readonly expiresAt: number
}

export interface PairingServiceOptions {
  readonly now?: () => number
  readonly tokenTtlMs?: number
  readonly nonceTtlMs?: number
  readonly random?: (byteLength: number) => string
}

// Consume the nonce before signature verification so a failed attempt cannot reuse one challenge.
export class PairingService {
  readonly #now: () => number
  readonly #tokenTtlMs: number
  readonly #nonceTtlMs: number
  readonly #random: (byteLength: number) => string
  readonly #tokens = new Map<string, number>()
  readonly #nonces = new Map<string, number>()

  constructor(options: PairingServiceOptions = {}) {
    this.#now = options.now ?? (() => Date.now())
    this.#tokenTtlMs = options.tokenTtlMs ?? BOOTSTRAP_TOKEN_TTL_MS
    this.#nonceTtlMs = options.nonceTtlMs ?? PAIR_NONCE_TTL_MS
    this.#random = options.random ?? randomBase64Url
  }

  issueToken(): PairingTicket {
    this.#prune()
    const value = this.#random(BOOTSTRAP_TOKEN_BYTES)
    const expiresAt = this.#now() + this.#tokenTtlMs
    this.#tokens.set(value, expiresAt)
    return { value, expiresAt }
  }

  consumeToken(token: string): boolean {
    this.#prune()
    const expiresAt = this.#tokens.get(token)
    if (expiresAt === undefined) return false
    this.#tokens.delete(token)
    return true
  }

  issueNonce(): PairingTicket {
    this.#prune()
    const value = this.#random(PAIR_NONCE_BYTES)
    const expiresAt = this.#now() + this.#nonceTtlMs
    this.#nonces.set(value, expiresAt)
    return { value, expiresAt }
  }

  consumeNonce(nonce: string): boolean {
    this.#prune()
    const expiresAt = this.#nonces.get(nonce)
    if (expiresAt === undefined) return false
    this.#nonces.delete(nonce)
    return true
  }

  secretForRoutingId(rid: string): string | undefined {
    this.#prune()
    if (rid === '') return undefined
    let matched: string | undefined
    for (const token of this.#tokens.keys()) {
      if (constantTimeEqualText(aeadRoutingId(token), rid)) matched = token
    }
    return matched
  }

  get pending(): { tokens: number; nonces: number } {
    this.#prune()
    return { tokens: this.#tokens.size, nonces: this.#nonces.size }
  }

  #prune(): void {
    const now = this.#now()
    for (const [value, expiresAt] of this.#tokens) if (expiresAt <= now) this.#tokens.delete(value)
    for (const [value, expiresAt] of this.#nonces) if (expiresAt <= now) this.#nonces.delete(value)
  }
}

export function createAeadSecretResolver(
  pairing: PairingService,
  roster: Pick<DeviceRoster, 'tokenHashes'>,
): (rid: string) => string | undefined {
  return (rid: string): string | undefined => {
    const bootstrap = pairing.secretForRoutingId(rid)
    if (bootstrap !== undefined) return bootstrap
    if (rid === '') return undefined
    let matched: string | undefined
    for (const hash of roster.tokenHashes()) {
      if (constantTimeEqualText(aeadRoutingId(hash), rid)) matched = hash
    }
    return matched
  }
}

export interface AeadSecretMatch {
  readonly secret: string
  readonly deviceId?: string
}

export function createAeadSecretLookup(
  pairing: PairingService,
  roster: Pick<DeviceRoster, 'tokenHashes' | 'deviceForTokenHash'>,
): (rid: string) => AeadSecretMatch | undefined {
  const resolveSecret = createAeadSecretResolver(pairing, roster)
  return (rid: string): AeadSecretMatch | undefined => {
    const secret = resolveSecret(rid)
    if (secret === undefined) return undefined
    const device = roster.deviceForTokenHash(secret)
    return device === undefined ? { secret } : { secret, deviceId: device.deviceId }
  }
}
