# Agent Note: Plain multiline descriptions in Skill Center

Status: implemented

## Problem

In [#2134](https://github.com/zhu1090093659/dsh-web/issues/2134), Skill Center omits a skill whose YAML description starts on the next indented line. Both scanning and import require a nonempty description. Reading only the key line also truncates text that starts there and continues below.

## Decision

The shared frontmatter parser folds indented lines of `description` and `whenToUse` into a single line, including any text on the key line. It stops at the next top-level field. Explicit `|` and `>` blocks retain their existing handling of literal text.

## Alternatives considered

Relaxing the scan filter would display incomplete entries and leave import validation inconsistent.

A full YAML parser would add a runtime dependency and change how the plugin interprets unrelated fields. The plugin only needs a small subset of YAML for skill metadata.

## Consequences

Scanning and import share the same fix. Parser tests cover field boundaries and empty values. A filesystem test verifies that the `user-dsh` group includes the editable skill with its complete description even with an empty registry.
