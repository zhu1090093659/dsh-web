#!/usr/bin/env node
'use strict'


/**
 * sync-shared — mirror shared/client/settings and shared/host (the
 * family-shared modules) into the consuming plugin packages.
 *
 * The trio lives exactly once under shared/client/settings and is copied,
 * with a generated-file header, to each consumer's src/client/. The copies
 * are committed (same policy as the dsh-skins built assets) so packages stay
 * self-contained for typecheck, test, and publish. The --check mode fails on
 * any drift and runs in CI through test:scripts.
 *
 * Usage:
 *   node scripts/sync-shared.mjs             # rewrite every consumer copy
 *   node scripts/sync-shared.mjs --check     # fail when any copy drifts
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url))
export const REPO_ROOT = resolve(SCRIPT_DIR, '..')
/**
 * The sync manifest: every shared-module copy this repo carries. Sources
 * live exactly once under shared/; consumers import the committed copy.
 */
// dsh-web-settings consumes the trio too: the family-wide telemetry switch is a
// header plus a trailing switch) instead of a section of its own.
const SETTINGS_CONSUMERS = ['dsh-web-settings', 'dsh-task-board', 'dsh-task-board-github', 'dsh-task-board-team', 'dsh-task-board-ssh', 'dsh-market', 'dsh-liangshen', 'dsh-agents', 'dsh-usage', 'dsh-browser-view']
const SETTINGS_CARD_CONSUMERS = [...SETTINGS_CONSUMERS]
const HELP_HINT_CONSUMERS = ['dsh-agents', 'dsh-browser-view', 'dsh-liangshen', 'dsh-market', 'dsh-plugin-manager', 'dsh-remote-bridge', 'dsh-session-archive', 'dsh-session-id', 'dsh-skill-explorer', 'dsh-ssh', 'dsh-task-board', 'dsh-task-board-github', 'dsh-task-board-ssh', 'dsh-task-board-team', 'dsh-usage', 'dsh-web-settings']
// Consumers of the entry-bound form fallback: every package whose card binds a
// of the card trio — dsh-session-archive carries its own card but binds the
// local browser preference and binds no Host namespace, so it needs no entry-
const SETTINGS_ENTRY_FORM_CONSUMERS = [
  ...SETTINGS_CONSUMERS.filter(pkg => pkg !== 'dsh-web-settings' && pkg !== 'dsh-task-board-team'),
  'dsh-session-archive',
]

const MANIFEST = [
  {
    file: 'settings-form.ts',
    source: 'shared/client/settings/settings-form.ts',
    targets: SETTINGS_CONSUMERS.map(pkg => `packages/${pkg}/src/client/settings-form.ts`),
  },
  {
    file: 'PluginSettingsCard.tsx',
    source: 'shared/client/settings/PluginSettingsCard.tsx',
    targets: SETTINGS_CONSUMERS.map(pkg => `packages/${pkg}/src/client/PluginSettingsCard.tsx`),
  },
  {
    file: 'settings-card.module.css',
    source: 'shared/client/settings/settings-card.module.css',
    targets: SETTINGS_CARD_CONSUMERS.map(pkg => `packages/${pkg}/src/client/settings-card.module.css`),
  },
  {
    file: 'SegmentGroup.tsx',
    source: 'shared/client/settings/SegmentGroup.tsx',
    targets: SETTINGS_CARD_CONSUMERS.map(pkg => `packages/${pkg}/src/client/SegmentGroup.tsx`),
  },
  {
    // The coarse slider bubble a bounded numeric field offers on hover.
    file: 'RangeBubble.tsx',
    source: 'shared/client/settings/RangeBubble.tsx',
    targets: SETTINGS_CARD_CONSUMERS.map(pkg => `packages/${pkg}/src/client/RangeBubble.tsx`),
  },
  {
    file: 'HelpHint.tsx',
    source: 'shared/client/settings/HelpHint.tsx',
    targets: HELP_HINT_CONSUMERS.map(pkg => `packages/${pkg}/src/client/HelpHint.tsx`),
  },
  {
    file: 'help-hint.module.css',
    source: 'shared/client/settings/help-hint.module.css',
    targets: HELP_HINT_CONSUMERS.map(pkg => `packages/${pkg}/src/client/help-hint.module.css`),
  },
  {
    // legacy first-level settings navigation. The service owns keyed mounting;
    // this helper only reconciles the standalone fallback.
    file: 'method-interceptors.ts',
    source: 'shared/client/method-interceptors.ts',
    targets: [
      'packages/dsh-agents/src/client/method-interceptors.ts',
      'packages/dsh-ssh/src/client/remote-projects/method-interceptors.ts',
    ],
  },
  {
    file: 'web-extension-page.ts',
    source: 'shared/client/settings/web-extension-page.ts',
    targets: [
      'packages/dsh-market/src/client/web-extension-page.ts',
      'packages/dsh-usage/src/client/web-extension-page.ts',
    ],
  },
  {
    // plugin-card seat the running host declares (the family group's list seat
    file: 'plugin-card-seat.ts',
    source: 'shared/client/settings/plugin-card-seat.ts',
    targets: [
      'packages/dsh-task-board/src/client/plugin-card-seat.ts',
      'packages/dsh-liangshen/src/client/plugin-card-seat.ts',
      'packages/dsh-agents/src/client/plugin-card-seat.ts',
      'packages/dsh-browser-view/src/client/plugin-card-seat.ts',
    ],
  },
  {
    // Fallback settings transport for a page that serves no family binder: the
    // form is bound to the profile entry id the Host actually serves, and
    // rebound when the shared describe mirror answers with a different one of
    // this package's rows. A one-shot guess left the card on an entry the Host
    file: 'settings-entry-form.ts',
    source: 'shared/client/settings/settings-entry-form.ts',
    targets: SETTINGS_ENTRY_FORM_CONSUMERS.map(pkg => `packages/${pkg}/src/client/settings-entry-form.ts`),
  },
  {
    file: 'dsh-home.ts',
    source: 'shared/host/dsh-home.ts',
    targets: [
      'packages/dsh-liangshen/src/dsh-home.ts',
      'packages/dsh-task-board/src/dsh-home.ts',
      'packages/dsh-plugin-manager/src/host/dsh-home.ts',
      'packages/dsh-ssh/src/dsh-home.ts',
      'packages/dsh-web-settings/src/dsh-home.ts',
      'packages/dsh-market/src/dsh-home.ts',
      'packages/dsh-usage/src/dsh-home.ts',
      'packages/dsh-session-archive/src/dsh-home.ts',
      'packages/dsh-remote-bridge/src/host/dsh-home.ts',
      'packages/dsh-win-bash/src/dsh-home.ts',
    ],
  },
  {
    // Tool-surface conventions: the prompt-section order band, the
    // lifecycle shared by every package that registers model-facing tools.
    file: 'tool-surface.ts',
    source: 'shared/host/tool-surface.ts',
    targets: [
      'packages/dsh-ssh/src/tool-surface.ts',
      'packages/dsh-task-board/src/tool-surface.ts',
      'packages/dsh-task-board-github/src/tool-surface.ts',
      'packages/dsh-agents/src/tool-surface.ts',
    ],
  },
  {
    file: 'mount-once.ts',
    source: 'shared/host/mount-once.ts',
    targets: [
      'packages/dsh-ssh/src/mount-once.ts',
      'packages/dsh-remote-bridge/src/mount-once.ts',
      'packages/dsh-liangshen/src/mount-once.ts',
      'packages/dsh-task-board/src/mount-once.ts',
      'packages/dsh-task-board-github/src/mount-once.ts',
      'packages/dsh-task-board-ssh/src/mount-once.ts',
      'packages/dsh-task-board-team/src/mount-once.ts',
      'packages/dsh-plugin-manager/src/mount-once.ts',
      'packages/dsh-web-settings/src/mount-once.ts',
      'packages/dsh-skill-explorer/src/mount-once.ts',
      'packages/dsh-market/src/mount-once.ts',
      'packages/dsh-usage/src/mount-once.ts',
      'packages/dsh-session-archive/src/mount-once.ts',
      'packages/dsh-diagrams/src/mount-once.ts',
    ],
  },

  {
    file: 'telemetry.ts',
    source: 'shared/client/telemetry.ts',
    targets: [
      'packages/dsh-market/src/client/telemetry.ts',
      'packages/dsh-plugin-manager/src/client/telemetry.ts',
      'packages/dsh-session-id/src/client/telemetry.ts',
      'packages/dsh-skill-explorer/src/client/telemetry.ts',
      'packages/dsh-ssh/src/client/telemetry.ts',
      'packages/dsh-task-board/src/client/telemetry.ts',
      'packages/dsh-web-settings/src/client/telemetry.ts',
    ],
  },
  {
    // Main-view Session derivation: the Client Session Controller dropped its
    // ownership counts, so every plugin that needs "the session the main view
    // shows" shares this one derivation instead of guessing at a replacement.
    file: 'main-session.ts',
    source: 'shared/client/main-session.ts',
    targets: [
      'packages/dsh-task-board/src/client/main-session.ts',
      'packages/dsh-session-id/src/client/main-session.ts',
      'packages/dsh-liangshen/src/client/main-session.ts',
      'packages/dsh-session-archive/src/client/main-session.ts',
      'packages/dsh-usage/src/client/main-session.ts',
    ],
  },
  {
    file: 'pair-access.ts',
    source: 'shared/host/pair-access.ts',
    targets: ['packages/dsh-skill-explorer/src/pair-access.ts', 'packages/dsh-usage/src/host/pair-access.ts', 'packages/dsh-diagrams/src/host/pair-access.ts'],
  },
  {
    file: 'connection-trust.ts',
    source: 'shared/host/connection-trust.ts',
    targets: [
      'packages/dsh-ssh/src/connection-trust.ts',
      'packages/dsh-session-archive/src/host/connection-trust.ts',
      'packages/dsh-usage/src/host/connection-trust.ts',
      'packages/dsh-agents/src/host/connection-trust.ts',
      'packages/dsh-diagrams/src/host/connection-trust.ts',
    ],
  },
  {
    file: 'loopback.ts',
    source: 'shared/host/loopback.ts',
    targets: ['packages/dsh-ssh/src/loopback.ts', 'packages/dsh-task-board/src/loopback.ts', 'packages/dsh-task-board-github/src/loopback.ts', 'packages/dsh-skill-explorer/src/loopback.ts', 'packages/dsh-plugin-manager/src/host/loopback.ts', 'packages/dsh-market/src/loopback.ts', 'packages/dsh-usage/src/host/loopback.ts', 'packages/dsh-session-archive/src/host/loopback.ts', 'packages/dsh-browser-view/src/host/loopback.ts', 'packages/dsh-diagrams/src/host/loopback.ts'],
  },
  {
    file: 'http.ts',
    source: 'shared/host/http.ts',
    targets: [
      'packages/dsh-market/src/http.ts',
      'packages/dsh-skill-explorer/src/http.ts',
      'packages/dsh-web-settings/src/http.ts',
      'packages/dsh-ssh/src/http.ts',
      'packages/dsh-plugin-manager/src/host/http.ts',
      'packages/dsh-task-board/src/http.ts',
      'packages/dsh-task-board-github/src/host/http.ts',
      'packages/dsh-usage/src/host/http.ts',
      'packages/dsh-session-archive/src/host/http.ts',
    ],
  },
  {
    file: 'fiber-lifecycle.ts',
    source: 'shared/host/fiber-lifecycle.ts',
    targets: [
      'packages/dsh-task-board/src/fiber-lifecycle.ts',
      'packages/dsh-task-board-github/src/host/fiber-lifecycle.ts',
      'packages/dsh-session-archive/src/host/fiber-lifecycle.ts',
      'packages/dsh-remote-bridge/src/core/fiber-lifecycle.ts',
    ],
  },
  {
    // The shared setup carries the browser-module loader and the storage
    // repair Node 25 needs (see its header); a consumer of the shared vitest
    file: 'vitest.setup.ts',
    source: 'shared/vitest.setup.ts',
    targets: [
      'packages/dsh-web-settings/vitest.setup.ts',
      'packages/dsh-task-board/vitest.setup.ts',
      'packages/dsh-task-board-github/vitest.setup.ts',
    ],
  },
  {
    // panels, the aggregate shell shims), instead of one per plugin.
    file: 'body-mutations.ts',
    source: 'shared/client/body-mutations.ts',
    targets: [
      'packages/dsh-web-all/src/client/body-mutations.ts',
      'packages/dsh-usage/src/client/body-mutations.ts',
      'packages/dsh-remote-bridge/src/client/body-mutations.ts',
      // re-seats itself with the same page-wide invalidation hub the sidebar
      // foot card uses instead of paying for a second body observer.
      'packages/dsh-plugin-manager/src/client/body-mutations.ts',
      // The task board hides the official automation-tasks sidebar row while
      // it is on, and the shell owns that row: it may mount or replace it at
      // instead of paying for a second body observer.
      'packages/dsh-task-board/src/client/body-mutations.ts',
    ],
  },
]

export function copyEntries(root = REPO_ROOT) {
  return MANIFEST.flatMap(entry => entry.targets.map(target => ({
    source: join(root, entry.source),
    target: join(root, target),
    file: entry.file,
    sourceRel: entry.source,
  })))
}

/** Generated-file header prepended to every copy. */
export function headerFor(file, sourceRel = `shared/client/settings/${file}`) {
  const body = `Generated by scripts/sync-shared.mjs from ${sourceRel}. Do not edit this copy; edit the shared source and run "node scripts/sync-shared.mjs".`
  return file.endsWith('.css') ? `/* ${body} */` : `// ${body}`
}

export function renderCopy(sourceText, file, sourceRel) {
  return `${headerFor(file, sourceRel)}
${sourceText}`
}

/** Recover the shared source text from a rendered copy (undefined when the header is missing or mangled). */
export function stripHeader(rendered, file, sourceRel) {
  const header = headerFor(file, sourceRel)
  if (!rendered.startsWith(header)) return undefined
  return rendered.slice(header.length + 1)
}

async function loadRenderedByTarget(root) {
  const sourceCache = new Map()
  const uniqueSources = [...new Set(MANIFEST.map(entry => entry.source))]
  await Promise.all(uniqueSources.map(async (sourceRel) => {
    sourceCache.set(sourceRel, await readFile(join(root, sourceRel), 'utf8'))
  }))
  return copyEntries(root).map((entry) => {
    const sourceText = sourceCache.get(entry.sourceRel)
    return { ...entry, sourceText, rendered: renderCopy(sourceText, entry.file, entry.sourceRel) }
  })
}

export async function applySync(root = REPO_ROOT) {
  const items = await loadRenderedByTarget(root)
  let written = 0
  await Promise.all(items.map(async ({ target, rendered }) => {
    try {
      const existing = await readFile(target, 'utf8')
      if (existing === rendered) return
    } catch {
      // Missing target: fall through to create it.
    }
    await mkdir(dirname(target), { recursive: true })
    await writeFile(target, rendered)
    written += 1
  }))
  return written
}

export async function checkSync(root = REPO_ROOT) {
  const items = await loadRenderedByTarget(root)
  const drift = []
  await Promise.all(items.map(async ({ target, file, sourceRel, sourceText }) => {
    let rendered
    try {
      rendered = await readFile(target, 'utf8')
    } catch {
      drift.push({ target, reason: 'missing' })
      return
    }
    const stripped = stripHeader(rendered, file, sourceRel)
    if (stripped === undefined) {
      drift.push({ target, reason: 'header missing or mangled' })
    } else if (stripped !== sourceText) {
      drift.push({ target, reason: 'content drifted from shared source' })
    }
  }))
  return drift.sort((a, b) => (a.target < b.target ? -1 : a.target > b.target ? 1 : 0))
}

async function main() {
  const mode = process.argv[2]
  if (mode === '--check') {
    const drift = await checkSync()
    if (drift.length > 0) {
      for (const entry of drift) {
        console.error(`[sync-shared] drift: ${entry.target} (${entry.reason})`)
      }
      console.error(`[sync-shared] ${drift.length} consumer copy(ies) out of sync; run "node scripts/sync-shared.mjs"`)
      process.exit(1)
    }
    console.log('[sync-shared] all consumer copies in sync')
    return
  }
  if (mode !== undefined) {
    console.error('usage: node scripts/sync-shared.mjs [--check]')
    process.exit(2)
  }
  const written = await applySync()
  console.log(`[sync-shared] wrote ${written} consumer copies`)
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main()
}
