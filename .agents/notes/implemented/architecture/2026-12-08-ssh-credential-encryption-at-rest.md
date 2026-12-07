# Agent Note: SSH credentials encrypted at rest

Status: implemented

## Problem

`dsh-ssh` persisted passwords, key passphrases and, after private-key import, key bodies as plaintext in `$DSH_HOME/dsh-ssh.json`. File mode 0600 protects against other local users but not a copied backup, a synced home directory, malware running as the same user, or an accidental paste of the file. The store is synchronous and is read during connection setup, so requiring interactive unlock on every connection would break exec, PTY, SFTP, tunnel and cluster entry points alike.

## Decision

- Secrets are encrypted before serialization with AES-256-GCM. A 32-byte random master key is stored in the operating-system keychain through `@napi-rs/keyring` (Windows Credential Manager, macOS Keychain, Linux Secret Service), under service `dsh-ssh` and account `master-key-v1`. The config file contains only `{ version: 1, algorithm: 'aes-256-gcm', iv, tag, ciphertext }` envelopes.
- Every encryption uses a fresh 12-byte IV. The associated data binds a secret to its owner and field (`host:<alias>:password`, `host:<alias>:passphrase`, `host:<alias>:private-key`, `key:<id>:passphrase`, `key:<id>:private-key`), so swapping two ciphertexts fails authentication.
- `HostStore` keeps its synchronous API and receives a `SecretVault`; production uses `KeyringSecretVault`, tests inject an in-memory key store. The store format moves to version 2. On first read, string secrets in an older document are hydrated, encrypted, and atomically rewritten. A migration, decryption or keychain failure propagates instead of serving plaintext or overwriting the file.
- An existing encrypted document never creates a replacement master key. Missing or locked keychain state fails the credential-bearing operation. The Linux entry requires the Secret Service store because the kernel keyutils fallback does not survive a reboot.
- Managed keys can be path-backed or import a PEM / OpenSSH private-key body (at most 48 KiB). Only the imported body and passphrase are encrypted; a path-backed key still stats the file and never copies its contents. Browser projections expose source and presence flags, never passphrases or bodies. `managedKeyId` is resolved Host-side into `auth.keyPath` or `auth.privateKey` before validation.
- Connection setup prefers an imported `auth.privateKey`; otherwise it reads the configured local path as before. Passwords and passphrases reach the same ssh2 fields after decryption. The agent and cross-plugin service projections remain secret-free.

## Testing

- `tests/secret-vault.test.ts` covers plaintext migration, absence of plaintext after import, context-bound ciphertext, unavailable-keychain refusal without rewriting or creating a key, and keychain write failure leaving no config file.
- Store and managed-key tests cover encrypted round trips, imported-key resolution, secret-free summaries, legacy files and passphrase preservation.
- The full dsh-ssh suite injects the in-memory vault into every store construction, keeping the real OS keychain out of CI.

## Alternatives considered

- Storing a master key in another file beside the store: rejected because copying the home directory would copy both halves, so it adds no protection over plaintext.
- Asking for a master password on every DSH restart: rejected because the plugin has no interactive unlock surface suitable for background exec, PTY, SFTP and tunnel reconnects; a locked keychain already produces an explicit recoverable error.
- Putting every password and private key directly into a keychain entry: rejected because Windows Credential Manager limits one credential blob to about 2.5 KiB, which cannot hold typical private keys; encrypting one blob per field avoids that limit.
- Continuing to store passphrases in plaintext while encrypting only passwords: rejected because a passphrase unlocks the private key, so it is credential material of equal value.

## Consequences

- A copied `dsh-ssh.json` no longer reveals SSH credentials without the OS keychain entry.
- Users who move the store to another machine must also provision the `dsh-ssh/master-key-v1` keychain entry, or re-enter credentials after a failed decryption; the plugin does not silently reset the store.
- The keychain must be available and unlocked when a credential-bearing operation runs. Host listing still works, but encrypted reads fail with a named keychain error.
- Backups of the keychain entry and the store remain a matched pair; losing either half makes the encrypted secrets unrecoverable.

## Related

- [SSH managed local key references](../feature/2026-11-20-ssh-managed-keys.md) owns managed-key selection and reference semantics; this note extends its storage shape with imported bodies and encrypted passphrases.
