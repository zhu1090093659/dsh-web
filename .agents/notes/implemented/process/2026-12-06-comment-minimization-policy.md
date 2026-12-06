# Agent Note: Repository comment minimization policy

Status: implemented

English | [中文](2026-12-06-comment-minimization-policy.zh.md)

## Problem

Comments across hand-written source and configuration increasingly restate code, label obvious sections, narrate history and carry workflow instructions aimed at agents. That material enlarges the context an agent must reconcile and can become false when implementation moves. Generated copies, vendored code, archived records and tool-consumed directives also make a blanket removal unsafe.

## Decision

The root `AGENTS.md` owns one repository-wide comment policy. The default is no comment. A comment remains only when it records a non-obvious reason, invariant, compatibility or security boundary, or a directive consumed by tooling and the surrounding code or types cannot express that fact. Given/When/Then markers required by `scripts/test-standards.mjs` are tool-consumed test directives and remain exempt from the removable-test-label rule.

Comments that restate code, label sections or tests, narrate history, duplicate documentation, preserve commented-out code or instruct agents about workflow are removed. Retained comments describe current behavior in the present tense next to the code they constrain. Public API JSDoc is optional and keeps only contract information not recoverable from signatures, types or nearby tests; a TODO carries a concrete owner or trigger and is removed when resolved.

Shebangs, license notices, generated-file headers, TypeScript, lint, coverage, i18n and test directives, and equivalent tool markers are preserved. Generated and vendored files are never hand-edited for comment cleanup: the owning source changes and the repository generator reproduces the copy. Historical rationale stays in the owning Agent Note, while current user or maintainer contracts stay in documentation.

## Alternatives considered

**Strip every comment mechanically.** Rejected: tool directives, generated markers and essential security or compatibility rationale would be lost, while comments embedded in strings or templates could be damaged.

**Keep every comment and only correct stale statements.** Rejected: accurate restatement, section labels and historical narration still consume context without helping a reader make a decision.

**Add a repository-wide comment-count gate.** Rejected: comment count measures volume rather than value, and generated, vendored, archived and directive-bearing files require ownership-aware exceptions that would make the gate brittle.

## Consequences

Reviewers judge each retained comment by the information it adds rather than by a numeric target. Comment-only cleanup must preserve runtime behavior and every tool-consumed marker; source-owned generated copies may change only through their generator. Future comments need a current, code-local reason, while durable rationale and contracts continue to live in Agent Notes and documentation.
