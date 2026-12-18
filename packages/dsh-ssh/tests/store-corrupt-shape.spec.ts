import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { HostStore } from '../src/store.ts'
import { createTestSecretVault } from './helpers/secret-vault.ts'

describe('SSH host store corrupt inner entry handling', () => {
  it('operator listing a store with a malformed host entry gets empty lists and a preserved corrupt backup', () => {
    // Given a valid JSON store whose single host entry lacks host, user and auth
    const dir = mkdtempSync(join(tmpdir(), 'dsh-ssh-corrupt-entry-'))
    const storeFile = join(dir, 'hosts.json')
    const raw = JSON.stringify({ version: 2, hosts: [{ alias: 'a' }] })
    writeFileSync(storeFile, raw)
    const store = new HostStore(storeFile, join(dir, 'missing-config'), createTestSecretVault())
    try {
      // When reading both the full and secret-free host lists
      expect(store.list()).toEqual([])
      expect(store.listSummaries()).toEqual([])
      // Then the malformed file was moved aside intact instead of crashing or being overwritten
      const backups = readdirSync(dir).filter(name => name.startsWith('hosts.json.corrupt-'))
      expect(backups).toHaveLength(1)
      expect(readFileSync(join(dir, backups[0]!), 'utf8')).toBe(raw)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
