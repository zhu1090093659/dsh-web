import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createTask, startExecution, type TaskRecord } from '../src/core/tasks.ts'
import {
  LOCAL_ONLY_TASK_FIELDS,
  SHARED_BOARD_FILE_VERSION,
  SHARED_TASK_FIELDS,
  mergeSharedTasks,
  parseSharedBoardFile,
  renderSharedBoardFile,
} from '../src/core/shared-board.ts'
import { SharedBoardCoordinator, sharedBoardFilePath } from '../src/host/shared-board-store.ts'
import { createPrng } from '../../../shared/testing/pbt.ts'

const cleanups: string[] = []

afterEach(() => {
  for (const dir of cleanups.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function makeLocalTask(id: string, overrides: Partial<TaskRecord> = {}): TaskRecord {
  const base = createTask({
    title: 'Shared title ' + id,
    description: 'Shared description',
    prompt: 'Shared prompt',
    workspaceId: 'local-ws-CANARY',
    permission: 'danger-full-access',
  }, 1_000, id)
  return {
    ...base,
    attachments: [{ kind: 'file', attachmentId: 'att-CANARY', name: 'local.txt', bytes: 5, mediaType: 'text/plain', sha256: 'c'.repeat(64) }],
    lastReply: 'PRIVATE REPLY CANARY',
    needsYou: true,
    trackedSessionId: 'session-CANARY',
    error: 'LOCAL ERROR CANARY',
    integrations: { github: { note: 'INTEGRATION CANARY' } },
    ...overrides,
  }
}

function writeExternal(file: string, text: string, stampMs: number): void {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, text, 'utf8')
  const date = new Date(stampMs)
  utimesSync(file, date, date)
}

describe('shared board file boundary and conflict handling', () => {
  it('user serializes only shared card fields with canonical sorted bytes and never leaks local runtime fields', () => {
    // Given cards carrying local workspace, session, reply, attachment, schedule and permission secrets
    const tasks = [
      makeLocalTask('b', { schedule: { enabled: true, mode: 'cron', cron: '0 * * * *', nextRunAt: 99, lastTriggeredAt: undefined, runCount: 0 } }),
      makeLocalTask('a', { status: 'done', order: 1 }),
    ]
    // When rendering the shared file
    const text = renderSharedBoardFile(tasks)
    // Then canonical output is stable, sorted by id, newline-terminated, and free of every local canary and key
    expect(text.endsWith('\n')).toBe(true)
    expect(text.indexOf('"id": "a"')).toBeLessThan(text.indexOf('"id": "b"'))
    for (const canary of ['CANARY', 'PRIVATE REPLY']) expect(text).not.toContain(canary)
    for (const key of LOCAL_ONLY_TASK_FIELDS) {
      expect(text).not.toContain('"' + key + '":')
    }
    const parsed = parseSharedBoardFile(text)
    expect(parsed.ok).toBe(true)
    if (parsed.ok) expect(parsed.tasks.map(t => t.id)).toEqual(['a', 'b'])
  })

  it('user merging shared changes keeps every local field intact and never moves an open local execution', () => {
    // Given a local card with an open execution and rich local state
    const running = startExecution(makeLocalTask('t1'), 1_000, 'exec-1').task
    const local = { ...running, workspaceId: 'ws-local' }
    const parsed = parseSharedBoardFile(renderSharedBoardFile([makeLocalTask('t1', { title: 'Teammate title', status: 'done' })]))
    if (!parsed.ok) throw new Error('expected valid file')
    // When merging a remote title edit and status change from the shared file
    const merged = mergeSharedTasks([local], parsed.tasks, 2_000)
    // Then title follows the shared file while status stays running and local fields are untouched
    expect(merged.changed).toBe(true)
    expect(merged.tasks[0]?.title).toBe('Teammate title')
    expect(merged.tasks[0]?.status).toBe('running')
    expect(merged.tasks[0]?.workspaceId).toBe('ws-local')
    expect(merged.tasks[0]?.lastReply).toBe('PRIVATE REPLY CANARY')
    expect(merged.tasks[0]?.attachments?.[0]?.attachmentId).toBe('att-CANARY')
  })

  it('user merge is deterministic under generated inputs and matches an independent oracle', () => {
    const prng = createPrng(0x778899)
    const oracleIds = (entries: Array<{ id: string }>): string[] => [...new Set(entries.map(e => e.id))].sort((x, y) => x < y ? -1 : x > y ? 1 : 0)
    // Given random sets of local and shared ids
    // When merging 200 seeded cases
    for (let run = 0; run < 200; run += 1) {
      const s = prng.int(0, 10_000)
      const local = Array.from({ length: (s % 5) + 1 }, (_, i) => makeLocalTask('id' + String((i * 7 + s) % 5)))
      const entries = Array.from({ length: s % 6 }, (_, i) => makeLocalTask('id' + String((i * 3 + 1) % 6)))
      const parsed = parseSharedBoardFile(renderSharedBoardFile(entries))
      if (!parsed.ok) throw new Error('expected valid rendered file')
      const merged = mergeSharedTasks(local, parsed.tasks, 3_000)
      expect(merged.presentIds).toEqual(oracleIds(parsed.tasks))
      expect(merged.tasks.length).toBeGreaterThanOrEqual(merged.presentIds.length)
    }
    // Then property passes and a mutated oracle disagrees on concrete input
    expect(oracleIds([{ id: 'b' }, { id: 'a' }, { id: 'b' }])).not.toEqual(oracleIds([{ id: 'a' }]))
    expect(oracleIds([{ id: 'b' }, { id: 'a' }])).toEqual(['a', 'b'])
  })

  it('operator conflicted or invalid JSON shared file is neither read nor written until repaired', () => {
    // Given a project dir with a valid shared file synced once
    const dir = mkdtempSync(join(tmpdir(), 'dsh-board-shared-'))
    cleanups.push(dir)
    const file = sharedBoardFilePath(dir)
    let local: TaskRecord[] = [makeLocalTask('t1', { title: 'Original shared' })]
    const coordinator = new SharedBoardCoordinator(dir, { now: () => 5_000, warn: () => {} })
    coordinator.sync(() => local, merged => { local = [...merged]; return local })
    const initialText = readFileSync(file, 'utf8')
    expect(initialText).toContain('Original shared')
    // When an external git merge conflict corrupts the file and local state also changes
    writeExternal(file, '<<<<<<< HEAD\n{"version":1}\n=======\n{}\n>>>>>>> other\n', Date.now() + 10_000)
    coordinator.sync(() => local, merged => { local = [...merged]; return local })
    local = local.map(t => ({ ...t, title: 'Local change during conflict' }))
    coordinator.sync(() => local, merged => { local = [...merged]; return local })
    // Then local state was not overwritten and the conflicted bytes on disk were never written
    expect(coordinator.isBroken()).toBe(true)
    expect(local[0]?.title).toBe('Local change during conflict')
    expect(readFileSync(file, 'utf8')).toContain('<<<<<<< HEAD')
    // When the file is fixed externally
    const fixed = renderSharedBoardFile([makeLocalTask('t1', { title: 'Teammate repaired title' })])
    writeExternal(file, fixed, Date.now() + 20_000)
    coordinator.sync(() => local, merged => { local = [...merged]; return local })
    // Then sync resumes and clears broken state
    expect(coordinator.isBroken()).toBe(false)
    expect(local[0]?.title).toBe('Teammate repaired title')
  })

  it('operator branch switch hides cards missing from the shared file without deleting them and restores them on return', () => {
    // Given a project file holding two cards synced into the ledger
    const dir = mkdtempSync(join(tmpdir(), 'dsh-board-branch-'))
    cleanups.push(dir)
    const file = sharedBoardFilePath(dir)
    const entryA = makeLocalTask('a', { title: 'Card A' })
    const entryB = makeLocalTask('b', { title: 'Card B' })
    writeExternal(file, renderSharedBoardFile([entryA, entryB]), Date.now() - 5_000)
    let local: TaskRecord[] = [entryB]
    const coordinator = new SharedBoardCoordinator(dir, { now: () => 6_000, warn: () => {} })
    coordinator.sync(() => local, merged => { local = [...merged]; return local })
    expect(local.map(t => t.id).sort()).toEqual(['a', 'b'])
    // When switching to a branch whose file only lists card a
    writeExternal(file, renderSharedBoardFile([entryA]), Date.now() + 30_000)
    coordinator.sync(() => local, merged => { local = [...merged]; return local })
    // Then card b is hidden from shared view but its local record and fields survive
    expect([...coordinator.hiddenTaskIds()]).toEqual(['b'])
    expect(local.find(t => t.id === 'b')?.lastReply).toBe('PRIVATE REPLY CANARY')
    expect(existsSync(file)).toBe(true)
    // When switching back to the branch containing card b
    writeExternal(file, renderSharedBoardFile([entryA, entryB]), Date.now() + 60_000)
    coordinator.sync(() => local, merged => { local = [...merged]; return local })
    // Then card b is visible again and ledger never lost it
    expect(coordinator.hiddenTaskIds().size).toBe(0)
    expect(local.map(t => t.id).sort()).toEqual(['a', 'b'])
  })

  it('user parsing a version 1 shared file with legacy statuses maps them without breaking shared sync', () => {
    // Given a version 1 shared board file whose entries carry legacy backlog and review statuses
    const projected = JSON.parse(renderSharedBoardFile([makeLocalTask('a'), makeLocalTask('b')])) as { version: number; tasks: Array<Record<string, unknown>> }
    projected.tasks[0]!.status = 'backlog'
    projected.tasks[1]!.status = 'review'
    const dir = mkdtempSync(join(tmpdir(), 'dsh-board-legacy-status-'))
    cleanups.push(dir)
    const file = sharedBoardFilePath(dir)
    writeExternal(file, JSON.stringify(projected), Date.now() - 5_000)
    // When parsing the file directly and syncing it through the coordinator
    const parsed = parseSharedBoardFile(JSON.stringify(projected))
    let local: TaskRecord[] = []
    const coordinator = new SharedBoardCoordinator(dir, { now: () => 5_000, warn: () => {} })
    coordinator.sync(() => local, merged => { local = [...merged]; return local })
    // Then parse returns canonical todo/done, sync is not broken, and bad unknown status still fails
    expect(SHARED_BOARD_FILE_VERSION).toBe(1)
    expect(parsed.ok).toBe(true)
    expect(parsed.ok ? parsed.tasks.map(t => t.status) : []).toEqual(['todo', 'done'])
    expect(coordinator.isBroken()).toBe(false)
    expect(local.map(t => t.status)).toEqual(['todo', 'done'])
    expect(SHARED_TASK_FIELDS).not.toContain('lastReply')
    expect(SHARED_TASK_FIELDS).not.toContain('needsYou')
    const bad = parseSharedBoardFile(JSON.stringify({ version: 1, tasks: [{ ...projected.tasks[0], status: 'garbage' }] }))
    expect(bad.ok).toBe(false)
  })
})
