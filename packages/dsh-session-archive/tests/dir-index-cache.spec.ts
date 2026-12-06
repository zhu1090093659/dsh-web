// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DirIndexCache } from '../src/host/dir-index-cache.ts'
import { indexSessionDirs } from '../src/host/session-files.ts'
import { buildInventory } from '../src/host/inventory.ts'
import { createFakeHost } from './fixtures.ts'

function makeRoot(ids: readonly string[]): string {
  const home = mkdtempSync(join(tmpdir(), 'dsh-dir-index-cache-'))
  const project = join(home, 'sessions', '--demo--')
  mkdirSync(project, { recursive: true })
  for (const id of ids) {
    const dir = join(project, id.startsWith('session-') ? id.slice('session-'.length) : id)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'session.jsonl.zstd'), Buffer.alloc(32, 3))
  }
  return join(home, 'sessions')
}

describe('Given a sessions root whose directory walk is expensive', () => {
  it('operator pays for one scan across the passes of a single action', () => {
    // Given a root with a session directory
    const root = makeRoot(['abc'])
    let clock = 1_000
    const cache = new DirIndexCache({ ttlMs: 2_000, scan: () => indexSessionDirs(root), now: () => clock })

    // When several passes read the index inside the window
    const first = cache.get()
    clock += 500
    const second = cache.get()
    clock += 1_000
    const third = cache.get()

    // Then one real scan served them all, and the shared index is the scan's
    expect(cache.scans).toBe(1)
    expect(second).toBe(first)
    expect(third).toBe(first)
    expect([...first.byId.keys()]).toEqual(['session-abc'])
    expect(first.sizes.get('session-abc')).toBe(32)
  })

  it('operator gets a fresh walk once the window has lapsed', () => {
    // Given a cache whose window has expired
    const root = makeRoot(['abc'])
    let clock = 1_000
    const cache = new DirIndexCache({ ttlMs: 2_000, scan: () => indexSessionDirs(root), now: () => clock })
    const stale = cache.get()

    // When a pass reads it after the window
    clock += 2_000
    const refreshed = cache.get()

    // Then the tree was walked again, producing a distinct index object
    expect(cache.scans).toBe(2)
    expect(refreshed).not.toBe(stale)
    expect([...refreshed.byId.keys()]).toEqual(['session-abc'])
  })

  it('operator sees the storage it deleted disappear from the next pass', () => {
    // Given a cached scan that includes one session directory
    const root = makeRoot(['abc', 'gone'])
    const cache = new DirIndexCache({ ttlMs: 60_000, scan: () => indexSessionDirs(root), now: () => 1_000 })
    expect([...cache.get().byId.keys()].sort()).toEqual(['session-abc', 'session-gone'])

    // When the owner removes that storage and invalidates
    rmSync(join(root, '--demo--', 'gone'), { recursive: true, force: true })
    cache.invalidate()
    const after = cache.get()

    // Then the removed session is gone while the surviving one stays indexed
    expect(cache.scans).toBe(2)
    expect([...after.byId.keys()]).toEqual(['session-abc'])
  })

  it('operator still sees a genuinely expired window rescanned, never an unbounded stale index', () => {
    // Given a cache whose clock never advances
    const root = makeRoot(['abc'])
    let clock = 5_000
    const cache = new DirIndexCache({ ttlMs: 2_000, scan: () => indexSessionDirs(root), now: () => clock })

    // When a new directory appears and the window lapses
    cache.get()
    mkdirSync(join(root, '--demo--', 'later'), { recursive: true })
    clock += 2_001
    const refreshed = cache.get()

    // Then the newly added session is discovered
    expect([...refreshed.byId.keys()].sort()).toEqual(['session-abc', 'session-later'])
  })
})

describe('Given an inventory pass', () => {
  it('operator gets identical rows whether the walk is done here or supplied', async () => {
    // Given a fake host with a session directory and its projcache facts
    const host = createFakeHost({ dirs: ['session-abc'] })

    // When the pass walks the tree itself and when it is handed that same index
    const own = await buildInventory(host.sources(), AbortSignal.timeout(5000))
    const supplied = await buildInventory(
      { ...host.sources(), dirIndex: indexSessionDirs(join(host.home, 'sessions')) },
      AbortSignal.timeout(5000),
    )

    // Then the resulting document is the same
    expect(supplied.rows).toEqual(own.rows)
    expect(supplied.workspaces).toEqual(own.workspaces)
    expect(supplied.archivedSessionIds).toEqual(own.archivedSessionIds)
  })
})
