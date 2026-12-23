import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import {
  hostSdkCandidates,
  isClientBuildOnlyPackage,
  pinWorkspaceScopeEntries,
  verifyHostSdk,
} from './host-sdk-link.mjs'

test('Windows npm-global host SDK candidate is discovered from APPDATA', {
  skip: process.platform !== 'win32',
}, () => {
  const previous = process.env.APPDATA
  const previousOverride = process.env.DSH_HOST_SDK_DIR
  process.env.APPDATA = 'C:/Users/example/AppData/Roaming'
  delete process.env.DSH_HOST_SDK_DIR
  try {
    const expected = resolve(
      'C:/Users/example/AppData/Roaming',
      'npm/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai',
    )
    assert.ok(hostSdkCandidates().includes(expected))
  } finally {
    if (previous === undefined) delete process.env.APPDATA
    else process.env.APPDATA = previous
    if (previousOverride === undefined) delete process.env.DSH_HOST_SDK_DIR
    else process.env.DSH_HOST_SDK_DIR = previousOverride
  }
})

test('client-only platform UI plugins stay on pnpm copies instead of repointing into the host tree', () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-host-sdk-link-'))
  try {
    const hostDir = join(root, 'host/@deepseek-ai')
    const pnpmPrimitives = join(root, 'pnpm/dsh-client-ui-primitives')
    const pnpmCordis = join(root, 'pnpm/cordis')
    const repoRoot = join(root, 'repo')
    const pkgScope = join(repoRoot, 'packages/demo/node_modules/@deepseek-ai')
    mkdirSync(join(hostDir, 'dsh-client-ui-primitives'), { recursive: true })
    mkdirSync(join(hostDir, 'cordis'), { recursive: true })
    mkdirSync(pnpmPrimitives, { recursive: true })
    mkdirSync(pnpmCordis, { recursive: true })
    mkdirSync(join(repoRoot, 'packages/demo'), { recursive: true })
    writeFileSync(join(repoRoot, 'packages/demo/package.json'), '{"name":"demo"}\n')
    mkdirSync(join(repoRoot, 'node_modules'), { recursive: true })
    symlinkSync(hostDir, join(repoRoot, 'node_modules/@deepseek-ai'))
    mkdirSync(pkgScope, { recursive: true })
    symlinkSync(pnpmPrimitives, join(pkgScope, 'dsh-client-ui-primitives'))
    symlinkSync(pnpmCordis, join(pkgScope, 'cordis'))

    assert.equal(isClientBuildOnlyPackage('dsh-client-ui-slots'), false)
    assert.equal(isClientBuildOnlyPackage('dsh-client-ui-primitives'), true)
    assert.equal(isClientBuildOnlyPackage('dsh-client-ui-dockkit'), true)
    assert.equal(isClientBuildOnlyPackage('dsh-client-locale'), false)
    assert.equal(isClientBuildOnlyPackage('cordis'), false)
    const host = { dir: hostDir, packages: ['cordis', 'dsh-client-ui-primitives'] }
    const result = pinWorkspaceScopeEntries(pkgScope, host, () => {})
    assert.deepEqual(result.foreign, ['dsh-client-ui-primitives'])
    assert.equal(result.repointed, 1)
    assert.equal(realpathSync(join(pkgScope, 'dsh-client-ui-primitives')), realpathSync(pnpmPrimitives))
    assert.equal(realpathSync(join(pkgScope, 'cordis')), realpathSync(join(hostDir, 'cordis')))

    const verdict = verifyHostSdk(host, repoRoot)
    assert.equal(verdict.ok, true)
    assert.equal(verdict.summary.foreign, 1)
    assert.equal(verdict.summary.kept, 1)

    // Reverse drift check: a client-build-only package accidentally pointed at
    // host.dir must fail verification.
    rmSync(join(pkgScope, 'dsh-client-ui-primitives'), { recursive: true, force: true })
    symlinkSync(join(hostDir, 'dsh-client-ui-primitives'), join(pkgScope, 'dsh-client-ui-primitives'))
    const drifted = verifyHostSdk(host, repoRoot)
    assert.equal(drifted.ok, false)
    assert.ok(drifted.problems.some(p => p.includes('dsh-client-ui-primitives') && p.includes('client-build-only')))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
