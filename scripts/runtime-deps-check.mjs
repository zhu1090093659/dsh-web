#!/usr/bin/env node

/**
 * Runtime dependency guardrail (issue #70).
 *
 * Every bare (non-relative) import in a package's built lib/ must
 * resolve at consumer install time:
 *
 * - node:* builtins are always available;
 * - @deepseek-ai/* is provided by the DSH runtime (see .npmrc);
 * - everything else must be declared in the package's `dependencies`.
 *
 * A runtime import of a package that only sits in devDependencies crashes
 * dsh web at boot with ERR_MODULE_NOT_FOUND (skin-center 0.1.9, issue #70):
 * pnpm/npm do not install a dependency's devDependencies, so the module
 * cannot resolve. This script makes that whole bug class fail fast in CI
 * instead of at user boot.
 *
 * Package directories are located from git-tracked package.json files under
 * packages/, and each package's lib/ output is walked on disk (lib/ is
 * git-ignored and materialized by pnpm build, so scanning tracked lib/ files
 * would scan nothing and fail closed on the zero-package guard).
 *
 * Usage: node scripts/runtime-deps-check.mjs
 * Tests: node --test scripts/runtime-deps-check.test.mjs
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { dirname, join, relative, sep } from 'node:path'
import { pathToFileURL, fileURLToPath } from 'node:url'
import { parse } from 'es-module-lexer/js'

const ROOT = fileURLToPath(new URL('..', import.meta.url))

export function importSpecifiers(source, name) {
  const [imports] = parse(source, name)
  return imports.filter(record => typeof record.n === 'string').map(record => record.n)
}

/**
 * Check a single package's lib sources against its declared dependencies.
 *
 * Pure function (no filesystem access) so the node:test suite can feed it
 * inline fixtures.
 *
 * @param {{ dependencies?: Record<string,string> }} pkgJson package.json
 * @param {Record<string,string>} files map of file path -> source text
 * @returns {{ file: string, specifier: string }[]} violations
 */
export function checkRuntimeImports(pkgJson, files) {
  const deps = new Set(Object.keys(pkgJson.dependencies ?? {}))
  const violations = []
  for (const [file, source] of Object.entries(files)) {
    for (const specifier of importSpecifiers(source, file)) {
      if (specifier === '' || /^['".]/.test(specifier)) continue
      if (specifier.startsWith('node:')) continue
      if (specifier.startsWith('@deepseek-ai/')) continue
      const depKey = specifier.startsWith('@')
        ? specifier.split('/').slice(0, 2).join('/')
        : specifier.split('/')[0]
      if (deps.has(depKey)) continue
      violations.push({ file, specifier })
    }
  }
  return violations
}

function trackedPackageFiles() {
  const files = execFileSync('git', ['ls-files', 'packages'], { encoding: 'utf8', cwd: ROOT })
    .split('\n')
    .filter(Boolean)
  // package.json. Grouping by plain dirname() strands lib/ files in their
  // own package.json-less group and the gate then scans zero files.
  const tracked = new Set(files)
  const byDir = new Map()
  for (const file of files) {
    let dir = dirname(file)
    while (dir !== '.' && dir !== 'packages' && !tracked.has(dir + '/package.json')) dir = dirname(dir)
    if (!tracked.has(dir + '/package.json')) continue
    if (!byDir.has(dir)) byDir.set(dir, [])
    byDir.get(dir).push(file)
  }
  return byDir
}

const isCli = process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url

function walkDiskLibFiles(pkgDir) {
  const libDir = join(ROOT, pkgDir, 'lib')
  if (!existsSync(libDir)) return []
  const out = []
  const walk = (current) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = join(current, entry.name)
      if (entry.isDirectory()) {
        if (entry.name === 'types') continue
        walk(full)
      } else if (entry.isFile() && /\.(?:js|cjs|mjs)$/.test(entry.name)) {
        out.push(relative(ROOT, full).split(sep).join('/'))
      }
    }
  }
  walk(libDir)
  return out.sort()
}

if (isCli) {
  const byDir = trackedPackageFiles()
  let failed = 0
  let scanned = 0
  for (const [dir, files] of byDir) {
    if (!files.includes(`${dir}/package.json`)) continue
    const pkgPath = join(ROOT, dir, 'package.json')
    if (!existsSync(pkgPath)) continue
    const pkgJson = JSON.parse(readFileSync(pkgPath, 'utf8'))
    const libFiles = walkDiskLibFiles(dir)
    if (libFiles.length === 0) continue
    scanned += 1
    const sources = Object.fromEntries(libFiles.map((f) => [f, readFileSync(join(ROOT, f), 'utf8')]))
    const violations = checkRuntimeImports(pkgJson, sources)
    if (violations.length === 0) {
      console.log(`[OK]   ${pkgJson.name} (${libFiles.length} lib files)`)
    } else {
      failed += 1
      console.error(`[FAIL] ${pkgJson.name}`)
      for (const v of violations) {
        console.error(`       ${v.file} imports "${v.specifier}" which is not in dependencies`)
      }
    }
  }
  if (scanned === 0) {
    console.error('\n0 built packages found — run `pnpm build` before running runtime-deps:check')
    process.exit(1)
  }
  if (failed > 0) {
    console.error(`\n${failed} package(s) FAILED runtime dependency check`)
    process.exit(1)
  }
  console.log(`\nall ${scanned} scanned packages pass the runtime dependency check`)
}
