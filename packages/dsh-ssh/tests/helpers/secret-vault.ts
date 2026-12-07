import { KeyringSecretVault, type SecretKeyStore } from '../../src/secret-vault.ts'

export function memorySecretKeyStore(): SecretKeyStore {
  let value: string | null = null
  return {
    read: () => value,
    write: (next) => { value = next },
  }
}

export function createTestSecretVault(store: SecretKeyStore = memorySecretKeyStore()): KeyringSecretVault {
  return new KeyringSecretVault(store)
}
