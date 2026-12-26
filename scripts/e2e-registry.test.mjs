import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { createHash } from 'node:crypto'
import { gzipSync } from 'node:zlib'
import {
  CURRENT_NAME,
  LEGACY_NAME,
  classifyLegacyCliFailure,
  ensureBundleListed,
  evaluateDump,
  finalizeMigrationProfile,
  inspectDependenciesAbsent,
  inspectInstalledPackage,
  planMigrationBundles,
  resolveTargetVersion,
  seedWebProfile,
  verifyLegacyArtifact,
} from './e2e-registry.mjs'
import { packumentUrl, versionDocUrl } from './verify-registry.mjs'

function makeTmp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-registry-test-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

function writeJson(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  fs.writeFileSync(filePath, JSON.stringify(value, null, 2) + '\n')
}

function simulateInstall(profileDir, name, version) {
  const manifestPath = path.join(profileDir, 'package.json')
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
  manifest.dependencies = { ...manifest.dependencies, [name]: version }
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n')
  writeJson(path.join(profileDir, 'node_modules', name, 'package.json'), { name, version })
}

test('resolveTargetVersion accepts v-prefixed and bare versions and otherwise resolves dist-tags.latest', async () => {
  const explicit = await resolveTargetVersion({ requested: 'v0.4.37', fetchImpl: async () => { throw new Error('must not fetch') } })
  assert.deepEqual(explicit, { name: CURRENT_NAME, version: '0.4.37', source: 'explicit' })
  const bare = await resolveTargetVersion({ requested: '0.4.37' })
  assert.equal(bare.version, '0.4.37')
  const fromTag = await resolveTargetVersion({
    registry: 'https://registry.test',
    fetchImpl: async url => {
      assert.equal(url, packumentUrl(CURRENT_NAME, 'https://registry.test'))
      return { ok: true, status: 200, json: async () => ({ 'dist-tags': { latest: '0.4.36' } }) }
    },
  })
  assert.deepEqual(fromTag, { name: CURRENT_NAME, version: '0.4.36', source: 'dist-tags.latest' })
  await assert.rejects(resolveTargetVersion({ requested: 'latest' }), /invalid release version/)
})

test('seedWebProfile writes base bundles, allowBuilds and platform-specific supportedArchitectures', t => {
  const dir = path.join(makeTmp(t), 'profile')
  seedWebProfile({ dir, platform: 'darwin', arch: 'arm64', libc: 'unknown' })
  const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'))
  assert.deepEqual(pkg.dsh.profile.bundles, ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app'])
  assert.equal(fs.readFileSync(path.join(dir, 'cordis.patch.yml'), 'utf8'), '[]\n')
  const yaml = fs.readFileSync(path.join(dir, 'pnpm-workspace.yaml'), 'utf8')
  assert.ok(yaml.includes('  node-pty: true'))
  assert.ok(yaml.includes('  - \'@linxin666/*\''))
  assert.ok(yaml.includes('    - darwin'))
  assert.ok(yaml.includes('    - arm64'))
})

test('inspectInstalledPackage verifies dependencies, unique bundle row and on-disk version together', t => {
  const profileDir = path.join(makeTmp(t), 'profile')
  seedWebProfile({ dir: profileDir })
  const missing = inspectInstalledPackage({ profileDir, name: CURRENT_NAME, version: '0.4.37' })
  assert.equal(missing.ok, false)
  assert.match(missing.reason, /dependencies do not contain/)
  simulateInstall(profileDir, CURRENT_NAME, '0.4.36')
  const notSelected = inspectInstalledPackage({ profileDir, name: CURRENT_NAME, version: '0.4.36' })
  assert.equal(notSelected.ok, false)
  assert.match(notSelected.reason, /exactly once, found 0/)
  const baseManifest = JSON.parse(fs.readFileSync(path.join(profileDir, 'package.json'), 'utf8'))
  writeJson(path.join(profileDir, 'package.json'), ensureBundleListed(ensureBundleListed(baseManifest, CURRENT_NAME), CURRENT_NAME))
  const wrongVersion = inspectInstalledPackage({ profileDir, name: CURRENT_NAME, version: '0.4.37' })
  assert.equal(wrongVersion.ok, false)
  assert.match(wrongVersion.reason, /installed manifest is/)
  const ok = inspectInstalledPackage({ profileDir, name: CURRENT_NAME, version: '0.4.36' })
  assert.deepEqual([ok.ok, ok.bundles.filter(b => b === CURRENT_NAME).length], [true, 1])
})

test('ensureBundleListed dedupes repeated bundle rows at first position and planMigrationBundles keeps legacy slot', () => {
  const listed = ensureBundleListed({ dsh: { profile: { bundles: ['a', 'cur', 'b', 'cur', 'c'] } } }, 'cur')
  assert.deepEqual(listed.dsh.profile.bundles, ['a', 'cur', 'b', 'c'])
  const migrated = planMigrationBundles(['base', 'web-app', 'legacy', 'keep'], { legacyName: 'legacy', currentName: 'cur', legacyIndex: 2 })
  assert.deepEqual(migrated, ['base', 'web-app', 'cur', 'keep'])
  const duplicated = planMigrationBundles(['base', 'legacy', 'cur', 'legacy'], { legacyName: 'legacy', currentName: 'cur', legacyIndex: 1 })
  assert.deepEqual(duplicated, ['base', 'cur'])
})

test('finalizeMigrationProfile removes legacy from dependencies and bundles and verifies installed current version', t => {
  const profileDir = path.join(makeTmp(t), 'profile')
  seedWebProfile({ dir: profileDir })
  simulateInstall(profileDir, LEGACY_NAME, '0.3.6')
  simulateInstall(profileDir, CURRENT_NAME, '0.4.37')
  const manifestPath = path.join(profileDir, 'package.json')
  const seeded = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
  seeded.dsh.profile.bundles.push(LEGACY_NAME, CURRENT_NAME)
  writeJson(manifestPath, seeded)
  const result = finalizeMigrationProfile({
    profileDir,
    legacyName: LEGACY_NAME,
    currentName: CURRENT_NAME,
    version: '0.4.37',
    legacyIndex: 2,
  })
  assert.equal(result.ok, true)
  const after = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
  assert.equal(inspectDependenciesAbsent({ profileDir, name: LEGACY_NAME }).ok, true)
  assert.deepEqual(after.dsh.profile.bundles, ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', CURRENT_NAME])
})

test('evaluateDump passes when current is present and legacy absent, and rejects either violation', () => {
  const good = 'bundles:\n  - name: ' + CURRENT_NAME + '\n'
  assert.equal(evaluateDump(good, { present: CURRENT_NAME, absent: LEGACY_NAME }).ok, true)
  assert.equal(evaluateDump('empty', { present: CURRENT_NAME, absent: LEGACY_NAME }).ok, false)
  assert.equal(evaluateDump(good + '  - name: ' + LEGACY_NAME + '\n', { present: CURRENT_NAME, absent: LEGACY_NAME }).ok, false)
})

test('verifyLegacyArtifact delegates to version doc and tarball integrity plus migrate target verification', async () => {
  const name = LEGACY_NAME
  const version = '0.3.6'
  const manifest = Buffer.from(JSON.stringify({ name, version, dsh: { migrate: { to: CURRENT_NAME } } }))
  const header = Buffer.alloc(512, 0)
  header.write('package/package.json', 0, 'utf8')
  header.write('0000644\0', 100, 'utf8')
  header.write('00000000000\0', 124, 'utf8')
  const octal = manifest.length.toString(8).padStart(11, '0') + '\0'
  header.write(octal, 124, 'utf8')
  header[156] = 48
  header.write('        ', 148, 'utf8')
  let sum = 0
  for (const b of header) sum += b
  header.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 'utf8')
  const bodyPad = Buffer.alloc(Math.ceil(manifest.length / 512) * 512, 0)
  manifest.copy(bodyPad)
  const tgz = gzipSync(Buffer.concat([header, bodyPad, Buffer.alloc(1024)]))
  const integrity = 'sha512-' + createHash('sha512').update(tgz).digest('base64')
  const tarball = 'https://registry.test/legacy.tgz'
  const fetchImpl = async url => {
    if (url === versionDocUrl(name, version, 'https://registry.test')) {
      return { ok: true, status: 200, json: async () => ({ name, version, dist: { tarball, integrity } }) }
    }
    if (url === tarball) return { ok: true, status: 200, arrayBuffer: async () => tgz }
    throw new Error('unexpected url ' + url)
  }
  const ok = await verifyLegacyArtifact({ name, version, registry: 'https://registry.test', fetchImpl })
  assert.equal(ok.ok, true)
  const bad = await verifyLegacyArtifact({ name, version, migrateTo: '@linxin666/wrong', registry: 'https://registry.test', fetchImpl })
  assert.equal(bad.ok, false)
  assert.match(bad.reason, /dsh[.]migrate[.]to/)
})

test('classifyLegacyCliFailure labels DSH compatibility-gate rejection over optional native build noise and strips ANSI', () => {
  const rejectedLine = 'dsh: installation rejected: Plugin dsh-better-sidebar@0.15.2 is incompatible with dsh 0.3.0-rc.4: requirements {}'
  const morlayLine = 'Plugin @morlay/session-branch@0.0.11 is incompatible with dsh 0.3.0-rc.4: requirements {}'
  const log = [
    '\u001b[31mnode_modules/ssh2 install: gyp ERR! build error\u001b[0m',
    'node_modules/ssh2 install: Failed to build optional crypto binding',
    '\u001b[31m' + rejectedLine + '\u001b[0m',
    morlayLine,
    morlayLine,
    'dsh: restored package.json, pnpm-lock.yaml, and node_modules.',
    'Done in 6.9s using pnpm v12.6.0',
  ].join('\n')
  const result = classifyLegacyCliFailure(log)
  assert.equal(result.kind, 'compatibility-gate')
  assert.equal(result.detailLines.filter(line => line.includes('@morlay/session-branch')).length, 1)
  assert.ok(result.detailLines.some(line => line.startsWith(rejectedLine)))
  assert.equal(result.detailLines.some(line => line.includes('gyp ERR!') || line.includes('ssh2')), false)
})

test('classifyLegacyCliFailure surfaces early node-gyp onError cause lines that fall outside the last 60 lines', () => {
  const log = [
    'Error: ERR_PNPM_EXECUTOR_LIFECYCLE_SCRIPT_FAILED',
    'node-pty@1.1.0 install: node scripts/prebuild.js || node-gyp rebuild',
    'InvalidArgumentError: invalid onError method',
    ...Array.from({ length: 120 }, (_, i) => 'node_modules/other install: CXX(target) file-' + i + '.o'),
  ].join('\n')
  const tail60 = log.split('\n').slice(-60).join('\n')
  assert.equal(tail60.includes('invalid onError method'), false)
  const result = classifyLegacyCliFailure(log)
  assert.equal(result.kind, 'native-lifecycle-failed')
  assert.ok(result.detailLines.some(line => line.includes('ERR_PNPM_EXECUTOR_LIFECYCLE_SCRIPT_FAILED')))
  assert.ok(result.detailLines.some(line => line.includes('InvalidArgumentError: invalid onError method')))
  const onErrorOnly = classifyLegacyCliFailure('gyp ERR! stack InvalidArgumentError: invalid onError method')
  assert.equal(onErrorOnly.kind, 'native-lifecycle-failed')
})

test('classifyLegacyCliFailure falls back to cli-exit-nonzero on unmatched exits and caps matched lines at 20', () => {
  assert.deepEqual(classifyLegacyCliFailure('network timeout\nETIMEDOUT\n'), { kind: 'cli-exit-nonzero', detailLines: [] })
  const many = Array.from({ length: 40 }, (_, i) => 'dsh: installation rejected: plugin ' + i).join('\n')
  const result = classifyLegacyCliFailure(many)
  assert.equal(result.kind, 'compatibility-gate')
  assert.equal(result.detailLines.length, 20)
})
