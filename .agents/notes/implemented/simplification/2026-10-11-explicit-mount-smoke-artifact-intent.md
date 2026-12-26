# Agent Note: Make mount-smoke artifact intent explicit

Status: implemented

## Problem

The mount smoke previously mixed two different questions into one hybrid default. CI needs to mount the artifacts of the checkout under test, while a release must prove that consumers can install and mount what npm actually serves. Without `FAMILY_TGZS_DIR`, `scripts/e2e-mount.sh` packed the local aggregate and `scripts/e2e-mount-rewrite` probed registry versions and silently packed workspace tarballs for family dependencies it judged unpublished. A green hybrid run therefore could not prove either a complete checkout build or a complete published family, and on the release pipeline it hid missing registry dependencies behind local `file:` tarballs.

## Decision

`scripts/e2e-mount.sh` has exactly two explicit intents selected by `FAMILY_TGZS_DIR`, and it prints the chosen intent before mounting. A non-empty `FAMILY_TGZS_DIR` selects checkout intent: the script packs the aggregate into an owned scratch directory, runs `scripts/e2e-mount-rewrite --family-dir` against the caller's tarball directory, and mounts the rewritten aggregate tarball in one scratch home. An empty `FAMILY_TGZS_DIR` selects registry intent: the script never packs checkout packages and never calls the rewriter, and instead installs published packages directly from the registry with `dsh plugin`.

`scripts/e2e-mount-rewrite` retains only the family-directory rewrite path. It no longer probes npm versions, resolves ranges against published version lists, or packs workspace directories. Without `--family-dir` it leaves `package.json` byte-identical and reports that registry intent leaves dependencies unchanged; with `--family-dir` it rewrites in-repository family dependencies to patched scratch copies, keeps external satellite packages on the registry, fails when a workspace tarball is missing, preserves caller tarballs read-only, and keeps recursive nested rewrite, cache and cycle guards.

Registry intent runs two lanes in separate scratch homes, with tarball integrity rules and legacy handling owned by [release registry integrity and legacy verification](../process/2026-12-26-release-registry-integrity-and-legacy-verify.md) and the preserved CI checkout split owned by [plugin-mount local tarballs](../testing/2026-09-23-plugin-mount-smoke-local-tarballs.md). CI `plugin-mount` keeps its pack step and passes `FAMILY_TGZS_DIR`; release `verify-release` passes `RELEASE_VERSION` and runs registry intent.

## Alternatives considered

Keeping the hybrid auto fallback as the default was rejected because its success depends on publication timing: a missing or stale registry dependency is masked by a freshly packed workspace tarball, so a release can create a GitHub Release for packages consumers cannot install together.

Making every smoke checkout-only was rejected because release verification exists to prove npm consumers can install the published aggregate and its pinned satellite dependencies, which do not belong to this checkout's workspace pack set.

Adding a third strict-registry flag while keeping auto mode was rejected because it preserves the registry-probe and workspace-packer lifecycle alongside the new path. Removing auto mode gives the smoke one intent branch and deletes the ambiguous selection policy rather than relocating it.

## Consequences

Local `bash scripts/e2e-mount.sh` without `FAMILY_TGZS_DIR` tests online registry packages (the published `dist-tags.latest` by default, or `RELEASE_VERSION` when supplied). Running against unpublished checkout changes requires building and packing `FAMILY_TGZS_DIR`, which is the explicit contract CI `plugin-mount` already follows.

The `NPM_PUBLISH_ENABLED='false'` pause mode cannot make `verify-release` mount an unpublished tag through implicit workspace fallback, because that fallback is removed; pausing npm publication requires choosing an explicit checkout tarball lane for verification. The rewriter unit tests cover byte-identical registry-intent input and the family-directory contracts, and `scripts/e2e-mount.test.mjs` pins the no-pack/no-rewrite boundary of the registry lane.
