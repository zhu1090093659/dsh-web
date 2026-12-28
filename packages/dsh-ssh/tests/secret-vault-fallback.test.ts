import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Entry } from '@napi-rs/keyring'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { fileSecretKeyStore, KeyringSecretVault, MASTER_KEY_FALLBACK_ENV, resolveSecretKeyStore, usesFileFallback } from '../src/secret-vault.ts'
import { memorySecretKeyStore } from './helpers/secret-vault.ts'

function makeHome(): { home: string; masterPath: string } {
  const root = mkdtempSync(join(tmpdir(), 'dsh-ssh-file-vault-'))
  const home = join(root, 'dsh-home')
  return { home, masterPath: join(home, 'dsh-ssh.master-key') }
}

afterEach(() => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

describe('explicit file-backed SSH master key', () => {
  it('operator enables file storage only with the exact file value', () => {
    // Given unset, empty, padded, and unrelated fallback values
    for (const value of [undefined, '', 'true', 'FILE', ' file ']) {
      vi.stubEnv(MASTER_KEY_FALLBACK_ENV, value)

      // When the opt-in is evaluated
      // Then none of those values selects file storage
      expect(usesFileFallback()).toBe(false)
    }
  })

  it('operator opting in gets an atomic owner-only key file without temporary leftovers', () => {
    // Given an explicit file fallback and a fresh DSH_HOME
    const { home, masterPath } = makeHome()
    vi.stubEnv(MASTER_KEY_FALLBACK_ENV, 'file')
    vi.stubEnv('DSH_HOME', home)
    const vault = new KeyringSecretVault(resolveSecretKeyStore())

    // When the first credential creates the master key
    const envelope = vault.encrypt('fixture-password', 'host:web-01')

    // Then the key is private, atomic, and reusable without exposing the credential
    expect(vault.decrypt(envelope, 'host:web-01')).toBe('fixture-password')
    expect(existsSync(masterPath)).toBe(true)
    expect(readdirSync(home)).toEqual(['dsh-ssh.master-key'])
    expect(readFileSync(masterPath, 'utf8')).not.toContain('fixture-password')
    if (process.platform !== 'win32') {
      expect(statSync(home).mode & 0o777).toBe(0o700)
      expect(statSync(masterPath).mode & 0o777).toBe(0o600)
    }
  })

  it('operator without an existing key file gets null without creating storage', () => {
    // Given a file store whose DSH_HOME does not exist yet
    const { home, masterPath } = makeHome()

    // When the master key is read
    const value = fileSecretKeyStore(masterPath).read()

    // Then absence is reported without creating a directory or replacement key
    expect(value).toBeNull()
    expect(existsSync(masterPath)).toBe(false)
    expect(existsSync(home)).toBe(false)
  })

  it('operator with malformed key content gets a file-specific refusal', () => {
    // Given a key file containing invalid base64 key material
    const { home, masterPath } = makeHome()
    mkdirSync(home, { recursive: true })
    writeFileSync(masterPath, 'not-a-valid-master-key')
    const vault = new KeyringSecretVault(fileSecretKeyStore(masterPath))

    // When a credential operation reads the malformed key
    let failure: unknown
    try { vault.encrypt('fixture-password', 'host:web-01') } catch (error) { failure = error }

    // Then the error names the file instead of claiming a system keychain failure
    expect(failure).toBeInstanceOf(Error)
    expect((failure as Error).message).toBe(`dsh-ssh master key file ${masterPath} does not contain a valid base64 master key`)
    expect((failure as Error).message).not.toContain('system keychain')
    expect(readFileSync(masterPath, 'utf8')).toBe('not-a-valid-master-key')
  })

  it('operator reopens credentials with the same key and authenticated context', () => {
    // Given an encrypted credential backed by the file store
    const { masterPath } = makeHome()
    const store = fileSecretKeyStore(masterPath)
    const envelope = new KeyringSecretVault(store).encrypt('fixture-password', 'host:web-01')

    // When another vault instance opens the same file
    const reopened = new KeyringSecretVault(fileSecretKeyStore(masterPath))

    // Then the credential decrypts only with its original authenticated context
    expect(reopened.decrypt(envelope, 'host:web-01')).toBe('fixture-password')
    expect(() => reopened.decrypt(envelope, 'host:web-02')).toThrow(/cannot be decrypted/)
  })

  it('operator switching backends does not migrate or rewrite existing ciphertext', () => {
    // Given ciphertext encrypted by a different master-key backend
    const { masterPath } = makeHome()
    const envelope = new KeyringSecretVault(memorySecretKeyStore()).encrypt('fixture-password', 'host:web-01')
    const before = JSON.stringify(envelope)
    const switched = new KeyringSecretVault(fileSecretKeyStore(masterPath))

    // When the other backend attempts to decrypt the ciphertext
    // Then it fails closed without creating a replacement key or changing the envelope
    expect(() => switched.decrypt(envelope, 'host:web-01')).toThrow(/master key/)
    expect(existsSync(masterPath)).toBe(false)
    expect(JSON.stringify(envelope)).toBe(before)
  })

  it('operator without file opt-in keeps a failing system keychain on the system path', () => {
    // Given an unavailable system keychain and no explicit fallback
    const { home, masterPath } = makeHome()
    vi.stubEnv(MASTER_KEY_FALLBACK_ENV, undefined)
    vi.stubEnv('DSH_HOME', home)
    vi.spyOn(Entry.prototype, 'getPassword').mockImplementation(() => { throw new Error('keychain offline') }) // test-standards-allow: avoid reading or changing the host's real OS keychain

    // When the default store is resolved and read
    // Then it remains the system store and does not create a file fallback
    expect(() => resolveSecretKeyStore().read()).toThrow('keychain offline')
    expect(existsSync(masterPath)).toBe(false)
    expect(existsSync(home)).toBe(false)
  })

  it('operator sees file IO failures without a misleading keychain wrapper', () => {
    // Given a key path occupied by a directory
    const { masterPath } = makeHome()
    mkdirSync(masterPath, { recursive: true })

    // When the file store attempts to read that invalid path
    let failure: unknown
    try { fileSecretKeyStore(masterPath).read() } catch (error) { failure = error }

    // Then the original IO failure stays on the file-store path
    expect(failure).toBeInstanceOf(Error)
    expect((failure as Error).message).toMatch(/^dsh-ssh master key file read failed/)
    expect((failure as Error).message).not.toContain('system keychain')
  })
})
