import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const has = (text, needle) => text.includes(needle)

function stepBlock(block, name) {
  const marker = '\n      - name: ' + name + '\n'
  const start = block.indexOf(marker)
  assert.ok(start >= 0, 'workflow step must exist: ' + name)
  const next = block.indexOf('\n      - name: ', start + marker.length)
  return next === -1 ? block.slice(start) : block.slice(start, next)
}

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
    'classify-legacy-failure --file "$legacy_log"',
  ]) {
    assert.ok(has(block, required), 'registry intent block must contain: ' + required)
  }
  for (const forbidden of ['--ignore-scripts', 'allow-version', 'npm_config_proxy', 'unset HTTP_PROXY']) {
    assert.equal(has(block, forbidden), false, 'registry intent must not bypass official legacy install gates: ' + forbidden)
  }
})

test('release.yml verify-release runs registry smoke on publish and explicit checkout lane when npm publish is disabled', () => {
  const workflow = readFileSync(join(ROOT, '.github', 'workflows', 'release.yml'), 'utf8')
  for (const required of [
    'name: Build, test, gated npm publish',
    'name: Mount smoke + GitHub Release',
    'node scripts/verify-registry.mjs "${{ steps.tag.outputs.version }}"',
    '\n  publish:\n',
    '\n  verify-release:\n',
  ]) {
    assert.ok(has(workflow, required))
  }
  const publishStart = workflow.indexOf('\n  publish:\n')
  const verifyStart = workflow.indexOf('\n  verify-release:\n')
  assert.ok(publishStart > 0 && verifyStart > publishStart)
  const publishBlock = workflow.slice(publishStart, verifyStart)
  const verifyBlock = workflow.slice(verifyStart)

  for (const publishStep of ['Publish packages to npm', 'Verify published versions on the registry', 'Publish legacy aggregate package']) {
    assert.ok(has(stepBlock(publishBlock, publishStep), "if: env.NPM_PUBLISH_ENABLED == 'true'"), publishStep + ' must stay gated on npm publish')
  }

  const registrySmoke = stepBlock(verifyBlock, 'Mount + headless-render smoke (registry)')
  assert.ok(has(registrySmoke, "if: env.NPM_PUBLISH_ENABLED == 'true'"))
  assert.ok(has(registrySmoke, 'RELEASE_VERSION: ${{ github.ref_name }}'))
  assert.ok(has(registrySmoke, 'run: bash scripts/e2e-mount.sh'))
  assert.equal(has(registrySmoke, 'FAMILY_TGZS_DIR'), false)

  const checkoutBuild = stepBlock(verifyBlock, 'Build checkout packages (npm publish disabled)')
  assert.ok(has(checkoutBuild, "if: env.NPM_PUBLISH_ENABLED != 'true'"))
  assert.ok(has(checkoutBuild, 'run: pnpm build'))

  const checkoutPack = stepBlock(verifyBlock, 'Pack family tarballs from this checkout')
  assert.ok(has(checkoutPack, "if: env.NPM_PUBLISH_ENABLED != 'true'"))
  assert.ok(has(checkoutPack, 'pnpm pack --pack-destination "$RUNNER_TEMP/family-tgzs"'))

  const checkoutSmoke = stepBlock(verifyBlock, 'Mount + headless-render smoke (checkout)')
  assert.ok(has(checkoutSmoke, "if: env.NPM_PUBLISH_ENABLED != 'true'"))
  assert.ok(has(checkoutSmoke, 'FAMILY_TGZS_DIR: ${{ runner.temp }}/family-tgzs'))
  assert.ok(has(checkoutSmoke, 'run: bash scripts/e2e-mount.sh'))
  assert.equal(has(checkoutSmoke, 'RELEASE_VERSION'), false)

  for (const step of verifyBlock.split('\n      - name: ').slice(1)) {
    if (has(step, 'pnpm build') || has(step, 'pnpm pack')) {
      assert.ok(has(step, "if: env.NPM_PUBLISH_ENABLED != 'true'"), 'local build/pack in verify-release must be gated to checkout lane: ' + step.slice(0, 60))
    }
  }

  const buildIdx = verifyBlock.indexOf('- name: Build checkout packages (npm publish disabled)')
  const packIdx = verifyBlock.indexOf('- name: Pack family tarballs from this checkout')
  const registrySmokeIdx = verifyBlock.indexOf('- name: Mount + headless-render smoke (registry)')
  const checkoutSmokeIdx = verifyBlock.indexOf('- name: Mount + headless-render smoke (checkout)')
  const releaseCreateStep = stepBlock(verifyBlock, 'Create GitHub Release')
  const releaseCreateIdx = verifyBlock.indexOf('- name: Create GitHub Release')
  assert.ok(buildIdx < packIdx && packIdx < checkoutSmokeIdx, 'checkout build and pack must precede checkout smoke')
  assert.ok(registrySmokeIdx < releaseCreateIdx && checkoutSmokeIdx < releaseCreateIdx, 'GitHub Release must be created only after smoke steps')
  assert.equal(has(releaseCreateStep, 'NPM_PUBLISH_ENABLED'), false, 'GitHub Release must still run when npm publish is disabled')
})

test('frozen CI check contexts keep their exact names', () => {
  const ci = readFileSync(join(ROOT, '.github', 'workflows', 'ci.yml'), 'utf8')
  const guard = readFileSync(join(ROOT, '.github', 'workflows', 'agent-notes-guard.yml'), 'utf8')
  const pushEvidence = readFileSync(join(ROOT, '.github', 'workflows', 'push-contribution-evidence.yml'), 'utf8')
  const prRules = readFileSync(join(ROOT, '.github', 'workflows', 'pr-contribution-rules.yml'), 'utf8')
  for (const required of ['name: CI checks', '\n  plugin-mount:\n']) {
    assert.ok(has(ci, required))
  }
  assert.equal(has(ci, 'name: Validate PR contribution evidence'), false)
  assert.ok(has(guard, 'name: guard-agent-notes'))
  assert.ok(has(pushEvidence, 'name: Validate PR contribution evidence'))
  assert.ok(has(pushEvidence, '  push:\n    branches:\n      - main\n      - dev'))
  assert.equal(has(pushEvidence, 'pull_request'), false)
  assert.ok(has(pushEvidence, 'timeout-minutes:'))
  assert.ok(has(prRules, 'name: Validate PR contribution evidence'))
})

test('pack commands skip lifecycle rebuilds and checkout intent installs the base cohort in one step', () => {
  const ci = readFileSync(join(ROOT, '.github', 'workflows', 'ci.yml'), 'utf8')
  const release = readFileSync(join(ROOT, '.github', 'workflows', 'release.yml'), 'utf8')
  const script = readFileSync(join(ROOT, 'scripts', 'e2e-mount.sh'), 'utf8')
  assert.ok(has(ci, 'pnpm pack --pack-destination "$RUNNER_TEMP/family-tgzs" --config.ignore-scripts=true'))
  assert.ok(has(release, 'pnpm pack --pack-destination "$RUNNER_TEMP/family-tgzs" --config.ignore-scripts=true'))
  assert.ok(has(script, 'pnpm pack --pack-destination "$pack_dir" --silent --config.ignore-scripts=true >/dev/null'))
  // Workspace pnpm pack rejects bare --ignore-scripts with Unknown option; config syntax skips prepare.
  for (const [name, source] of [['ci.yml', ci], ['release.yml', release], ['e2e-mount.sh', script]]) {
    const packLines = source.split('\n').filter((line) => line.includes('pnpm pack'))
    assert.ok(packLines.length > 0, name + ' must contain pnpm pack invocations')
    for (const line of packLines) {
      assert.equal(/(^|\s)--ignore-scripts(\s|$|=)/.test(line), false, name + ' pack must not use bare --ignore-scripts: ' + line)
    }
  }
  assert.ok(has(script, 'dsh_step "安装 dsh-base / dsh-web-app@$cohort" "$home" checkout-base.log plugin --profile web add "@deepseek-ai/dsh-base@$cohort" "@deepseek-ai/dsh-web-app@$cohort"'))
  assert.equal(has(script, 'checkout-web-app.log'), false)
})
