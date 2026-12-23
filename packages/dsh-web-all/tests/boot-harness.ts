import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { it } from 'vitest'

export const PACKAGE_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const require = createRequire(import.meta.url)

function resolveHostBoot(): string | null {
  for (const base of [PACKAGE_DIR, join(PACKAGE_DIR, '../..'), '/opt/homebrew/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-app-boot']) {
    let candidate: string
    try {
      candidate = require.resolve('@deepseek-ai/dsh-app-boot', { paths: [base] })
    } catch {
      continue
    }
    if (loadsOwnHostFaces(candidate)) return candidate
  }
  return null
}

function loadsOwnHostFaces(candidate: string): boolean {
  const manifest = JSON.parse(readFileSync(join(dirname(dirname(candidate)), 'package.json'), 'utf8')) as {
    peerDependencies?: Record<string, string>
    peerDependenciesMeta?: Record<string, { optional?: boolean }>
  }
  const faces = Object.keys(manifest.peerDependencies ?? {})
    .filter((name) => manifest.peerDependenciesMeta?.[name]?.optional !== true)
  return faces.every((name) => {
    try {
      require.resolve(name, { paths: [dirname(candidate)] })
      return true
    } catch {
      return false
    }
  })
}

export const HOST_BOOT = resolveHostBoot()
export const HOST_BOOT_URL = HOST_BOOT === null ? null : pathToFileURL(HOST_BOOT).href
export const HOST_SCHEMATERY_URL = HOST_BOOT === null ? null : pathToFileURL(require.resolve('@deepseek-ai/schemastery', { paths: [dirname(HOST_BOOT)] })).href

export const HOST_DIR = HOST_BOOT === null ? null : dirname(dirname(dirname(HOST_BOOT)))

export const dshIt = HOST_BOOT ? it : it.skip

export interface BootRun {
  ok: boolean
  output: string
  error?: string
}

export function standardFixtures(): Record<string, string> {
  return {
    'bad.mjs': 'export function apply() { throw new Error("real plugin start boom") }\n',
    'good.mjs': 'export function apply(ctx) { ctx.provide("goodSvc", { ok: true }); globalThis.__GOOD = 1 }\n',
    'late-web.mjs': 'export function apply(ctx) { const regs = []; ctx.provide("webServer", { register: (r) => { regs.push(r.path); globalThis.__REGS = regs; return () => {} } }) }\n',
  }
}

export function runBootScript(script: string, fixtures: Record<string, string> = {}): BootRun {
  if (HOST_BOOT === null || HOST_DIR === null) throw new Error('no usable dsh-app-boot was resolved: run dshIt-gated scenarios only')
  const dir = mkdtempSync(join(tmpdir(), 'dsh-shell-it-'))
  const withPaths = (source: string): string => source
    .replaceAll('__DIR__', dir.replaceAll('\\', '/'))
    .replaceAll('__PKG__', join(PACKAGE_DIR, 'lib').replaceAll('\\', '/'))
    .replaceAll('__SCHEMATERY__', HOST_SCHEMATERY_URL!)
  for (const [name, content] of Object.entries({ ...standardFixtures(), ...fixtures })) {
    writeFileSync(join(dir, name), withPaths(content))
  }
  writeFileSync(join(dir, 'cordis.yml'), '[]\n')
  writeFileSync(join(dir, 'scenario.mjs'), withPaths(script))
  try {
    const stdout = execFileSync(process.execPath, [join(dir, 'scenario.mjs')], { encoding: 'utf8', timeout: 30_000 })
    const line = stdout.trim().split('\n').find(l => l.startsWith('{'))
    return { ok: true, output: line ?? '' }
  } catch (error) {
    const e = error as { stdout?: string; stderr?: string }
    const line = (e.stdout ?? '').trim().split('\n').find(l => l.startsWith('{'))
    if (line !== undefined) return { ok: true, output: line }
    return { ok: false, output: '', error: (e.stderr ?? String(error)).slice(0, 200) }
  }
}
