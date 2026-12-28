/** Atomically persist host entries in `$DSH_HOME/dsh-ssh.json` with every secret encrypted by the selected master-key vault. */

import { existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { randomBytes, randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { dshHome } from './dsh-home.ts'
import type { HostPayload, ImportResult, ImportSkipBlock, ImportSkipReason, SshHostEntry, SshHostSummary, SshKeyEntry, SshKeyPayload, SshKeySummary, SshPanelHostSummary } from './protocol.ts'
import { isSecretEnvelope, KeyringSecretVault, resolveSecretKeyStore, type SecretEnvelope, type SecretVault } from './secret-vault.ts'
import { readSshConfigBlocks } from './ssh-config.ts'


const FORMAT_VERSION = 2
const MAX_PRIVATE_KEY_BYTES = 48 * 1024


export function storePath(): string {
  return join(dshHome(), 'dsh-ssh.json')
}


export function sshConfigPath(): string {
  return join(homedir(), '.ssh', 'config')
}

interface StoreFile {
  version: number
  hosts: SshHostEntry[]
  /** Managed keys; absent from every pre-feature store. */
  keys?: SshKeyEntry[]
}

type StoredSecret = string | SecretEnvelope

interface StoredHostEntry extends Omit<SshHostEntry, 'auth'> {
  auth: Omit<SshHostEntry['auth'], 'password' | 'passphrase' | 'privateKey'> & {
    password?: StoredSecret
    passphrase?: StoredSecret
    privateKey?: StoredSecret
  }
}

interface StoredKeyEntry extends Omit<SshKeyEntry, 'source' | 'passphrase' | 'privateKey'> {
  source?: SshKeyEntry['source']
  passphrase?: StoredSecret
  privateKey?: StoredSecret
}

interface StoredStoreFile {
  version: number
  hosts: StoredHostEntry[]
  keys?: StoredKeyEntry[]
}


function validateAuth(auth: unknown): string | undefined {
  if (typeof auth !== 'object' || auth === null) return 'auth must be an object'
  const a = auth as Record<string, unknown>
  if (a.kind !== 'key' && a.kind !== 'password' && a.kind !== 'agent') return 'auth.kind must be key, password or agent'
  if (a.kind === 'key') {
    const hasPath = typeof a.keyPath === 'string' && a.keyPath.trim() !== ''
    const hasPrivateKey = typeof a.privateKey === 'string' && a.privateKey.trim() !== ''
    if (!hasPath && !hasPrivateKey) return 'auth.keyPath or auth.privateKey is required for key auth'
    if (a.keyPath !== undefined && typeof a.keyPath !== 'string') return 'auth.keyPath must be a string when provided'
    if (a.privateKey !== undefined && (typeof a.privateKey !== 'string' || privateKeyError(a.privateKey.trim()) !== undefined)) {
      return 'auth.privateKey must be a PEM or OpenSSH private key under 48 KiB'
    }
    if (a.passphrase !== undefined && typeof a.passphrase !== 'string') return 'auth.passphrase must be a string when provided'
  }
  if (a.kind === 'password' && a.password !== undefined && typeof a.password !== 'string') {
    return 'auth.password must be a string when provided'
  }
  if (a.kind === 'agent' && a.agentPath !== undefined && typeof a.agentPath !== 'string') {
    return 'auth.agentPath must be a string when provided'
  }
  return undefined
}


const UNSAFE_SHELL_PUNCT_RE = /[`$;|&<>()'"\\]/

function hasUnsafeShellChar(value: string): boolean {
  if (UNSAFE_SHELL_PUNCT_RE.test(value)) return true
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code <= 0x20 || code === 0x7f) return true
  }
  return false
}

export function validateHostPayload(payload: unknown): string | undefined {
  if (typeof payload !== 'object' || payload === null) return 'body must be a JSON object'
  const p = payload as Record<string, unknown>
  if (typeof p.host !== 'string' || p.host.trim() === '') return 'host is required'
  if (typeof p.user !== 'string' || p.user.trim() === '') return 'user is required'
  if (hasUnsafeShellChar(p.host.trim())) return 'host contains disallowed whitespace or shell characters'
  if (p.host.trim().startsWith('-')) return 'host must not start with -'
  if (hasUnsafeShellChar(p.user.trim())) return 'user contains disallowed whitespace or shell characters'
  if (p.auth !== undefined) {
    const authError = validateAuth(p.auth)
    if (authError !== undefined) return authError
  }
  if (p.port !== undefined && (typeof p.port !== 'number' || !Number.isInteger(p.port) || p.port < 1 || p.port > 65535)) {
    return 'port must be an integer in 1..65535'
  }
  if (p.proxyJump !== undefined && (!Array.isArray(p.proxyJump) || p.proxyJump.some(x => typeof x !== 'string' || x === ''))) {
    return 'proxyJump must be an array of alias strings'
  }
  if (p.proxyCommand !== undefined && typeof p.proxyCommand !== 'string') {
    return 'proxyCommand must be a string when provided'
  }
  // Stored entries have no option order, so reject ProxyCommand plus ProxyJump instead of silently choosing one.
  const proxyCommand = typeof p.proxyCommand === 'string' ? normalizeProxyCommand(p.proxyCommand) : undefined
  const proxyJump = Array.isArray(p.proxyJump) ? p.proxyJump as string[] : []
  if (proxyCommand !== undefined && proxyJump.length > 0) {
    return 'proxyCommand and proxyJump cannot be combined — pick one transport per host'
  }
  if (p.tags !== undefined && (!Array.isArray(p.tags) || p.tags.some(x => typeof x !== 'string'))) {
    return 'tags must be an array of strings'
  }
  if (p.forwardAgent !== undefined && typeof p.forwardAgent !== 'boolean') {
    return 'forwardAgent must be a boolean'
  }
  return undefined
}


function isRecordValue(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isStoredSecretValue(value: unknown): boolean {
  return value === undefined || typeof value === 'string' || isSecretEnvelope(value)
}

function isStoredHostShape(value: unknown): boolean {
  if (!isRecordValue(value)) return false
  if (typeof value.alias !== 'string' || value.alias === '') return false
  if (typeof value.host !== 'string' || value.host === '' || typeof value.user !== 'string' || value.user === '') return false
  if (value.port !== undefined && (typeof value.port !== 'number' || !Number.isInteger(value.port) || value.port < 1 || value.port > 65535)) return false
  if (value.proxyJump !== undefined && (!Array.isArray(value.proxyJump) || value.proxyJump.some(item => typeof item !== 'string' || item === ''))) return false
  if (value.proxyCommand !== undefined && typeof value.proxyCommand !== 'string') return false
  if (value.tags !== undefined && (!Array.isArray(value.tags) || value.tags.some(item => typeof item !== 'string'))) return false
  if (value.description !== undefined && typeof value.description !== 'string') return false
  if (value.environment !== undefined && typeof value.environment !== 'string') return false
  if (value.location !== undefined && typeof value.location !== 'string') return false
  if (value.forwardAgent !== undefined && typeof value.forwardAgent !== 'boolean') return false
  if (value.createdAt !== undefined && (typeof value.createdAt !== 'number' || !Number.isFinite(value.createdAt))) return false
  if (value.updatedAt !== undefined && (typeof value.updatedAt !== 'number' || !Number.isFinite(value.updatedAt))) return false
  if (!isRecordValue(value.auth)) return false
  const auth = value.auth
  if (auth.kind !== 'key' && auth.kind !== 'password' && auth.kind !== 'agent') return false
  if (!isStoredSecretValue(auth.password) || !isStoredSecretValue(auth.passphrase) || !isStoredSecretValue(auth.privateKey)) return false
  for (const field of ['keyPath', 'agentPath', 'managedKeyId']) {
    if (auth[field] !== undefined && typeof auth[field] !== 'string') return false
  }
  return true
}

function isStoredKeyShape(value: unknown): boolean {
  if (!isRecordValue(value)) return false
  if (typeof value.id !== 'string' || value.id === '' || typeof value.name !== 'string') return false
  if (value.source !== undefined && value.source !== 'path' && value.source !== 'inline') return false
  if (value.path !== undefined && typeof value.path !== 'string') return false
  if (value.note !== undefined && typeof value.note !== 'string') return false
  if (!isStoredSecretValue(value.passphrase) || !isStoredSecretValue(value.privateKey)) return false
  if (value.createdAt !== undefined && typeof value.createdAt !== 'number') return false
  if (value.updatedAt !== undefined && typeof value.updatedAt !== 'number') return false
  return true
}

function buildValidatedHostEntry(payload: HostPayload, now: number): SshHostEntry {
  const alias = payload.alias?.trim()
  if (!alias) throw new Error('alias is required')
  const aliasError = validateAlias(alias)
  if (aliasError !== undefined) throw new Error(aliasError)
  const bodyError = validateHostPayload(payload)
  if (bodyError !== undefined) throw new Error(bodyError)
  if (payload.auth === undefined) throw new Error('auth is required')
  return {
    alias,
    host: payload.host.trim(),
    port: payload.port ?? 22,
    user: payload.user.trim(),
    auth: {
      kind: payload.auth.kind,
      keyPath: payload.auth.kind === 'key' ? expandHome(payload.auth.keyPath?.trim() ?? '') || undefined : undefined,
      passphrase: payload.auth.kind === 'key' ? payload.auth.passphrase || undefined : undefined,
      password: payload.auth.kind === 'password' ? payload.auth.password : undefined,
      privateKey: payload.auth.kind === 'key' ? normalizePrivateKey(payload.auth.privateKey) : undefined,
      managedKeyId: payload.auth.kind === 'key' ? payload.auth.managedKeyId : undefined,
      agentPath: payload.auth.kind === 'agent' ? normalizeAgentPath(payload.auth.agentPath) : undefined,
    },
    proxyJump: [...(payload.proxyJump ?? [])],
    proxyCommand: normalizeProxyCommand(payload.proxyCommand),
    description: payload.description?.trim() || undefined,
    environment: payload.environment?.trim() || undefined,
    tags: [...(payload.tags ?? [])].map(tag => tag.trim()).filter(tag => tag !== ''),
    location: payload.location?.trim() || undefined,
    // Persist forwarding only when enabled so legacy store bytes remain unchanged.
    forwardAgent: payload.forwardAgent === true ? true : undefined,
    createdAt: now,
    updatedAt: now,
  }
}

/** Alias grammar accepts IP and domain-style identifiers. */
const ALIAS_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/


export function validateAlias(alias: string): string | undefined {
  if (!ALIAS_RE.test(alias)) return 'alias must be letters, digits, dots, hyphens or underscores'
  return undefined
}




export class HostStore {

  readonly path: string

  private readonly sshConfigOverride: string | undefined

  private readonly vault: SecretVault





  constructor(path?: string, sshConfigOverride?: string, vault: SecretVault = new KeyringSecretVault(resolveSecretKeyStore())) {
    this.path = resolve(path ?? storePath())
    this.sshConfigOverride = sshConfigOverride
    this.vault = vault
  }


  list(query?: string): SshHostEntry[] {
    const file = this.load()
    const needle = query?.trim().toLowerCase()
    if (needle === undefined || needle === '') return [...file.hosts]
    return file.hosts.filter(entry => entry.alias.toLowerCase().includes(needle)
      || (entry.description ?? '').toLowerCase().includes(needle)
      || entry.host.toLowerCase().includes(needle)
      || entry.tags.some(tag => tag.toLowerCase().includes(needle)))
  }

  /** Secret-free host list that never opens the keychain, decrypts, or migrates the store. */
  listSummaries(query?: string): SshHostSummary[] {
    return this.storedHosts(query).map(entry => this.summarize(entry))
  }

  /** Browser-only host list with the same keychain-free guarantee as listSummaries. */
  listPanelSummaries(query?: string): SshPanelHostSummary[] {
    return this.storedHosts(query).map(entry => this.summarizePanel(entry))
  }

  /** Presence check that never decrypts, so plugin activation does not depend on keychain availability. */
  hasStoredHosts(): boolean {
    try {
      const parsed = JSON.parse(readFileSync(this.path, 'utf8')) as { hosts?: unknown }
      return Array.isArray(parsed.hosts) && parsed.hosts.length > 0
    } catch {
      return false
    }
  }


  find(alias: string): SshHostEntry | undefined {
    return this.load().hosts.find(entry => entry.alias === alias)
  }

  /** Secret-free host lookup that never opens the keychain, decrypts, or migrates the store. */
  findSummary(alias: string): SshHostSummary | undefined {
    const entry = this.readStored()?.hosts.find(candidate => candidate.alias === alias)
    return entry === undefined ? undefined : this.summarize(entry)
  }

  /** Secret-free projection for browser and agent surfaces. */
  summarize(entry: SshHostEntry | StoredHostEntry): SshHostSummary {
    let keyReady = true
    if (entry.auth.kind === 'key') {
      keyReady = entry.auth.privateKey !== undefined
        || (entry.auth.keyPath !== undefined
          && entry.auth.keyPath !== ''
          && existsSync(expandHome(entry.auth.keyPath)))
    } else if (entry.auth.kind === 'agent') {
      keyReady = false
    }
    return {
      alias: entry.alias,
      host: entry.host,
      port: entry.port,
      user: entry.user,
      auth: entry.auth.kind,
      keyReady,
      proxyJump: [...entry.proxyJump],
      ...(entry.proxyCommand !== undefined ? { proxyCommand: entry.proxyCommand } : {}),
      // Omit absent optional fields because the tool bridge rejects undefined-valued JSON.
      ...(entry.description !== undefined ? { description: entry.description } : {}),
      ...(entry.environment !== undefined ? { environment: entry.environment } : {}),
      tags: [...entry.tags],
      ...(entry.location !== undefined ? { location: entry.location } : {}),
      // Keep this boolean definite because the tool bridge rejects undefined-valued JSON.
      forwardAgent: entry.forwardAgent === true,
      createdAt: entry.createdAt,
      updatedAt: entry.updatedAt,
    }
  }

  /** Browser-only projection exposing the stored key path for managed-key matching. */
  summarizePanel(entry: SshHostEntry | StoredHostEntry): SshPanelHostSummary {
    return {
      ...this.summarize(entry),
      ...(entry.auth.kind === 'key' && entry.auth.keyPath !== undefined && entry.auth.keyPath !== ''
        ? { keyPath: entry.auth.keyPath }
        : {}),
      ...(entry.auth.kind === 'key' && entry.auth.managedKeyId !== undefined
        ? { managedKeyId: entry.auth.managedKeyId }
        : {}),
    }
  }


  create(payload: HostPayload): SshHostEntry {
    const entry = buildValidatedHostEntry(payload, Date.now())
    const file = this.load()
    if (file.hosts.some(existing => existing.alias === entry.alias)) {
      throw new Error(`alias '${entry.alias}' already exists`)
    }
    const nextFile: StoreFile = {
      version: file.version,
      hosts: [...file.hosts, entry],
      ...(file.keys !== undefined ? { keys: file.keys } : {}),
    }
    this.save(nextFile)
    return entry
  }


  update(alias: string, patch: Partial<HostPayload>): SshHostEntry {
    const file = this.load()
    const index = file.hosts.findIndex(candidate => candidate.alias === alias)
    if (index < 0) throw new Error(`alias '${alias}' not found`)
    const entry = file.hosts[index]!
    // Validate the whole patch before constructing the entry so a rejection cannot partially mutate cache or disk.
    if (patch.host !== undefined && (typeof patch.host !== 'string' || patch.host.trim() === '')) {
      throw new Error('host is required')
    }
    if (typeof patch.host === 'string' && patch.host.trim().startsWith('-')) {
      throw new Error('host must not start with -')
    }
    if (patch.user !== undefined && (typeof patch.user !== 'string' || patch.user.trim() === '')) {
      throw new Error('user is required')
    }
    if (patch.port !== undefined && (typeof patch.port !== 'number' || !Number.isInteger(patch.port) || patch.port < 1 || patch.port > 65535)) {
      throw new Error('port must be an integer in 1..65535')
    }
    if (patch.proxyJump !== undefined && (!Array.isArray(patch.proxyJump) || patch.proxyJump.some(x => typeof x !== 'string' || x === ''))) {
      throw new Error('proxyJump must be an array of alias strings')
    }
    if (patch.proxyCommand !== undefined && typeof patch.proxyCommand !== 'string') {
      throw new Error('proxyCommand must be a string when provided')
    }
    if (patch.forwardAgent !== undefined && typeof patch.forwardAgent !== 'boolean') {
      throw new Error('forwardAgent must be a boolean')
    }
    // Check transport exclusivity on the merged entry so a patch cannot add one beside a stored value of the other.
    const mergedProxyCommand = patch.proxyCommand !== undefined
      ? normalizeProxyCommand(patch.proxyCommand)
      : entry.proxyCommand
    if (mergedProxyCommand !== undefined && (patch.proxyJump ?? entry.proxyJump).length > 0) {
      throw new Error('proxyCommand and proxyJump cannot be combined — pick one transport per host')
    }
    if (patch.tags !== undefined && (!Array.isArray(patch.tags) || patch.tags.some(x => typeof x !== 'string'))) {
      throw new Error('tags must be an array of strings')
    }
    if (patch.description !== undefined && typeof patch.description !== 'string') {
      throw new Error('description must be a string when provided')
    }
    if (patch.environment !== undefined && typeof patch.environment !== 'string') {
      throw new Error('environment must be a string when provided')
    }
    if (patch.location !== undefined && typeof patch.location !== 'string') {
      throw new Error('location must be a string when provided')
    }
    if (patch.auth !== undefined) {
      const authError = validateAuth(patch.auth)
      if (authError !== undefined) throw new Error(authError)
    }

    let nextAuth = entry.auth
    if (patch.auth !== undefined) {
      const auth = patch.auth
      const nextKeyPath = auth.kind === 'key' ? expandHome(auth.keyPath?.trim() ?? '') || undefined : undefined
      const nextPrivateKey = auth.kind === 'key' ? normalizePrivateKey(auth.privateKey) : undefined
      // Changed key material cannot inherit the old key's passphrase.
      const keyChanged = auth.kind === 'key'
        && (nextKeyPath !== entry.auth.keyPath || nextPrivateKey !== entry.auth.privateKey)
      nextAuth = {
        kind: auth.kind,
        keyPath: nextKeyPath,
        passphrase: auth.kind === 'key'
          ? (auth.passphrase !== undefined ? auth.passphrase || undefined : (keyChanged ? undefined : entry.auth.passphrase))
          : undefined,
        password: auth.kind === 'password' ? auth.password : undefined,
        privateKey: nextPrivateKey,
        managedKeyId: auth.kind === 'key' ? auth.managedKeyId : undefined,
        agentPath: auth.kind === 'agent'
          ? (auth.agentPath !== undefined ? normalizeAgentPath(auth.agentPath) : entry.auth.agentPath)
          : undefined,
      }
    }

    const nextEntry: SshHostEntry = {
      ...entry,
      host: patch.host !== undefined ? patch.host.trim() : entry.host,
      port: patch.port !== undefined ? patch.port : entry.port,
      user: patch.user !== undefined ? patch.user.trim() : entry.user,
      auth: nextAuth,
      proxyJump: patch.proxyJump !== undefined ? [...patch.proxyJump] : entry.proxyJump,
      proxyCommand: patch.proxyCommand !== undefined ? mergedProxyCommand : entry.proxyCommand,
      description: patch.description !== undefined ? patch.description.trim() || undefined : entry.description,
      environment: patch.environment !== undefined ? patch.environment.trim() || undefined : entry.environment,
      tags: patch.tags !== undefined
        ? [...patch.tags].map(tag => tag.trim()).filter(tag => tag !== '')
        : entry.tags,
      location: patch.location !== undefined ? patch.location.trim() || undefined : entry.location,
      // Omitted forwarding preserves the stored value; false clears it.
      forwardAgent: patch.forwardAgent !== undefined
        ? (patch.forwardAgent === true ? true : undefined)
        : entry.forwardAgent,
      updatedAt: Date.now(),
    }
    const nextFile: StoreFile = {
      version: file.version,
      hosts: file.hosts.map((candidate, candidateIndex) => (candidateIndex === index ? nextEntry : candidate)),
      ...(file.keys !== undefined ? { keys: file.keys } : {}),
    }
    this.save(nextFile)
    return nextEntry
  }


  delete(alias: string): void {
    const file = this.load()
    const index = file.hosts.findIndex(candidate => candidate.alias === alias)
    if (index < 0) throw new Error(`alias '${alias}' not found`)
    const nextFile: StoreFile = {
      version: file.version,
      hosts: file.hosts.filter((_, candidateIndex) => candidateIndex !== index),
      ...(file.keys !== undefined ? { keys: file.keys } : {}),
    }
    this.save(nextFile)
  }


  listKeys(): SshKeySummary[] {
    const file = this.readStored()
    if (file === undefined) return []
    const keys = file.keys ?? []
    return keys.map(key => this.summarizeKey(key, file))
  }

  /** Register a local key path or an imported private-key body. */
  createKey(payload: SshKeyPayload): SshKeySummary {
    const name = requiredKeyName(payload.name)
    const source = payload.source ?? 'path'
    if (source !== 'path' && source !== 'inline') throw new Error('key source must be path or inline')
    const file = this.load()
    const now = Date.now()
    const entry: SshKeyEntry = {
      id: randomUUID(),
      name,
      source,
      ...(source === 'path'
        ? { path: requiredKeyPath(payload.path) }
        : { privateKey: requiredPrivateKey(payload.privateKey) }),
      passphrase: typeof payload.passphrase === 'string' && payload.passphrase !== '' ? payload.passphrase : undefined,
      note: typeof payload.note === 'string' ? payload.note.trim() || undefined : undefined,
      createdAt: now,
      updatedAt: now,
    }
    const nextFile: StoreFile = {
      version: file.version,
      hosts: file.hosts,
      keys: [...(file.keys ?? []), entry],
    }
    this.save(nextFile)
    return this.summarizeKey(entry, nextFile)
  }

  /** Omitted fields and a blank passphrase preserve stored values. */
  updateKey(id: string, patch: SshKeyPayload): SshKeySummary {
    const file = this.load()
    const keys = file.keys ?? []
    const index = keys.findIndex(candidate => candidate.id === id)
    if (index < 0) throw new Error(`managed key '${id}' not found`)
    const entry = keys[index]!
    const nextName = patch.name !== undefined ? requiredKeyName(patch.name) : entry.name
    const nextSource = patch.source ?? entry.source
    if (nextSource !== 'path' && nextSource !== 'inline') throw new Error('key source must be path or inline')
    const nextPath = nextSource === 'path'
      ? (patch.path !== undefined ? requiredKeyPath(patch.path) : entry.source === 'path' ? entry.path : requiredKeyPath(undefined))
      : undefined
    const nextPrivateKey = nextSource === 'inline'
      ? (patch.privateKey !== undefined
        ? requiredPrivateKey(patch.privateKey)
        : entry.source === 'inline' ? entry.privateKey : requiredPrivateKey(undefined))
      : undefined
    const nextPassphrase = patch.passphrase !== undefined
      ? (patch.passphrase === null || patch.passphrase === '' ? undefined : patch.passphrase)
      : entry.passphrase
    const nextNote = patch.note !== undefined
      ? (typeof patch.note === 'string' ? patch.note.trim() || undefined : undefined)
      : entry.note
    const nextEntry: SshKeyEntry = {
      ...entry,
      name: nextName,
      source: nextSource,
      path: nextPath,
      privateKey: nextPrivateKey,
      passphrase: nextPassphrase,
      note: nextNote,
      updatedAt: Date.now(),
    }
    const nextFile: StoreFile = {
      version: file.version,
      hosts: file.hosts,
      keys: keys.map((candidate, candidateIndex) => (candidateIndex === index ? nextEntry : candidate)),
    }
    this.save(nextFile)
    return this.summarizeKey(nextEntry, nextFile)
  }

  /** Delete only the managed reference; host auth.keyPath values remain untouched. */
  deleteKey(id: string): void {
    const file = this.load()
    const keys = file.keys ?? []
    const index = keys.findIndex(candidate => candidate.id === id)
    if (index < 0) throw new Error(`managed key '${id}' not found`)
    const nextFile: StoreFile = {
      version: file.version,
      hosts: file.hosts,
      keys: keys.filter((_, candidateIndex) => candidateIndex !== index),
    }
    this.save(nextFile)
  }

  /** Resolve a transient managed-key selection into the host's runtime key material. */
  resolveManagedKey<T extends HostPayload | Partial<HostPayload>>(payload: T): T {
    if (payload.managedKeyId === undefined) return payload
    if (typeof payload.managedKeyId !== 'string' || payload.managedKeyId === '') throw new Error('managedKeyId must be a non-empty string')
    if (payload.auth !== undefined && payload.auth.kind !== 'key') throw new Error('managedKeyId requires key auth')
    const key = this.load().keys?.find(candidate => candidate.id === payload.managedKeyId)
    if (key === undefined) throw new Error(`managed key '${payload.managedKeyId}' not found`)
    const { managedKeyId: _managedKeyId, ...rest } = payload
    return {
      ...rest,
      auth: {
        ...payload.auth,
        kind: 'key',
        keyPath: key.source === 'path' ? key.path : undefined,
        privateKey: key.source === 'inline' ? key.privateKey : undefined,
        managedKeyId: key.id,
        // An explicit empty passphrase clears stale host credentials when the selected managed key has none.
        passphrase: key.passphrase ?? '',
      },
    } as T
  }

  private summarizeKey(key: SshKeyEntry | StoredKeyEntry, file: StoreFile | StoredStoreFile): SshKeySummary {
    const resolvedPath = key.path === undefined ? undefined : expandHome(key.path)
    const source = key.source ?? 'path'
    const usedBy = file.hosts
      .filter(host => host.auth.kind === 'key' && (host.auth.managedKeyId === key.id
        || (resolvedPath !== undefined && host.auth.keyPath !== undefined && host.auth.keyPath !== '' && expandHome(host.auth.keyPath) === resolvedPath)))
      .map(host => host.alias)
    return {
      id: key.id,
      name: key.name,
      source,
      ...(key.path !== undefined ? { path: key.path } : {}),
      hasPrivateKey: source === 'inline' && key.privateKey !== undefined,
      hasPassphrase: key.passphrase !== undefined && key.passphrase !== '',
      note: key.note,
      exists: source === 'inline' ? key.privateKey !== undefined : resolvedPath !== undefined && existsSync(resolvedPath),
      usedBy,
      createdAt: key.createdAt,
      updatedAt: key.updatedAt,
    }
  }

  /**
   * Import single-pattern Host blocks, expanding Include and preserving
   * ProxyCommand. Skip Match, wildcard, invalid, and existing aliases with a
   * reason; a missing HostName falls back to the pattern.
   */
  importFromSshConfig(): ImportResult {
    const configPath = this.sshConfigOverride ?? sshConfigPath()
    if (!existsSync(configPath)) return { parsed: 0, added: 0, skipped: 0, skippedBlocks: [] }
    const { blocks, skipped } = readSshConfigBlocks(configPath)
    const skippedBlocks: ImportSkipBlock[] = [...skipped]
    const skippedNames = new Set(skipped.map(block => block.name))
    const skip = (name: string, reason: ImportSkipReason): void => {
      if (name === '' || skippedNames.has(name)) return
      skippedNames.add(name)
      skippedBlocks.push({ name, reason })
    }
    const file = this.load()
    const existingAliases = new Set(file.hosts.map(entry => entry.alias))
    const addedEntries: SshHostEntry[] = []
    const now = Date.now()
    for (const block of blocks) {
      const pattern = block.pattern.split(/\s+/)[0]
      if (pattern.includes('*') || pattern.includes('?')) {
        skip(pattern, 'wildcard')
        continue
      }
      if (existingAliases.has(pattern)) {
        skip(pattern, 'existing')
        continue
      }
      // OpenSSH uses the Host pattern as the hostname when HostName is absent.
      const hostName = block.props.hostname !== undefined && block.props.hostname !== ''
        ? block.props.hostname
        : pattern
      const payload: HostPayload = {
        alias: pattern,
        host: hostName,
        port: block.props.port !== undefined ? Number.parseInt(block.props.port, 10) : 22,
        user: block.props.user ?? process.env.USER ?? 'root',
        auth: {
          kind: block.props.identityfile !== undefined
            ? 'key'
            : block.props.identityagent !== undefined && block.props.identityagent.toLowerCase() !== 'none'
              ? 'agent'
              : 'password',
          keyPath: block.props.identityfile,
          password: block.props.password,
          agentPath: block.props.identityagent !== undefined && block.props.identityagent.toLowerCase() !== 'none'
            ? normalizeAgentPath(block.props.identityagent)
            : undefined,
        },
        proxyJump: block.props.proxyjump !== undefined
          ? block.props.proxyjump.split(',').map(hop => hop.trim()).filter(hop => hop !== '')
          : [],
        proxyCommand: block.props.proxycommand,
        description: block.props.description,
        environment: block.props.environment,
        tags: (block.props.tags ?? '').split(',').map(tag => tag.trim()).filter(tag => tag !== ''),
        location: block.props.location,
        forwardAgent: parseForwardAgentValue(block.props.forwardagent),
      }
      try {
        const entry = buildValidatedHostEntry(payload, now)
        existingAliases.add(entry.alias)
        addedEntries.push(entry)
      } catch {

        skip(pattern, 'invalid')
      }
    }
    if (addedEntries.length > 0) {
      const nextFile: StoreFile = {
        version: file.version,
        hosts: [...file.hosts, ...addedEntries],
        ...(file.keys !== undefined ? { keys: file.keys } : {}),
      }
      this.save(nextFile)
    }
    return { parsed: blocks.length, added: addedEntries.length, skipped: skippedBlocks.length, skippedBlocks }
  }

  /** Cache parsed store data by file identity; every save invalidates it. */
  private cache: { mtimeMs: number; size: number; ino: number; file: StoreFile } | undefined

  private load(): StoreFile {
    let stats: { mtimeMs: number; size: number; ino: number }
    try {
      stats = statSync(this.path)
    } catch {
      this.cache = undefined
      return { version: FORMAT_VERSION, hosts: [] }
    }
    if (this.cache !== undefined && this.cache.mtimeMs === stats.mtimeMs && this.cache.size === stats.size && this.cache.ino === stats.ino) {
      return this.cache.file
    }
    const parsed = this.readStored()
    if (parsed === undefined) return { version: FORMAT_VERSION, hosts: [] }
    const hydrated = this.hydrate(parsed)
    if (hydrated.legacy) {
      // A failed migration must not silently keep serving plaintext credentials.
      this.writeStored(this.dehydrate(hydrated.file))
      this.cache = undefined
      return hydrated.file
    }
    this.cache = { mtimeMs: stats.mtimeMs, size: stats.size, ino: stats.ino, file: hydrated.file }
    return hydrated.file
  }

  private readStored(): StoredStoreFile | undefined {
    try {
      const parsed = JSON.parse(readFileSync(this.path, 'utf8')) as StoredStoreFile
      if (typeof parsed !== 'object' || parsed === null || !Array.isArray(parsed.hosts)
        || !parsed.hosts.every(isStoredHostShape)
        || (parsed.keys !== undefined && (!Array.isArray(parsed.keys) || !parsed.keys.every(isStoredKeyShape)))) {
        throw new Error('store file shape invalid')
      }
      return {
        ...parsed,
        hosts: parsed.hosts.map(host => ({
          ...host,
          port: host.port ?? 22,
          proxyJump: Array.isArray(host.proxyJump) ? host.proxyJump : [],
          tags: Array.isArray(host.tags) ? host.tags : [],
        })),
      }
    } catch {
      // Preserve a corrupt store for recovery instead of overwriting it with an empty list.
      this.cache = undefined
      try {
        renameSync(this.path, `${this.path}.corrupt-${Date.now()}`)
      } catch { /* best effort */ }
      return undefined
    }
  }

  private storedHosts(query?: string): StoredHostEntry[] {
    const hosts = this.readStored()?.hosts ?? []
    const needle = query?.trim().toLowerCase()
    if (needle === undefined || needle === '') return [...hosts]
    return hosts.filter(entry => entry.alias.toLowerCase().includes(needle)
      || (entry.description ?? '').toLowerCase().includes(needle)
      || entry.host.toLowerCase().includes(needle)
      || entry.tags.some(tag => tag.toLowerCase().includes(needle)))
  }

  private save(file: StoreFile): void {
    this.writeStored(this.dehydrate(file))
  }

  private hydrate(stored: StoredStoreFile): { file: StoreFile; legacy: boolean } {
    const state = { legacy: false }
    const hosts = stored.hosts.map(host => ({
      ...host,
      auth: {
        ...host.auth,
        password: this.readSecret(host.auth.password, `host:${host.alias}:password`, state),
        passphrase: this.readSecret(host.auth.passphrase, `host:${host.alias}:passphrase`, state),
        privateKey: this.readSecret(host.auth.privateKey, `host:${host.alias}:private-key`, state),
      },
    }))
    const keys = stored.keys?.map(key => ({
      ...key,
      source: key.source ?? 'path',
      passphrase: this.readSecret(key.passphrase, `key:${key.id}:passphrase`, state),
      privateKey: this.readSecret(key.privateKey, `key:${key.id}:private-key`, state),
    }))
    return {
      file: {
        version: FORMAT_VERSION,
        hosts,
        ...(keys !== undefined ? { keys } : {}),
      },
      legacy: state.legacy,
    }
  }

  private dehydrate(file: StoreFile): StoredStoreFile {
    return {
      version: FORMAT_VERSION,
      hosts: file.hosts.map(host => ({
        ...host,
        auth: {
          ...host.auth,
          password: this.writeSecret(host.auth.password, `host:${host.alias}:password`),
          passphrase: this.writeSecret(host.auth.passphrase, `host:${host.alias}:passphrase`),
          privateKey: this.writeSecret(host.auth.privateKey, `host:${host.alias}:private-key`),
        },
      })),
      ...(file.keys !== undefined
        ? {
            keys: file.keys.map(key => ({
              ...key,
              passphrase: this.writeSecret(key.passphrase, `key:${key.id}:passphrase`),
              privateKey: this.writeSecret(key.privateKey, `key:${key.id}:private-key`),
            })),
          }
        : {}),
    }
  }

  private readSecret(value: StoredSecret | undefined, context: string, state: { legacy: boolean }): string | undefined {
    if (value === undefined) return undefined
    if (typeof value === 'string') {
      state.legacy = true
      return value
    }
    if (!isSecretEnvelope(value)) throw new Error('stored SSH secret envelope is invalid')
    return this.vault.decrypt(value, context)
  }

  private writeSecret(value: string | undefined, context: string): SecretEnvelope | undefined {
    return value === undefined ? undefined : this.vault.encrypt(value, context)
  }

  private writeStored(file: StoredStoreFile): void {
    const dir = dirname(this.path)
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 })
    const tmp = `${this.path}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`
    // Keep secrets owner-only, including through the atomic rename.
    try {
      writeFileSync(tmp, JSON.stringify(file, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 })
      renameSync(tmp, this.path)
    } catch (error) {
      try { unlinkSync(tmp) } catch { /* best effort */ }
      throw error
    }
    this.cache = undefined
  }
}


/** Trim an agent path, expand `~`, and resolve the SSH_AUTH_SOCK token. */
export function normalizeAgentPath(agentPath: string | undefined): string | undefined {
  const trimmed = agentPath?.trim()
  if (trimmed === undefined || trimmed === '') return undefined
  if (trimmed === 'SSH_AUTH_SOCK' || trimmed === '$SSH_AUTH_SOCK') {
    const sock = process.env.SSH_AUTH_SOCK
    return sock !== undefined && sock !== '' ? sock : undefined
  }
  return expandHome(trimmed)
}

/** Trim ProxyCommand and treat empty or OpenSSH `none` as an explicit clear. */
export function normalizeProxyCommand(raw: string | undefined): string | undefined {
  const trimmed = raw?.trim()
  if (trimmed === undefined || trimmed === '') return undefined
  if (trimmed.toLowerCase() === 'none') return undefined
  return trimmed
}

/**
 * Enable forwarding only for explicit yes/true/on. Unknown values leave it
 * off without discarding the Host block.
 */
export function parseForwardAgentValue(raw: string | undefined): boolean {
  const value = raw?.trim().toLowerCase()
  return value === 'yes' || value === 'true' || value === 'on'
}

function requiredKeyName(value: string | undefined): string {
  if (typeof value !== 'string' || value.trim() === '') throw new Error('key name is required')
  return value.trim()
}

function requiredKeyPath(value: string | undefined): string {
  if (typeof value !== 'string' || value.trim() === '') throw new Error('key path is required')
  const path = expandHome(value.trim())
  if (!isAbsolute(path)) throw new Error('key path must be absolute')
  return path
}

function privateKeyError(value: string): string | undefined {
  if (Buffer.byteLength(value, 'utf8') > MAX_PRIVATE_KEY_BYTES) return 'private key is too large'
  if (!/^-----BEGIN (?:[A-Z0-9]+ )?PRIVATE KEY-----/.test(value)) return 'private key must be PEM or OpenSSH encoded'
  return undefined
}

function normalizePrivateKey(value: string | undefined): string | undefined {
  const trimmed = value?.trim()
  if (trimmed === undefined || trimmed === '') return undefined
  const error = privateKeyError(trimmed)
  if (error !== undefined) throw new Error(error)
  return trimmed
}

function requiredPrivateKey(value: string | null | undefined): string {
  const key = normalizePrivateKey(typeof value === 'string' ? value : undefined)
  if (key === undefined) throw new Error('private key is required')
  return key
}


export function expandHome(path: string): string {
  if (path === '~') return homedir()
  if (path.startsWith('~/')) return join(homedir(), path.slice(2))
  return path
}
