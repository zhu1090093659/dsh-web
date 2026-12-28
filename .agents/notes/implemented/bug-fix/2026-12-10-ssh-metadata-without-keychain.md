# Agent Note: SSH metadata stays readable without the system keychain

Status: implemented

## Problem

`dsh-ssh` stores credentials behind a system-keychain master key. On a headless Linux host without Secret Service, opening the keyring backend fails. Secret-free inventory surfaces still went through the credential-bearing store loader, so a legacy plaintext migration or ciphertext decryption could make host listing, service lookup, managed-key listing, and cluster target selection fail even though those surfaces need no credential material.

## Decision

Public inventory reads parse the stored public fields directly. `HostStore.listSummaries()`, `findSummary()`, `listPanelSummaries()`, and `listKeys()` never open the keychain, decrypt a secret, or migrate a legacy store. `SshEngine.list()` and `find()`, the host-panel GET route, `dshSsh.hosts.*`, and cluster target selection use those metadata readers. Credential-bearing reads and writes that must preserve or encrypt credential material keep the existing `load()` path: a legacy store migrates atomically on the first credential-bearing read, and unavailable keychain, migration, or decryption failures stop that operation without rewriting the file or creating a replacement key. Secret-free writes on a store with no credential material do not open the keychain. Mutations that would need to preserve a legacy plaintext secret are intentionally absent; that store is not rewritten without a usable keychain.

Linux keychain failures append an explicit Secret Service requirement and the file-mode opt-in to the wrapped platform error. The hint states that host metadata remains readable while stored credentials cannot be used.

## Alternatives considered

Serving legacy plaintext credentials when the keychain is unavailable would restore remote operations on headless hosts, but it would silently weaken the encryption contract and expose credentials to every later reader. The package keeps credential operations fail-closed.

Creating a file-backed replacement master key would make headless operation possible, but it would move the root secret out of the system keychain and change the package's security model. That requires a separate product and security decision, not a regression repair. The explicit operator-controlled exception is recorded in [Explicit file-backed SSH master key for headless hosts](../feature/2026-12-27-ssh-explicit-file-master-key.md); automatic fallback remains rejected.

Catching keychain failures inside the generic `load()` path would make every caller appear healthy while leaving credentials unusable. Separating metadata readers from credential readers keeps the failure boundary explicit and testable.

## Consequences

Host inventory remains available on a host without Secret Service, including legacy plaintext stores. The file is not migrated by metadata reads. Remote execution, transfer, terminal, tunnel, and writes that preserve or encrypt credential material still fail with a diagnosable keychain error until a working Secret Service is available or the operator explicitly selects file mode. `keyReady` and managed-key presence continue to describe stored material, not proof that the selected backend can currently unlock it.

Regression tests cover legacy and encrypted stores with a vault that rejects every credential operation: metadata reads succeed, the file remains byte-identical, and a credential-bearing read fails.
