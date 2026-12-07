import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { HostPayload } from '../src/protocol.ts'
import { HostStore } from '../src/store.ts'
import { createTestSecretVault, memorySecretKeyStore } from './helpers/secret-vault.ts'

const PRIVATE_KEY = '-----BEGIN OPENSSH PRIVATE KEY-----\nfixture-only\n-----END OPENSSH PRIVATE KEY-----'

function makeStore(): { store: HostStore; keyStore: ReturnType<typeof memorySecretKeyStore>; path: string } {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-ssh-vault-'))
  const path = join(dir, 'hosts.json')
  const keyStore = memorySecretKeyStore()
  return { store: new HostStore(path, join(dir, 'ssh-config'), createTestSecretVault(keyStore)), keyStore, path }
}

const passwordHost: HostPayload = {
  alias: 'web-01',
  host: '192.0.2.10',
  user: 'root',
  auth: { kind: 'password', password: 'plaintext-password' },
}

describe('encrypted SSH store', () => {
  it('user with a legacy plaintext store gets ciphertext after the first read', () => {
    // Given an older store holding password and key-passphrase strings
    const { store, path } = makeStore()
    writeFileSync(path, JSON.stringify({
      version: 1,
      hosts: [{ ...passwordHost, port: 22, proxyJump: [], tags: [], createdAt: 1, updatedAt: 1 }],
      keys: [{ id: 'key-1', name: 'Legacy work key', path: '/keys/work', passphrase: 'old-passphrase', createdAt: 1, updatedAt: 1 }],
    }, null, 2))

    // When the store is read through the encrypted path
    expect(store.find('web-01')?.auth.password).toBe('plaintext-password')

    // Then the file was rewritten as version 2 with no plaintext left behind
    const migrated = readFileSync(path, 'utf8')
    expect(JSON.parse(migrated).version).toBe(2)
    expect(migrated).not.toContain('plaintext-password')
    expect(migrated).not.toContain('old-passphrase')
    expect(store.listKeys()[0]).toMatchObject({ source: 'path', hasPassphrase: true, hasPrivateKey: false })
  })

  it('user importing a private key gets encrypted host auth without a plaintext body', () => {
    // Given a managed key created from an imported PEM / OpenSSH body
    const { store, path } = makeStore()
    const key = store.createKey({ name: 'Imported key', source: 'inline', privateKey: PRIVATE_KEY, passphrase: 'key-passphrase' })

    // When a host selects that managed key
    const entry = store.create(store.resolveManagedKey({ ...passwordHost, managedKeyId: key.id, auth: { kind: 'key', keyPath: '/ignored' } }))

    // Then runtime auth carries the body while the stored file carries only ciphertext
    expect(entry.auth).toMatchObject({ kind: 'key', privateKey: PRIVATE_KEY, managedKeyId: key.id, passphrase: 'key-passphrase' })
    expect(key).toMatchObject({ source: 'inline', hasPrivateKey: true, hasPassphrase: true })
    const stored = readFileSync(path, 'utf8')
    expect(stored).not.toContain(PRIVATE_KEY)
    expect(stored).not.toContain('key-passphrase')
    expect(stored).not.toContain('fixture-only')
  })

  it('operator swapping ciphertext between host fields gets an authentication failure', () => {
    // Given two hosts and their encrypted password envelopes on disk
    const { store, keyStore, path } = makeStore()
    store.create(passwordHost)
    store.create({ ...passwordHost, alias: 'web-02', auth: { kind: 'password', password: 'other-password' } })
    const stored = JSON.parse(readFileSync(path, 'utf8')) as { hosts: Array<{ auth: Record<string, unknown> }> }
    // When the two ciphertexts are exchanged
    const first = stored.hosts[0]!.auth.password
    stored.hosts[0]!.auth.password = stored.hosts[1]!.auth.password
    stored.hosts[1]!.auth.password = first
    writeFileSync(path, JSON.stringify(stored, null, 2))

    // Then the swapped field cannot be decrypted under its new host context
    const reloaded = new HostStore(path, undefined, createTestSecretVault(keyStore))
    expect(() => reloaded.find('web-01')).toThrow(/cannot be decrypted/)
  })

  it('user with an unavailable keychain gets a refusal instead of a replacement key', () => {
    // Given an encrypted store whose master key is absent from this keychain
    const { store, path } = makeStore()
    store.create(passwordHost)
    const encrypted = readFileSync(path, 'utf8')
    const emptyKeyStore = memorySecretKeyStore()
    const reloaded = new HostStore(path, undefined, createTestSecretVault(emptyKeyStore))

    // When a credential-bearing read runs
    // Then it fails, keeps the ciphertext and creates no key
    expect(() => reloaded.find('web-01')).toThrow(/no dsh-ssh master key/)
    expect(readFileSync(path, 'utf8')).toBe(encrypted)
    expect(emptyKeyStore.read()).toBeNull()
  })

  it('user with a rejecting keychain gets no plaintext config file', () => {
    // Given a keychain that refuses to store the new master key
    const dir = mkdtempSync(join(tmpdir(), 'dsh-ssh-vault-failure-'))
    const path = join(dir, 'hosts.json')
    const store = new HostStore(path, undefined, createTestSecretVault({
      read: () => null,
      write: () => { throw new Error('keychain locked') },
    }))

    // When the host is saved
    // Then the encrypted write fails before any file exists
    expect(() => store.create(passwordHost)).toThrow(/system keychain write failed: keychain locked/)
    expect(existsSync(path)).toBe(false)
  })
})
