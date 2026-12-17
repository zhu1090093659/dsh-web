# Agent Note: LiangShen optional orchestration follows the host installation

Status: implemented

## Problem

Harness master after 0.3.0-rc.4 removes the Workflow and Ralph package manifests while stale build output may remain on disk. The bundled LiangShen composition declares both rows, so the preset mount rejects new Sessions when those packages can no longer resolve. Resolving them from this repository would incorrectly select the rc.4 development dependencies and preserve the broken declaration.

## Decision

The declaration reconciles optional orchestration recursively against the running Host. It resolves each package through the Host base URL and entry script, keeps Workflow and Ralph when they are present, and omits them when they are absent. Delegation, `run_code`, presentation selection, and the persona stay unchanged.

The package README states the user-visible rule: the workflow tool stays private, Workflow and Ralph remain conditional, and Session creation does not depend on those optional engines.

## Alternatives considered

Disabling Workflow and Ralph unconditionally would remove working capabilities from rc.4 installations that still ship them. Resolving only through `import.meta.resolve` from this package would select the development closure and repeat the failed mount. Letting the registry report the invalid preset would expose the upstream removal but leave every new LiangShen Session unusable.

## Consequences

Current source checkouts can create LiangShen Sessions after Workflow and Ralph are removed. Hosts that still provide those packages keep the original rows and behavior. The composition parser and shipped YAML remain the source of the base declaration; filtering happens at registration and does not rewrite the preset files.

## Testing

The composition specs cover complete rows when every optional package exists and recursive omission when all three orchestration packages are absent. The package typecheck and build pass, with 27 test files and 512 tests passing. A real Headless profile created Session `session-94ec7539-fba7-4d60-81df-cef049cfc6c6` without a Workflow, Ralph, or invalid-preset error.
