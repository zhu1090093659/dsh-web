# Agent Note: Expose dsh-agents settings through the family bridge

Status: implemented

## Problem

In [#2151](https://github.com/zhu1090093659/dsh-web/issues/2151), toggling the Agents announcement switch in Web settings failed with a save error. The Agents card binds the `dsh-agents` namespace through the family settings bridge, but the bridge allowlist and alias table did not know that namespace. A registered `web-ui-agents` profile row therefore produced no served namespace, and writes were rejected as `settings-not-exposed`.

## Decision

The allowlist adds `dsh-agents` to `FAMILY_NAMESPACES` and maps the `dsh-agents` package/plugin identity to that same namespace. The default allowlist then includes it when the Host settings seam reports it registered, and `servedNamespaces` traces the `@linxin666/dsh-agents` profile row (including the aggregate `web-ui-agents` entry) to its row id. Reads and writes keep the existing allowlist intersection and revision checks; a write to `dsh-agents` is persisted through the resolved profile entry id.

## Alternatives considered

Hardcoding an exception inside the bridge handlers was rejected because package identity resolution already belongs in `src/allowlist.ts` and a second mapping would drift.

Exposing every registered namespace by default was rejected because the bridge is a deliberate exposure boundary over the Host settings service.

Disabling the Agents control when the namespace is missing was rejected as a workaround: the setting is supported by the plugin's own configuration and should persist when the plugin is mounted.

## Consequences

The default family allowlist now serves the Agents settings namespace whenever the row is registered, so the announcement switch reads and writes through `web-ui-agents` and survives reloads and Host restarts. Deployments that provide an explicit `web_settings_namespaces` list must include `dsh-agents` or `@linxin666/dsh-agents` to opt in. Allowlist and bridge tests cover the default fallback, package-name resolution, and a write through the aggregate row.
