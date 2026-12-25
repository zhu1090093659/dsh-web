import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { RemoteProjectsConfigStore } from '../src/remote-projects/config-store.ts'

const roots: string[] = []

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe('remote project local ignore persistence', () => {
  it('operator hiding discovered projects keeps only local metadata across reloads and manual pins win', () => {
    // Given a fresh local config store and an unaggregated device
    const root = mkdtempSync(join(tmpdir(), 'dsh-rp-ignore-'))
    roots.push(root)
    const configPath = join(root, 'projects.json')
    const cachePath = join(root, 'projects-cache.json')
    const store = new RemoteProjectsConfigStore(configPath, cachePath)

    // When the operator hides discovered and manual projects with trimming, duplicates, and a title
    store.patchDevice({ alias: 'devbox', enabled: false })
    store.patchDevice({
      alias: 'devbox',
      ignoredProjects: [
        { path: ' /srv/one ', title: ' One ' },
        { path: '/srv/one', title: 'Duplicate' },
        { path: '/srv/two' },
      ],
    })

    // Then a fresh store reads the same local-only ignore list and unrelated config writes preserve it
    const reloaded = new RemoteProjectsConfigStore(configPath, cachePath)
    expect(reloaded.getDevice('devbox')).toMatchObject({
      enabled: false,
      ignoredProjects: [{ path: '/srv/one', title: 'One' }, { path: '/srv/two' }],
    })
    reloaded.patchDevice({ alias: 'devbox', dshHome: '/srv/custom-dsh' })
    expect(reloaded.getDevice('devbox').ignoredProjects).toEqual([{ path: '/srv/one', title: 'One' }, { path: '/srv/two' }])

    // When the operator explicitly pins a previously hidden path, it is removed from the ignore list
    const pinned = reloaded.addPinnedProject('devbox', '/srv/one', 'One')
    expect(pinned.enabled).toBe(true)
    expect(pinned.pinnedProjects).toEqual([{ path: '/srv/one', title: 'One' }])
    expect(pinned.ignoredProjects).toEqual([{ path: '/srv/two' }])

    // And removing that pin does not silently hide it again unless the operator hides it explicitly
    const removed = reloaded.removePinnedProject('devbox', '/srv/one')
    expect(removed.pinnedProjects).toEqual([])
    expect(removed.ignoredProjects).toEqual([{ path: '/srv/two' }])
  })
})
