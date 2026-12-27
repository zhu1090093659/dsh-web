# Agent Note: Explicit file-backed SSH master key for headless hosts

Status: implemented

## Problem

Headless Linux containers and CI hosts may have no Secret Service even though SSH credentials must persist across restarts. The earlier boundary in [SSH metadata stays readable without the system keychain](../bug-fix/2026-12-10-ssh-metadata-without-keychain.md) intentionally kept credential operations closed and did not select a new root-secret trust model as a side effect of a keychain failure. Operators need a deliberate way to choose file-backed master-key storage on those hosts.

## Decision

`dsh-ssh` continues to use the operating system keychain by default, and keychain errors never trigger automatic fallback. Only the exact environment value `DSH_SSH_MASTER_KEY_FALLBACK=file` selects a file-backed `SecretKeyStore` for the default host store.

In that mode the 32-byte master key is stored as canonical base64 at `$DSH_HOME/dsh-ssh.master-key`. Its directory is created with mode 0700 and the key with mode 0600; creation writes a random temporary sibling and renames it atomically, removing the temporary file on failure. Missing files return `null` for first-use creation, while malformed content and IO failures carry file-specific errors instead of a misleading system-keychain wrapper.

The default Linux error preserves its original cause and offers both repairs: start a usable Secret Service keyring daemon, or explicitly select file mode. Public metadata readers still avoid master-key access, decryption, and legacy migration.

Changing backends does not migrate or rewrite existing ciphertext. A credential encrypted by the other backend cannot be decrypted until it is entered again; no replacement key is created over an existing encrypted secret.

## Alternatives considered

Automatic fallback after a keychain error would make a credential read silently change the root-secret trust model and could strand existing ciphertext behind a different master key. File storage therefore requires an explicit operator choice.

Storing plaintext credentials, placing the master key in the host configuration, or using Linux keyutils would expose the root secret or lose it after reboot. The explicit backend keeps AES-256-GCM ciphertext and uses a persistent owner-only file instead.

Requiring Secret Service on every host preserves the original security boundary but leaves containers with no credential path. The metadata-only boundary from the [earlier note](../bug-fix/2026-12-10-ssh-metadata-without-keychain.md) remains intact, while this explicit mode covers operators who accept filesystem-backed key protection.

## Consequences

Opted-in headless hosts can persist and reopen passwords, key passphrases, and imported private-key bodies across process restarts. Hosts that do not opt in retain the OS-keychain model and its failure behavior.

File mode protects the root key only through filesystem ownership and host access controls. Any principal that can read the DSH home directory and ciphertext may recover credentials, so operators must protect `$DSH_HOME` and the same-user boundary on that host.

Regression coverage pins exact-value opt-in, default non-fallback behavior, owner-only atomic writes, missing and malformed files, authenticated reopen, cause preservation, file-specific errors, and non-migration across backend switches.
