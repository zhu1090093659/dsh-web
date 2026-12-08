// YAML round-tripping preserves unrelated rows and comments; the !!js tag keeps loader expressions literal.

import { randomUUID } from 'node:crypto'
import { copyFile, rename, unlink, writeFile } from 'node:fs/promises'
import { isMap, isScalar, isSeq, parseDocument, type Document, type ScalarTag, type YAMLMap, type YAMLSeq } from 'yaml'

// Back up once, then write a unique temporary file and rename it over the target.
export async function writePatchAtomic(patchPath: string, text: string): Promise<void> {
  await copyFile(patchPath, `${patchPath}.bak-plugin-manager`).catch(() => {})
  const tmpPath = `${patchPath}.${String(process.pid)}.${randomUUID().slice(0, 8)}.tmp`
  try {
    await writeFile(tmpPath, text, { mode: 0o600 })
    await rename(tmpPath, patchPath)
  } catch (error) {
    await unlink(tmpPath).catch(() => {})
    throw error
  }
}

export const JS_EXPRESSION_TAG: ScalarTag = {
  tag: 'tag:yaml.org,2002:js',
  resolve: value => value,
}

export interface PatchDocumentView {
  readonly document: Document
  readonly root: YAMLSeq
}

export function parsePatch(text: string, filename: string): PatchDocumentView {
  const document = parseDocument(text, {
    customTags: [JS_EXPRESSION_TAG],
    prettyErrors: true,
    uniqueKeys: true,
  })
  if (document.errors.length > 0) {
    const firstError = document.errors[0]
    throw new Error(`plugin-manager: cannot parse ${filename}: ${firstError?.message ?? 'invalid YAML'}`)
  }
  const root = document.contents
  if (!isSeq(root)) {
    throw new Error(`plugin-manager: ${filename} must contain a top-level YAML array`)
  }
  return { document, root }
}

function isBareRow(item: unknown): item is YAMLMap {
  return isMap(item) && !item.has('insert')
}

export function bareRowId(item: unknown): string | undefined {
  if (!isBareRow(item)) return undefined
  const id = item.get('id', true)
  return isScalar(id) && typeof id.value === 'string' ? id.value : undefined
}

export function bareRowName(item: unknown): string | undefined {
  if (!isBareRow(item)) return undefined
  const name = item.get('name', true)
  return isScalar(name) && typeof name.value === 'string' ? name.value : undefined
}

export function bareRowEnabled(item: unknown): boolean {
  if (!isBareRow(item)) return true
  const disabled = item.get('disabled', true)
  return !(isScalar(disabled) && disabled.value === true)
}

// Parse a bundle patch once when both inserted row metadata and default enabled states are needed.
export function inspectBundlePatch(patchText: string): { insertRows: InsertRow[]; defaults: Map<string, boolean> } {
  const insertRows: InsertRow[] = []
  const defaults = new Map<string, boolean>()
  const trimmed = patchText.trim()
  if (trimmed === '' || trimmed === '[]') return { insertRows, defaults }
  try {
    const { root } = parsePatch(patchText, 'bundle patch')
    for (const item of root.items) {
      if (!isMap(item)) continue
      const insert = item.get('insert', true)
      if (isSeq(insert)) {
        for (const entry of insert.items) {
          if (!isMap(entry)) continue
          const idNode = entry.get('id', true)
          const nameNode = entry.get('name', true)
          const configNode = entry.get('config', true)
          const pluginNode = isMap(configNode) ? configNode.get('plugin', true) : undefined
          const id = isScalar(idNode) && typeof idNode.value === 'string' ? idNode.value : undefined
          insertRows.push({
            id,
            name: isScalar(nameNode) && typeof nameNode.value === 'string' ? nameNode.value : undefined,
            plugin: isScalar(pluginNode) && typeof pluginNode.value === 'string' ? pluginNode.value : undefined,
          })
          if (id === undefined) continue
          const disabled = entry.get('disabled', true)
          if (isScalar(disabled) && typeof disabled.value === 'boolean') defaults.set(id, disabled.value !== true)
        }
        continue
      }
      const id = bareRowId(item)
      if (id === undefined) continue
      const disabled = item.get('disabled', true)
      if (isScalar(disabled) && typeof disabled.value === 'boolean') defaults.set(id, disabled.value !== true)
    }
    return { insertRows, defaults }
  } catch {
    return { insertRows: [], defaults: new Map<string, boolean>() }
  }
}

// An unmentioned id has no layer opinion; absence is not enabled.
export function rowDefaultEnabledOf(patchText: string): Map<string, boolean> {
  return inspectBundlePatch(patchText).defaults
}

export function findBareRow(root: YAMLSeq, id: string): { row: YAMLMap; index: number } | undefined {
  const index = root.items.findIndex(item => isBareRow(item) && bareRowId(item) === id)
  if (index === -1) return undefined
  const row = root.items[index]
  return isMap(row) ? { row, index } : undefined
}

export function claimedIdsOf(patchText: string): string[] {
  const ids: string[] = []
  for (const row of insertRowsOf(patchText)) {
    if (row.id !== undefined) ids.push(row.id)
  }
  return ids
}

function entryIdOf(node: unknown): string | undefined {
  if (!isMap(node)) return undefined
  const id = node.get('id', true)
  return isScalar(id) && typeof id.value === 'string' ? id.value : undefined
}

// group.config contains mounted child entries, unlike ordinary row config data.
export function isGroupEntry(node: unknown): boolean {
  if (!isMap(node)) return false
  const group = node.get('group', true)
  return isScalar(group) && typeof group.value === 'boolean' && group.value
}

// Descend only through group.config so an id-shaped data value is not treated as an entry.
export function collectGroupEntryIds(config: unknown, ids: Set<string>): void {
  if (!isSeq(config)) return
  for (const child of config.items) {
    const id = entryIdOf(child)
    if (id !== undefined) ids.add(id)
    if (isMap(child) && isGroupEntry(child)) collectGroupEntryIds(child.get('config', true), ids)
  }
}

// Parse failures leave declarations unknown, never empty.
export function declaredRowIds(patchText: string, filename: string): string[] {
  const { root } = parsePatch(patchText, filename)
  const ids: string[] = []
  const push = (value: string | undefined): void => {
    if (value === undefined || ids.includes(value)) return
    ids.push(value)
  }
  const pushGroupChildren = (node: YAMLMap): void => {
    if (!isGroupEntry(node)) return
    const children = new Set<string>()
    collectGroupEntryIds(node.get('config', true), children)
    for (const child of children) push(child)
  }
  for (const item of root.items) {
    if (!isMap(item)) continue
    const insert = item.get('insert', true)
    if (isSeq(insert)) {
      for (const entry of insert.items) {
        if (!isMap(entry)) continue
        push(entryIdOf(entry))
        pushGroupChildren(entry)
      }
      continue
    }
    push(entryIdOf(item))
    pushGroupChildren(item)
  }
  return ids
}

export interface InsertRow {
  id?: string
  name?: string
  plugin?: string
}

// The inserted row name is both the loader import target and the include-semantics match key.
export function insertRowsOf(patchText: string): InsertRow[] {
  return inspectBundlePatch(patchText).insertRows
}

export function findInsertRow(root: YAMLSeq, id: string): YAMLMap | undefined {
  for (const item of root.items) {
    if (!isMap(item)) continue
    const insert = item.get('insert', true)
    if (!isSeq(insert)) continue
    for (const entry of insert.items) {
      if (!isMap(entry)) continue
      const entryId = entry.get('id', true)
      if (isScalar(entryId) && entryId.value === id) return entry
    }
  }
  return undefined
}

// Enabling removes a redundant override, except a bundle-disabled row needs explicit disabled: false.
export function setRowEnabled(text: string, filename: string, id: string, name: string, enabled: boolean, baseEnabled = true): string {
  const { document, root } = parsePatch(text, filename)
  const insertRow = findInsertRow(root, id)
  if (insertRow !== undefined) {
    insertRow.set('disabled', document.createNode(!enabled))
    return document.toString({ lineWidth: 0 }) + '\n'
  }
  let found = findBareRow(root, id)
  let effBase = baseEnabled
  if (found === undefined && name !== undefined) {
    const byName: { row: YAMLMap; index: number }[] = []
    root.items.forEach((item, index) => {
      if (!isBareRow(item) || bareRowName(item) !== name || bareRowId(item) === undefined) return
      if (isMap(item)) byName.push({ row: item, index })
    })
    if (byName.length === 1) {
      found = byName[0]
      effBase = false
    }
  }
  if (enabled) {
    if (found === undefined) {
      if (effBase) return text
      root.items.push(document.createNode({ id, name, disabled: false }))
    } else if (effBase) {
      root.items.splice(found.index, 1)
    } else {
      found.row.set('disabled', document.createNode(false))
    }
  } else {
    if (found !== undefined) {
      found.row.set('disabled', document.createNode(true))
    } else {
      root.items.push(document.createNode({ id, name, disabled: true }))
    }
  }
  return document.toString({ lineWidth: 0 }) + '\n'
}

const OVERRIDE_ROW_KEYS: ReadonlySet<string> = new Set(['id', 'name', 'disabled'])

// Edit only bare rows with exactly this package's override keys; every other row belongs to another writer.
export function overrideRowId(item: unknown): string | undefined {
  if (!isBareRow(item)) return undefined
  const id = bareRowId(item)
  if (id === undefined) return undefined
  const disabled = item.get('disabled', true)
  if (!(isScalar(disabled) && typeof disabled.value === 'boolean')) return undefined
  for (const pair of item.items) {
    const key = pair.key
    if (!isScalar(key) || !OVERRIDE_ROW_KEYS.has(String(key.value))) return undefined
  }
  return id
}

export interface PrunedOverrides {
  readonly text: string
  readonly pruned: string[]
}

// Prune only this package's overrides for ids the composed profile no longer declares.
export function pruneOrphanRowOverrides(text: string, filename: string, composedIds: ReadonlySet<string>): PrunedOverrides {
  const { document, root } = parsePatch(text, filename)
  const pruned: string[] = []
  for (let index = root.items.length - 1; index >= 0; index -= 1) {
    const item = root.items[index]
    const id = overrideRowId(item)
    if (id === undefined || composedIds.has(id)) continue
    pruned.unshift(id)
    // Move a pruned row's leading comment to the next row so user text survives.
    const comment = isMap(item) ? item.commentBefore : undefined
    root.items.splice(index, 1)
    if (comment === undefined || comment === null || comment === '') continue
    const next = root.items[index]
    if (isMap(next) || isSeq(next)) {
      next.commentBefore = appendComment(comment, next.commentBefore)
    } else {
      document.comment = appendComment(comment, document.comment)
    }
  }
  if (pruned.length === 0) return { text, pruned }
  const serialized = document.toString({ lineWidth: 0 })
  const body = serialized.endsWith('\n') ? serialized.slice(0, -1) : serialized
  return { text: `${body}${text.endsWith('\n') ? '\n' : ''}`, pruned }
}

function appendComment(first: string, second: string | null | undefined): string {
  return second === undefined || second === null || second === '' ? first : `${first}\n${second}`
}

export interface RepairedRowNames {
  readonly text: string
  readonly repaired: Array<{ id: string; from: string; to: string }>
}

// Repair row names from the bundle patches the loader composes; an unprovable name must not be written.
export function repairStaleRowNames(text: string, filename: string, liveNames: ReadonlyMap<string, string>): RepairedRowNames {
  const { document, root } = parsePatch(text, filename)
  const repaired: Array<{ id: string; from: string; to: string }> = []
  for (const item of root.items) {
    if (!isBareRow(item)) continue
    const id = bareRowId(item)
    const from = bareRowName(item)
    if (id === undefined || from === undefined) continue
    const to = liveNames.get(id)
    if (to === undefined || to === from) continue
    item.set('name', document.createNode(to))
    repaired.push({ id, from, to })
  }
  if (repaired.length === 0) return { text, repaired }
  const serialized = document.toString({ lineWidth: 0 })
  const body = serialized.endsWith('\n') ? serialized.slice(0, -1) : serialized
  return { text: `${body}${text.endsWith('\n') ? '\n' : ''}`, repaired }
}
