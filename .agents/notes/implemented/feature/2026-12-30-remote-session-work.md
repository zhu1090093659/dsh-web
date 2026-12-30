# Agent Note: Opt-in session work projection

Status: implemented

## Problem

Trimming the session baseline drops nested tool dispatches. A mobile reader cannot recover a successful checklist or file operation by parsing a program, and follow deltas previously omitted even native tool diffs.

## Decision

Use `includeWork: true` on the session snapshot and history reads. Reuse the existing call and result records for an allowlist of nested tools, keeping each dispatch event’s sequence and the opaque sub-call ID. Apply the projection before pagination and use it for the associated live stream. Limit the extra payload to checklist fields, file paths and bounded diff metadata. Keep [replay and watermark rules](../architecture/2026-12-26-remote-sync-reconciliation-ledger.md) unchanged.

## Alternatives considered

Forwarding the entire dispatch log sends source and outputs that the phone does not need. Guessing effects from program text would report branches that never ran. Polling the workspace would include changes from other sessions.

## Consequences

Omitting the flag retains the original wire behavior. A large or malformed diff set is omitted as a unit rather than reported as a partial count. No new write path or profile change is required.
