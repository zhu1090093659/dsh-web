
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { InstalledPluginChild, InstalledPluginItem } from '../core/protocol.ts'
import type { LayerSnapshot } from '../core/patch-diff.ts'
import { bareRowEnabled, bareRowId, claimedIdsOf, inspectBundlePatch, parsePatch } from './rows.ts'
import { readProfileManifest, stripBom, type ProfileFacts } from './profile.ts'

// Keep the writer's own rows mounted; web-ui-compat stays optional because family rows mount their own packages.
export const LOCKED_ENTRY_IDS: ReadonlySet<string> = new Set([
  'ui-plugin-manager-update-check',
  'web-ui-plugin-manager',
  'ui-web-ui-settings',
  'web-ui-settings',
])

export interface GatewaySnapshot {
  plugins: InstalledPluginItem[]
  layer: LayerSnapshot
}

function modulePathOf(profileDir: string, name: string): string {
  return join(profileDir, 'node_modules', ...name.split('/'))
}

export function sourceKindOf(spec: string): 'npm' | 'git' {
  return /^(link:|file:|git:|github:|git\+|https?:\/\/github\.com)/.test(spec) ? 'git' : 'npm'
}

// Read and write the same claimed entry-id space so switches affect loader rows.
export async function claimedEntryIdsOf(facts: ProfileFacts, name: string): Promise<string[]> {
  const patchPath = join(modulePathOf(facts.profileDir, name), 'cordis.patch.yml')
  try {
    const text = stripBom(await readFile(patchPath, 'utf8'))
    const ids = claimedIdsOf(text)
    if (ids.length > 0) return ids
  } catch {
  }
  return [name]
}

// Override rows must carry the inserted entry's exact name or include semantics skip them.
export async function claimedEntryRowsOf(facts: ProfileFacts, name: string): Promise<Array<{ id: string; name: string; baseEnabled: boolean }>> {
  const patchPath = join(modulePathOf(facts.profileDir, name), 'cordis.patch.yml')
  try {
    const text = stripBom(await readFile(patchPath, 'utf8'))
    const { insertRows: rows, defaults } = inspectBundlePatch(text)
    const claimed = rows.filter((row): row is { id: string; name?: string } => row.id !== undefined)
    if (claimed.length > 0) {
      return claimed.map(row => ({ id: row.id, name: row.name ?? name, baseEnabled: defaults.get(row.id) ?? true }))
    }
  } catch {
  }
  return [{ id: name, name, baseEnabled: true }]
}

export async function buildPluginRow(
  facts: ProfileFacts,
  name: string,
  spec: string,
  rowEnabled: ReadonlyMap<string, boolean>,
): Promise<InstalledPluginItem> {
  const moduleDir = modulePathOf(facts.profileDir, name)
  let version = 'unknown'
  try {
    const text = await readFile(join(moduleDir, 'package.json'), 'utf8')
    const parsed = JSON.parse(stripBom(text)) as { version?: unknown }
    if (typeof parsed.version === 'string') version = parsed.version
  } catch {
    version = 'unknown'
  }

  let bundlePatch = '[]'
  const bundlePatchPath = join(moduleDir, 'cordis.patch.yml')
  if (existsSync(bundlePatchPath)) {
    try {
      bundlePatch = stripBom(await readFile(bundlePatchPath, 'utf8'))
    } catch {
      bundlePatch = '[]'
    }
  }
  const inspected = inspectBundlePatch(bundlePatch)
  const insertRows = inspected.insertRows
    .filter((row): row is { id: string; name?: string; plugin?: string } => row.id !== undefined)
  const entryIds = insertRows.length > 0 ? insertRows.map(row => row.id) : [name]
  // Loader precedence is user override, bundle default, then enabled.
  const bundleDefaults = inspected.defaults
  const enabled = entryIds.every(id => rowEnabled.get(id) ?? bundleDefaults.get(id) ?? true)
  // Aggregate children remain individually switchable even though uninstall is whole-package.
  const children: InstalledPluginChild[] | undefined = insertRows.length > 1
    ? insertRows.map(row => ({
      id: row.id,
      name: row.plugin ?? row.name ?? row.id,
      enabled: rowEnabled.get(row.id) ?? bundleDefaults.get(row.id) ?? true,
      ...LOCKED_ENTRY_IDS.has(row.id) ? { locked: true } : {},
    }))
    : undefined

  return {
    id: name,
    name,
    version,
    source: { kind: sourceKindOf(spec), spec },
    installedAt: '',
    enabled,
    ...children !== undefined ? { children } : {},
  }
}

export async function findRowOwner(
  facts: ProfileFacts,
  dependencies: readonly string[],
  entryId: string,
): Promise<{ packageName: string; row: { id: string; name: string; baseEnabled: boolean } } | undefined> {
  for (const name of dependencies) {
    const rows = await claimedEntryRowsOf(facts, name)
    const row = rows.find(candidate => candidate.id === entryId)
    if (row !== undefined) return { packageName: name, row }
  }
  return undefined
}

export async function snapshotGateway(facts: ProfileFacts, patchText: string): Promise<GatewaySnapshot> {
  const manifest = await readProfileManifest(facts.packageJsonPath)

  // Invalid patch YAML is a repair case and must fail loudly.
  const parsed = parsePatch(patchText, facts.patchPath)
  const rowEnabled = new Map<string, boolean>()
  for (const item of parsed.root.items) {
    const id = bareRowId(item)
    if (id !== undefined) rowEnabled.set(id, bareRowEnabled(item))
  }

  const plugins: InstalledPluginItem[] = []
  for (const name of Object.keys(manifest.dependencies).sort()) {
    plugins.push(await buildPluginRow(facts, name, manifest.dependencies[name], rowEnabled))
  }

  return {
    plugins,
    layer: { rows: rowEnabled, bundles: manifest.bundles },
  }
}
