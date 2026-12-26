import test from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync, existsSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))

/**
 * Pinned union of dsh.client.inject module ids across every workspace
 * package. Re-verified for the 0.3.0-rc.4 cohort plus 0.4.0-alpha.2 dual-generation
 * compatibility (fifteen names: in 0.2.3-alpha.3 `dsh-client-ui-slots` became
 * an `immediately: true` dynamic plugin row alongside `ui-primitives` and
 * `ui-dockkit`, while `dsh-client-store` remains a static module; in 0.4.0-alpha.2
 * `dsh-client-input-trigger` split out of `dsh-client-ui-input-trigger` as the
 * owner of `ctx.inputTriggers`):
 * each name is a browser
 * roster row of the shell composition (dsh-web-app cordis.patch.yml
 * dsh.client rows) or a frozen static module (dsh-client-ui-slots;
 * dsh-client-store needs no injection because its value imports ride the
 * platform table, so the packages that do inject it declare it explicitly). The 0.1.1-rc.2 set's dsh-client-runtime row is gone
 * with its package; the api controller and api-remotes rows are the
 * Typert Remote replacement faces. dsh-client-ui-workspace joined at
 * 0.1.7-alpha.1: it is the ui-workspace row of dsh-web-app and the provider
 * of the ctx.uiWorkspace service that replaced ISessions.open(), so the
 * plugins that navigate the main view depend on its client half being
 * loaded. dsh-client-ui-layout joined with the task board's native panel
 * adoption: it is the ui-layout row of dsh-web-app and the owner of the keyed
 * `main` seat plus the ctx.layout panel-navigation service the board selects
 * its page through, so the row must be live before the board can contribute
 * (the board's own registrations wait on the seat declaration either way).
 * dsh-client-ui-chat and dsh-client-ui-session left with message-edit: only
 * that package injected them (ui-chat for the conversation.chat.turnTail seat
 * and ui-session for the Session standard props and useAccess gate the editor
 * consumed), so no workspace package declares them now that it is gone.
 * dsh-client-ui-sidebar-right joined with browser-view's live tab: it is the
 * ui-sidebar-right row of dsh-web-app and the owner of ctx.sidebarRightTabs,
 * the service that tab type registers into, so the row must be live before
 * the tab can be added.
 * dsh-client-ui-input-trigger joined with dsh-agents' @ agent wake-up for
 * hosts up to 0.4.0-alpha.1; dsh-client-input-trigger joined alongside it for
 * DSH 0.4.0-alpha.2+, where the `inputTriggers` service moved into that package
 * while `ui-input-trigger` keeps only the menu UI and type re-exports.
 * A rename, removal, or new inject name must update this list together with
 * its runtime-module-table evidence.
 */
const APPROVED_INJECT_MODULES = [
  '@deepseek-ai/dsh-api-remotes',
  '@deepseek-ai/dsh-api-session-controller',
  '@deepseek-ai/dsh-api-workspace-controller',
  '@deepseek-ai/dsh-client-connection',
  '@deepseek-ai/dsh-client-input-trigger',
  '@deepseek-ai/dsh-client-locale',
  '@deepseek-ai/dsh-client-store',
  '@deepseek-ai/dsh-client-ui-input-trigger',
  '@deepseek-ai/dsh-client-ui-layout',
  '@deepseek-ai/dsh-client-ui-renderer',
  '@deepseek-ai/dsh-client-ui-settings',
  '@deepseek-ai/dsh-client-ui-sidebar',
  '@deepseek-ai/dsh-client-ui-sidebar-right',
  '@deepseek-ai/dsh-client-ui-slots',
  '@deepseek-ai/dsh-client-ui-workspace',
]

function collectInjects() {
  const files = []
  for (const base of [join(ROOT, 'packages')]) {
    if (!existsSync(base)) continue
    for (const entry of readdirSync(base)) {
      const pkg = join(base, entry, 'package.json')
      if (existsSync(pkg)) files.push(pkg)
    }
  }
  const names = new Set()
  for (const file of files) {
    const json = JSON.parse(readFileSync(file, 'utf8'))
    for (const name of json?.dsh?.client?.inject ?? []) names.add(name)
  }
  return [...names].sort()
}

test('every dsh.client.inject name is an approved 0.3.0-rc.4 / 0.4.0-alpha.2 client module', () => {
  for (const name of collectInjects()) {
    assert.ok(
      APPROVED_INJECT_MODULES.includes(name),
      `inject name outside the approved 0.3.0-rc.4 / 0.4.0-alpha.2 module set: ${name}`,
    )
  }
})

test('the approved inject module set matches actual usage exactly', () => {
  assert.deepEqual(collectInjects(), [...APPROVED_INJECT_MODULES].sort())
})
