import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { Entry } from '@napi-rs/keyring'
import { dshHome } from './dsh-home.ts'

const KEYRING_SERVICE = 'dsh-ssh'
const KEYRING_ACCOUNT = 'master-key-v1'
const KEY_BYTES = 32
const IV_BYTES = 12
const TAG_BYTES = 16
const MASTER_KEY_FILE = 'dsh-ssh.master-key'
const FILE_MASTER_KEY_ERROR = 'dsh-ssh master key file'

export const MASTER_KEY_FALLBACK_ENV = 'DSH_SSH_MASTER_KEY_FALLBACK'

export interface SecretEnvelope {
  version: 1
  algorithm: 'aes-256-gcm'
  iv: string
  tag: string
  ciphertext: string
}

export interface SecretKeyStore {
  read(): string | null
  write(value: string): void
}

export interface SecretVault {
  encrypt(value: string, context: string): SecretEnvelope
  decrypt(envelope: SecretEnvelope, context: string): string
}

export function isSecretEnvelope(value: unknown): value is SecretEnvelope {
  if (typeof value !== 'object' || value === null) return false
  const envelope = value as Record<string, unknown>
  return envelope.version === 1
    && envelope.algorithm === 'aes-256-gcm'
    && typeof envelope.iv === 'string'
    && typeof envelope.tag === 'string'
    && typeof envelope.ciphertext === 'string'
}

function systemSecretKeyStore(): SecretKeyStore {
  let entry: Entry | undefined
  // Construct lazily so metadata-only readers never touch the platform keychain.
  const open = (): Entry => {
    entry ??= new Entry(KEYRING_SERVICE, KEYRING_ACCOUNT, process.platform === 'linux'
      ? { linux: { store: 'secret-service' } }
      : undefined)
    return entry
  }
  return {
    read: () => open().getPassword(),
    write: (value) => { open().setPassword(value) },
  }
}

export function usesFileFallback(): boolean {
  return process.env[MASTER_KEY_FALLBACK_ENV] === 'file'
}

function fileMasterKeyFailure(action: string, error: unknown, path: string): Error {
  const message = error instanceof Error ? error.message : String(error)
  return new Error(`${FILE_MASTER_KEY_ERROR} ${action} failed for ${path}: ${message}`, { cause: error })
}

function isFileMasterKeyError(error: unknown): boolean {
  return error instanceof Error && error.message.startsWith(FILE_MASTER_KEY_ERROR)
}

export function fileSecretKeyStore(path: string = join(dshHome(), MASTER_KEY_FILE)): SecretKeyStore {
  return {
    read: () => {
      let encoded: string
      try {
        encoded = readFileSync(path, 'utf8')
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
        throw fileMasterKeyFailure('read', error, path)
      }
      const decoded = Buffer.from(encoded, 'base64')
      if (decoded.length !== KEY_BYTES || decoded.toString('base64') !== encoded) {
        throw new Error(`${FILE_MASTER_KEY_ERROR} ${path} does not contain a valid base64 master key`)
      }
      return encoded
    },
    write: (value) => {
      const tmp = `${path}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`
      try {
        mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
        writeFileSync(tmp, value, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
        renameSync(tmp, path)
      } catch (error) {
        try { unlinkSync(tmp) } catch { /* best effort */ }
        throw fileMasterKeyFailure('write', error, path)
      }
    },
  }
}

export function resolveSecretKeyStore(systemStore: SecretKeyStore = systemSecretKeyStore()): SecretKeyStore {
  return usesFileFallback() ? fileSecretKeyStore() : systemStore
}

export function keyringFailure(action: string, error: unknown, platform: string = process.platform): Error {
  const message = error instanceof Error ? error.message : String(error)
  const hint = platform === 'linux'
    ? '; dsh-ssh needs the Linux Secret Service for stored credentials; start a Secret Service keyring daemon or explicitly set DSH_SSH_MASTER_KEY_FALLBACK=file for file-backed master key storage (host metadata remains readable)'
    : ''
  return new Error(`system keychain ${action} failed: ${message}${hint}`, { cause: error })
}

export class KeyringSecretVault implements SecretVault {
  private key: Buffer | undefined

  constructor(private readonly store: SecretKeyStore = systemSecretKeyStore()) {}

  encrypt(value: string, context: string): SecretEnvelope {
    const iv = randomBytes(IV_BYTES)
    const cipher = createCipheriv('aes-256-gcm', this.masterKey(true), iv)
    cipher.setAAD(Buffer.from(context, 'utf8'))
    const ciphertext = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()])
    return {
      version: 1,
      algorithm: 'aes-256-gcm',
      iv: iv.toString('base64'),
      tag: cipher.getAuthTag().toString('base64'),
      ciphertext: ciphertext.toString('base64'),
    }
  }

  decrypt(envelope: SecretEnvelope, context: string): string {
    const iv = Buffer.from(envelope.iv, 'base64')
    const tag = Buffer.from(envelope.tag, 'base64')
    if (iv.length !== IV_BYTES || tag.length !== TAG_BYTES) {
      throw new Error('stored SSH secret envelope is invalid')
    }
    try {
      const decipher = createDecipheriv('aes-256-gcm', this.masterKey(false), iv)
      decipher.setAAD(Buffer.from(context, 'utf8'))
      decipher.setAuthTag(tag)
      return Buffer.concat([decipher.update(Buffer.from(envelope.ciphertext, 'base64')), decipher.final()]).toString('utf8')
    } catch (error) {
      if (isFileMasterKeyError(error)) throw error
      if (error instanceof Error && error.message.startsWith('system keychain')) throw error
      throw new Error('stored SSH secret cannot be decrypted; re-enter it or restore the system keychain master key', { cause: error })
    }
  }

  private masterKey(create: boolean): Buffer {
    if (this.key !== undefined) return this.key
    let encoded: string | null
    try {
      encoded = this.store.read()
    } catch (error) {
      if (isFileMasterKeyError(error)) throw error
      throw keyringFailure('read', error)
    }
    if (encoded === null) {
      if (!create) throw new Error('system keychain has no dsh-ssh master key; stored SSH secrets cannot be decrypted')
      const created = randomBytes(KEY_BYTES)
      try {
        this.store.write(created.toString('base64'))
      } catch (error) {
        if (isFileMasterKeyError(error)) throw error
        throw keyringFailure('write', error)
      }
      this.key = created
      return created
    }
    const decoded = Buffer.from(encoded, 'base64')
    if (decoded.length !== KEY_BYTES || decoded.toString('base64') !== encoded) {
      throw new Error('system keychain contains an invalid dsh-ssh master key')
    }
    this.key = decoded
    return decoded
  }
}
