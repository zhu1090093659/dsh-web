import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { rewriteDependencies, findWorkspacePackage, FAMILY_SCOPE } from './e2e-mount-rewrite'
import { TAR_LOCAL } from './tar-args.cjs'

function makeTmp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-rewrite-test-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

function writePkg(dir, body) {
  fs.mkdirSync(dir, { recursive: true })
  const file = path.join(dir, 'package.json')
  fs.writeFileSync(file, JSON.stringify(body, null, 2) + '\n')
  return file
}

function makeWorkspace(root) {
  writePkg(path.join(root, 'packages', 'dsh-a'), { name: '@linxin666/dsh-a', version: '0.1.0' })
  writePkg(path.join(root, 'packages', 'dsh-b'), { name: '@linxin666/dsh-b', version: '0.2.0' })
}

function makeTarballPkg(dir) {
  return writePkg(dir, {
    name: '@linxin666/dsh-web-all',
    version: '9.9.9',
    dependencies: {
      '@linxin666/dsh-a': '0.1.0',
      '@linxin666/dsh-b': '0.2.0',
      'dsh-external-fixture': '0.13.0',
      react: '^18.3.1',
    },
  })
}

function makeTgz(dir, pkgBody, extraName) {
  const staging = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-tgz-stage-'))
  try {
    writePkg(path.join(staging, 'package'), pkgBody)
    if (extraName) {
      fs.mkdirSync(path.join(staging, 'package', 'node_modules', ...extraName.split('/')), { recursive: true })
    }
    const fileName = (extraName ?? pkgBody.name.split('/').pop()) + '.tgz'
    const tgz = path.join(dir, fileName)
    execFileSync('tar', [...TAR_LOCAL, '-czf', tgz, '-C', staging, 'package'])
    return tgz
  } finally {
    fs.rmSync(staging, { recursive: true, force: true })
  }
}

function readTgzPkg(tgz) {
  const raw = execFileSync('tar', [...TAR_LOCAL, '-xzf', tgz, '-O', 'package/package.json'], { stdio: 'pipe' }).toString()
  return JSON.parse(raw)
}

test('registry intent: rewriteDependencies leaves package.json byte-identical and reports no rewrite', async t => {
  const tmp = makeTmp(t)
  const pkgPath = path.join(tmp, 'package.json')
  const raw = '{"name":"@linxin666/dsh-web-all","dependencies":{"@linxin666/unpublished-pkg":"9.9.9"}}'
  fs.writeFileSync(pkgPath, raw)
  const report = await rewriteDependencies({ pkgPath, root: tmp })
  assert.equal(fs.readFileSync(pkgPath, 'utf8'), raw)
  assert.equal(report.length, 1)
  assert.match(report[0], /registry intent: dependencies left unchanged/)
})

test('family-dir mode: every workspace family dep rewrites to a patched copy while externals and satellites stay on npm', async t => {
  const tmp = makeTmp(t)
  const root = path.join(tmp, 'repo')
  makeWorkspace(root)
  const familyDir = path.join(tmp, 'family')
  fs.mkdirSync(familyDir, { recursive: true })
  const tgzA = makeTgz(familyDir, { name: '@linxin666/dsh-a', version: '0.1.0', dependencies: { '@linxin666/dsh-b': '0.2.0' } })
  const tgzB = makeTgz(familyDir, { name: '@linxin666/dsh-b', version: '0.2.0' })
  const pkgPath = writePkg(path.join(tmp, 'tarball'), {
    name: '@linxin666/dsh-web-all',
    version: '9.9.9',
    dependencies: {
      '@linxin666/dsh-a': '0.1.0',
      '@linxin666/dsh-b': '0.2.0',
      '@linxin666/dsh-pet': '^0.3.24',
      react: '^18.3.1',
    },
  })
  const report = await rewriteDependencies({ pkgPath, root, familyDir, scratchDir: path.join(tmp, 'scratch-state') })
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'))
  const fileA = pkg.dependencies['@linxin666/dsh-a'].slice(5)
  const fileB = pkg.dependencies['@linxin666/dsh-b'].slice(5)
  assert.match(pkg.dependencies['@linxin666/dsh-a'], /^file:/)
  assert.notEqual(fileA, tgzA)
  assert.notEqual(fileB, tgzB)
  assert.equal(readTgzPkg(fileA).dependencies['@linxin666/dsh-b'], 'file:' + fileB)
  assert.equal(pkg.dependencies['@linxin666/dsh-pet'], '^0.3.24')
  assert.equal(pkg.dependencies.react, '^18.3.1')
  assert.equal(fs.readFileSync(tgzA).equals(fs.readFileSync(tgzB)), false)
  assert.ok(report.some(line => line.includes('保持 registry 安装')))
})

test('family-dir mode: caller tarball bytes and manifest in familyDir stay untouched', async t => {
  const tmp = makeTmp(t)
  makeWorkspace(tmp)
  const familyDir = path.join(tmp, 'family')
  fs.mkdirSync(familyDir, { recursive: true })
  const tgzA = makeTgz(familyDir, { name: '@linxin666/dsh-a', version: '0.1.0', dependencies: { '@linxin666/dsh-b': '0.2.0' } })
  makeTgz(familyDir, { name: '@linxin666/dsh-b', version: '0.2.0' })
  const before = fs.readFileSync(tgzA)
  const pkgPath = writePkg(path.join(tmp, 'tarball'), {
    name: '@linxin666/dsh-web-all',
    dependencies: { '@linxin666/dsh-a': '0.1.0' },
  })
  await rewriteDependencies({ pkgPath, root: tmp, familyDir, scratchDir: path.join(tmp, 'scratch-state') })
  assert.deepEqual(fs.readFileSync(tgzA), before)
  assert.equal(readTgzPkg(tgzA).dependencies['@linxin666/dsh-b'], '0.2.0')
})

test('family-dir mode: a workspace package the directory misses fails loudly', async t => {
  const tmp = makeTmp(t)
  makeWorkspace(tmp)
  const familyDir = path.join(tmp, 'family')
  fs.mkdirSync(familyDir, { recursive: true })
  makeTgz(familyDir, { name: '@linxin666/dsh-a', version: '0.1.0' })
  const pkgPath = makeTarballPkg(path.join(tmp, 'tarball'))
  await assert.rejects(
    rewriteDependencies({ pkgPath, root: tmp, familyDir, scratchDir: path.join(tmp, 'scratch-state') }),
    /缺少本地 tarball/,
  )
})

test('family-dir mode: nested dependencies share one patched copy per package and handle cycles', async t => {
  const tmp = makeTmp(t)
  const familyDir = path.join(tmp, 'family')
  fs.mkdirSync(familyDir, { recursive: true })
  makeTgz(familyDir, { name: '@linxin666/dsh-a', version: '0.1.0', dependencies: { '@linxin666/dsh-b': '0.2.0' } })
  makeTgz(familyDir, { name: '@linxin666/dsh-b', version: '0.2.0', dependencies: { '@linxin666/dsh-a': '0.1.0' } })
  const pkgPath = writePkg(path.join(tmp, 'tarball'), {
    name: '@linxin666/dsh-web-all',
    dependencies: { '@linxin666/dsh-a': '0.1.0', '@linxin666/dsh-b': '0.2.0' },
  })
  await rewriteDependencies({ pkgPath, root: tmp, familyDir, scratchDir: path.join(tmp, 'scratch-state') })
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'))
  const fileA = pkg.dependencies['@linxin666/dsh-a'].slice(5)
  const fileB = pkg.dependencies['@linxin666/dsh-b'].slice(5)
  assert.notEqual(fileA, fileB)
  assert.equal(readTgzPkg(fileB).dependencies['@linxin666/dsh-a'], 'file:' + fileA)
  assert.equal(readTgzPkg(fileA).dependencies['@linxin666/dsh-b'], 'file:' + fileB)
})

test('findWorkspacePackage scans packages/ and FAMILY_SCOPE stays the family namespace', t => {
  const tmp = makeTmp(t)
  makeWorkspace(tmp)
  assert.match(findWorkspacePackage(tmp, '@linxin666/dsh-a'), /packages[/\\]dsh-a$/)
  assert.equal(findWorkspacePackage(tmp, '@linxin666/nope'), null)
  assert.equal(FAMILY_SCOPE, '@linxin666/')
})
