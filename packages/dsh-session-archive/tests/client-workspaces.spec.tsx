// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { ArchiveController, type ArchiveWorkspacesSnapshot } from '../src/client/archive-controller.ts'
import { SessionArchiveCard } from '../src/client/SessionArchiveCard.tsx'
import { zh } from '../src/client/locales.ts'
import type { InventoryView } from '../src/core/types.ts'

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined
}

let mountedRoot: Root | null = null
let hostEl: HTMLDivElement | null = null

afterEach(() => {
  if (mountedRoot !== null) {
    act(() => { mountedRoot?.unmount() })
    mountedRoot = null
  }
  hostEl?.remove()
  hostEl = null
})

describe('session-archive client workspace capabilities and deletingSessionIds', () => {
  it('user sees deletingSessionIds rows hidden and delete buttons disabled when canDeleteSessions is false', async () => {
    // Given an inventory with two sessions and a workspaces snapshot
    const inventory: InventoryView = {
      generatedAt: 1,
      workspaces: [],
      archivedSessionIds: ['s-keep', 's-del'],
      auto: { cycleRunning: false },
      rows: [
        {
          id: 's-keep',
          title: 'Keep Session',
          workspaceIds: [],
          archived: true,
          lastActivityReliable: true,
          running: false,
          blank: false,
          childIds: [],
          childCount: 0,
          issues: [],
        },
        {
          id: 's-del',
          title: 'Deleting Session',
          workspaceIds: [],
          archived: true,
          lastActivityReliable: true,
          running: false,
          blank: false,
          childIds: [],
          childCount: 0,
          issues: [],
        },
      ],
    }
    let snap: ArchiveWorkspacesSnapshot = { deletingSessionIds: ['s-del'], canDeleteSessions: false }
    const listeners = new Set<() => void>()
    const controller = new ArchiveController({
      api: {
        inventory: async () => inventory,
        archive: async () => ({ results: [], freedBytes: 0 }),
        unarchive: async () => ({ results: [], freedBytes: 0 }),
        deleteSessions: async () => ({ results: [], freedBytes: 0 }),
        preview: async () => ({ id: 's-keep', messageCount: 0, excerpt: [] }),
        autoPreview: async () => ({ archiveCandidates: [], deleteCandidates: [], deleteBytes: 0 }),
        autoRun: async () => ({ at: 1, total: 0, ok: 0, skipped: 0, failed: 0, entries: [] }),
      },
      workspaces: {
        subscribe: (fn) => { listeners.add(fn); return () => { listeners.delete(fn) } },
        getSnapshot: () => snap,
      },
    })

    // When rendered
    globalThis.IS_REACT_ACT_ENVIRONMENT = true
    hostEl = document.createElement('div')
    document.body.appendChild(hostEl)
    mountedRoot = createRoot(hostEl)
    const settingsSnap = { status: 'ready', value: {} }
    await act(async () => {
      mountedRoot?.render(createElement(SessionArchiveCard, {
        controller,
        settings: {
          getSnapshot: () => settingsSnap,
          subscribe: () => () => {},
          set: async () => ({}),
        } as never,
        close: () => {},
      }))
      await Promise.resolve()
    })

    // Then s-del is hidden and marked in-flight, and the delete button carries deleteUnsupported tooltip and is disabled
    expect(hostEl.textContent).toContain('Keep Session')
    expect(hostEl.textContent).not.toContain('Deleting Session')
    expect(controller.protectedReason().get('s-del')).toBe('in-flight')
    const deleteButtons = [...hostEl.querySelectorAll('button')].filter(b => b.textContent === zh['arch.op.delete'])
    expect(deleteButtons).toHaveLength(1)
    expect(deleteButtons[0]?.disabled).toBe(true)
    expect(deleteButtons[0]?.title).toBe(zh['arch.batch.deleteUnsupported'])

    // When capabilities transitions to true, the button unlocks
    snap = { deletingSessionIds: [], canDeleteSessions: true }
    act(() => { for (const fn of listeners) fn() })
    const unlocked = [...hostEl.querySelectorAll('button')].filter(b => b.textContent === zh['arch.op.delete'])
    expect(unlocked.every(b => !b.disabled)).toBe(true)
  })
})
