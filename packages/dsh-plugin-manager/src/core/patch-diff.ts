export type LayerState = 'enabled' | 'disabled' | 'uninstalled'

export interface LayerSnapshot {
  rows: ReadonlyMap<string, boolean>
  bundles: readonly string[]
}

export interface LayerChange {
  id: string
  from: LayerState
  to: LayerState
}

export function diffLayer(before: LayerSnapshot, after: LayerSnapshot): LayerChange[] {
  const ids = new Set<string>()
  for (const id of before.rows.keys()) ids.add(id)
  for (const id of after.rows.keys()) ids.add(id)
  for (const bundle of before.bundles) ids.add(bundle)
  for (const bundle of after.bundles) ids.add(bundle)

  const stateOf = (snapshot: LayerSnapshot, id: string): LayerState => {
    const row = snapshot.rows.get(id)
    if (row !== undefined) return row ? 'enabled' : 'disabled'
    if (snapshot.bundles.includes(id)) return 'enabled'
    return 'uninstalled'
  }

  const changes: LayerChange[] = []
  for (const id of ids) {
    const from = stateOf(before, id)
    const to = stateOf(after, id)
    if (from !== to) changes.push({ id, from, to })
  }
  return changes.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
}

export function significantChanges(changes: LayerChange[]): LayerChange[] {
  return changes.filter(change => !(change.from === 'uninstalled' && change.to === 'enabled'))
}

// A claimed id already in use double-mounts at the next boot.
export function overlappingIds(claimed: readonly string[], taken: ReadonlySet<string>): string[] {
  return claimed.filter(id => taken.has(id))
}
