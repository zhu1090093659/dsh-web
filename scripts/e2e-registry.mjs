#!/usr/bin/env node
/**
 * Registry-intent helpers for scripts/e2e-mount.sh.
 *
 * The release mount smoke installs published packages directly from npm into
 * isolated scratch homes: fresh current aggregate, plus online legacy
 * aggregate and migration to the online current aggregate. No local pack or
 * dependency rewrite happens on this lane.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DEFAULT_REGISTRY, checkVersionAndTarball, fetchLatestTag } from './verify-registry.mjs'
import { CURRENT_NAME, LEGACY_NAME } from './publish-legacy-aggregate.mjs'

export { CURRENT_NAME, LEGACY_NAME }

export async function resolveTargetVersion({
  requested = '',
  name = CURRENT_NAME,
  registry = DEFAULT_REGISTRY,
  timeoutMs,
  fetchImpl = fetch,
}) {
  if (typeof requested === 'string' && requested !== '') {
    const version = requested.startsWith('v') ? requested.slice(1) : requested
    if (!/^[0-9]+[.][0-9]+[.][0-9]+$/.test(version)) {
      throw new Error('invalid release version ' + JSON.stringify(requested) + ': expected x.y.z or vx.y.z')
    }
    return { name, version, source: 'explicit' }
  }
  const tag = await fetchLatestTag({ name, registry, timeoutMs, fetchImpl })
  if (!tag.ok) {
    throw new Error('cannot resolve ' + name + ' dist-tags.latest from ' + registry + ': ' + tag.reason)
  }
  return { name, version: tag.latest, source: 'dist-tags.latest' }
}

export async function verifyLegacyArtifact({
  name = LEGACY_NAME,
  version,
  migrateTo = CURRENT_NAME,
  registry = DEFAULT_REGISTRY,
  timeoutMs,
  fetchImpl = fetch,
}) {
  const check = await checkVersionAndTarball({
    name,
    version,
    registry,
    timeoutMs,
    fetchImpl,
    expectedMigrateTo: migrateTo,
  })
  return { ok: check.ok, name, version, reason: check.reason }
}

export function seedWebProfile({ dir, platform = process.platform, arch = process.arch, libc }) {
  const resolvedLibc = libc ?? (process.report.getReport().header.glibcVersionRuntime ? 'glibc' : 'unknown')
  mkdirSync(dir, { recursive: true })
  const manifest = {
    name: 'dsh-profile-web',
    private: true,
    dependencies: {},
    dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app'] } },
  }
  writeFileSync(join(dir, 'package.json'), JSON.stringify(manifest, null, 2) + '\n')
  writeFileSync(join(dir, 'cordis.patch.yml'), '[]\n')
  const workspaceYaml = [
    'packages:',
    '  - .',
    '',
    'nodeLinker: hoisted',
    'autoInstallPeers: false',
    '',
    'allowBuilds:',
    "  '@deepseek-ai/dsh-subprocess-local': true",
    '  koffi: true',
    '  node-pty: true',
    '  protobufjs: true',
    '  cloudflared: true',
    '  cpu-features: true',
    '  ssh2: true',
    '',
    'minimumReleaseAgeExclude:',
    "  - '@deepseek-ai/*'",
    "  - '@linxin666/*'",
    '',
    'supportedArchitectures:',
    '  os:',
    '    - ' + platform,
    '  cpu:',
    '    - ' + arch,
    '  libc:',
    '    - ' + resolvedLibc,
    '',
  ].join('\n')
  writeFileSync(join(dir, 'pnpm-workspace.yaml'), workspaceYaml)
}

function readJson(filePath) {
  return JSON.parse(readFileSync(filePath, 'utf8'))
}

function writeJson(filePath, value) {
  writeFileSync(filePath, JSON.stringify(value, null, 2) + '\n')
}

function installedManifestPath(profileDir, name) {
  return join(profileDir, 'node_modules', ...name.split('/'), 'package.json')
}

export function inspectInstalledPackage({ profileDir, name, version }) {
  const manifestPath = join(profileDir, 'package.json')
  if (!existsSync(manifestPath)) return { ok: false, reason: 'profile package.json is missing: ' + profileDir }
  const manifest = readJson(manifestPath)
  const spec = manifest.dependencies?.[name]
  if (typeof spec !== 'string' || spec === '') {
    return { ok: false, reason: 'profile dependencies do not contain ' + name }
  }
  const bundles = Array.isArray(manifest.dsh?.profile?.bundles) ? manifest.dsh.profile.bundles : []
  const occurrences = bundles.filter(bundle => bundle === name).length
  if (occurrences !== 1) {
    return { ok: false, reason: 'dsh.profile.bundles must contain ' + name + ' exactly once, found ' + occurrences }
  }
  const installedPath = installedManifestPath(profileDir, name)
  if (!existsSync(installedPath)) {
    return { ok: false, reason: 'installed package manifest is missing on disk: ' + installedPath }
  }
  const installed = readJson(installedPath)
  if (installed.name !== name || installed.version !== version) {
    return { ok: false, reason: 'installed manifest is ' + installed.name + '@' + installed.version + ', expected ' + name + '@' + version }
  }
  return { ok: true, reason: '', installedVersion: installed.version, bundles }
}

export function inspectDependenciesAbsent({ profileDir, name }) {
  const manifest = readJson(join(profileDir, 'package.json'))
  if (manifest.dependencies !== undefined && Object.hasOwn(manifest.dependencies, name)) {
    return { ok: false, reason: 'profile dependencies still contain ' + name }
  }
  return { ok: true, reason: '' }
}

export function bundleIndexOf(profileDir, name) {
  const manifest = readJson(join(profileDir, 'package.json'))
  const bundles = Array.isArray(manifest.dsh?.profile?.bundles) ? manifest.dsh.profile.bundles : []
  return bundles.indexOf(name)
}

export function ensureBundleListed(manifest, name) {
  const current = Array.isArray(manifest.dsh?.profile?.bundles) ? manifest.dsh.profile.bundles : []
  const deduped = current.filter(entry => entry !== name)
  const firstIndex = current.indexOf(name)
  const insertAt = firstIndex >= 0 ? Math.min(firstIndex, deduped.length) : deduped.length
  deduped.splice(insertAt, 0, name)
  return {
    ...manifest,
    dsh: { ...manifest.dsh, profile: { ...manifest.dsh?.profile, bundles: deduped } },
  }
}

export function ensureBundleSelected({ profileDir, name }) {
  const path = join(profileDir, 'package.json')
  const next = ensureBundleListed(readJson(path), name)
  writeJson(path, next)
  return next.dsh.profile.bundles
}

export function planMigrationBundles(bundles, { legacyName, currentName, legacyIndex = -1 }) {
  const rest = bundles.filter(entry => entry !== legacyName && entry !== currentName)
  const insertAt = Number.isInteger(legacyIndex) && legacyIndex >= 0 ? Math.min(legacyIndex, rest.length) : rest.length
  const next = [...rest]
  next.splice(insertAt, 0, currentName)
  return next
}

export function finalizeMigrationProfile({
  profileDir,
  legacyName = LEGACY_NAME,
  currentName = CURRENT_NAME,
  version,
  legacyIndex = -1,
}) {
  const path = join(profileDir, 'package.json')
  const manifest = readJson(path)
  const dependencies = { ...manifest.dependencies }
  delete dependencies[legacyName]
  if (typeof dependencies[currentName] !== 'string' || dependencies[currentName] === '') {
    dependencies[currentName] = version
  }
  const bundles = Array.isArray(manifest.dsh?.profile?.bundles) ? manifest.dsh.profile.bundles : []
  const nextBundles = planMigrationBundles(bundles, { legacyName, currentName, legacyIndex })
  writeJson(path, {
    ...manifest,
    dependencies,
    dsh: { ...manifest.dsh, profile: { ...manifest.dsh?.profile, bundles: nextBundles } },
  })
  const installed = inspectInstalledPackage({ profileDir, name: currentName, version })
  if (!installed.ok) return installed
  const absent = inspectDependenciesAbsent({ profileDir, name: legacyName })
  if (!absent.ok) return absent
  if (nextBundles.includes(legacyName)) {
    return { ok: false, reason: 'dsh.profile.bundles still contains ' + legacyName }
  }
  return { ok: true, reason: '' }
}

export function evaluateDump(dumpText, { present = '', absent = '' } = {}) {
  if (present !== '' && !dumpText.includes(present)) {
    return { ok: false, reason: '--dump-config output does not mention expected package ' + present }
  }
  if (absent !== '' && dumpText.includes(absent)) {
    return { ok: false, reason: '--dump-config output still mentions legacy package ' + absent }
  }
  return { ok: true, reason: '' }
}

const LEGACY_CAUSE_PATTERNS = [
  /dsh: installation rejected:/,
  /Plugin \S+ is incompatible with /,
  /ERR_PNPM_[A-Z0-9_]+/,
  /InvalidArgumentError: invalid onError method/,
]

// Cause lines are extracted separately from the log tail because native compiler
// output can push early node-gyp download errors past tail -n 60.
export function classifyLegacyCliFailure(logText) {
  // oxlint-disable-next-line no-control-regex -- matching ANSI escape codes in CLI logs IS the purpose.
  const clean = String(logText ?? '').replace(/\u001b\[[0-9;]*m/g, '')
  const detailLines = []
  const seen = new Set()
  for (const rawLine of clean.split('\n')) {
    const line = rawLine.trim()
    if (line === '' || seen.has(line)) continue
    if (LEGACY_CAUSE_PATTERNS.some(pattern => pattern.test(line))) {
      seen.add(line)
      if (detailLines.length < 20) detailLines.push(line)
    }
  }
  let kind = 'cli-exit-nonzero'
  if (clean.includes('dsh: installation rejected:')) {
    kind = 'compatibility-gate'
  } else if (clean.includes('ERR_PNPM_EXECUTOR_LIFECYCLE_SCRIPT_FAILED') || clean.includes('InvalidArgumentError: invalid onError method')) {
    kind = 'native-lifecycle-failed'
  }
  return { kind, detailLines }
}

function parseCli(argv) {
  const command = argv[0] ?? ''
  const opts = {}
  for (let i = 1; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg.startsWith('--')) {
      const key = arg.slice(2)
      opts[key] = argv[i + 1]
      i += 1
    }
  }
  return { command, opts }
}

async function main() {
  const { command, opts } = parseCli(process.argv.slice(2))
  const registry = opts.registry || DEFAULT_REGISTRY
  const fail = message => {
    console.error('[e2e-registry] ' + message)
    process.exit(1)
  }
  switch (command) {
    case 'resolve-target': {
      const result = await resolveTargetVersion({
        requested: opts.version || '',
        name: opts.name || CURRENT_NAME,
        registry,
      })
      console.error('[e2e-registry] target ' + result.name + '@' + result.version + ' (' + result.source + ') on ' + registry)
      console.log(result.version)
      return
    }
    case 'seed-profile':
      if (!opts.dir) fail('seed-profile requires --dir')
      seedWebProfile({ dir: resolve(opts.dir) })
      return
    case 'assert-installed': {
      const result = inspectInstalledPackage({ profileDir: resolve(opts.dir), name: opts.name, version: opts.version })
      if (!result.ok) fail(result.reason)
      console.log('[e2e-registry] verified installed ' + opts.name + '@' + result.installedVersion + ' selected once in bundles')
      return
    }
    case 'assert-deps-absent': {
      const result = inspectDependenciesAbsent({ profileDir: resolve(opts.dir), name: opts.name })
      if (!result.ok) fail(result.reason)
      console.log('[e2e-registry] verified ' + opts.name + ' removed from profile dependencies')
      return
    }
    case 'ensure-bundle':
      ensureBundleSelected({ profileDir: resolve(opts.dir), name: opts.name })
      return
    case 'bundle-index':
      console.log(String(bundleIndexOf(resolve(opts.dir), opts.name)))
      return
    case 'finalize-migration': {
      const result = finalizeMigrationProfile({
        profileDir: resolve(opts.dir),
        legacyName: opts.legacy || LEGACY_NAME,
        currentName: opts.current || CURRENT_NAME,
        version: opts.version,
        legacyIndex: Number(opts['legacy-index'] ?? -1),
      })
      if (!result.ok) fail(result.reason)
      console.log('[e2e-registry] finalized migration to ' + (opts.current || CURRENT_NAME) + '@' + opts.version)
      return
    }
    case 'verify-legacy-artifact': {
      const result = await verifyLegacyArtifact({
        name: opts.name || LEGACY_NAME,
        version: opts.version,
        migrateTo: opts.current || CURRENT_NAME,
        registry,
      })
      if (!result.ok) fail('legacy artifact verification failed: ' + result.reason)
      console.log('[e2e-registry] verified online legacy artifact ' + result.name + '@' + result.version + ' integrity, coverage, manifest and dsh.migrate.to')
      return
    }
    case 'check-dump': {
      const result = evaluateDump(readFileSync(opts.file, 'utf8'), { present: opts.present || '', absent: opts.absent || '' })
      if (!result.ok) fail(result.reason)
      return
    }
    case 'classify-legacy-failure': {
      if (!opts.file) fail('classify-legacy-failure requires --file')
      const result = classifyLegacyCliFailure(readFileSync(opts.file, 'utf8'))
      for (const line of result.detailLines) console.error(line)
      console.log(result.kind)
      return
    }
    default:
      fail('unknown subcommand ' + JSON.stringify(command))
  }
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  main().catch(error => {
    console.error('[e2e-registry] crashed: ' + (error instanceof Error ? error.message : String(error)))
    process.exit(1)
  })
}
