import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createTask, EXECUTION_HISTORY_LIMIT, startExecution, withSchedule, type TaskRecord } from '../src/core/tasks.ts'
import { HostTaskLedger, processIsAlive, processState, win32StartTimeMs, type PowerShellProbe } from '../src/host-ledger.ts'
import { nextRunAtMs, resolveHostTimeZone } from '../src/core/schedule.ts'
import { TASK_BOARD_SCHEMA_VERSION } from '../src/protocol.ts'

const roots: string[] = []
const NOW = new Date(2026, 7, 16, 10, 0, 30).getTime()

function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'dsh-task-board-ledger-'))
  roots.push(root)
  return root
}

function task(id: string, updatedAt = NOW): TaskRecord {
  return { ...createTask({ title: id, description: '', prompt: id }, NOW - 1000, id), updatedAt }
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

// Legacy locks record whole-second process start times from the pre-millisecond probe.
function secondGranularStartMs(pid: number): number | undefined {
  if (process.platform === 'win32') return undefined
  try {
    const probe = spawnSync('ps', ['-o', 'lstart=', '-p', String(pid)], { timeout: 3000, env: { ...process.env, LC_ALL: 'C' } })
    if (probe.status !== 0 || probe.stdout.length === 0) return undefined
    const started = Date.parse(probe.stdout.toString('utf8').trim())
    return Number.isFinite(started) ? started : undefined
  } catch {
    return undefined
  }
}

// Only this process can reap its child, keeping the zombie stable for the synchronous liveness probe.
function spawnZombie(): number | undefined {
  if (process.platform !== 'linux') return undefined
  try {
    const child = spawn('sh', ['-c', 'exit 0'], { stdio: 'ignore' })
    const pid = child.pid
    child.unref()
    if (pid === undefined) return undefined
    const deadline = Date.now() + 3000
    while (Date.now() < deadline) {
      if (processState(pid) === 'Z') return pid
      sleepSync(20)
    }
    return undefined // reaped before the state became observable
  } catch {
    return undefined
  }
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe('HostTaskLedger', () => {
  it('imports each source once and merges newer fields with the execution union', () => {
    const root = tempRoot()
    const ledger = new HostTaskLedger(root, () => NOW)
    const old = task('same', NOW - 100)
    const opened = startExecution(old, NOW - 90, 'exec-a').task
    const newer = { ...task('same', NOW + 1), title: 'newer', executions: [
      { id: 'exec-b', sessionId: 'session-b', startedAt: NOW - 80, endedAt: NOW - 70, result: 'succeeded' as const, error: undefined },
    ] }
    ledger.applyRequest('request-a', { kind: 'import', sourceId: 'browser-a', tasks: [opened] })
    ledger.applyRequest('request-b', { kind: 'import', sourceId: 'browser-b', tasks: [newer] })
    const revision = ledger.state().revision
    ledger.applyRequest('request-c', { kind: 'import', sourceId: 'browser-a', tasks: [task('ignored')] })
    ledger.applyRequest('request-d', {
      kind: 'import', sourceId: 'browser-equal', tasks: [{ ...task('same', NOW + 1), title: 'equal-time browser copy' }],
    })
    const merged = ledger.state().tasks[0]
    expect(merged.title).toBe('newer')
    expect(merged.executions.map(entry => entry.id)).toEqual(['exec-a', 'exec-b'])
    expect(ledger.state().revision).toBe(revision + 1)
  })

  it('operator applies a live subtask-depth edit, clamps it, and notifies only on change', () => {
    // Given a ledger with the default single-level limit and a subscriber
    const root = tempRoot()
    const ledger = new HostTaskLedger(root, () => NOW)
    let notified = 0
    ledger.subscribe(() => { notified += 1 })
    expect(ledger.maxSubtaskDepth).toBe(1)

    // When a settings commit raises the limit
    ledger.setMaxSubtaskDepth(3)

    // Then the new limit holds and the subscriber heard exactly one change
    expect(ledger.maxSubtaskDepth).toBe(3)
    expect(notified).toBe(1)

    ledger.setMaxSubtaskDepth(3)
    ledger.setMaxSubtaskDepth(99)

    expect(ledger.maxSubtaskDepth).toBe(3)
    expect(notified).toBe(1)
    ledger.setMaxSubtaskDepth(0)
    expect(ledger.maxSubtaskDepth).toBe(1)
    expect(notified).toBe(2)
  })

  it('user gets a private tasks array from a board read, so rewriting it cannot change the ledger', () => {
    // Given a ledger holding one card
    const ledger = new HostTaskLedger(tempRoot(), () => NOW)
    ledger.applyRequest('seed-read-isolation', { kind: 'create', id: 'task-a', input: { title: 'A', description: '', prompt: '' } })

    // When a consumer rewrites the array it was handed
    const handedOut = ledger.state().tasks
    handedOut.length = 0
    handedOut.push(task('injected'))

    // Then the ledger still reports its own card on the next read
    expect(ledger.state().tasks.map(entry => entry.id)).toEqual(['task-a'])
  })

  it('user gets a fresh array on every board read while the cards stay the ledger records', () => {
    // Given a ledger holding one card
    const ledger = new HostTaskLedger(tempRoot(), () => NOW)
    ledger.applyRequest('seed-read-identity', { kind: 'create', id: 'task-a', input: { title: 'A', description: '', prompt: '' } })

    // When the board is read twice
    const first = ledger.state().tasks
    const second = ledger.state().tasks

    // Then each read owns its collection while the card objects are the
    expect(second).not.toBe(first)
    expect(second[0]).toBe(first[0])
  })

  it('persists atomically, restores revision, and returns the first duplicate request result', () => {
    const root = tempRoot()
    const ledger = new HostTaskLedger(root, () => NOW)
    const first = ledger.applyRequest('same-request', {
      kind: 'create', id: 'task-a', input: { title: 'A', description: '', prompt: '' },
    })
    const duplicate = ledger.applyRequest('same-request', {
      kind: 'create', id: 'task-a', input: { title: 'A', description: '', prompt: '' },
    })
    expect(duplicate.state).toEqual(first.state)
    expect(ledger.state().tasks.map(value => value.id)).toEqual(['task-a'])
    expect(() => ledger.applyRequest('same-request', {
      kind: 'create', id: 'task-b', input: { title: 'B', description: '', prompt: '' },
    })).toThrow('different action')
    expect(readdirSync(root).filter(name => name.includes('.tmp-'))).toEqual([])
    ledger.dispose()
    const restored = new HostTaskLedger(root, () => NOW + 1000)
    expect(restored.state().revision).toBe(1)
    expect(restored.state().tasks[0].title).toBe('A')
  })

  it('quarantines a corrupt document without overwriting it and reports the error', () => {
    const root = tempRoot()
    const file = join(root, 'ledger-v2.json')
    writeFileSync(file, '{not json', 'utf8')
    const ledger = new HostTaskLedger(root, () => NOW)
    const recoveredId = ledger.state().scheduler.ledgerId
    expect(ledger.state().tasks).toEqual([])
    expect(ledger.state().scheduler.error).toContain('quarantined')
    expect(JSON.parse(readFileSync(file, 'utf8'))).toMatchObject({ schemaVersion: 7, tasks: [] })
    const quarantined = readdirSync(root).find(name => name.startsWith('ledger-v2.json.corrupt-'))
    expect(quarantined).toBeDefined()
    expect(readFileSync(join(root, quarantined!), 'utf8')).toBe('{not json')
    ledger.dispose()
    const restarted = new HostTaskLedger(root, () => NOW + 1)
    expect(restarted.state().scheduler.ledgerId).toBe(recoveredId)
    expect(restarted.state().scheduler.error).toContain('quarantined')
  })

  it('opens one due execution and rolls a running task without queuing another', () => {
    const root = tempRoot()
    const ledger = new HostTaskLedger(root, () => NOW)
    const firstDue = nextRunAtMs('* * * * *', NOW)!
    const due = withSchedule(task('scheduled'), {
      enabled: true, cron: '* * * * *', nextRunAt: firstDue, lastTriggeredAt: undefined,
    }, NOW)
    ledger.applyRequest('import', { kind: 'import', sourceId: 'source', tasks: [due] })
    // task, an empty list when nothing may run.
    const opened = ledger.openScheduled('scheduled', firstDue)
    expect(opened).toHaveLength(1)
    expect(ledger.openScheduled('scheduled', firstDue + 60_000)).toEqual([])
    const current = ledger.state().tasks[0]
    expect(current.executions).toHaveLength(1)
    expect(current.schedule?.nextRunAt).toBe(firstDue + 120_000)
  })

  it('derives detached runtime projections without copying settled execution details', () => {
    const ledger = new HostTaskLedger(tempRoot(), () => NOW)
    const history = Array.from({ length: 2_000 }, (_, index) => ({
      id: `settled-${index}`,
      sessionId: `session-${index}`,
      startedAt: NOW - 4_000 - index * 2,
      endedAt: NOW - 3_999 - index * 2,
      result: 'succeeded' as const,
      error: undefined,
    }))
    const running = startExecution({ ...task('running'), executions: history }, NOW - 1_000, 'open').task
    const archivedSchedule = {
      ...withSchedule(task('archived-schedule'), {
        enabled: true, cron: '* * * * *', nextRunAt: NOW, lastTriggeredAt: undefined,
      }, NOW),
      status: 'done' as const,
      archivedAt: NOW - 1,
    }
    ledger.applyRequest('import-running', {
      kind: 'import',
      sourceId: 'browser',
      tasks: [
        {
          ...running,
          executions: running.executions.map(execution => execution.id === 'open'
            ? { ...execution, sessionId: 'session-open' }
            : execution),
        },
        archivedSchedule,
      ],
    })
    ledger.applyRequest('create-awaiting', {
      kind: 'create',
      id: 'awaiting-session',
      input: { title: 'Awaiting', description: '', prompt: '' },
    })
    ledger.applyRequest('run-awaiting', { kind: 'run', taskId: 'awaiting-session' })
    ledger.applyRequest('create-scheduled', {
      kind: 'create',
      id: 'scheduled',
      input: { title: 'Scheduled', description: '', prompt: '', schedule: { enabled: true, cron: '* * * * *' } },
    })

    const runtime = ledger.runtimeView()
    expect(runtime).toEqual({
      armedSchedules: 1,
      openExecutions: [{
        taskId: 'running',
        executionId: 'open',
        sessionId: 'session-open',
        startedAt: NOW - 1_000,
        teamMember: false,
      }, {
        taskId: 'awaiting-session',
        executionId: expect.any(String),
        sessionId: undefined,
        startedAt: NOW,
        teamMember: false,
      }],
      openSessionIds: ['session-open'],
      needsSessionState: true,
    })
    expect(ledger.armedScheduleCount()).toBe(1)
    expect(ledger.dueSchedules(NOW + 60_000)).toEqual([{
      taskId: 'scheduled',
      mode: 'cron',
      cron: '* * * * *',
      timeZone: expect.any(String),
      nextRunAt: NOW + 30_000,
    }])
    expect(ledger.runtimeView().openExecutions[0]).not.toBe(runtime.openExecutions[0])
  })

  it('operator with an idle board sees the runtime view report no session state to reconcile', () => {
    // Given a board whose cards all settled and whose only schedule is archived
    const ledger = new HostTaskLedger(tempRoot(), () => NOW)
    ledger.applyRequest('idle-create', { kind: 'create', id: 'idle', input: { title: 'Idle', description: '', prompt: '' } })
    ledger.applyRequest('idle-run', { kind: 'run', taskId: 'idle' })
    const execution = ledger.getTask('idle')?.executions.at(-1)
    if (execution === undefined) throw new Error('no execution')
    ledger.settle('idle', execution.id, 'succeeded')

    // When the runtime view is derived
    const idle = ledger.runtimeView()

    // Then nothing asks for the session roster
    expect(idle.openExecutions).toEqual([])
    expect(idle.openSessionIds).toEqual([])
    expect(idle.needsSessionState).toBe(false)

    ledger.applyRequest('park', { kind: 'move', taskId: 'idle', status: 'running' })
    expect(ledger.runtimeView().needsSessionState).toBe(true)
    ledger.dispose()
  })

  it('cancels a running record without a session id after restart instead of resending it', () => {
    const root = tempRoot()
    const ledger = new HostTaskLedger(root, () => NOW)
    ledger.applyRequest('create', { kind: 'create', id: 'task-a', input: { title: 'A', description: '', prompt: '' } })
    ledger.applyRequest('run', { kind: 'run', taskId: 'task-a' })
    ledger.dispose()
    const restarted = new HostTaskLedger(root, () => NOW + 1000)
    const execution = restarted.state().tasks[0].executions[0]
    expect(execution.result).toBe('cancelled')
    expect(execution.error).toContain('restarted')
  })

  it('persists request fingerprints and scheduler metadata across Host restarts', () => {
    const root = tempRoot()
    const ledger = new HostTaskLedger(root, () => NOW)
    ledger.applyRequest('create', { kind: 'create', id: 'task-a', input: { title: 'A', description: '', prompt: '' } })
    ledger.applyRequest('run', { kind: 'run', taskId: 'task-a' })
    ledger.setScheduler({ lastTickAt: NOW })
    ledger.dispose()

    const restarted = new HostTaskLedger(root, () => NOW + 1_000)
    const beforeRetry = restarted.state()
    const duplicate = restarted.applyRequest('run', { kind: 'run', taskId: 'task-a' })
    expect(duplicate.state).toEqual(beforeRetry)
    expect(duplicate.state.tasks[0].executions).toHaveLength(1)
    expect(duplicate.state.tasks[0].executions[0].result).toBe('cancelled')
    expect(duplicate.state.scheduler.lastTickAt).toBe(NOW)
    expect(() => restarted.applyRequest('run', {
      kind: 'rerun', taskId: 'task-a',
    })).toThrow('different action')
    restarted.dispose()
  })

  it('trims an over-limit execution history when loading an old ledger file', () => {
    const root = tempRoot()
    const executions = Array.from({ length: 30 }, (_, index) => ({
      id: `old-${index}`,
      sessionId: `session-${index}`,
      startedAt: NOW - 100 - index,
      endedAt: NOW - 50 - index,
      result: 'succeeded' as const,
      error: undefined,
    }))
    writeFileSync(join(root, 'ledger-v2.json'), JSON.stringify({
      schemaVersion: 2,
      revision: 7,
      tasks: [{ ...task('fat'), executions }],
      scheduler: { timeZone: 'UTC', ledgerId: 'ledger-fat' },
      recentRequests: [],
    }), 'utf8')

    const ledger = new HostTaskLedger(root, () => NOW + 1000)
    const loaded = ledger.state().tasks[0]
    expect(loaded.executions).toHaveLength(EXECUTION_HISTORY_LIMIT)
    expect(loaded.executions[0].id).toBe('old-10')
    expect(loaded.executions.at(-1)?.id).toBe('old-29')
    const onDisk = JSON.parse(readFileSync(join(root, 'ledger-v2.json'), 'utf8')) as { tasks: { executions: unknown[] }[] }
    expect(onDisk.tasks[0].executions).toHaveLength(EXECUTION_HISTORY_LIMIT)
    ledger.dispose()
  })

  it('fails closed on a second live owner of the same ledger directory', () => {
    const root = tempRoot()
    const first = new HostTaskLedger(root, () => NOW)
    expect(() => new HostTaskLedger(root, () => NOW)).toThrow('already owned')
    first.dispose()
    const successor = new HostTaskLedger(root, () => NOW)
    expect(successor.state().scheduler.ledgerId).toBeDefined()
    successor.dispose()
  })

  it('takes over a stale legacy lock whose pid was reused by a newer process', () => {
    const root = tempRoot()
    const lockFile = join(root, 'ledger-v2.lock')
    writeFileSync(lockFile, JSON.stringify({ pid: process.pid, token: 'stale-owner' }), { encoding: 'utf8' })
    const past = Date.now() - 60 * 60 * 1000
    utimesSync(lockFile, past / 1000, past / 1000)
    const ledger = new HostTaskLedger(root, () => NOW)
    expect(ledger.state().scheduler.ledgerId).toBeDefined()
    ledger.dispose()
  })

  it('takes over a lock whose recorded start time does not match the live pid', () => {
    const root = tempRoot()
    const lockFile = join(root, 'ledger-v2.lock')
    writeFileSync(lockFile, JSON.stringify({ pid: process.pid, startedAt: Date.now() + 86_400_000 }), { encoding: 'utf8' })
    const ledger = new HostTaskLedger(root, () => NOW)
    expect(ledger.state().scheduler.ledgerId).toBeDefined()
    ledger.dispose()
  })

  it('fails closed with a recovery hint when a fresh legacy lock cannot be disproved', () => {
    const root = tempRoot()
    const lockFile = join(root, 'ledger-v2.lock')
    // A fresh legacy lock cannot be proven stale, so startup must fail closed with recovery guidance.
    writeFileSync(lockFile, JSON.stringify({ pid: process.pid }), { encoding: 'utf8' })
    let message = ''
    try {
      new HostTaskLedger(root, () => NOW)
    } catch (error) {
      message = (error as Error).message
    }
    expect(message).toContain('already owned by process')
    expect(message).toContain('remove')
    expect(message).toContain(lockFile)
  })

  it('takes over a legacy lock whose recorded pid is dead (power-loss leftover)', () => {
    const root = tempRoot()
    const lockFile = join(root, 'ledger-v2.lock')
    const dead = spawnSync(process.execPath, ['-e', ''], { timeout: 5000 })
    expect(dead.pid).toBeDefined()
    writeFileSync(lockFile, JSON.stringify({ pid: dead.pid, token: 'power-loss-owner' }), { encoding: 'utf8' })
    const ledger = new HostTaskLedger(root, () => NOW)
    expect(ledger.state().scheduler.ledgerId).toBeDefined()
    ledger.dispose()
  })

  it('names the lock file and a recovery hint when the lock is unreadable', () => {
    const root = tempRoot()
    const lockFile = join(root, 'ledger-v2.lock')
    // A truncated lock must fail closed and explain recovery because power loss also killed its writer.
    writeFileSync(lockFile, '{not-json', { encoding: 'utf8' })
    let message = ''
    try {
      new HostTaskLedger(root, () => NOW)
    } catch (error) {
      message = (error as Error).message
    }
    expect(message).toContain('unreadable')
    expect(message).toContain('remove')
    expect(message).toContain(lockFile)
  })

  it('reclaims a truncated lock left by an unclean shutdown (issue #1528)', () => {
    const root = tempRoot()
    const lockFile = join(root, 'ledger-v2.lock')
    writeFileSync(lockFile, '', { encoding: 'utf8' })
    const past = NOW - 2 * 24 * 60 * 60 * 1000
    utimesSync(lockFile, past / 1000, past / 1000)
    const ledger = new HostTaskLedger(root, () => NOW)
    expect(ledger.state().scheduler.ledgerId).toBeDefined()
    ledger.dispose()
  })

  it('takes over a lock owned by an unreaped zombie process', () => {
    const zombie = spawnZombie()
    if (zombie === undefined) return // environment reaps orphans; cannot exercise
    const root = tempRoot()
    // The zombie keeps a legacy start time, so only the zombie-state check may release its lock.
    const startedAt = secondGranularStartMs(zombie)
    if (startedAt === undefined) return // cannot simulate the legacy record
    writeFileSync(join(root, 'ledger-v2.lock'), JSON.stringify({ pid: zombie, token: 'zombie-owner', startedAt }), 'utf8')
    const ledger = new HostTaskLedger(root, () => NOW)
    expect(ledger.state().scheduler.ledgerId).toBeDefined()
    ledger.dispose()
  })

  it('fails closed on a live owner whose lock records a second-granularity (legacy ps) start time', () => {
    const root = tempRoot()
    // Legacy whole-second start times need bounded tolerance to avoid taking over a live rolling-upgrade owner.
    const startedAt = secondGranularStartMs(process.pid)
    if (startedAt === undefined) return // ps unavailable — cannot exercise
    const lockFile = join(root, 'ledger-v2.lock')
    writeFileSync(lockFile, JSON.stringify({ pid: process.pid, token: 'legacy-live-owner', startedAt }), 'utf8')
    let message = ''
    try {
      new HostTaskLedger(root, () => NOW)
    } catch (error) {
      message = (error as Error).message
    }
    expect(message).toContain('already owned by process')
    expect(message).not.toContain('remove')
  })

  // Injecting an unreadable start time exercises the protected-process and timeout branch on every platform.
  const unprobeableOwner = { isAlive: () => true, startTimeMs: () => undefined }

  it('operator gets a mounted board over a hard-kill lock whose reused PID cannot be identified (issue #2061)', () => {
    // Given: a hard-kill leftover whose PID was reused by a process no probe can
    const root = tempRoot()
    const lockFile = join(root, 'ledger-v2.lock')
    const record = JSON.stringify({ pid: 4242, token: 'hard-kill-owner', startedAt: NOW - 7_200_000, probe: 'exact' })
    writeFileSync(lockFile, record, 'utf8')
    const past = NOW - 2 * 60 * 60 * 1000
    utimesSync(lockFile, past / 1000, past / 1000)
    const notices: string[] = []
    // When: the next Host start acquires the ledger.
    const ledger = new HostTaskLedger(root, () => NOW, { processProbe: unprobeableOwner, warn: message => { notices.push(message) } })
    expect(ledger.state().scheduler.ledgerId).toBeDefined()
    ledger.dispose()
    // Then: the board mounted, the previous record survives as an orphan file,
    const orphans = readdirSync(root).filter(name => name.startsWith('ledger-v2.lock.orphan-'))
    expect(orphans).toHaveLength(1)
    expect(readFileSync(join(root, orphans[0]!), 'utf8')).toBe(record)
    const reclaim = notices.filter(message => message.includes('reclaimed the ledger lock'))
    expect(reclaim).toHaveLength(1)
    expect(reclaim[0]).toContain('4242')
  })

  it('operator is refused a fresh lock whose live owner cannot be identified', () => {
    // Given: a lock whose heartbeat is five seconds old and whose live owner's
    const root = tempRoot()
    const lockFile = join(root, 'ledger-v2.lock')
    writeFileSync(lockFile, JSON.stringify({ pid: 4242, token: 'live-owner', startedAt: NOW - 5_000, probe: 'exact' }), 'utf8')
    utimesSync(lockFile, (NOW - 5_000) / 1000, (NOW - 5_000) / 1000)
    // When: a second Host start tries to acquire the same ledger.
    // Then: it refuses, names the owner, and leaves the lock and its record alone.
    expect(() => new HostTaskLedger(root, () => NOW, { processProbe: unprobeableOwner })).toThrow('already owned by process 4242')
    expect(existsSync(lockFile)).toBe(true)
    expect(readdirSync(root).filter(name => name.startsWith('ledger-v2.lock.orphan-'))).toHaveLength(0)
  })

  it('operator never loses the ledger to a second start while a confirmed live owner holds it', () => {
    // Given: a live owner whose recorded identity the probe confirms, on a lock
    const root = tempRoot()
    const lockFile = join(root, 'ledger-v2.lock')
    const startedAt = NOW - 7_200_000
    writeFileSync(lockFile, JSON.stringify({ pid: 4242, token: 'live-owner', startedAt, probe: 'exact' }), 'utf8')
    const past = NOW - 2 * 60 * 60 * 1000
    utimesSync(lockFile, past / 1000, past / 1000)
    const probe = { isAlive: () => true, startTimeMs: () => startedAt }
    let message = ''
    // When: another start tries to take the ledger.
    try {
      new HostTaskLedger(root, () => NOW, { processProbe: probe })
    } catch (error) {
      message = (error as Error).message
    }
    // Then: the confirmed owner keeps the lock, with no orphan and no misleading
    expect(message).toContain('already owned by process 4242')
    expect(message).not.toContain('remove')
    expect(readdirSync(root).filter(name => name.startsWith('ledger-v2.lock.orphan-'))).toHaveLength(0)
  })

  it('operator keeps a live owner protected through the renewed lock heartbeat', () => {
    // Given: a mounted ledger whose owner identity cannot be probed, so the
    vi.useFakeTimers()
    try {
      const root = tempRoot()
      let clock = NOW
      const ledger = new HostTaskLedger(root, () => clock, { processProbe: unprobeableOwner })
      const lockFile = join(root, 'ledger-v2.lock')
      // When: one heartbeat interval passes and a second start tries the ledger.
      clock = NOW + 30_000
      vi.advanceTimersByTime(30_000)
      // Then: the beat moved the mtime, the second start reads a fresh heartbeat
      expect(Math.abs(statSync(lockFile).mtimeMs - clock)).toBeLessThanOrEqual(1)
      expect(() => new HostTaskLedger(root, () => clock + 1_000, { processProbe: unprobeableOwner })).toThrow('already owned')
      ledger.dispose()
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('operator sees the old owner stop beating for a lock another process holds', () => {
    // Given: a mounted ledger whose lock file now carries another owner's token.
    const root = tempRoot()
    const notices: string[] = []
    const ledger = new HostTaskLedger(root, () => NOW, { processProbe: unprobeableOwner, warn: message => { notices.push(message) } })
    const lockFile = join(root, 'ledger-v2.lock')
    writeFileSync(lockFile, JSON.stringify({ pid: 9999, token: 'someone-else' }), 'utf8')
    const marker = NOW - 60_000
    utimesSync(lockFile, marker / 1000, marker / 1000)
    // When: the old owner's heartbeat fires and it then disposes.
    // When: the old owner's heartbeat fires and it then disposes.
    ledger.renewLock()
    expect(Math.abs(statSync(lockFile).mtimeMs - marker)).toBeLessThanOrEqual(1)
    ledger.dispose()
    expect(existsSync(lockFile)).toBe(true)
    expect(JSON.parse(readFileSync(lockFile, 'utf8')).token).toBe('someone-else')
    expect(notices.filter(message => message.includes('lost the ledger lock'))).toHaveLength(1)
  })

  it('treats an unreaped zombie as dead even though kill(0) reports it alive', () => {
    const zombie = spawnZombie()
    if (zombie === undefined) return // environment reaps orphans; cannot exercise
    expect(processState(zombie)).toBe('Z')
    let killSaysAlive = false
    try { process.kill(zombie, 0); killSaysAlive = true } catch { /* absent */ }
    expect(killSaysAlive).toBe(true) // the lie the old probe fell for
    expect(processIsAlive(zombie)).toBe(false)
  })

  it('reports live and absent processes correctly for the liveness probe', () => {
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 2000)'], { stdio: 'ignore' })
    try {
      if (child.pid === undefined) throw new Error('spawn did not yield a pid')
      expect(processIsAlive(child.pid)).toBe(true)
    } finally {
      child.kill('SIGKILL')
    }
    expect(processIsAlive(process.pid)).toBe(true)
    expect(processIsAlive(2_000_000_000)).toBe(false)
  })

  it('rejects moving or deleting a task while any execution remains open', () => {
    const ledger = new HostTaskLedger(tempRoot(), () => NOW)
    ledger.applyRequest('create', { kind: 'create', id: 'task-a', input: { title: 'A', description: '', prompt: '' } })
    ledger.applyRequest('run', { kind: 'run', taskId: 'task-a' })
    expect(() => ledger.applyRequest('move', { kind: 'move', taskId: 'task-a', status: 'todo' })).toThrow('cannot be moved')
    expect(() => ledger.applyRequest('delete', { kind: 'delete', taskId: 'task-a' })).toThrow('cannot be deleted')
    expect(ledger.state().tasks[0].executions).toHaveLength(1)
  })

  it('operator parks a card in the running column by hand and moves it back', () => {
    // Given a card the operator parked in the running column without a run
    const ledger = new HostTaskLedger(tempRoot(), () => NOW)
    ledger.applyRequest('create', { kind: 'create', id: 'task-a', input: { title: 'A', description: '', prompt: '' } })
    ledger.applyRequest('park', { kind: 'move', taskId: 'task-a', status: 'running' })
    expect(ledger.state().tasks[0].status).toBe('running')

    // When the operator moves it back to the todo column
    ledger.applyRequest('unpark', { kind: 'move', taskId: 'task-a', status: 'todo' })

    // Then the column follows and no execution was ever recorded
    expect(ledger.state().tasks[0].status).toBe('todo')
    expect(ledger.state().tasks[0].executions).toHaveLength(0)
  })

  it('operator declaring a card done records the column without inventing an execution', () => {
    // Given a card that has never been run
    const ledger = new HostTaskLedger(tempRoot(), () => NOW)
    ledger.applyRequest('create', { kind: 'create', id: 'task-a', input: { title: 'A', description: '', prompt: '' } })

    // When the operator declares the work finished on the board
    ledger.applyRequest('move', { kind: 'move', taskId: 'task-a', status: 'done' })

    // Then the column changes and the execution history stays empty
    const declared = ledger.state().tasks[0]
    expect(declared.status).toBe('done')
    expect(declared.executions).toHaveLength(0)
    expect(declared.updatedAt).toBe(NOW)
  })

  it('operator recording an external outcome writes one execution the column and the history both derive from', () => {
    // Given a card an agent outside this Host finished
    const ledger = new HostTaskLedger(tempRoot(), () => NOW)
    ledger.applyRequest('create', { kind: 'create', id: 'task-a', input: { title: 'A', description: '', prompt: '' } })

    // When that agent records the outcome
    ledger.applyRequest('ext', {
      kind: 'record-external-outcome',
      taskId: 'task-a',
      result: 'succeeded',
      initiatedBy: 'codex',
      summary: 'fixed the parser, tests green',
    })

    // Then the card is done AND the history carries the record that says why
    const task = ledger.state().tasks[0]
    expect(task.status).toBe('done')
    expect(task.executions).toHaveLength(1)
    expect(task.executions[0].result).toBe('succeeded')
    expect(task.executions[0].external).toBe(true)
    expect(task.executions[0].initiatedBy).toBe('codex')
    expect(task.executions[0].sessionId).toBeUndefined()
    expect(task.executions[0].endedAt).toBe(NOW)
    expect(task.executions[0].summary).toEqual({ text: 'fixed the parser, tests green' })
    expect(task.executions[0].error).toBeUndefined()
  })

  it('operator reading a handle handed out at launch finds the same id on the settled record', () => {
    // Given a card and an outside run that was given an execution id up front
    const ledger = new HostTaskLedger(tempRoot(), () => NOW)
    ledger.applyRequest('create', { kind: 'create', id: 'task-a', input: { title: 'A', description: '', prompt: '' } })

    // When its failed verdict arrives with that id, its start instant, a code and a hint
    ledger.applyRequest('ext', {
      kind: 'record-external-outcome',
      taskId: 'task-a',
      result: 'failed',
      initiatedBy: 'ssh:run-1',
      summary: 'the agent exited with code 2',
      executionId: 'exec-from-launch',
      startedAt: NOW - 5_000,
      errorCode: 'agent-exit',
      retryHint: 'read the log tail, then run again',
    })

    const execution = ledger.state().tasks[0].executions[0]
    expect(execution.id).toBe('exec-from-launch')
    expect(execution.startedAt).toBe(NOW - 5_000)
    expect(execution.error).toBe('the agent exited with code 2')
    expect(execution.errorCode).toBe('agent-exit')
    expect(execution.retryHint).toBe('read the log tail, then run again')
    expect(execution.summary).toBeUndefined()
  })

  it('operator running a card whose provider refuses the launch hears the provider code', () => {
    // Given a ledger whose launch gate refuses every run
    const ledger = new HostTaskLedger(tempRoot(), () => NOW)
    ledger.applyRequest('create', { kind: 'create', id: 'task-a', input: { title: 'A', description: '', prompt: '' } })
    ledger.setLaunchGate(() => ({ kind: 'refuse', code: 'run-active', reason: 'a run is already in flight' }))

    // When the card is run
    // Then the refusal names the code and the card is not moved
    expect(() => ledger.applyRequest('run', { kind: 'run', taskId: 'task-a' })).toThrow('run-active: a run is already in flight')
    expect(ledger.state().tasks[0].status).toBe('todo')
  })

  it('operator starting a card an external provider is already running hears run-active without asking the gate again', () => {
    // Given a provider that hands the first run off externally and counts its gate calls
    const ledger = new HostTaskLedger(tempRoot(), () => NOW)
    ledger.applyRequest('create', { kind: 'create', id: 'task-a', input: { title: 'A', description: '', prompt: '' } })
    let gateCalls = 0
    ledger.setLaunchGate(() => {
      gateCalls += 1
      return { kind: 'external' }
    })
    ledger.applyRequest('run-1', { kind: 'run', taskId: 'task-a' })
    expect(ledger.state().tasks[0].status).toBe('running')
    expect(gateCalls).toBe(1)

    // When the same card is started again
    // Then the stable refusal is reported without letting the gate reserve another run
    expect(() => ledger.applyRequest('run-2', { kind: 'run', taskId: 'task-a' })).toThrow('run-active:')
    expect(ledger.state().tasks[0].status).toBe('running')
    expect(gateCalls).toBe(1)
  })

  it('operator recording a failed external outcome lands in the failed column', () => {
    // Given a card an outside agent could not finish
    const ledger = new HostTaskLedger(tempRoot(), () => NOW)
    ledger.applyRequest('create', { kind: 'create', id: 'task-a', input: { title: 'A', description: '', prompt: '' } })

    // When that agent records the failure
    ledger.applyRequest('ext', { kind: 'record-external-outcome', taskId: 'task-a', result: 'failed', initiatedBy: 'claude-code' })

    // Then the column and the record agree, and no session is invented
    const task = ledger.state().tasks[0]
    expect(task.status).toBe('failed')
    expect(task.executions[0].result).toBe('failed')
    expect(task.executions[0].external).toBe(true)
    expect(task.executions[0].sessionId).toBeUndefined()
  })

  it('operator recording an external outcome over a run the Host is executing is refused', () => {
    // Given a card the Host is running right now
    const ledger = new HostTaskLedger(tempRoot(), () => NOW)
    ledger.applyRequest('create', { kind: 'create', id: 'task-a', input: { title: 'A', description: '', prompt: '' } })
    ledger.applyRequest('run', { kind: 'run', taskId: 'task-a' })

    // When an outside agent tries to write the terminal verdict over it
    const refused = (() => {
      try {
        ledger.applyRequest('ext', { kind: 'record-external-outcome', taskId: 'task-a', result: 'succeeded', initiatedBy: 'codex' })
        return ''
      } catch (error) {
        return error instanceof Error ? error.message : String(error)
      }
    })()

    // Then the Host stays the authority, and nothing was recorded
    expect(refused).toContain('running task cannot receive an external outcome')
    const task = ledger.state().tasks[0]
    expect(task.status).toBe('running')
    expect(task.executions).toHaveLength(1)
    expect(task.executions[0].external).toBeUndefined()
  })

  it('operator recording an external outcome on an archived card is refused by the ledger', () => {
    // Given an archived card
    const ledger = new HostTaskLedger(tempRoot(), () => NOW)
    ledger.applyRequest('create', { kind: 'create', id: 'task-a', input: { title: 'A', description: '', prompt: '' } })
    ledger.applyRequest('archive', { kind: 'archive', taskId: 'task-a' })

    // When an outside agent reports an outcome for it
    const refused = (() => {
      try {
        ledger.applyRequest('ext', { kind: 'record-external-outcome', taskId: 'task-a', result: 'succeeded', initiatedBy: 'codex' })
        return ''
      } catch (error) {
        return error instanceof Error ? error.message : String(error)
      }
    })()

    // Then the archived card stays read-only
    expect(refused).toContain('archived task is read-only')
    expect(ledger.state().tasks[0].executions).toHaveLength(0)
  })

  it('operator reading a ledger written before external outcomes existed gets those rows unchanged', () => {
    // Given a ledger document whose execution rows predate the external marker
    const root = tempRoot()
    const legacy = task('task-a')
    legacy.executions = [{
      id: 'old-execution',
      sessionId: 'session-old',
      startedAt: NOW - 500,
      endedAt: NOW - 100,
      result: 'succeeded',
      error: undefined,
      initiatedBy: 'session-old',
    }]
    writeFileSync(join(root, 'ledger-v2.json'), JSON.stringify({
      schemaVersion: TASK_BOARD_SCHEMA_VERSION, revision: 3, tasks: [legacy], scheduler: { timeZone: 'UTC' },
    }))

    // When the Host loads it
    const ledger = new HostTaskLedger(root, () => NOW)

    // Then the old row reads back exactly as it was, with no fabricated marker
    const stored = ledger.state().tasks[0].executions[0]
    expect(stored.result).toBe('succeeded')
    expect(stored.external).toBeUndefined()
    expect(stored.initiatedBy).toBe('session-old')
    ledger.dispose()
  })

  it('cancels an imported interrupted start and preserves an invalid cron as disabled', () => {
    const root = tempRoot()
    const ledger = new HostTaskLedger(root, () => NOW)
    const interrupted = startExecution(task('legacy'), NOW - 100, 'legacy-execution').task
    const invalid = withSchedule(task('invalid'), {
      enabled: true,
      cron: '0 0 30 2 *',
      nextRunAt: NOW - 1,
      lastTriggeredAt: undefined,
    }, NOW)
    ledger.applyRequest('import', { kind: 'import', sourceId: 'legacy-browser', tasks: [interrupted, invalid] })
    const state = ledger.state()
    expect(state.tasks.find(value => value.id === 'legacy')?.executions[0].result).toBe('cancelled')
    expect(state.tasks.find(value => value.id === 'invalid')?.schedule).toMatchObject({
      enabled: false,
      cron: '0 0 30 2 *',
    })
    expect(state.tasks.find(value => value.id === 'invalid')?.schedule?.nextRunAt).toBeUndefined()
    expect(state.scheduler.error).toContain('invalid')
  })

  it('keeps archived tasks read-only at the Host boundary', () => {
    const ledger = new HostTaskLedger(tempRoot(), () => NOW)
    const settled = { ...task('archived'), status: 'done' as const }
    ledger.applyRequest('import-archived', { kind: 'import', sourceId: 'browser', tasks: [settled] })
    ledger.applyRequest('archive', { kind: 'archive', taskId: 'archived' })

    expect(ledger.state().tasks[0].archivedAt).toBe(NOW)
    expect(() => ledger.applyRequest('update-archived', {
      kind: 'update', taskId: 'archived', patch: { title: 'renamed' },
    })).toThrow('archived task is read-only')
    expect(() => ledger.applyRequest('move-archived', {
      kind: 'move', taskId: 'archived', status: 'todo',
    })).toThrow('archived task is read-only')
    expect(() => ledger.applyRequest('schedule-archived', {
      kind: 'set-schedule', taskId: 'archived', patch: { enabled: true, cron: '* * * * *' },
    })).toThrow('archived task is read-only')
    expect(() => ledger.applyRequest('run-archived', {
      kind: 'run', taskId: 'archived',
    })).toThrow('archived task is read-only')
    expect(() => ledger.applyRequest('rerun-archived', {
      kind: 'rerun', taskId: 'archived',
    })).toThrow('archived task is read-only')
    expect(ledger.openScheduled('archived', NOW)).toEqual([])
    expect(ledger.state().tasks[0].executions).toEqual([])
  })

  it('locks content only mid-run; settled history reopens content and keeps targets editable', () => {
    const ledger = new HostTaskLedger(tempRoot(), () => NOW)
    ledger.applyRequest('create', { kind: 'create', id: 'task-a', input: { title: 'A', description: 'd', prompt: 'p' } })
    const edited = ledger.applyRequest('update', { kind: 'update', taskId: 'task-a', patch: { title: 'B', description: 'd2', prompt: 'p2' } })
    expect(edited.state.tasks[0]).toMatchObject({ title: 'B', description: 'd2', prompt: 'p2' })

    expect(() => ledger.applyRequest('update-blank-title', { kind: 'update', taskId: 'task-a', patch: { title: '   ' } })).toThrow('title is required')

    const opened = ledger.applyRequest('run', { kind: 'run', taskId: 'task-a' })
    const executionId = opened.state.tasks[0].executions[0].id
    expect(() => ledger.applyRequest('update-running', { kind: 'update', taskId: 'task-a', patch: { prompt: 'live' } })).toThrow('task has already been executed')

    ledger.settle('task-a', executionId, 'failed', 'boom')
    const reopened = ledger.applyRequest('update-done', { kind: 'update', taskId: 'task-a', patch: { title: 'C' } })
    expect(reopened.state.tasks[0].title).toBe('C')
    expect(reopened.state.tasks[0].executions[0].promptSnapshot).toBe('p2')

    const targets = ledger.applyRequest('update-targets', { kind: 'update', taskId: 'task-a', patch: { workspaceId: 'ws-1', mode: 'anchored', permission: 'read-only' } })
    expect(targets.state.tasks[0]).toMatchObject({
      title: 'C', description: 'd2', prompt: 'p2',
      workspaceId: 'ws-1', mode: 'anchored', permission: 'read-only',
    })
  })

  it('rejects a newly armed cron with no reachable occurrence', () => {
    const ledger = new HostTaskLedger(tempRoot(), () => NOW)
    expect(() => ledger.applyRequest('create', {
      kind: 'create', id: 'impossible', input: {
        title: 'Impossible', description: '', prompt: '', schedule: { enabled: true, cron: '0 0 30 2 *' },
      },
    })).toThrow('invalid schedule')
    expect(ledger.state().tasks).toEqual([])
  })

  it('persists scheduler heartbeats to a sidecar without rewriting the ledger document', () => {
    const root = tempRoot()
    const ledger = new HostTaskLedger(root, () => NOW)
    ledger.applyRequest('create', { kind: 'create', id: 'task-a', input: { title: 'A', description: '', prompt: '' } })
    const before = readFileSync(join(root, 'ledger-v2.json'), 'utf8')
    ledger.setScheduler({ lastTickAt: NOW + 30_000 })
    ledger.setScheduler({ lastTickAt: NOW + 60_000 })
    expect(readFileSync(join(root, 'ledger-v2.json'), 'utf8')).toBe(before)
    expect(readdirSync(root).filter(name => name.includes('.tmp-'))).toEqual([])
    ledger.dispose()
    const restarted = new HostTaskLedger(root, () => NOW + 61_000)
    expect(restarted.state().scheduler.lastTickAt).toBe(NOW + 60_000)
    restarted.dispose()
  })

  it('takes the newer of the document and sidecar heartbeat after restart', () => {
    const root = tempRoot()
    const ledger = new HostTaskLedger(root, () => NOW)
    ledger.setScheduler({ lastTickAt: NOW + 30_000 })
    ledger.applyRequest('create', { kind: 'create', id: 'task-a', input: { title: 'A', description: '', prompt: '' } })
    // A stale crash sidecar must not roll back lastTickAt; a newer sidecar wins.
    writeFileSync(join(root, 'scheduler-v2.json'), JSON.stringify({ lastTickAt: NOW - 5_000 }), 'utf8')
    ledger.dispose()
    const older = new HostTaskLedger(root, () => NOW + 31_000)
    expect(older.state().scheduler.lastTickAt).toBe(NOW + 30_000)
    older.dispose()
    writeFileSync(join(root, 'scheduler-v2.json'), JSON.stringify({ lastTickAt: NOW + 90_000 }), 'utf8')
    const newer = new HostTaskLedger(root, () => NOW + 91_000)
    expect(newer.state().scheduler.lastTickAt).toBe(NOW + 90_000)
    newer.dispose()
  })

  it('still commits non-heartbeat scheduler patches through the full document write', () => {
    const root = tempRoot()
    const ledger = new HostTaskLedger(root, () => NOW)
    ledger.setScheduler({ error: 'visible after restart' })
    ledger.dispose()
    const restarted = new HostTaskLedger(root, () => NOW + 1_000)
    expect(restarted.state().scheduler.error).toBe('visible after restart')
    restarted.dispose()
  })

  it('cleans stale temporary files on ledger startup (#1427)', () => {
    const root = tempRoot()
    writeFileSync(join(root, 'scheduler-v2.json.tmp-12345'), 'orphaned', 'utf8')
    writeFileSync(join(root, 'ledger-v2.json.tmp-99999'), 'orphaned', 'utf8')
    const ledger = new HostTaskLedger(root, () => NOW)
    expect(existsSync(join(root, 'scheduler-v2.json.tmp-12345'))).toBe(false)
    expect(existsSync(join(root, 'ledger-v2.json.tmp-99999'))).toBe(false)
    ledger.dispose()
  })

  it('gracefully handles ENOSPC during sidecar heartbeat write without throwing (#1427)', () => {
    const root = tempRoot()
    const ledger = new HostTaskLedger(root, () => NOW)
    const enospcError = Object.assign(new Error('no space left on device'), { code: 'ENOSPC' })
    vi.spyOn(ledger as unknown as { writeSchedulerSidecar: () => void }, 'writeSchedulerSidecar').mockImplementationOnce(() => {
      throw enospcError
    })
    expect(() => {
      ledger.setScheduler({ lastTickAt: NOW + 30_000 })
    }).not.toThrow()
    expect(ledger.state().scheduler.lastTickAt).toBe(NOW + 30_000)
    ledger.dispose()
  })
})

describe('ledger schema v4 migration', () => {
  it('migrates a v2 document losslessly to v4 on load, stamping the schedule zone', () => {
    const root = tempRoot()
    const scheduled = withSchedule(
      { ...task('legacy-scheduled'), permission: 'workspace-write', workspaceId: 'ws-1', mode: 'mode-a' },
      // assertion then proves the migration itself preserved every field.
      { enabled: false, cron: '*/5 * * * *', nextRunAt: NOW + 120_000, lastTriggeredAt: NOW - 60_000 },
      NOW,
    )
    const settled = {
      ...task('legacy-settled'),
      archivedAt: NOW - 10,
      executions: [
        { id: 'exec-1', sessionId: 'session-1', startedAt: NOW - 500, endedAt: NOW - 400, result: 'succeeded' as const, error: undefined },
        { id: 'exec-2', sessionId: 'session-2', startedAt: NOW - 300, endedAt: NOW - 200, result: 'failed' as const, error: 'boom' },
      ],
    }
    const v2Document = JSON.stringify({
      schemaVersion: 2,
      revision: 41,
      tasks: [scheduled, settled],
      scheduler: { timeZone: 'UTC', ledgerId: 'ledger-legacy', lastTickAt: NOW - 1_000, importedSources: ['browser-a'] },
      recentRequests: [{ requestId: 'req-legacy', fingerprint: 'fp-legacy' }],
    })
    writeFileSync(join(root, 'ledger-v2.json'), v2Document, 'utf8')

    const ledger = new HostTaskLedger(root, () => NOW + 2_000)
    const state = ledger.state()
    expect(state.revision).toBe(41)
    expect(state.tasks).toHaveLength(2)
    const migratedScheduled = state.tasks.find(entry => entry.id === 'legacy-scheduled')!
    expect(migratedScheduled.title).toBe('legacy-scheduled')
    expect(migratedScheduled.permission).toBe('workspace-write')
    expect(migratedScheduled.workspaceId).toBe('ws-1')
    expect(migratedScheduled.mode).toBe('mode-a')
    // The v4 migration stamps the Host zone without moving an instant already encoded in nextRunAt.
    expect(migratedScheduled.schedule).toEqual({ enabled: false, mode: 'cron', cron: '*/5 * * * *', timeZone: expect.any(String), nextRunAt: NOW + 120_000, lastTriggeredAt: NOW - 60_000, runCount: 0 })
    const migratedSettled = state.tasks.find(entry => entry.id === 'legacy-settled')!
    expect(migratedSettled.archivedAt).toBe(NOW - 10)
    expect(migratedSettled.executions).toHaveLength(2)
    expect(migratedSettled.executions[1]).toEqual({ id: 'exec-2', sessionId: 'session-2', startedAt: NOW - 300, endedAt: NOW - 200, result: 'failed', error: 'boom' })
    expect(state.scheduler.ledgerId).toBe('ledger-legacy')
    expect(state.scheduler.lastTickAt).toBe(NOW - 1_000)
    const onDisk = JSON.parse(readFileSync(join(root, 'ledger-v2.json'), 'utf8'))
    expect(onDisk.schemaVersion).toBe(7)
    expect(onDisk.revision).toBe(41)
    expect(onDisk.tasks).toEqual(state.tasks)
    expect(onDisk.scheduler.ledgerId).toBe('ledger-legacy')
    expect(onDisk.scheduler.importedSources).toEqual(['browser-a'])
    expect(onDisk.recentRequests).toEqual([{ requestId: 'req-legacy', fingerprint: 'fp-legacy' }])
    ledger.dispose()
  })

  it('operator upgrading a v3 rule that stored no zone gets the Host zone stamped on it', () => {
    // Given a v3 document whose enabled rule committed a future target while
    // When the document is loaded and migrated
    const root = tempRoot()
    const committed = NOW + 120_000
    const v3Document = JSON.stringify({
      schemaVersion: 3, revision: 7,
      tasks: [{
        ...task('legacy-zoned'),
        schedule: { enabled: false, cron: '0 9 * * *', nextRunAt: committed, lastTriggeredAt: NOW - 60_000 },
      }],
      scheduler: { timeZone: 'UTC', ledgerId: 'ledger-v3' },
      recentRequests: [],
    })
    writeFileSync(join(root, 'ledger-v2.json'), v3Document, 'utf8')

    const ledger = new HostTaskLedger(root, () => NOW + 2_000)
    const migrated = ledger.state().tasks[0].schedule!

    // Then the rule carries the Host zone so it stops following a later TZ
    expect(migrated.timeZone).toBe(resolveHostTimeZone())
    expect(migrated.nextRunAt).toBe(committed)
    expect(migrated.cron).toBe('0 9 * * *')
    ledger.dispose()
  })

  it('operator upgrading a v3 rule that already has a zone keeps that stored zone', () => {
    // Given a v3 row that already carries an explicit zone
    // When the document is loaded and migrated
    // Then the stored zone is kept rather than replaced by the Host zone
    const root = tempRoot()
    const committed = NOW + 120_000
    const v3Document = JSON.stringify({
      schemaVersion: 3, revision: 8,
      tasks: [{
        ...task('legacy-explicit'),
        schedule: { enabled: false, cron: '0 9 * * *', timeZone: 'Europe/London', nextRunAt: committed, lastTriggeredAt: NOW - 60_000 },
      }],
      scheduler: { timeZone: 'UTC', ledgerId: 'ledger-v3b' },
      recentRequests: [],
    })
    writeFileSync(join(root, 'ledger-v2.json'), v3Document, 'utf8')

    const ledger = new HostTaskLedger(root, () => NOW + 2_000)

    expect(ledger.state().tasks[0].schedule!.timeZone).toBe('Europe/London')
    ledger.dispose()
  })

  it('cold-starts an empty v4 ledger on a fresh directory and reloads an empty v4 document', () => {
    const fresh = tempRoot()
    const ledger = new HostTaskLedger(fresh, () => NOW)
    expect(ledger.state().tasks).toEqual([])
    expect(ledger.state().revision).toBe(0)
    expect(JSON.parse(readFileSync(join(fresh, 'ledger-v2.json'), 'utf8')).schemaVersion).toBe(7)
    ledger.dispose()

    const existing = tempRoot()
    writeFileSync(join(existing, 'ledger-v2.json'), JSON.stringify({
      schemaVersion: 5, revision: 0, tasks: [], scheduler: { timeZone: 'UTC', ledgerId: 'ledger-empty' }, recentRequests: [],
    }), 'utf8')
    const reloaded = new HostTaskLedger(existing, () => NOW)
    expect(reloaded.state().tasks).toEqual([])
    expect(reloaded.state().scheduler.ledgerId).toBe('ledger-empty')
    reloaded.dispose()
  })

  it('fails loudly and keeps the original v2 file when migration validation fails', () => {
    const root = tempRoot()
    const v2Document = JSON.stringify({
      schemaVersion: 2, revision: 3,
      tasks: [{ id: 42, title: 'broken row' }],
      scheduler: { timeZone: 'UTC', ledgerId: 'ledger-broken' },
      recentRequests: [],
    })
    writeFileSync(join(root, 'ledger-v2.json'), v2Document, 'utf8')
    expect(() => new HostTaskLedger(root, () => NOW)).toThrow(/migration/)
    expect(readFileSync(join(root, 'ledger-v2.json'), 'utf8')).toBe(v2Document)
    expect(readdirSync(root).filter(name => name.startsWith('ledger-v2.json.corrupt-'))).toEqual([])
  })

  it('quarantines a document with an unsupported future schema version', () => {
    const root = tempRoot()
    writeFileSync(join(root, 'ledger-v2.json'), JSON.stringify({
      schemaVersion: 99, revision: 1, tasks: [], scheduler: {}, recentRequests: [],
    }), 'utf8')
    const ledger = new HostTaskLedger(root, () => NOW)
    expect(ledger.state().tasks).toEqual([])
    expect(ledger.state().scheduler.error).toContain('quarantined')
    expect(readdirSync(root).some(name => name.startsWith('ledger-v2.json.corrupt-'))).toBe(true)
    ledger.dispose()
  })

  it('round-trips a v4 document through persist and reload without field drift', () => {
    const root = tempRoot()
    const ledger = new HostTaskLedger(root, () => NOW)
    ledger.applyRequest('create', {
      kind: 'create', id: 'task-a',
      input: { title: 'A', description: 'desc', prompt: 'p', workspaceId: 'ws-1', mode: 'mode-a', permission: 'workspace-write' },
    })
    ledger.applyRequest('set-schedule', { kind: 'set-schedule', taskId: 'task-a', patch: { enabled: true, cron: '0 9 * * *' } })
    const before = ledger.state()
    ledger.dispose()

    const reloaded = new HostTaskLedger(root, () => NOW + 1_000)
    const after = reloaded.state()
    expect(after.revision).toBe(before.revision)
    expect(after.tasks).toEqual(before.tasks)
    expect(after.scheduler.ledgerId).toBe(before.scheduler.ledgerId)
    expect(JSON.parse(readFileSync(join(root, 'ledger-v2.json'), 'utf8')).schemaVersion).toBe(7)
    reloaded.dispose()
  })
})

describe('legacy status compatibility', () => {
  it('user loading a v7 ledger with legacy backlog and review rows rewrites canonical statuses in place', () => {
    // Given a v7 ledger on disk holding backlog and review rows with field positions and replies
    const root = tempRoot()
    const rowB = { ...task('legacy-b'), status: 'backlog', movedAt: NOW - 800, order: 3, lastReply: 'reply from backlog card', updatedAt: NOW - 700 }
    const rowR = {
      ...task('legacy-r'),
      parentId: 'legacy-b',
      status: 'review',
      movedAt: NOW - 600,
      order: 1,
      lastReply: 'reply from review card',
      updatedAt: NOW - 500,
      executions: [{ id: 'ex-r', sessionId: 's-r', startedAt: NOW - 900, endedAt: NOW - 500, result: 'succeeded' as const, error: undefined }],
    }
    writeFileSync(join(root, 'ledger-v2.json'), JSON.stringify({
      schemaVersion: 7, revision: 12, tasks: [rowB, rowR],
      scheduler: { timeZone: 'UTC', ledgerId: 'ledger-v7-legacy' }, recentRequests: [],
    }, null, 2), 'utf8')

    // When the ledger loads and writes back its startup snapshot
    const ledger = new HostTaskLedger(root, () => NOW + 10_000)
    const byId = new Map(ledger.state().tasks.map(item => [item.id, item]))
    const loadedB = byId.get('legacy-b')
    const loadedR = byId.get('legacy-r')
    const diskText = readFileSync(join(root, 'ledger-v2.json'), 'utf8')
    const onDisk = JSON.parse(diskText) as { schemaVersion: number; tasks: Array<Record<string, unknown>> }

    // Then statuses become todo/done, other fields stay untouched, version stays 7, and no quarantine copy exists
    expect(loadedB?.status).toBe('todo')
    expect(loadedR?.status).toBe('done')
    expect(loadedB).toMatchObject({ id: 'legacy-b', movedAt: NOW - 800, order: 3, lastReply: 'reply from backlog card', updatedAt: NOW - 700 })
    expect(loadedR).toMatchObject({ id: 'legacy-r', parentId: 'legacy-b', movedAt: NOW - 600, order: 1, lastReply: 'reply from review card', updatedAt: NOW - 500 })
    expect(onDisk.schemaVersion).toBe(7)
    expect(diskText.includes('"backlog"')).toBe(false)
    expect(diskText.includes('"review"')).toBe(false)
    expect(onDisk.tasks.map(row => row.status)).toEqual(['todo', 'done'])
    expect(readdirSync(root).filter(name => name.includes('.corrupt-'))).toEqual([])
    ledger.dispose()
  })

  it('operator migrating v2 v3 and v6 ledgers with legacy statuses preserves rows without quarantine', () => {
    // Given legacy schema documents v2, v3 and v6 carrying backlog and review rows
    for (const version of [2, 3, 6]) {
      const dir = tempRoot()
      const rowB = { ...task('b-' + version), status: 'backlog', movedAt: NOW - 300, order: 2, lastReply: 'legacy backlog reply', updatedAt: NOW - 400 }
      const rowR = { ...task('r-' + version), status: 'review', movedAt: NOW - 200, order: 1, lastReply: 'legacy review reply', updatedAt: NOW - 250 }
      writeFileSync(join(dir, 'ledger-v2.json'), JSON.stringify({
        schemaVersion: version, revision: 5, tasks: [rowB, rowR],
        scheduler: { timeZone: 'UTC', ledgerId: 'ledger-v' + version }, recentRequests: [],
      }, null, 2), 'utf8')

      // When Host boots on that legacy schema
      const ledger = new HostTaskLedger(dir, () => NOW + 10_000)
      const onDiskText = readFileSync(join(dir, 'ledger-v2.json'), 'utf8')
      const onDisk = JSON.parse(onDiskText) as { schemaVersion: number }

      // Then rows migrate losslessly to todo/done on schema v7 without structurally-invalid errors or quarantine
      expect(ledger.getTask('b-' + version)).toMatchObject({ status: 'todo', movedAt: NOW - 300, order: 2, lastReply: 'legacy backlog reply', updatedAt: NOW - 400 })
      expect(ledger.getTask('r-' + version)).toMatchObject({ status: 'done', movedAt: NOW - 200, order: 1, lastReply: 'legacy review reply', updatedAt: NOW - 250 })
      expect(onDisk.schemaVersion).toBe(7)
      expect(onDiskText.includes('"backlog"')).toBe(false)
      expect(onDiskText.includes('"review"')).toBe(false)
      expect(readdirSync(dir).filter(name => name.includes('.corrupt-'))).toEqual([])
      ledger.dispose()
    }
  })

  it('operator moving via legacy status values directly on the ledger maps targets and replays aliases idempotently', () => {
    // Given cards sitting in todo, parked running, done and an archived card
    const root = tempRoot()
    const ledger = new HostTaskLedger(root, () => NOW)
    for (const id of ['c-todo', 'c-run', 'c-done', 'c-arc']) {
      ledger.applyRequest('create-' + id, { kind: 'create', id, input: { title: id, description: '', prompt: '' } })
    }
    ledger.applyRequest('park-c-run', { kind: 'move', taskId: 'c-run', status: 'running' })
    ledger.applyRequest('park-c-done', { kind: 'move', taskId: 'c-done', status: 'done' })
    ledger.applyRequest('archive-c-arc', { kind: 'archive', taskId: 'c-arc' })
    const revBefore = ledger.state().revision
    const diskBefore = readFileSync(join(root, 'ledger-v2.json'), 'utf8')

    // When legacy move aliases arrive from callers that bypass protocol parsing
    ledger.applyRequest('alias-same-b', { kind: 'move', taskId: 'c-todo', status: 'backlog' as never })
    ledger.applyRequest('alias-same-r', { kind: 'move', taskId: 'c-done', status: 'review' as never })

    // Then same-target legacy aliases succeed without revision bump or disk write
    expect(ledger.state().revision).toBe(revBefore)
    expect(readFileSync(join(root, 'ledger-v2.json'), 'utf8')).toBe(diskBefore)

    // When cross-column legacy aliases and then standard same-column or invalid moves are applied
    ledger.applyRequest('alias-cross-b', { kind: 'move', taskId: 'c-run', status: 'backlog' as never })
    ledger.applyRequest('alias-cross-r', { kind: 'move', taskId: 'c-todo', status: 'review' as never })

    // Then cross-column aliases land on todo/done while standard same-column and invalid moves still refuse
    expect(ledger.getTask('c-run')?.status).toBe('todo')
    expect(ledger.getTask('c-todo')?.status).toBe('done')
    expect(ledger.state().revision).toBe(revBefore + 2)
    expect(() => ledger.applyRequest('std-same', { kind: 'move', taskId: 'c-todo', status: 'done' })).toThrow(/invalid manual status/)
    expect(() => ledger.applyRequest('bad-status', { kind: 'move', taskId: 'c-run', status: 'weird' as never })).toThrow(/invalid manual status/)
    expect(() => ledger.applyRequest('arc-move', { kind: 'move', taskId: 'c-arc', status: 'backlog' as never })).toThrow(/archived task is read-only/)
    ledger.dispose()
  })

  it('operator explicit move clears tracked session fields while internal review move keeps following', () => {
    // Given one tracked card in todo and one tracked running card without open executions
    const root = tempRoot()
    const ledger = new HostTaskLedger(root, () => NOW)
    for (const id of ['trk-explicit', 'trk-auto']) {
      ledger.applyRequest('create-' + id, { kind: 'create', id, input: { title: id, description: '', prompt: '' } })
    }
    ledger.saveTaskRecord({ ...ledger.getTask('trk-explicit')!, tracked: true, trackedSessionId: 'sess-exp' })
    ledger.saveTaskRecord({ ...ledger.getTask('trk-auto')!, status: 'running', tracked: true, trackedSessionId: 'sess-auto', needsYou: true })

    // When explicit move and internal hold completion each place their card
    ledger.applyRequest('mv-explicit', { kind: 'move', taskId: 'trk-explicit', status: 'done' })
    ledger.applyReviewMove('trk-auto', 'auto stopped reply')

    // Then explicit move detaches tracking and internal move lands in done still tracked
    expect(ledger.getTask('trk-explicit')?.status).toBe('done')
    expect(ledger.getTask('trk-explicit')?.tracked).toBeUndefined()
    expect(ledger.getTask('trk-explicit')?.trackedSessionId).toBeUndefined()
    expect(ledger.getTask('trk-auto')).toMatchObject({ status: 'done', tracked: true, trackedSessionId: 'sess-auto', lastReply: 'auto stopped reply' })
    expect(ledger.getTask('trk-auto')?.needsYou).toBeUndefined()
    expect(ledger.runtimeView().openExecutions).toHaveLength(0)
    expect(ledger.runtimeView().needsSessionState).toBe(true)

    // When the tracked card in done is explicitly moved away and the ledger is reloaded
    ledger.applyRequest('mv-detach-auto', { kind: 'move', taskId: 'trk-auto', status: 'todo' })
    ledger.dispose()
    const reloaded = new HostTaskLedger(root, () => NOW + 5_000)

    // Then tracking fields are gone on disk and trackedFollowing no longer holds needsSessionState open
    expect(reloaded.getTask('trk-auto')?.tracked).toBeUndefined()
    expect(reloaded.getTask('trk-auto')?.trackedSessionId).toBeUndefined()
    expect(reloaded.runtimeView().needsSessionState).toBe(false)
    reloaded.dispose()
  })
})
describe('win32StartTimeMs', () => {
  function recordingProbe(answers: (script: string) => string | undefined): { probe: PowerShellProbe; scripts: string[] } {
    const scripts: string[] = []
    return {
      scripts,
      probe: (script) => {
        scripts.push(script)
        return answers(script)
      },
    }
  }

  it('operator gets the lock identity from Win32_Process when Get-Process reads nothing', () => {
    // Given issue #1629: an unprivileged caller gets no StartTime for a protected
    const { probe, scripts } = recordingProbe(script => script.includes('Win32_Process') ? '1789782344683' : '')

    // When the Win32 start time is probed
    const startTime = win32StartTimeMs(4, probe)

    // Then the CIM fallback still supplies the identity of the PID the lock named
    expect(startTime).toBe(1789782344683)
    expect(scripts).toHaveLength(2)
    expect(scripts[0]).toContain('Get-Process -Id 4')
    expect(scripts[1]).toContain('Win32_Process -Filter "ProcessId=4"')
    expect(scripts[1]).toContain('CreationDate')
  })

  it('operator keeps the Get-Process reading and skips the CIM probe when it answers', () => {
    // Given a direct probe that answers
    const { probe, scripts } = recordingProbe(() => '1789782344683')

    // When the Win32 start time is probed
    const startTime = win32StartTimeMs(1234, probe)

    // Then the direct reading is used and no CIM script is built
    expect(startTime).toBe(1789782344683)
    expect(scripts).toHaveLength(1)
    expect(scripts[0]).toContain('Get-Process -Id 1234')
  })

  it('operator gets no start time when neither probe answers', () => {
    // Given both probes stay empty, which the lock treats as "cannot prove PID reuse"
    const { probe, scripts } = recordingProbe(() => undefined)

    // When the Win32 start time is probed
    const startTime = win32StartTimeMs(4, probe)

    // Then the caller gets no timestamp instead of a fabricated one
    expect(startTime).toBeUndefined()
    expect(scripts).toHaveLength(2)
  })

  it('operator sees a pid that is not a positive integer rejected before any script is built', () => {
    // Given a probe that records whether it was consulted
    let invocations = 0
    const probe = () => { invocations += 1; return '1' }

    // When a zero, negative and fractional pid are probed
    const results = [win32StartTimeMs(0, probe), win32StartTimeMs(-4, probe), win32StartTimeMs(1.5, probe)]

    // Then each is rejected and no script was built
    expect(results).toEqual([undefined, undefined, undefined])
    expect(invocations).toBe(0)
  })
})

describe('task-board ledger lock refusal text', () => {
  it('operator is told which live process owns the ledger', () => {
    // Given a ledger directory whose lock a live owner already holds
    const root = tempRoot()
    const first = new HostTaskLedger(root, () => NOW)
    // When a second board tries to start on the same directory
    let message = ''
    try {
      new HostTaskLedger(root, () => NOW)
    } catch (error) {
      message = (error as Error).message
    }
    // Then the refusal names the owning process, which is what the panel shows
    expect(message).toContain('already owned by process')
    expect(/already owned by process\s+\d+/.test(message)).toBe(true)
    first.dispose()
  })
})

describe('HostTaskLedger label management', () => {
  it('operator renaming and deleting labels rewrites every card and refuses an unknown label', () => {
    // Given a ledger with two cards sharing one label
    const root = tempRoot()
    const ledger = new HostTaskLedger(root, () => NOW)
    ledger.applyRequest('label-create-a', { kind: 'create', id: 'label-a', input: { title: 'A', description: '', prompt: 'a', tags: [{ name: 'ship' }] } })
    ledger.applyRequest('label-create-b', { kind: 'create', id: 'label-b', input: { title: 'B', description: '', prompt: 'b', tags: [{ name: 'ship' }] } })
    const before = ledger.state().revision

    // When the operator renames the label
    ledger.applyRequest('label-rename', { kind: 'rename-tag', from: 'ship', to: 'release' })

    // Then both cards carry the new name and the revision moved exactly once
    expect(ledger.state().tasks.map(entry => entry.tags?.map(tag => tag.name))).toEqual([['release'], ['release']])
    expect(ledger.state().revision).toBe(before + 1)

    expect(() => ledger.applyRequest('label-rename-ghost', { kind: 'rename-tag', from: 'ghost', to: 'x' })).toThrow('label not found')

    ledger.applyRequest('label-delete', { kind: 'delete-tag', name: 'release' })

    expect(ledger.state().tasks.map(entry => entry.tags)).toEqual([undefined, undefined])
  })
})
