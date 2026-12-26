import { describe, expect, it } from 'vitest'
import { parse, stringify } from 'yaml'
import { forAll, type Prng } from '../../../shared/testing/pbt.ts'
import { composedEntryIdsOf } from '../src/host/gateway.ts'
import { declaredRowIds, pruneOrphanRowOverrides, repairStaleRowNames } from '../src/host/rows.ts'

type Row = Record<string, unknown>

function isRow(value: unknown): value is Row {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function pushOnce(id: string | undefined, out: string[], seen: Set<string>): void {
  if (id === undefined || seen.has(id)) return
  seen.add(id)
  out.push(id)
}

function oracleMatches(got: string, expected: string): boolean {
  return got === expected
}

function sortedKey(ids: Iterable<string>): string {
  return JSON.stringify([...ids].sort())
}

function oracleGroupIds(config: unknown, out: string[], seen: Set<string>): void {
  if (!Array.isArray(config)) return
  for (const child of config) {
    if (!isRow(child)) continue
    pushOnce(typeof child.id === 'string' ? child.id : undefined, out, seen)
    if (child.group === true) oracleGroupIds(child.config, out, seen)
  }
}

function oracleDeclaredIds(items: readonly unknown[]): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const item of items) {
    if (!isRow(item)) continue
    if (Array.isArray(item.insert)) {
      for (const entry of item.insert) {
        if (!isRow(entry)) continue
        pushOnce(typeof entry.id === 'string' ? entry.id : undefined, out, seen)
        if (entry.group === true) oracleGroupIds(entry.config, out, seen)
      }
      continue
    }
    pushOnce(typeof item.id === 'string' ? item.id : undefined, out, seen)
    if (item.group === true) oracleGroupIds(item.config, out, seen)
  }
  return out
}

function isManagerOverride(item: unknown): item is Row & { id: string; disabled: boolean } {
  if (!isRow(item) || Object.hasOwn(item, 'insert')) return false
  if (typeof item.id !== 'string' || typeof item.disabled !== 'boolean') return false
  for (const key of Object.keys(item)) {
    if (key !== 'id' && key !== 'name' && key !== 'disabled') return false
  }
  return true
}

const POOL_IDS = [
  'row-a', 'row-b', 'ui-schedule', 'grp-1', 'grp-2', 'child-a',
  'child-b', 'deep-c', 'decoy-1', 'decoy-2', 'web-ui-x', 'web-ui-remote-web-ui',
]

function pickPoolId(rng: Prng): string {
  return rng.pick(POOL_IDS)
}

function genDecoyData(rng: Prng): unknown {
  const mode = rng.int(0, 3)
  if (mode === 0) return { items: [{ id: 'decoy-1' }, { id: 'decoy-2' }], flag: true }
  if (mode === 1) return [{ id: 'decoy-1', x: 1 }, 'plain', { id: 99 }]
  if (mode === 2) return { group: true, config: [{ id: 'decoy-2' }] }
  return { autoTunnel: true, port: 8080 }
}

function genLayerEntry(rng: Prng, depth: number): unknown {
  const mode = depth < 3 ? rng.int(0, 6) : rng.int(0, 4)
  const id = pickPoolId(rng)
  if (mode <= 3) {
    const row: Row = { id }
    if (rng.bool(0.8)) row.name = 'pkg-' + id
    if (rng.bool(0.7)) row.config = genDecoyData(rng)
    if (rng.bool(0.5)) row.disabled = rng.bool()
    return row
  }
  if (mode === 4) {
    const children: unknown[] = []
    const count = rng.int(0, 3)
    for (let i = 0; i < count; i += 1) children.push(rng.bool(0.85) ? genLayerEntry(rng, depth + 1) : 'leaf-scalar')
    return { id, name: 'cordis:group', group: true, config: children }
  }
  if (mode === 5) return { id, group: 'true', config: [{ id: 'decoy-1' }] }
  if (rng.bool(0.5)) return { group: true, config: [{ id: 'child-b' }] }
  return { id: 42, group: true, config: [{ id: 'child-a' }] }
}

function genLayerItems(rng: Prng, size: number): unknown[] {
  const items: unknown[] = []
  const count = rng.int(1, Math.min(10, 2 + Math.floor(size / 12)))
  for (let i = 0; i < count; i += 1) {
    const kind = rng.int(0, 4)
    if (kind === 0) {
      const entries: unknown[] = []
      const n = rng.int(0, 4)
      for (let j = 0; j < n; j += 1) entries.push(rng.bool(0.9) ? genLayerEntry(rng, 0) : 'not-a-map')
      items.push({ insert: entries })
    } else if (kind === 1) {
      items.push({ insert: [{ id: pickPoolId(rng) }], id: 'target-group', config: [{ id: 'decoy-2' }] })
    } else if (kind === 2) {
      items.push('scalar-patch-item')
    } else {
      items.push(genLayerEntry(rng, 0))
    }
  }
  return items
}

function genDumpEntries(rng: Prng, size: number): Row[] {
  const entries: Row[] = []
  const count = rng.int(0, Math.min(8, 1 + Math.floor(size / 15)))
  for (let i = 0; i < count; i += 1) {
    const id = `${pickPoolId(rng)}-${i}`
    if (rng.bool(0.35)) {
      const config: unknown[] = []
      const children = rng.int(0, 3)
      for (let j = 0; j < children; j += 1) {
        if (rng.bool(0.7)) {
          config.push({ id: `${pickPoolId(rng)}-c${j}`, name: 'child-pkg' })
        } else {
          config.push({ group: true, config: [{ id: `${pickPoolId(rng)}-g${j}` }, { name: 'no-id-child' }] })
        }
      }
      entries.push({ id, name: 'cordis:group', group: true, config })
    } else {
      entries.push({ id, name: 'pkg', config: { nested: [{ id: `nested-data-${i}` }], autoTunnel: true } })
    }
  }
  return entries
}

function renderGroupedDump(entries: readonly Row[], rng: Prng): string {
  if (entries.length === 0) return '# == empty-layer\n'
  const blocks: string[] = []
  let index = 0
  while (index < entries.length) {
    const span = rng.int(1, 3)
    const chunk = entries.slice(index, index + span)
    blocks.push(`# == layer-${index}\n` + stringify(chunk).trimEnd())
    index += chunk.length
  }
  return blocks.join('\n') + '\n'
}

function oracleComposedIds(entries: readonly Row[]): Set<string> {
  const ids = new Set<string>()
  for (const entry of entries) {
    if (typeof entry.id === 'string') ids.add(entry.id)
    if (entry.group === true) oracleGroupIds(entry.config, [...ids], ids)
  }
  return ids
}

function genProfileRows(rng: Prng, size: number): unknown[] {
  const rows: unknown[] = []
  const count = rng.int(1, Math.min(14, 3 + Math.floor(size / 8)))
  for (let i = 0; i < count; i += 1) {
    const id = pickPoolId(rng)
    const kind = rng.int(0, 7)
    if (kind === 0) rows.push({ id, disabled: rng.bool() })
    else if (kind === 1) rows.push({ id, name: `pkg-${id}`, disabled: rng.bool() })
    else if (kind === 2) rows.push({ id, name: `pkg-${id}`, disabled: true, config: { autoTunnel: true, relay: false } })
    else if (kind === 3) rows.push({ id, name: `pkg-${id}`, disabled: 'true' })
    else if (kind === 4) rows.push({ id, name: `pkg-${id}` })
    else if (kind === 5) rows.push({ insert: [{ id, name: `pkg-${id}`, disabled: true }] })
    else if (kind === 6) rows.push({ id, group: true, disabled: true, config: [{ id: 'child-a' }] })
    else rows.push({ id: 7, disabled: true })
  }
  return rows
}

function subsetOf(rng: Prng, values: readonly string[]): Set<string> {
  const out = new Set<string>()
  for (const value of values) if (rng.bool(0.5)) out.add(value)
  return out
}

describe('cordis patch layer and row-identity family properties', () => {
  it('operator extracting declared layer ids separates group children from config data', () => {
    // Given arbitrary patch layers mixing inserts, bare rows, groups, and config data carrying decoy ids
    const layerArb = { generate: (rng: Prng, size: number) => genLayerItems(rng, size) }
    // When declaredRowIds reads the serialized layer YAML
    const report = forAll(layerArb, (items) => {
      const yamlText = stringify(items)
      const ids = declaredRowIds(yamlText, 'cordis.patch.yml')
      const expected = oracleDeclaredIds(items)
      // Then declared ids match the independent group-aware oracle exactly once and in order
      expect(oracleMatches(JSON.stringify(ids), JSON.stringify(expected))).toBe(true)
    }, { seed: 0x209101, runs: 250 })
    expect(report.passed).toBe(250)

    // Given a concrete layer with plain config decoys, string group flag, and a two-level nested group
    const fixture = [
      { insert: [{ id: 'grp-top', group: true, config: [{ id: 'child-1' }, { id: 'grp-mid', group: true, config: [{ id: 'child-deep' }] }] }] },
      { id: 'plain-row', config: [{ id: 'decoy-config-id' }], items: [{ id: 'decoy-nested' }] },
      { id: 'string-flag', group: 'true', config: [{ id: 'decoy-string-flag' }] },
    ]
    // When the implementation and two faulty walkers read it
    const fixtureExpected = oracleDeclaredIds(fixture)
    const actual = declaredRowIds(stringify(fixture), 'cordis.patch.yml')
    const allConfigMutant: string[] = []
    const walkAll = (node: unknown): void => {
      if (!isRow(node)) return
      if (typeof node.id === 'string') allConfigMutant.push(node.id)
      if (Array.isArray(node.config)) for (const child of node.config) walkAll(child)
      if (Array.isArray(node.insert)) for (const child of node.insert) walkAll(child)
    }
    for (const item of fixture) walkAll(item)
    const shallowMutant = ['grp-top', 'plain-row', 'string-flag']
    // Then the oracle matches the implementation and rejects both faulty walkers
    expect(oracleMatches(JSON.stringify(actual), JSON.stringify(fixtureExpected))).toBe(true)
    expect(oracleMatches(JSON.stringify(allConfigMutant), JSON.stringify(fixtureExpected))).toBe(false)
    expect(oracleMatches(JSON.stringify(shallowMutant), JSON.stringify(fixtureExpected))).toBe(false)
  })

  it('operator extracting composed dump ids collects group entries and ignores plain config data', () => {
    // Given arbitrary composed trees serialized in the CLI grouped dump format with CRLF or LF endings
    const dumpArb = {
      generate(rng: Prng, size: number) {
        const entries = genDumpEntries(rng, size)
        const dump = renderGroupedDump(entries, rng)
        return { entries, text: rng.bool(0.3) ? dump.replace(/\n/g, '\r\n') : dump }
      },
    }
    // When composedEntryIdsOf parses the dump text
    const report = forAll(dumpArb, ({ entries, text }) => {
      const got = composedEntryIdsOf(text)
      const expected = oracleComposedIds(entries)
      // Then non-empty compositions yield exactly the entry ids and empty ones yield undefined authority
      expect(got === undefined).toBe(expected.size === 0)
      expect(oracleMatches(sortedKey(got ?? []), sortedKey(expected))).toBe(true)
    }, { seed: 0x209102, runs: 250 })
    expect(report.passed).toBe(250)

    // Given a real-shape dump with a plain config data id and a group holding nested child entries
    const dumpText = [
      '# == layer-a',
      '- id: plain-parent',
      '  name: pkg',
      '  config:',
      '    nested:',
      '      - id: data-not-entry',
      '- id: mnemon-bundle',
      '  group: true',
      '  config:',
      '    - id: mnemon-strategy-auto-capture',
      '    - id: inner-group',
      '      group: true',
      '      config:',
      '        - id: deep-child',
      '',
    ].join('\n')
    const expectedIds = new Set(['plain-parent', 'mnemon-bundle', 'mnemon-strategy-auto-capture', 'inner-group', 'deep-child'])
    // When parsed by the implementation, an indent-tolerant regex, and a top-level-only reader
    const actual = composedEntryIdsOf(dumpText)
    const indentRegexIds = [...dumpText.matchAll(/^\s*-\s+id:\s*(.+?)\s*$/gm)].map(match => match[1] ?? '')
    const topOnlyIds = [...dumpText.matchAll(/^-[ \t]+id:[ \t]*(.+?)[ \t]*$/gm)].map(match => match[1] ?? '')
    // Then only the implementation matches the oracle and both faulty readers are rejected
    expect(oracleMatches(sortedKey(actual ?? []), sortedKey(expectedIds))).toBe(true)
    expect(oracleMatches(sortedKey(indentRegexIds), sortedKey(expectedIds))).toBe(false)
    expect(oracleMatches(sortedKey(topOnlyIds), sortedKey(expectedIds))).toBe(false)
  })

  it('operator pruning orphan overrides touches only manager shapes absent from composition and every bundle floor', () => {
    // Given arbitrary profile rows and partial composition dumps paired with bundle layer declaration floors
    const pruneArb = {
      generate(rng: Prng, size: number) {
        const rows = genProfileRows(rng, size)
        const overrideIds = [...new Set(rows.filter(isManagerOverride).map(row => row.id))]
        const floorCoversAll = rng.bool(0.3)
        const composed = subsetOf(rng, overrideIds)
        const layerFloor = floorCoversAll ? new Set(overrideIds) : subsetOf(rng, overrideIds)
        return { rows, composed, layerFloor }
      },
    }
    // When pruneOrphanRowOverrides prunes against the union live floor
    const report = forAll(pruneArb, ({ rows, composed, layerFloor }) => {
      const text = stringify(rows)
      const live = new Set([...composed, ...layerFloor])
      const result = pruneOrphanRowOverrides(text, 'cordis.patch.yml', live)
      const expectedPruned: string[] = []
      const expectedRows = rows.filter((row) => {
        if (isManagerOverride(row) && !live.has(row.id)) {
          expectedPruned.push(row.id)
          return false
        }
        return true
      })
      // Then only absent manager overrides leave, all other rows survive, and a second run is a byte-identical no-op
      expect(oracleMatches(JSON.stringify(result.pruned), JSON.stringify(expectedPruned))).toBe(true)
      expect(parse(result.text)).toEqual(expectedRows)
      expect(result.text === text).toBe(expectedPruned.length === 0)
      const second = pruneOrphanRowOverrides(result.text, 'cordis.patch.yml', live)
      expect(second.pruned).toEqual([])
      expect(second.text).toBe(result.text)
    }, { seed: 0x209103, runs: 300 })
    expect(report.passed).toBe(300)

    // Given a mid-update profile where ui-schedule is absent from the dump but still declared by its bundle layer
    const rows: unknown[] = [
      { id: 'ui-schedule', name: 'sched-pkg', disabled: false },
      { id: 'web-ui-retired', name: 'retired-pkg', disabled: true },
      { id: 'web-ui-retired', disabled: true },
      { id: 'web-ui-config-row', name: 'cfg-pkg', disabled: true, config: { autoTunnel: true } },
      { insert: [{ id: 'inserted-row', disabled: true }] },
      { id: 'nameless-live', disabled: true },
    ]
    const text = stringify(rows)
    const composedOnly = new Set(['nameless-live'])
    const unionLive = new Set(['ui-schedule', 'nameless-live'])
    // When pruning runs with the union floor versus dump-only authority and id-only ownership
    const actual = pruneOrphanRowOverrides(text, 'cordis.patch.yml', unionLive)
    const dumpOnlyMutant = pruneOrphanRowOverrides(text, 'cordis.patch.yml', composedOnly)
    const idOnlyMutantPruned = rows
      .filter(isRow)
      .filter(row => typeof row.id === 'string' && !unionLive.has(row.id))
      .map(row => String(row.id))
    const expectedPruned = ['web-ui-retired', 'web-ui-retired']
    // Then the oracle accepts the union floor result and rejects both historical over-pruning modes
    expect(oracleMatches(JSON.stringify(actual.pruned), JSON.stringify(expectedPruned))).toBe(true)
    expect(oracleMatches(JSON.stringify(dumpOnlyMutant.pruned), JSON.stringify(expectedPruned))).toBe(false)
    expect(oracleMatches(JSON.stringify(idOnlyMutantPruned), JSON.stringify(expectedPruned))).toBe(false)
  })

  it('operator repairing stale row names writes only provable bundle names onto named bare rows in place', () => {
    // Given arbitrary profile rows and a partial map of provable live entry names from bundle patches
    const repairArb = {
      generate(rng: Prng, size: number) {
        const rows: unknown[] = []
        const count = rng.int(1, Math.min(12, 3 + Math.floor(size / 10)))
        for (let i = 0; i < count; i += 1) {
          const id = pickPoolId(rng)
          const kind = rng.int(0, 5)
          if (kind === 0) rows.push({ id, name: `old-pkg/${id}`, config: { repo: 'org/repo' }, disabled: true })
          else if (kind === 1) rows.push({ id, disabled: false })
          else if (kind === 2) rows.push({ id, name: `old-pkg/${id}` })
          else if (kind === 3) rows.push({ insert: [{ id, name: `insert-pkg/${id}` }] })
          else if (kind === 4) rows.push({ id: 3, name: 'numeric-id' })
          else rows.push({ name: 'missing-id' })
        }
        const liveNames = new Map<string, string>()
        for (const id of POOL_IDS) {
          if (rng.bool(0.5)) liveNames.set(id, `new-pkg/${id}`)
        }
        return { rows, liveNames }
      },
    }
    // When repairStaleRowNames repairs against that map
    const report = forAll(repairArb, ({ rows, liveNames }) => {
      const text = stringify(rows)
      const result = repairStaleRowNames(text, 'cordis.patch.yml', liveNames)
      const expectedRows: unknown[] = []
      const expectedRepaired: Array<{ id: string; from: string; to: string }> = []
      for (const row of rows) {
        if (isRow(row) && !Object.hasOwn(row, 'insert') && typeof row.id === 'string' && typeof row.name === 'string') {
          const to = liveNames.get(row.id)
          if (to !== undefined && to !== row.name) {
            expectedRepaired.push({ id: row.id, from: row.name, to })
            expectedRows.push({ ...row, name: to })
            continue
          }
        }
        expectedRows.push(row)
      }
      // Then only provably stale names change, payloads stay intact, and a second pass is a no-op
      expect(oracleMatches(JSON.stringify(result.repaired), JSON.stringify(expectedRepaired))).toBe(true)
      expect(parse(result.text)).toEqual(expectedRows)
      expect(result.text === text).toBe(expectedRepaired.length === 0)
      const second = repairStaleRowNames(result.text, 'cordis.patch.yml', liveNames)
      expect(second.repaired).toEqual([])
      expect(second.text).toBe(result.text)
    }, { seed: 0x190102, runs: 300 })
    expect(report.passed).toBe(300)

    // Given a #1901-shaped profile with a stale aggregate name, an unclaimed row, a nameless row, and an insert row
    const fixtureRows = [
      { id: 'web-ui-task-board', name: '@linxin666/dsh-web-all/task-board', config: { repo: 'org/repo' }, disabled: true },
      { id: 'unclaimed-row', name: 'keep-me' },
      { id: 'web-ui-task-board', disabled: false },
      { insert: [{ id: 'web-ui-task-board', name: 'insert-old' }] },
    ]
    const liveNames = new Map([['web-ui-task-board', '@linxin666/dsh-client-ui-task-board']])
    const expectedRows = [
      { id: 'web-ui-task-board', name: '@linxin666/dsh-client-ui-task-board', config: { repo: 'org/repo' }, disabled: true },
      { id: 'unclaimed-row', name: 'keep-me' },
      { id: 'web-ui-task-board', disabled: false },
      { insert: [{ id: 'web-ui-task-board', name: 'insert-old' }] },
    ]
    // When repaired by the implementation versus name-guessing and row-rebuilding writers
    const actual = repairStaleRowNames(stringify(fixtureRows), 'cordis.patch.yml', liveNames)
    const guessMutant = fixtureRows.map((row) => {
      if (Object.hasOwn(row, 'insert')) return row
      const id = row.id
      if (typeof id !== 'string') return row
      return { ...row, name: liveNames.get(id) ?? `guessed/${id}` }
    })
    const rebuildMutant = fixtureRows.map((row) => {
      const to = liveNames.get(String(row.id))
      if (to === undefined || !('name' in row) || row.name === to) return row
      return { id: row.id, name: to }
    })
    // Then the oracle matches the implementation and rejects both data-losing writers
    expect(oracleMatches(JSON.stringify(parse(actual.text)), JSON.stringify(expectedRows))).toBe(true)
    expect(oracleMatches(JSON.stringify(guessMutant), JSON.stringify(expectedRows))).toBe(false)
    expect(oracleMatches(JSON.stringify(rebuildMutant), JSON.stringify(expectedRows))).toBe(false)
  })
})
