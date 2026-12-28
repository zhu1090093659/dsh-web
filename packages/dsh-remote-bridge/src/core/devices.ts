// Persist only public keys, fingerprints and token hashes; keep the roster private and quarantine unreadable files instead of silently unpairing devices.

import { randomBytes, timingSafeEqual } from 'node:crypto'
import { chmod, mkdir, open, readFile, rename } from 'node:fs/promises'
import { dirname } from 'node:path'
import { base64UrlEncode, constantTimeEqualText, fingerprintOfSpki, isP256Spki, randomBase64Url, tokenHash } from './crypto.ts'
import { storedPushPreferencesOf, type PushPreferences } from './push-prefs.ts'

export const DEVICE_TOKEN_BYTES = 32
export const DEVICE_ID_BYTES = 12
// Accept any version with a valid row table so a downgrade cannot unpair every device.
export const ROSTER_VERSION = 4

const SHA256_HEX_RE = /^[0-9a-f]{64}$/

export type PushEnvironment = 'sandbox' | 'production'

export interface PushLiveActivityToken {
  readonly activityId: string
  readonly token: string
  // A missing session id means never push this card; guessing would expose one session on another session's lock screen.
  readonly sessionId?: string
}

export interface PushRegistration {
  readonly deviceToken: string
  readonly environment: PushEnvironment
  readonly bundle: string
  readonly locale?: string
  readonly liveActivityTokens?: readonly PushLiveActivityToken[]
  // The relay token authorizes delivery for this device fingerprint when the host has no local APNs key.
  readonly relayToken?: string
  readonly registeredAt: number
  // Absent or "ios" is the legacy APNs registration; "android" carries an opaque FCM token (§40).
  readonly platform?: 'ios' | 'android'
}

// Store the opaque grant with its device row; the bridge forwards it without learning the account identity.
export interface RelayGrant {
  readonly grant: string
  readonly receivedAt: number
}

export interface PushTargetView {
  readonly deviceId: string
  readonly push: PushRegistration
  readonly pushPrefs?: PushPreferences
}

export interface DeviceRecord {
  readonly deviceId: string
  readonly pubKey: string
  readonly fingerprint: string
  readonly createdAt: number
  readonly lastSeenAt: number
  readonly push?: PushRegistration
  readonly relay?: RelayGrant
  readonly pushPrefs?: PushPreferences
}

interface StoredDevice extends DeviceRecord {
  readonly tokenHash: string
}

export interface EnrollmentResult {
  readonly deviceId: string
  // Return the bearer token once; persistence keeps only its hash.
  readonly deviceToken: string
}

export interface DeviceRosterOptions {
  readonly file: string
  readonly now?: () => number
  readonly log?: (message: string) => void
}

// Drop a malformed push block without invalidating the device's pairing.
function pushOf(value: unknown, log: (message: string) => void): PushRegistration | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'object' || value === null) {
    log('a device row carries an unreadable push block; ignoring it and keeping the row')
    return undefined
  }
  const row = value as Record<string, unknown>
  const environment = row.environment
  const platform = row.platform
  if (platform !== undefined && platform !== 'ios' && platform !== 'android') {
    log('a device row carries an unreadable push platform; ignoring it and keeping the row')
    return undefined
  }
  if (typeof row.deviceToken !== 'string' || row.deviceToken === ''
    || typeof row.bundle !== 'string' || row.bundle === ''
    || (environment !== 'sandbox' && environment !== 'production')
    || (platform === 'android' && environment !== 'production')) {
    log('a device row carries an unreadable push block; ignoring it and keeping the row')
    return undefined
  }
  const liveActivityTokens = Array.isArray(row.liveActivityTokens)
    ? row.liveActivityTokens.filter((entry): entry is PushLiveActivityToken => {
      if (typeof entry !== 'object' || entry === null) return false
      const token = entry as Record<string, unknown>
      return typeof token.activityId === 'string' && token.activityId !== ''
        && typeof token.token === 'string' && token.token !== ''
    }).map((entry): PushLiveActivityToken => {
      // Drop an unreadable card session id without invalidating the device pairing.
      const raw = (entry as unknown as Record<string, unknown>).sessionId
      return {
        activityId: entry.activityId,
        token: entry.token,
        ...(typeof raw === 'string' && raw !== '' ? { sessionId: raw } : {}),
      }
    })
    : undefined
  return {
    deviceToken: row.deviceToken,
    environment,
    bundle: row.bundle,
    ...(typeof row.locale === 'string' && row.locale !== '' ? { locale: row.locale } : {}),
    ...(liveActivityTokens === undefined ? {} : { liveActivityTokens }),
    ...(typeof row.relayToken === 'string' && row.relayToken !== '' ? { relayToken: row.relayToken } : {}),
    registeredAt: typeof row.registeredAt === 'number' ? row.registeredAt : 0,
    ...(platform === 'android' ? { platform: 'android' as const } : {}),
  }
}

// Drop a malformed relay grant without invalidating the device's pairing.
function relayOf(value: unknown, log: (message: string) => void): RelayGrant | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'object' || value === null) {
    log('a device row carries an unreadable relay block; ignoring it and keeping the row')
    return undefined
  }
  const row = value as Record<string, unknown>
  if (typeof row.grant !== 'string' || row.grant === ''
    || typeof row.receivedAt !== 'number' || !Number.isFinite(row.receivedAt)) {
    log('a device row carries an unreadable relay block; ignoring it and keeping the row')
    return undefined
  }
  return { grant: row.grant, receivedAt: row.receivedAt }
}

function isStoredDevice(value: unknown): value is StoredDevice {
  if (typeof value !== 'object' || value === null) return false
  const row = value as Record<string, unknown>
  return typeof row.deviceId === 'string' && row.deviceId !== ''
    && typeof row.pubKey === 'string' && row.pubKey !== ''
    && typeof row.fingerprint === 'string' && row.fingerprint !== ''
    && typeof row.tokenHash === 'string' && row.tokenHash !== ''
    && typeof row.createdAt === 'number'
    && typeof row.lastSeenAt === 'number'
}

function survivorOf(rows: readonly StoredDevice[]): StoredDevice | undefined {
  let survivor: StoredDevice | undefined
  for (const row of rows) {
    if (survivor === undefined || row.lastSeenAt > survivor.lastSeenAt
      || (row.lastSeenAt === survivor.lastSeenAt && row.createdAt > survivor.createdAt)) survivor = row
  }
  return survivor
}

// Revocation is a roster-file edit; pairing again rotates the credential on the existing device row.
export class DeviceRoster {
  readonly #file: string
  readonly #now: () => number
  readonly #log: (message: string) => void
  readonly #devices = new Map<string, StoredDevice>()
  #loaded: Promise<void> | undefined
  #hasPersisted = false
  #writeQueue: Promise<void> = Promise.resolve()
  #mutationQueue: Promise<void> = Promise.resolve()

  #enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.#mutationQueue.then(task, task)
    this.#mutationQueue = run.then(() => undefined, () => undefined)
    return run
  }

  constructor(options: DeviceRosterOptions) {
    this.#file = options.file
    this.#now = options.now ?? (() => Date.now())
    this.#log = options.log ?? (() => undefined)
  }

  // Quarantine an unreadable roster so the next write cannot erase the failure evidence.
  load(): Promise<void> {
    this.#loaded ??= this.#read()
    return this.#loaded
  }

  reload(): Promise<void> {
    return this.#enqueue(async () => {
      await this.#writeQueue
      this.#devices.clear()
      this.#hasPersisted = false
      this.#loaded = this.#read()
      await this.#loaded
    })
  }

  devices(): readonly DeviceRecord[] {
    return [...this.#devices.values()].map(({ tokenHash: _ignored, ...record }) => record)
  }

  tokenHashes(): readonly string[] {
    return [...this.#devices.values()].map(row => row.tokenHash)
  }

  deviceForTokenHash(hash: string): DeviceRecord | undefined {
    if (!SHA256_HEX_RE.test(hash)) return undefined
    const target = Buffer.from(hash, 'hex')
    let matched: StoredDevice | undefined
    for (const row of this.#devices.values()) {
      const equal = SHA256_HEX_RE.test(row.tokenHash) && timingSafeEqual(Buffer.from(row.tokenHash, 'hex'), target)
      if (equal) matched = row
    }
    if (matched === undefined) return undefined
    const { tokenHash: _ignored, ...record } = matched
    return record
  }

  authenticate(token: string): DeviceRecord | undefined {
    if (token === '') return undefined
    // Compare every stored hash in constant time so the scan does not reveal which row matched.
    const presented = tokenHash(token)
    const presentedBuf = Buffer.from(presented, 'hex')
    let matched: StoredDevice | undefined
    for (const row of this.#devices.values()) {
      const equal = SHA256_HEX_RE.test(row.tokenHash)
        ? timingSafeEqual(Buffer.from(row.tokenHash, 'hex'), presentedBuf)
        : constantTimeEqualText(row.tokenHash, presented)
      if (equal) matched = row
    }
    if (matched === undefined) return undefined
    const { tokenHash: _ignored, ...record } = matched
    return record
  }

  revoke(deviceId: string): Promise<boolean> {
    return this.#enqueue(async () => {
      await this.#syncExternalRemovals()
      let removed = false
      for (const [hash, row] of this.#devices) {
        if (row.deviceId !== deviceId) continue
        this.#devices.delete(hash)
        removed = true
      }
      if (removed) await this.#persist()
      return removed
    })
  }

  enroll(pubKey: string): Promise<EnrollmentResult | undefined> {
    if (!isP256Spki(pubKey)) return Promise.resolve(undefined)
    const fingerprint = fingerprintOfSpki(pubKey)
    if (fingerprint === undefined) return Promise.resolve(undefined)
    return this.#enqueue(async () => {
      await this.#syncExternalRemovals()
      // Re-pairing rotates the credential for the same public key instead of creating a second device.
      const sameDevice = [...this.#devices.values()].filter(row => row.fingerprint === fingerprint)
      for (const row of sameDevice) this.#devices.delete(row.tokenHash)
      const survivor = survivorOf(sameDevice)
      const now = this.#now()
      const deviceId = `dev_${randomBase64Url(DEVICE_ID_BYTES)}`
      const token = base64UrlEncode(randomBytes(DEVICE_TOKEN_BYTES))
      const hash = tokenHash(token)
      if (survivor === undefined) {
        this.#devices.set(hash, { deviceId, pubKey, fingerprint, createdAt: now, lastSeenAt: now, tokenHash: hash })
        await this.#persist()
        return { deviceId, deviceToken: token }
      }
      const { tokenHash: _retired, ...kept } = survivor
      this.#devices.set(hash, { ...kept, lastSeenAt: now, tokenHash: hash })
      await this.#persist()
      return { deviceId: kept.deviceId, deviceToken: token }
    })
  }

  touch(deviceId: string): Promise<void> {
    return this.#enqueue(async () => {
      await this.#syncExternalRemovals()
      let touched: StoredDevice | undefined
      for (const row of this.#devices.values()) {
        if (row.deviceId !== deviceId) continue
        touched = { ...row, lastSeenAt: this.#now() }
        this.#devices.set(row.tokenHash, touched)
        break
      }
      if (touched !== undefined) await this.#persist()
    })
  }

  setPushPrefs(deviceId: string, preferences: PushPreferences): Promise<boolean> {
    return this.#enqueue(async () => {
      await this.#syncExternalRemovals()
      for (const [hash, row] of this.#devices) {
        if (row.deviceId !== deviceId) continue
        this.#devices.set(hash, { ...row, pushPrefs: preferences })
        await this.#persist()
        return true
      }
      return false
    })
  }

  pushPrefsOf(deviceId: string): PushPreferences | undefined {
    for (const row of this.#devices.values()) {
      if (row.deviceId === deviceId) return row.pushPrefs
    }
    return undefined
  }

  // Replace the registration wholesale so token rotation cannot leave a retired token reachable.










  registerPush(deviceId: string, registration: PushRegistration): Promise<boolean> {
    return this.#enqueue(async () => {
      await this.#syncExternalRemovals()
      for (const [hash, row] of this.#devices) {
        if (row.deviceId !== deviceId) continue
        this.#devices.set(hash, { ...row, push: registration })
        await this.#persist()
        return true
      }
      return false
    })
  }












  setRelayGrant(deviceId: string, grant: string): Promise<boolean> {
    return this.#enqueue(async () => {
      await this.#syncExternalRemovals()
      // Store epoch seconds to match the protocol's other timestamps.
      const receivedAt = Math.floor(this.#now() / 1000)
      for (const [hash, row] of this.#devices) {
        if (row.deviceId !== deviceId) continue
        this.#devices.set(hash, { ...row, relay: { grant, receivedAt } })
        await this.#persist()
        return true
      }
      return false
    })
  }












  relayGrant(): RelayGrant | undefined {
    let newest: RelayGrant | undefined
    for (const row of this.#devices.values()) {
      const held = row.relay
      if (held === undefined) continue
      if (newest === undefined || held.receivedAt > newest.receivedAt) newest = held
    }
    return newest
  }

  // APNs permanently rejects an ended card's token; drop it instead of retrying.











  removeLiveActivityToken(activityId: string, token: string): Promise<boolean> {
    return this.#enqueue(async () => {
      await this.#syncExternalRemovals()
      for (const [hash, row] of this.#devices) {
        const registration = row.push
        if (registration === undefined) continue
        const held = registration.liveActivityTokens
        if (held === undefined) continue
        const kept = held.filter(entry => !(entry.activityId === activityId && entry.token === token))
        if (kept.length === held.length) continue
        this.#devices.set(hash, { ...row, push: { ...registration, liveActivityTokens: kept } })
        await this.#persist()
        return true
      }
      return false
    })
  }

  // A rejected install token invalidates its Live Activity tokens, but a push failure must not revoke the pairing.












  removePush(deviceToken: string): Promise<boolean> {
    return this.#enqueue(async () => {
      await this.#syncExternalRemovals()
      for (const [hash, row] of this.#devices) {
        const registration = row.push
        if (registration === undefined || registration.deviceToken !== deviceToken) continue
        // Keep the relay grant when retiring a dead APNs registration.
        const { push: _dropped, ...rest } = row
        this.#devices.set(hash, rest)
        await this.#persist()
        return true
      }
      return false
    })
  }


  pushTargets(): readonly PushTargetView[] {
    const targets: PushTargetView[] = []
    for (const row of this.#devices.values()) {
      if (row.push === undefined) continue
      targets.push({ deviceId: row.deviceId, push: row.push, ...(row.pushPrefs === undefined ? {} : { pushPrefs: row.pushPrefs }) })
    }
    return targets
  }

  // Relay delivery requires a relay token; an APNs token alone has no route through the relay.







  relayTargets(): readonly PushTargetView[] {
    return this.pushTargets().filter(({ push }) => push.relayToken !== undefined)
  }

  // Collapse duplicate fingerprints and duplicate APNs tokens so one phone cannot receive duplicate events.











  #compact(): { readonly rows: number; readonly registrations: number } {
    const phones = new Map<string, StoredDevice[]>()
    for (const row of this.#devices.values()) {
      const held = phones.get(row.fingerprint)
      if (held === undefined) phones.set(row.fingerprint, [row])
      else held.push(row)
    }
    let rows = 0
    for (const held of phones.values()) {
      if (held.length < 2) continue
      const survivor = survivorOf(held)
      if (survivor === undefined) continue
      for (const row of held) {
        if (row === survivor) continue
        this.#devices.delete(row.tokenHash)
        rows += 1
      }
      // Preserve the newest registration and grant when collapsing rows for one phone.



      let newest: PushRegistration | undefined
      let newestGrant: RelayGrant | undefined
      for (const row of held) {
        if (row === survivor) continue
        if (row.push !== undefined && (newest === undefined || row.push.registeredAt > newest.registeredAt)) newest = row.push
        if (row.relay !== undefined && (newestGrant === undefined || row.relay.receivedAt > newestGrant.receivedAt)) newestGrant = row.relay
      }
      const push = survivor.push ?? newest
      const relay = survivor.relay ?? newestGrant
      if (push === survivor.push && relay === survivor.relay) continue
      this.#devices.set(survivor.tokenHash, {
        ...survivor,
        ...(push === undefined ? {} : { push }),
        ...(relay === undefined ? {} : { relay }),
      })
    }
    const holders = new Map<string, StoredDevice[]>()
    for (const row of this.#devices.values()) {
      const token = row.push?.deviceToken
      if (token === undefined) continue
      const held = holders.get(token)
      if (held === undefined) holders.set(token, [row])
      else held.push(row)
    }
    let registrations = 0
    for (const held of holders.values()) {
      if (held.length < 2) continue
      const keeper = held.reduce((best, row) => (row.push?.registeredAt ?? 0) > (best.push?.registeredAt ?? 0) ? row : best)
      for (const row of held) {
        if (row === keeper) continue
        if (this.#retirePush(row.tokenHash)) registrations += 1
      }
    }
    return { rows, registrations }
  }






  #retirePush(hash: string): boolean {
    const row = this.#devices.get(hash)
    if (row === undefined || row.push === undefined) return false
    const { push: _dropped, ...rest } = row
    this.#devices.set(hash, rest)
    return true
  }

  async #read(): Promise<void> {
    let text: string
    try {
      text = await readFile(this.#file, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
      this.#log(`device roster ${this.#file} is unreadable (${String(error)}); continuing with an empty roster`)
      return
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch {
      await this.#quarantine('is not JSON')
      return
    }
    const rows = (parsed as { devices?: unknown } | null)?.devices
    if (!Array.isArray(rows) || !rows.every(isStoredDevice)) {
      await this.#quarantine('has no valid device table')
      return
    }
    const declared = (parsed as { version?: unknown }).version
    if (typeof declared === 'number' && declared !== ROSTER_VERSION) {
      // A validated older row table remains readable and is rewritten at the current schema on the next write.


      this.#log(`device roster ${this.#file} is schema ${declared}; reading it as ${ROSTER_VERSION}`)
    }
    for (const row of rows) {
      // Re-read optional blocks so an unreadable notification or grant never costs the row its pairing.



      const { push: raw, relay: rawRelay, pushPrefs: rawPushPrefs, ...rest } = row as StoredDevice & {
        readonly push?: unknown
        readonly relay?: unknown
        readonly pushPrefs?: unknown
      }
      const push = pushOf(raw, this.#log)
      const relay = relayOf(rawRelay, this.#log)
      const pushPrefs = storedPushPreferencesOf(rawPushPrefs)
      this.#devices.set(row.tokenHash, {
        ...rest,
        ...(push === undefined ? {} : { push }),
        ...(relay === undefined ? {} : { relay }),
        ...(pushPrefs === undefined ? {} : { pushPrefs }),
      })
    }
    this.#hasPersisted = true
    this.#log(`device roster ${this.#file}: ${rows.length} paired device(s)`)
    const compacted = this.#compact()
    if (compacted.rows === 0 && compacted.registrations === 0) return
    this.#log(`device roster ${this.#file}: compacted ${compacted.rows} duplicate row(s), retired ${compacted.registrations} stale registration(s)`)
    await this.#persist()
  }

  // Move a corrupt roster aside so the next write cannot erase the failure evidence.
  async #quarantine(reason: string): Promise<void> {
    const target = `${this.#file}.corrupt-${this.#now()}`
    try {
      await rename(this.#file, target)
      this.#log(`device roster ${this.#file} ${reason}; moved to ${target} and starting empty`)
    } catch (error) {
      this.#log(`device roster ${this.#file} ${reason} and could not be moved aside (${String(error)}); starting empty`)
    }
  }

  // Serialize atomic 0600 writes because Windows rejects overlapping renames.





  // Drop rows removed out-of-band from the roster file so touch/push updates cannot resurrect revoked devices.
  async #syncExternalRemovals(): Promise<void> {
    await this.#writeQueue
    if (!this.#hasPersisted) return
    let text: string
    try {
      text = await readFile(this.#file, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') this.#devices.clear()
      return
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch {
      return
    }
    const rows = (parsed as { devices?: unknown } | null)?.devices
    if (!Array.isArray(rows) || !rows.every(isStoredDevice)) return
    const present = new Set(rows.map(row => row.deviceId))
    for (const [hash, row] of this.#devices) {
      if (!present.has(row.deviceId)) this.#devices.delete(hash)
    }
  }

  async #persist(): Promise<void> {
    const pending = this.#writeQueue.then(() => this.#write())
    this.#writeQueue = pending.catch(() => undefined)
    return pending
  }

  async #write(): Promise<void> {
    const directory = dirname(this.#file)
    await mkdir(directory, { recursive: true, mode: 0o700 })
    const payload = JSON.stringify({ version: ROSTER_VERSION, devices: [...this.#devices.values()] }, null, 2)
    const temporary = `${this.#file}.${process.pid}.${randomBase64Url(6)}.tmp`
    const handle = await open(temporary, 'w', 0o600)
    try {
      await handle.writeFile(payload, 'utf8')
      await handle.sync()
    } finally {
      await handle.close()
    }
    await rename(temporary, this.#file)
    this.#hasPersisted = true
    // chmod also covers a rename over a pre-existing file with wider permissions.

    await chmod(this.#file, 0o600)
  }
}
