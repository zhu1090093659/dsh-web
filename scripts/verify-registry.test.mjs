import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'
import { gunzipSync, gzipSync } from 'node:zlib'
import {
  DEFAULT_ATTEMPTS,
  DEFAULT_DELAY_MS,
  DEFAULT_LEGACY_CHECK,
  DEFAULT_REGISTRY,
  assertPublished,
  checkVersionAndTarball,
  inspectTarGz,
  missingVersions,
  packumentUrl,
  sweepOnce,
  verifyTarballBytes,
  versionDocUrl,
} from './verify-registry.mjs'

function sizeOctal(size) {
  return size.toString(8).padStart(11, '0') + '\0'
}

function tarEntry(name, content) {
  const data = Buffer.from(content)
  const header = Buffer.alloc(512, 0)
  header.write(name, 0, Math.min(Buffer.byteLength(name), 100), 'utf8')
  header.write('0000644\0', 100, 'utf8')
  header.write('0000000\0', 108, 'utf8')
  header.write('0000000\0', 116, 'utf8')
  header.write(sizeOctal(data.length), 124, 'utf8')
  header.write('00000000000\0', 136, 'utf8')
  header.write('        ', 148, 'utf8')
  header[156] = 48
  header.write('ustar\0', 257, 'utf8')
  header.write('00', 263, 'utf8')
  let sum = 0
  for (const byte of header) sum += byte
  header.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 'utf8')
  const padded = Buffer.alloc(Math.ceil(data.length / 512) * 512, 0)
  data.copy(padded, 0)
  return Buffer.concat([header, padded])
}

function makeTarGz(entries) {
  const parts = entries.map(entry => tarEntry(entry.path, entry.body))
  parts.push(Buffer.alloc(1024, 0))
  return gzipSync(Buffer.concat(parts), { level: 9, mtime: 0 })
}

function sha512Sri(bytes) {
  return 'sha512-' + createHash('sha512').update(bytes).digest('base64')
}

function makePackageFixture(name, version, mutatePkg) {
  const pkg = { name, version, dsh: { bundle: { patch: './cordis.patch.yml' } } }
  if (mutatePkg) mutatePkg(pkg)
  const manifestBytes = Buffer.from(JSON.stringify(pkg))
  const patchBytes = Buffer.from('[]\n')
  const entries = [
    { path: 'package/package.json', body: manifestBytes },
    { path: 'package/cordis.patch.yml', body: patchBytes },
  ]
  const tgz = makeTarGz(entries)
  const dist = {
    tarball: 'https://registry.test/tarballs/' + encodeURIComponent(name) + '-' + version + '.tgz',
    integrity: sha512Sri(tgz),
    shasum: createHash('sha1').update(tgz).digest('hex'),
    fileCount: entries.length,
    unpackedSize: manifestBytes.length + patchBytes.length,
  }
  return { name, version, pkg, tgz, dist }
}

function makePackument(name, latest, versions) {
  return { name, 'dist-tags': { latest }, versions: Object.fromEntries(versions.map(v => [v, {}])) }
}

function jsonResponse(status, value) {
  const text = JSON.stringify(value)
  const bytes = Buffer.from(text)
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: key => (key.toLowerCase() === 'content-length' ? String(bytes.length) : null) },
    text: async () => text,
    json: async () => value,
    arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
  }
}

function bytesResponse(status, buffer, declaredLength) {
  const bytes = Buffer.from(buffer)
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: key => (key.toLowerCase() === 'content-length' ? String(declaredLength ?? bytes.length) : null) },
    text: async () => bytes.toString('utf8'),
    arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
  }
}

function makeRegistryFetch({ packuments = {}, docs = {}, tarballs = {}, calls = [] } = {}) {
  return async (url, init = {}) => {
    calls.push({ url, cacheControl: init?.headers?.['Cache-Control'] })
    for (const table of [packuments, docs]) {
      if (table[url] !== undefined) {
        const entry = table[url]
        if (entry instanceof Error) throw entry
        if (typeof entry === 'function') return entry()
        return jsonResponse(entry.status ?? 200, entry.body ?? entry)
      }
    }
    if (tarballs[url] !== undefined) {
      const entry = tarballs[url]
      if (typeof entry === 'function') return entry()
      return bytesResponse(entry.status ?? 200, entry.body, entry.declaredLength)
    }
    return jsonResponse(404, { error: 'Not found' })
  }
}

function familyRegistry(name, latest, version, fixture, overrides = {}) {
  const doc = { name, version: fixture.version, dist: fixture.dist }
  return {
    packuments: { [packumentUrl(name)]: overrides.packument ?? makePackument(name, latest, [version, fixture.version]) },
    docs: { [versionDocUrl(name, version)]: overrides.doc ?? doc },
    tarballs: { [fixture.dist.tarball]: overrides.tarball ?? { body: fixture.tgz } },
  }
}

test('the default retry budget covers a staged publish promotion', () => {
  const windowMs = (DEFAULT_ATTEMPTS - 1) * DEFAULT_DELAY_MS
  assert.ok(windowMs >= 25 * 60 * 1000,
    'default window ' + Math.round(windowMs / 60000) + 'min is shorter than the 25min staging headroom')
})

test('URL builders encode scope and normalize the registry base', () => {
  assert.equal(versionDocUrl('@linxin666/dsh-web-all', '0.3.18'),
    DEFAULT_REGISTRY + '/%40linxin666%2Fdsh-web-all/0.3.18')
  assert.equal(versionDocUrl('@linxin666/dsh-web-all', '0.3.18', 'https://example.test/'),
    'https://example.test/%40linxin666%2Fdsh-web-all/0.3.18')
  assert.equal(packumentUrl('@linxin666/dsh-web-all', 'https://example.test/'),
    'https://example.test/%40linxin666%2Fdsh-web-all')
})

test('missingVersions keeps input order and drops verified packages', () => {
  const results = [
    { name: 'a', ok: true },
    { name: 'b', ok: false, reason: 'HTTP 404' },
    { name: 'c', ok: false, reason: 'boom' },
  ]
  assert.deepEqual(missingVersions(results), ['b', 'c'])
  assert.deepEqual(missingVersions([{ name: 'a', ok: true }]), [])
})

test('sweepOnce verifies dist-tags.latest, version document, integrity and tar coverage with no-cache requests', async () => {
  const name = '@linxin666/ok'
  const fixture = makePackageFixture(name, '1.2.0')
  const calls = []
  const fetchImpl = makeRegistryFetch({ ...familyRegistry(name, '1.2.0', '1.2.0', fixture), calls })
  const results = await sweepOnce({ packages: [name], version: '1.2.0', fetchImpl })
  assert.equal(results.length, 1)
  assert.deepEqual([results[0].ok, results[0].latest], [true, '1.2.0'])
  assert.equal(calls.length, 3)
  assert.ok(calls.every(call => call.cacheControl === 'no-cache'))
})

test('sweepOnce treats missing packuments, missing version documents and network errors as misses', async () => {
  const fetchImpl = async url => {
    if (url.includes('boom')) throw new Error('network down')
    if (url === packumentUrl('@linxin666/missing-doc')) return jsonResponse(200, makePackument('@linxin666/missing-doc', '1.0.0', ['1.0.0']))
    return jsonResponse(404, { error: 'missing' })
  }
  const results = await sweepOnce({
    packages: ['@linxin666/missing-pkg', '@linxin666/missing-doc', '@linxin666/boom'],
    version: '1.0.0',
    fetchImpl,
  })
  assert.deepEqual(results.map(r => [r.name, r.ok]), [
    ['@linxin666/missing-pkg', false],
    ['@linxin666/missing-doc', false],
    ['@linxin666/boom', false],
  ])
  assert.equal(results[0].reason, 'packument HTTP 404')
  assert.equal(results[1].reason, 'HTTP 404')
  assert.equal(results[2].reason, 'network down')
})

test('negative feed: an older dist-tags.latest over the feed fails even when the version document is 200', async () => {
  const name = '@linxin666/feed'
  const oldFixture = makePackageFixture(name, '1.1.0')
  const newFixture = makePackageFixture(name, '1.2.0')
  const routes = familyRegistry(name, '1.1.0', '1.2.0', newFixture)
  routes.packuments[packumentUrl(name)] = makePackument(name, '1.1.0', ['1.1.0', '1.2.0'])
  routes.docs[versionDocUrl(name, '1.1.0')] = { name, version: '1.1.0', dist: oldFixture.dist }
  const fetchImpl = makeRegistryFetch(routes)
  const results = await sweepOnce({ packages: [name], version: '1.2.0', fetchImpl })
  assert.equal(results[0].ok, false)
  assert.match(results[0].reason, /stale feed: dist-tags[.]latest 1[.]1[.]0 is older than release 1[.]2[.]0/)
  const retried = await assertPublished({
    packages: [name],
    version: '1.2.0',
    attempts: 3,
    delayMs: 11,
    fetchImpl,
    sleep: async () => {},
  })
  assert.deepEqual(missingVersions(retried), [name])
})

test('a newer concurrent dist-tags.latest is accepted while the target version tarball still verifies', async () => {
  const name = '@linxin666/concurrent'
  const fixture = makePackageFixture(name, '1.2.0')
  const fetchImpl = makeRegistryFetch(familyRegistry(name, '1.3.0', '1.2.0', fixture))
  const results = await sweepOnce({ packages: [name], version: '1.2.0', fetchImpl })
  assert.deepEqual([results[0].ok, results[0].latest], [true, '1.3.0'])
})

test('negative bad bytes: corrupted tarball bytes fail dist.integrity and dist.shasum checks', async () => {
  const name = '@linxin666/corrupt'
  const fixture = makePackageFixture(name, '1.0.0')
  const corrupted = Buffer.from(fixture.tgz)
  corrupted[Math.floor(corrupted.length / 2)] ^= 0xff
  const viaSri = verifyTarballBytes({ name, version: '1.0.0', bytes: corrupted, dist: fixture.dist })
  assert.equal(viaSri.ok, false)
  assert.match(viaSri.reason, /integrity mismatch/)
  const routes = familyRegistry(name, '1.0.0', '1.0.0', fixture, { tarball: { body: corrupted } })
  const viaSweep = await sweepOnce({ packages: [name], version: '1.0.0', fetchImpl: makeRegistryFetch(routes) })
  assert.equal(viaSweep[0].ok, false)
  assert.match(viaSweep[0].reason, /integrity mismatch/)
  const sha1Dist = { ...fixture.dist, integrity: sha512Sri(corrupted), shasum: '0'.repeat(40) }
  const viaSha1 = verifyTarballBytes({ name, version: '1.0.0', bytes: corrupted, dist: sha1Dist })
  assert.equal(viaSha1.ok, false)
  assert.match(viaSha1.reason, /shasum mismatch/)
})

test('negative bad bytes: a non-200 tarball response is a miss', async () => {
  const name = '@linxin666/missing-tar'
  const fixture = makePackageFixture(name, '1.0.0')
  const fetchImpl = makeRegistryFetch(familyRegistry(name, '1.0.0', '1.0.0', fixture, { tarball: { status: 404, body: Buffer.from('not found') } }))
  const results = await sweepOnce({ packages: [name], version: '1.0.0', fetchImpl })
  assert.equal(results[0].ok, false)
  assert.equal(results[0].reason, 'tarball HTTP 404')
})

test('negative short blockmap analogue: SRI digests shorter than the hash output are refused', () => {
  const name = '@linxin666/short-sri'
  const fixture = makePackageFixture(name, '1.0.0')
  const shortDigest = 'sha512-' + Buffer.alloc(16, 1).toString('base64')
  const result = verifyTarballBytes({ name, version: '1.0.0', bytes: fixture.tgz, dist: { ...fixture.dist, integrity: shortDigest } })
  assert.equal(result.ok, false)
  assert.match(result.reason, /digest is 16 bytes, expected 64/)
})

test('negative short blockmap analogue: tar coverage smaller than dist.unpackedSize or dist.fileCount fails', () => {
  const name = '@linxin666/short-cover'
  const fixture = makePackageFixture(name, '1.0.0')
  const shortSize = verifyTarballBytes({
    name,
    version: '1.0.0',
    bytes: fixture.tgz,
    dist: { ...fixture.dist, unpackedSize: fixture.dist.unpackedSize + 128 },
  })
  assert.equal(shortSize.ok, false)
  assert.match(shortSize.reason, /entries cover [0-9]+ bytes, dist[.]unpackedSize says/)
  const shortCount = verifyTarballBytes({
    name,
    version: '1.0.0',
    bytes: fixture.tgz,
    dist: { ...fixture.dist, fileCount: fixture.dist.fileCount + 1 },
  })
  assert.equal(shortCount.ok, false)
  assert.match(shortCount.reason, /dist[.]fileCount says/)
  const fewerCount = verifyTarballBytes({
    name,
    version: '1.0.0',
    bytes: fixture.tgz,
    dist: { ...fixture.dist, fileCount: fixture.dist.fileCount - 1 },
  })
  assert.equal(fewerCount.ok, false)
})

test('negative short blockmap analogue: a tar entry extending past archive end fails even with matching SRI', () => {
  const name = '@linxin666/truncated-tar'
  const manifest = JSON.stringify({ name, version: '1.0.0' })
  const fullTarGz = makeTarGz([{ path: 'package/package.json', body: manifest }])
  const rawTar = gunzipSync(fullTarGz)
  const truncatedRaw = rawTar.subarray(0, 512 + 20)
  const truncatedGz = gzipSync(truncatedRaw)
  const dist = { integrity: sha512Sri(truncatedGz), unpackedSize: Buffer.byteLength(manifest), fileCount: 1 }
  const result = verifyTarballBytes({ name, version: '1.0.0', bytes: truncatedGz, dist })
  assert.equal(result.ok, false)
  assert.match(result.reason, /extends past archive end [(]short coverage[)]/)
})

test('negative short body: Content-Length larger than served tarball bytes fails', async () => {
  const name = '@linxin666/short-body'
  const fixture = makePackageFixture(name, '1.0.0')
  const fetchImpl = makeRegistryFetch(familyRegistry(name, '1.0.0', '1.0.0', fixture, {
    tarball: { body: fixture.tgz.subarray(0, fixture.tgz.length - 10), declaredLength: fixture.tgz.length },
  }))
  const results = await sweepOnce({ packages: [name], version: '1.0.0', fetchImpl })
  assert.equal(results[0].ok, false)
  assert.match(results[0].reason, /Content-Length says/)
})

test('negative wrong uploaded file: tarball of another package or version fails manifest identity even when integrity matches it', async () => {
  const expectedName = '@linxin666/expected'
  const wrongPackage = makePackageFixture('@linxin666/other-package', '1.0.0')
  const wrongVersion = makePackageFixture(expectedName, '9.9.9')
  for (const wrong of [wrongPackage, wrongVersion]) {
    const doc = { name: expectedName, version: '1.0.0', dist: { ...wrong.dist, tarball: 'https://registry.test/wrong.tgz' } }
    const routes = {
      packuments: { [packumentUrl(expectedName)]: makePackument(expectedName, '1.0.0', ['1.0.0']) },
      docs: { [versionDocUrl(expectedName, '1.0.0')]: doc },
      tarballs: { 'https://registry.test/wrong.tgz': { body: wrong.tgz } },
    }
    const results = await sweepOnce({ packages: [expectedName], version: '1.0.0', fetchImpl: makeRegistryFetch(routes) })
    assert.equal(results[0].ok, false)
    assert.match(results[0].reason, /tarball manifest (name|version)/)
  }
})

test('negative wrong bundle content: a declared bundle patch missing from the tarball fails', () => {
  const name = '@linxin666/no-patch'
  const pkg = Buffer.from(JSON.stringify({ name, version: '1.0.0', dsh: { bundle: { patch: './cordis.patch.yml' } } }))
  const tgz = makeTarGz([{ path: 'package/package.json', body: pkg }])
  const dist = { integrity: sha512Sri(tgz), unpackedSize: pkg.length, fileCount: 1 }
  const result = verifyTarballBytes({ name, version: '1.0.0', bytes: tgz, dist })
  assert.equal(result.ok, false)
  assert.match(result.reason, /lacks declared bundle patch/)
})

test('assertPublished retries propagation lag until version, feed and tarball all verify', async () => {
  const name = '@linxin666/lag'
  const fixture = makePackageFixture(name, '1.0.0')
  let packumentCalls = 0
  const base = familyRegistry(name, '1.0.0', '1.0.0', fixture)
  const fetchImpl = makeRegistryFetch({
    ...base,
    packuments: {
      [packumentUrl(name)]: () => {
        packumentCalls += 1
        return packumentCalls === 1 ? jsonResponse(404, {}) : jsonResponse(200, makePackument(name, '1.0.0', ['1.0.0']))
      },
    },
  })
  const sleeps = []
  const results = await assertPublished({
    packages: [name],
    version: '1.0.0',
    attempts: 5,
    delayMs: 7,
    fetchImpl,
    sleep: async ms => { sleeps.push(ms) },
  })
  assert.equal(packumentCalls, 2)
  assert.deepEqual(sleeps, [7])
  assert.deepEqual(missingVersions(results), [])
})

test('legacy verification checks its own dist-tags.latest, tarball integrity and dsh.migrate.to', async () => {
  const legacyName = '@linxin666/dsh-web-ui-all'
  const legacyFixture = makePackageFixture(legacyName, '0.3.6', pkg => {
    pkg.dsh.migrate = { to: DEFAULT_LEGACY_CHECK.migrateTo, since: '0.3.6' }
  })
  const routes = familyRegistry(legacyName, '0.3.6', '0.3.6', legacyFixture)
  const okResults = await sweepOnce({ packages: [], version: '0.4.37', fetchImpl: makeRegistryFetch(routes), legacy: DEFAULT_LEGACY_CHECK })
  assert.equal(okResults.length, 1)
  assert.deepEqual([okResults[0].ok, okResults[0].latest, okResults[0].legacy], [true, '0.3.6', true])

  const wrongMigrate = makePackageFixture(legacyName, '0.3.6', pkg => {
    pkg.dsh.migrate = { to: '@linxin666/other-target', since: '0.3.6' }
  })
  const badMigrateRoutes = familyRegistry(legacyName, '0.3.6', '0.3.6', wrongMigrate)
  const badMigrate = await sweepOnce({ packages: [], version: '0.4.37', fetchImpl: makeRegistryFetch(badMigrateRoutes), legacy: DEFAULT_LEGACY_CHECK })
  assert.equal(badMigrate[0].ok, false)
  assert.match(badMigrate[0].reason, /dsh[.]migrate[.]to/)

  const brokenRoutes = familyRegistry(legacyName, '0.3.6', '0.3.6', legacyFixture)
  brokenRoutes.docs[versionDocUrl(legacyName, '0.3.6')] = {
    name: legacyName,
    version: '0.3.6',
    dist: { ...legacyFixture.dist, integrity: sha512Sri(Buffer.from('other bytes')) },
  }
  const badResults = await sweepOnce({ packages: [], version: '0.4.37', fetchImpl: makeRegistryFetch(brokenRoutes), legacy: DEFAULT_LEGACY_CHECK })
  assert.equal(badResults[0].ok, false)
  assert.match(badResults[0].reason, /integrity mismatch/)
})

test('assertPublished gives up after the attempt budget without extra sleeps', async () => {
  let calls = 0
  const fetchImpl = async () => {
    calls += 1
    return jsonResponse(404, {})
  }
  const sleeps = []
  const results = await assertPublished({
    packages: ['a'],
    version: '1.0.0',
    attempts: 3,
    delayMs: 5,
    fetchImpl,
    sleep: async ms => { sleeps.push(ms) },
  })
  assert.equal(calls, 3)
  assert.deepEqual(sleeps, [5, 5])
  assert.deepEqual(missingVersions(results), ['a'])
})

test('legacy-style GNU tar layout with rewrite/ root and explicit directory entries verifies integrity and byte coverage', () => {
  const name = '@linxin666/dsh-web-ui-all'
  const version = '0.3.6'
  const pkg = JSON.stringify({ name, version, dsh: { bundle: { patch: './cordis.patch.yml' }, migrate: { to: DEFAULT_LEGACY_CHECK.migrateTo } } })
  const dirEntry = name => {
    const h = Buffer.alloc(512, 0)
    h.write(name, 0, 'utf8')
    h.write(sizeOctal(0), 124, 'utf8')
    h[156] = 53
    h.write('        ', 148, 'utf8')
    let sum = 0
    for (const byte of h) sum += byte
    h.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 'utf8')
    return h
  }
  const raw = Buffer.concat([
    dirEntry('rewrite/'),
    dirEntry('rewrite/lib/'),
    tarEntry('rewrite/package.json', pkg),
    tarEntry('rewrite/cordis.patch.yml', '[]\n'),
    tarEntry('rewrite/lib/index.js', 'export {}\n'),
    Buffer.alloc(1024, 0),
  ])
  const tgz = gzipSync(raw)
  const dist = {
    integrity: sha512Sri(tgz),
    unpackedSize: Buffer.byteLength(pkg) + 3 + 10,
    fileCount: 5,
  }
  const result = verifyTarballBytes({ name, version, bytes: tgz, dist, expectedMigrateTo: DEFAULT_LEGACY_CHECK.migrateTo })
  assert.equal(result.ok, true, result.reason)
})

test('inspectTarGz and checkVersionAndTarball handle malformed metadata without throwing', async () => {
  const badBytes = Buffer.from('not gzip')
  const badGz = verifyTarballBytes({ name: 'a', version: '1.0.0', bytes: badBytes, dist: { integrity: sha512Sri(badBytes) } })
  assert.equal(badGz.ok, false)
  assert.match(badGz.reason, /gunzip failed/)
  assert.equal(inspectTarGz(Buffer.from('x')).ok, false)
  const noIntegrity = await checkVersionAndTarball({
    name: 'a',
    version: '1.0.0',
    fetchImpl: async () => jsonResponse(200, { name: 'a', version: '1.0.0', dist: { tarball: 'https://registry.test/a.tgz' } }),
  })
  assert.equal(noIntegrity.ok, false)
  assert.match(noIntegrity.reason, /missing dist[.]integrity/)
})
