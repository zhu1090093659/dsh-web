// CLI reconciliation can re-add a bundle already mounted by a patch row; strip only those new duplicates.

import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { isMap } from 'yaml'
import { bareRowEnabled, bareRowName, insertRowsOf, parsePatch, type InsertRow } from './rows.ts'
import { stripBom, type ProfileFacts } from './profile.ts'

export interface GuardSnapshot {
  patchText: string
  dependencies: readonly string[]
  rowEnabled: ReadonlyMap<string, boolean>
}

export function newlyAddedBundles(before: readonly string[], after: readonly string[]): string[] {
  return after.filter(name => !before.includes(name))
}

// A profile-disabled row mounts nothing and cannot justify stripping a bundle entry.
function collectRow(mounted: Set<string>, rowEnabled: ReadonlyMap<string, boolean>, row: InsertRow): void {
  if (row.name === undefined || row.name === '') return
  if (row.id !== undefined && rowEnabled.get(row.id) === false) return
  mounted.add(row.name)
}

export async function rowMountedPackageNames(facts: ProfileFacts, before: GuardSnapshot): Promise<ReadonlySet<string>> {
  const mounted = new Set<string>()
  try {
    const { root } = parsePatch(before.patchText, facts.patchPath)
    for (const item of root.items) {
      if (!isMap(item)) continue
      const name = bareRowName(item)
      if (name !== undefined && bareRowEnabled(item)) mounted.add(name)
    }
  } catch {
    // A broken before-state patch yields no row names; the CLI owns the write error.
  }
  for (const row of insertRowsOf(before.patchText)) {
    collectRow(mounted, before.rowEnabled, row)
  }
  for (const dependency of before.dependencies) {
    const patchPath = join(facts.profileDir, 'node_modules', ...dependency.split('/'), 'cordis.patch.yml')
    let text: string
    try {
      text = await readFile(patchPath, 'utf8')
    } catch {
      continue
    }
    for (const row of insertRowsOf(text)) {
      collectRow(mounted, before.rowEnabled, row)
    }
  }
  return mounted
}

export async function duplicateMountBundles(
  facts: ProfileFacts,
  before: GuardSnapshot,
  beforeBundles: readonly string[],
  afterBundles: readonly string[],
): Promise<string[]> {
  const added = newlyAddedBundles(beforeBundles, afterBundles)
  if (added.length === 0) return []
  const mounted = await rowMountedPackageNames(facts, before)
  return added.filter(name => mounted.has(name))
}

export async function declaresBundle(facts: ProfileFacts, name: string): Promise<boolean> {
  let text: string
  try {
    text = await readFile(join(facts.profileDir, 'node_modules', ...name.split('/'), 'package.json'), 'utf8')
  } catch {
    return false
  }
  try {
    const parsed = JSON.parse(stripBom(text)) as { dsh?: { bundle?: unknown } }
    const bundle = parsed.dsh?.bundle
    return typeof bundle === 'object' && bundle !== null
  } catch {
    return false
  }
}
