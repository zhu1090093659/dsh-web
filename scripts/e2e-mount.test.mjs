import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const has = (text, needle) => text.includes(needle)

test('e2e-mount registry intent never packs local tarballs or invokes dependency rewriting', () => {
  const script = readFileSync(join(ROOT, 'scripts', 'e2e-mount.sh'), 'utf8')
  const start = script.indexOf('run_registry_intent() {')
  const end = script.indexOf('if [ -n "$FAMILY_TGZS_DIR" ]; then')
  assert.ok(start >= 0 && end > start, 'run_registry_intent block must be findable')
  const block = script.slice(start, end)
  assert.equal(has(block, 'pnpm pack'), false)
  assert.equal(has(block, 'e2e-mount-rewrite'), false)
  assert.equal(has(block, 'e2e-mount-rewrite.test'), false)
  for (const required of [
    'verify-legacy-artifact',
    'finalize-migration',
    'check-dump',
    'boot_and_render "$current_home"',
    'boot_and_render "$legacy_home"',
  ]) {
    assert.ok(has(block, required), 'registry intent block must contain: ' + required)
  }
})

test('release.yml hooks verify-release to registry RELEASE_VERSION without local Build and keeps job names', () => {
  const workflow = readFileSync(join(ROOT, '.github', 'workflows', 'release.yml'), 'utf8')
  for (const required of [
    'name: Build, test, gated npm publish',
    'name: Mount smoke + GitHub Release',
    'node scripts/verify-registry.mjs "${{ steps.tag.outputs.version }}"',
  ]) {
    assert.ok(has(workflow, required))
  }
  const verifyStart = workflow.indexOf('\n  verify-release:\n')
  assert.ok(verifyStart > 0)
  const verifyBlock = workflow.slice(verifyStart)
  assert.equal(has(verifyBlock, '- name: Build\n'), false)
  assert.equal(has(verifyBlock, 'run: pnpm build'), false)
  assert.ok(has(verifyBlock, 'RELEASE_VERSION: ${{ github.ref_name }}'))
  assert.ok(has(verifyBlock, 'run: bash scripts/e2e-mount.sh'))
})

test('frozen CI check contexts keep their exact names', () => {
  const ci = readFileSync(join(ROOT, '.github', 'workflows', 'ci.yml'), 'utf8')
  const guard = readFileSync(join(ROOT, '.github', 'workflows', 'agent-notes-guard.yml'), 'utf8')
  for (const required of [
    'name: CI checks',
    '\n  plugin-mount:\n',
    'name: Validate PR contribution evidence',
  ]) {
    assert.ok(has(ci, required))
  }
  assert.ok(has(guard, 'name: guard-agent-notes'))
})
