import { afterEach, describe, expect, it } from 'vitest'
import { createPrng, forAll, type Prng } from '../../../shared/testing/pbt.ts'
import { TASK_BOARD_MESSAGE_MAX_LENGTH, type DshSshExecResult, type DshSshService, type TaskBoardExtensionHost } from '../src/core/contract.ts'
import { trimSshLedgerPayload, type SshLedgerPayload, type SshLedgerTrimOptions, type SshPendingInstruction } from '../src/core/ledger.ts'
import { buildStatusAndTailCommand } from '../src/core/launcher.ts'
import { shellQuote } from '../src/core/shell.ts'
import type { SshRunRecord, SshTarget } from '../src/core/target.ts'
import type { TaskRecord } from '../src/core/task-record.ts'
import { SshRunEngine } from '../src/host/engine.ts'
import { SshRemote } from '../src/host/remote.ts'
import { SSH_INTEGRATION_KEY, readHostPayload, writeHostPayload, type HostSshPayload } from '../src/host/payload.ts'

const BASE_NOW = 1_700_000_000_000
const STATE_DIR = '/home/runner/.dsh/task-board-ssh'
const HOME_EXEC = 'printf %s "$HOME"'
const TAG_LINE = '\n__dsh_tb_ssh_status_tail__\n'
const TARGET: SshTarget = {
  mode: 'direct',
  host: 'box',
  agent: { kind: 'dsh' },
  workspace: { kind: 'in-place', path: '/srv/work' },
}

function refBoundText(text: string, max: number): string {
  if (text.length <= max) return text
  let limit = 0
  if (!Number.isNaN(max)) {
    const end = Math.trunc(max)
    if (end < 0) {
      let total = 0
      let index = 0
      while (index < text.length) {
        const code = text.charCodeAt(index)
        const paired = code >= 0xd800 && code <= 0xdbff && index + 1 < text.length
          && text.charCodeAt(index + 1) >= 0xdc00 && text.charCodeAt(index + 1) <= 0xdfff
        index += paired ? 2 : 1
        total += 1
      }
      limit = Math.max(0, total + end)
    } else limit = end
  }
  let out = ''
  let count = 0
  for (const ch of text) {
    if (count >= limit) break
    out += ch
    count += 1
  }
  return out
}

function refBoundRun(record: SshRunRecord): SshRunRecord {
  const boundOpt = (text: string | undefined, max: number): string | undefined => (text === undefined || text.length === 0 ? undefined : refBoundText(text, max))
  const next: SshRunRecord = { runId: refBoundText(record.runId, 128), phase: record.phase, startedAt: record.startedAt }
  const sessionId = boundOpt(record.sessionId, 200)
  const branch = boundOpt(record.branch, 200)
  const summary = boundOpt(record.summary, 512)
  const error = boundOpt(record.error, 512)
  if (record.finishedAt !== undefined) next.finishedAt = record.finishedAt
  if (record.exitCode !== undefined) next.exitCode = record.exitCode
  if (sessionId !== undefined) next.sessionId = sessionId
  if (record.bytes !== undefined) next.bytes = record.bytes
  if (branch !== undefined) next.branch = branch
  if (summary !== undefined) next.summary = summary
  if (error !== undefined) next.error = error
  if (record.followUps !== undefined) next.followUps = record.followUps
  if (record.executionId !== undefined) next.executionId = refBoundText(record.executionId, 128)
  if (record.lastActivityAt !== undefined) next.lastActivityAt = record.lastActivityAt
  if (record.errorCode !== undefined) next.errorCode = refBoundText(record.errorCode, 64)
  return next
}

function refStripRunText(record: SshRunRecord): SshRunRecord {
  const stripped: SshRunRecord = { runId: record.runId, phase: record.phase, startedAt: record.startedAt }
  if (record.finishedAt !== undefined) stripped.finishedAt = record.finishedAt
  if (record.exitCode !== undefined) stripped.exitCode = record.exitCode
  if (record.sessionId !== undefined) stripped.sessionId = record.sessionId
  if (record.bytes !== undefined) stripped.bytes = record.bytes
  if (record.followUps !== undefined) stripped.followUps = record.followUps
  if (record.executionId !== undefined) stripped.executionId = record.executionId
  if (record.lastActivityAt !== undefined) stripped.lastActivityAt = record.lastActivityAt
  return stripped
}

function refBoundPending(pending: SshPendingInstruction): SshPendingInstruction {
  const bounded: SshPendingInstruction = { kind: pending.kind, text: refBoundText(pending.text, TASK_BOARD_MESSAGE_MAX_LENGTH), queuedAt: pending.queuedAt }
  if (pending.resumeSessionId !== undefined) bounded.resumeSessionId = refBoundText(pending.resumeSessionId, 200)
  return bounded
}

function referenceTrim(payload: SshLedgerPayload, options: SshLedgerTrimOptions = {}): SshLedgerPayload {
  const maxBytes = options.maxBytes ?? 64 * 1024
  const maxHistory = Math.max(0, options.maxHistory ?? 50)
  const initialHistory = payload.history.map(refBoundRun)
  const cappedHistory = initialHistory.length > maxHistory ? initialHistory.slice(initialHistory.length - maxHistory) : initialHistory
  const initialActiveRun = payload.activeRun === undefined ? undefined : refBoundRun(payload.activeRun)
  const initialTarget = payload.target
  let history = [...cappedHistory]
  let activeRun = initialActiveRun
  let target = initialTarget
  let pending = payload.pending === undefined ? undefined : refBoundPending(payload.pending)
  const jsonBytes = (value: unknown): number => new TextEncoder().encode(JSON.stringify(value)).length
  const build = (): SshLedgerPayload => {
    const next: SshLedgerPayload = { version: 1, updatedAt: payload.updatedAt, history }
    if (target !== undefined) next.target = target
    if (activeRun !== undefined) next.activeRun = activeRun
    if (pending !== undefined) next.pending = pending
    return next
  }
  const shrink = (budget: number): SshLedgerPayload => {
    let candidate = build()
    while (jsonBytes(candidate) >= budget) {
      if (history.length > 0) {
        history = history.slice(1)
        candidate = build()
        continue
      }
      if (activeRun !== undefined && (activeRun.branch !== undefined || activeRun.summary !== undefined || activeRun.error !== undefined)) {
        activeRun = refStripRunText(activeRun)
        candidate = build()
        continue
      }
      if (activeRun !== undefined) {
        activeRun = undefined
        candidate = build()
        continue
      }
      if (target !== undefined) {
        target = undefined
        candidate = build()
        continue
      }
      break
    }
    return candidate
  }
  const candidate = shrink(maxBytes)
  if (jsonBytes(candidate) < maxBytes || pending === undefined) return candidate
  pending = undefined
  history = [...cappedHistory]
  activeRun = initialActiveRun
  target = initialTarget
  return shrink(maxBytes)
}

interface FakeBoard {
  host: TaskBoardExtensionHost
  tasks: Map<string, TaskRecord>
  writes: Array<{ taskId: string; json: string }>
  published: Array<Record<string, unknown>>
}

function seedIntegration(board: FakeBoard, taskId: string, payload: HostSshPayload): void {
  const task = board.tasks.get(taskId)
  if (task === undefined) return
  const stored = writeHostPayload(payload, payload.updatedAt)
  board.tasks.set(taskId, { ...task, integrations: { [SSH_INTEGRATION_KEY]: stored } })
}

function createFakeBoard(taskIds: readonly string[], clock: { now: number }): FakeBoard {
  const tasks = new Map<string, TaskRecord>()
  const writes: Array<{ taskId: string; json: string }> = []
  const board: FakeBoard = {
    tasks,
    writes,
    published: [],
    host: {
      tasks: {
        list: () => [...tasks.values()],
        get: taskId => tasks.get(taskId),
        create: () => { throw new Error('unexpected create') },
        patchContent: () => { throw new Error('unexpected patchContent') },
        setStatus: (taskId, status) => {
          const task = tasks.get(taskId)
          if (task !== undefined) tasks.set(taskId, { ...task, status })
        },
        linked: () => [...tasks.values()].map(task => ({ task, payload: (task.integrations?.[SSH_INTEGRATION_KEY] as Record<string, unknown>) ?? {} })),
      },
      integration: {
        read: taskId => tasks.get(taskId)?.integrations?.[SSH_INTEGRATION_KEY] as Record<string, unknown> | undefined,
        write: (taskId, payload) => {
          const task = tasks.get(taskId)
          if (task === undefined) throw new Error(`missing task ${taskId}`)
          const next: Record<string, unknown> = { ...(task.integrations?.[SSH_INTEGRATION_KEY] as Record<string, unknown> | undefined) }
          for (const [key, value] of Object.entries(payload)) {
            if (value === undefined) delete next[key]
            else next[key] = value
          }
          const cloned = JSON.parse(JSON.stringify(next)) as Record<string, unknown>
          tasks.set(taskId, { ...task, updatedAt: clock.now, integrations: { ...task.integrations, [SSH_INTEGRATION_KEY]: cloned } })
          writes.push({ taskId, json: JSON.stringify(cloned) })
        },
      },
      events: {
        onStatusChanged: () => () => {},
        onExecutionSettled: () => () => {},
        onTaskDeleted: () => () => {},
      },
      publish: summary => { board.published.push(JSON.parse(JSON.stringify(summary)) as Record<string, unknown>) },
      registerTool: () => () => {},
    },
  }
  for (const taskId of taskIds) {
    const task: TaskRecord = {
      id: taskId, title: `card ${taskId}`, description: '', prompt: 'work',
      status: 'running', createdAt: clock.now, updatedAt: clock.now, executions: [],
    }
    tasks.set(taskId, task)
  }
  return board
}

interface ModelRun {
  output: string
  stderr: string
  state: 'running' | 'exited' | 'cancelled' | 'lost'
  exitCode: number
}

interface FakeSsh {
  service: DshSshService
  runs: Map<string, ModelRun>
  execCount(): number
  resetExecCount(): void
}

function okExec(stdout: string): DshSshExecResult {
  return { success: true, exitCode: 0, timedOut: false, stdout, stderr: '', durationMs: 1 }
}

function statusText(run: ModelRun): string {
  const bytes = new TextEncoder().encode(run.output).length
  if (run.state === 'exited') return `state=exited exit=${String(run.exitCode)} bytes=${String(bytes)}\n`
  if (run.state === 'cancelled') return `state=cancelled exit=${String(run.exitCode)} bytes=${String(bytes)}\n`
  if (run.state === 'lost') return `state=lost bytes=${String(bytes)}\n`
  return `state=running pid=4242 bytes=${String(bytes)}\n`
}

const VERB_RE = /'sh' '[^']+' '(status|tail|stderr|start|cancel)' '([^']+)'(?: '(\d+)')?(?: '(\d+)')?$/

function createFakeSsh(initial: Map<string, ModelRun>, hook?: (command: string) => Promise<void> | void, dropCompoundTail = false): FakeSsh {
  const runs = new Map<string, ModelRun>([...initial].map(([key, value]) => [key, { ...value }]))
  let calls = 0
  const runVerb = (segment: string): string => {
    const match = VERB_RE.exec(segment)
    if (match === null) return ''
    const verb = match[1]
    const runId = match[2] as string
    const run = runs.get(runId) ?? { output: '', stderr: '', state: 'running' as const, exitCode: 0 }
    if (verb === 'status') return statusText(run)
    if (verb === 'tail') {
      const offset = Number(match[3] ?? '0')
      const limit = match[4] === undefined ? undefined : Number(match[4])
      const buf = Buffer.from(run.output, 'utf8')
      return buf.subarray(offset, limit === undefined ? undefined : offset + limit).toString('utf8')
    }
    if (verb === 'stderr') return run.stderr
    return statusText(run)
  }
  return {
    runs,
    execCount: () => calls,
    resetExecCount: () => { calls = 0 },
    service: {
      apiVersion: 1,
      hosts: {
        list: () => [],
        find: () => undefined,
      },
      async exec(_alias, command) {
        calls += 1
        if (command === HOME_EXEC) return okExec('/home/runner')
        if (hook !== undefined) await hook(command)
        if (command.includes('; ')) {
          const allParts = command.split('; ')
          const parts = dropCompoundTail ? allParts.slice(0, 1) : allParts
          let out = ''
          for (const part of parts) out += part.startsWith('printf ') ? TAG_LINE : runVerb(part)
          return okExec(out)
        }
        return okExec(runVerb(command))
      },
      upload: async () => { throw new Error('unexpected upload') },
      download: async () => { throw new Error('unexpected download') },
    },
  }
}

const activeEngines: SshRunEngine[] = []
afterEach(() => { for (const engine of activeEngines.splice(0)) engine.stop() })

function createHarness(options: {
  board: FakeBoard
  ssh: DshSshService
  clock: { now: number }
  pollConcurrency?: number
}): { engine: SshRunEngine; logs: string[]; poll(): Promise<void>; useSplitFallback(): void } {
  const logs: string[] = []
  const engine = new SshRunEngine({
    host: options.board.host,
    ssh: options.ssh,
    timers: { timeout: () => () => {}, interval: () => () => {} },
    settings: () => ({
      enabled: true, defaultHost: 'box', defaultAgent: 'dsh', defaultMode: 'direct', perHostCap: 64, agentCommands: {},
    }),
    now: () => options.clock.now,
    log: (message, detail) => { logs.push(detail === undefined ? message : `${message}: ${detail instanceof Error ? detail.message : String(detail)}`) },
    ...(options.pollConcurrency === undefined ? {} : { pollConcurrency: options.pollConcurrency })
  })
  activeEngines.push(engine)
  return {
    engine,
    logs,
    poll: () => (engine as unknown as { poll(): Promise<void> }).poll(),
    useSplitFallback: () => {
      const real = (engine as unknown as { remote: SshRemote }).remote
      ;(engine as unknown as { remote: unknown }).remote = {
        stateDir: (alias: string) => real.stateDir(alias),
        status: (ref: { alias: string; stateDir: string; runId: string }) => real.status(ref),
        tail: (ref: { alias: string; stateDir: string; runId: string }, offset: number, limit?: number) => real.tail(ref, offset, limit),
        forget: (alias?: string) => real.forget(alias),
      }
    },
  }
}

function seedRunningJobs(engine: SshRunEngine, board: FakeBoard, bytes?: number): void {
  const internal = engine as unknown as {
    jobs: Map<string, unknown>
    logs: { adopt(taskId: string, runId: string, startOffset: number): void }
  }
  for (const taskId of board.tasks.keys()) {
    const payload = readHostPayload(board.host.integration.read(taskId))
    const run = payload?.activeRun
    const target = payload?.target
    if (run === undefined || target === undefined) continue
    internal.jobs.set(taskId, {
      taskId, runId: run.runId, alias: target.host, target, workspaceRunId: run.runId,
      abort: new AbortController(), failures: 0, degraded: false, starting: false,
    })
    internal.logs.adopt(taskId, run.runId, bytes ?? run.bytes ?? 0)
  }
}

function runningPayload(taskId: string, updatedAt: number, runBytes?: number): HostSshPayload {
  const run: SshRunRecord = {
    runId: `run-${taskId}`,
    phase: 'running',
    startedAt: updatedAt - 1_000,
    ...(runBytes === undefined ? {} : { bytes: runBytes }),
  }
  return { updatedAt, target: TARGET, activeRun: run, history: [] }
}

function modelRun(partial: Partial<ModelRun> = {}): ModelRun {
  return { output: '', stderr: '', state: 'running', exitCode: 0, ...partial }
}

function getModel(fake: FakeSsh, runId: string): ModelRun {
  const run = fake.runs.get(runId)
  if (run === undefined) throw new Error(`missing model run ${runId}`)
  return run
}

function integrationMap(board: FakeBoard, taskIds: readonly string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const taskId of taskIds) {
    out[taskId] = JSON.parse(JSON.stringify(board.host.integration.read(taskId))) as unknown
  }
  return out
}

function deferred(): { promise: Promise<void>; resolve(): void } {
  let resolveFn = (): void => {}
  const promise = new Promise<void>(resolve => { resolveFn = resolve })
  return { promise, resolve: () => resolveFn() }
}

describe('poll tick merging, bounded concurrency and write reduction', () => {
  it('operator polling steady runs skips redundant ledger writes while remote changes still persist', async () => {
    // Given four active remote runs and a board holding their initial payloads without byte counters
    const ids = ['t1', 't2', 't3', 't4']
    const clock = { now: BASE_NOW }
    const board = createFakeBoard(ids, clock)
    for (const id of ids) seedIntegration(board, id, runningPayload(id, clock.now))
    const initial = new Map(ids.map(id => [`run-${id}`, modelRun()] as const))
    const fake = createFakeSsh(initial)
    const harness = createHarness({ board, ssh: fake.service, clock })
    seedRunningJobs(harness.engine, board)

    // When the first poll observes bytes=0 and three steady polls follow on an advancing clock
    clock.now += 100
    await harness.poll()
    const afterFirst = integrationMap(board, ids)
    const firstJson = JSON.stringify(afterFirst)
    for (let tick = 0; tick < 3; tick += 1) {
      clock.now += 1_000
      await harness.poll()
    }

    // Then steady ticks perform zero additional ledger writes and leave the stored JSON byte-identical
    expect(board.writes).toHaveLength(4)
    expect(integrationMap(board, ids)).toEqual(afterFirst)
    expect(JSON.stringify(integrationMap(board, ids))).toBe(firstJson)

    // Given new stdout on exactly two of the four runs
    getModel(fake, 'run-t1').output = 'first chunk\n'
    getModel(fake, 'run-t3').output = 'third chunk\n'

    // When two more polls run, only the first observes the new bytes
    clock.now += 1_000
    await harness.poll()
    const afterChange = integrationMap(board, ids)
    clock.now += 1_000
    await harness.poll()

    // Then only the changed runs were written and a following steady tick writes nothing
    expect(board.writes).toHaveLength(6)
    expect(integrationMap(board, ids)).toEqual(afterChange)
    expect(afterChange['t2']).toEqual(afterFirst['t2'])
    expect(readHostPayload(afterChange['t1'])?.activeRun?.bytes).toBe(new TextEncoder().encode('first chunk\n').length)
    expect(harness.logs).toEqual([])
  })

  it('operator merging status and tail halves remote execs per active run and falls back without the merged method', async () => {
    // Given two identical sets of six active runs with fresh stdout, one driven through split status/tail calls
    const ids = Array.from({ length: 6 }, (_unused, index) => `t${String(index)}`)
    const makeWorld = (clock: { now: number }) => {
      const board = createFakeBoard(ids, clock)
      for (const id of ids) seedIntegration(board, id, runningPayload(id, clock.now, 0))
      const runs = new Map(ids.map(id => [`run-${id}`, modelRun({ output: `seed ${id}\n` })] as const))
      const fake = createFakeSsh(runs)
      return { board, fake }
    }
    const clock = { now: BASE_NOW }
    const legacyWorld = makeWorld(clock)
    const mergedWorld = makeWorld(clock)
    const legacy = createHarness({ board: legacyWorld.board, ssh: legacyWorld.fake.service, clock, pollConcurrency: 1 })
    const merged = createHarness({ board: mergedWorld.board, ssh: mergedWorld.fake.service, clock })
    seedRunningJobs(legacy.engine, legacyWorld.board)
    seedRunningJobs(merged.engine, mergedWorld.board)
    await (legacy.engine as unknown as { remote: SshRemote }).remote.stateDir('box')
    await (merged.engine as unknown as { remote: SshRemote }).remote.stateDir('box')
    legacy.useSplitFallback()
    legacyWorld.fake.resetExecCount()
    mergedWorld.fake.resetExecCount()

    // When one poll runs on each, then a second poll runs with more output on every run
    await legacy.poll()
    await merged.poll()
    const firstExecs = { legacy: legacyWorld.fake.execCount(), merged: mergedWorld.fake.execCount() }
    for (const id of ids) {
      getModel(legacyWorld.fake, `run-${id}`).output += `round2 ${id}\n`
      getModel(mergedWorld.fake, `run-${id}`).output += `round2 ${id}\n`
    }
    clock.now += 500
    legacyWorld.fake.resetExecCount()
    mergedWorld.fake.resetExecCount()
    await legacy.poll()
    await merged.poll()

    // Then the split fallback issues two remote execs per run per changing tick and merged issues one, with equal ledgers
    expect(firstExecs).toEqual({ legacy: 12, merged: 6 })
    expect({ legacy: legacyWorld.fake.execCount(), merged: mergedWorld.fake.execCount() }).toEqual({ legacy: 12, merged: 6 })
    expect(integrationMap(mergedWorld.board, ids)).toEqual(integrationMap(legacyWorld.board, ids))
    const legacyLogs = legacyWorld.board.published.at(-1)?.logs
    const mergedLogs = mergedWorld.board.published.at(-1)?.logs
    expect(mergedLogs).toEqual(legacyLogs)
    expect(legacy.logs).toEqual([])
    expect(merged.logs).toEqual([])
  })

  it('operator reading merged status and tail gets identical pages across 100 offset limit boundaries', async () => {
    // Given a deterministic PRNG drawing outputs with multi-byte characters, newlines and the delimiter tag itself
    const rng = createPrng(0x51a7e)
    const alphabet = ['a', '\n', ' ', '"', '\\', '\u{4e2d}', '\u{00e9}', '\u{1f600}', TAG_LINE]
    const limits = [undefined, 1, 2, 3, 7, 64, 8_192]

    // When statusAndTail is compared against separate status and tail calls for 100 boundary draws
    const comparisons: number[] = []
    for (let index = 0; index < 100; index += 1) {
      let text = `state=running\n${TAG_LINE}prefix-${String(index)}`
      const parts = rng.int(0, 120)
      for (let part = 0; part < parts; part += 1) text += alphabet[rng.int(0, alphabet.length - 1)]
      const fake = createFakeSsh(new Map([['run-pbt', modelRun({ output: text })] as const]))
      const remote = new SshRemote(fake.service)
      const ref = { alias: 'box', stateDir: STATE_DIR, runId: 'run-pbt' }
      const total = Buffer.from(text, 'utf8').length
      const offsetChoices = [0, 1, Math.max(0, total - 1), total, total + 5, rng.int(0, Math.max(0, total + 2))]
      const offset = offsetChoices[rng.int(0, offsetChoices.length - 1)] as number
      const limit = limits[rng.int(0, limits.length - 1)]

      const before = fake.execCount()
      const merged = await remote.statusAndTail(ref, offset, limit)
      comparisons.push(fake.execCount() - before)
      const separateStatus = await remote.status(ref)
      const separateTail = await remote.tail(ref, offset, limit)

      // Then each merged read takes one exec, matches separate calls exactly, and survives a delimiter-less transport
      expect(merged.status).toStrictEqual(separateStatus)
      expect(merged.page).toStrictEqual(separateTail)
      const strippedFake = createFakeSsh(new Map([['run-pbt', modelRun({ output: text })] as const]), undefined, true)
      const strippedRemote = new SshRemote(strippedFake.service)
      expect(await strippedRemote.statusAndTail(ref, offset, limit)).toEqual({ status: separateStatus, page: separateTail })
    }
    expect(comparisons).toEqual(Array.from({ length: 100 }, () => 1))

    // Given a state directory containing spaces and quotes, command words stay shell-quoted
    const trickyDir = "/srv/a b/it's"
    const combined = buildStatusAndTailCommand({ stateDir: trickyDir, runId: 'run-pbt', offset: 3, limit: 9 })

    // Then the command routes every path and marker through shellQuote
    expect(combined.includes(`TASK_BOARD_SSH_STATE=${shellQuote(trickyDir)}`)).toBe(true)
    expect(combined.split(shellQuote(trickyDir)).length).toBe(3)
  })

  it('operator polling thirty active runs keeps remote reads within the default concurrency of four', async () => {
    // Given thirty active runs whose remote reads block on deferred gates and record peak overlap
    const ids = Array.from({ length: 30 }, (_unused, index) => `c${String(index).padStart(2, '0')}`)
    const clock = { now: BASE_NOW }
    const board = createFakeBoard(ids, clock)
    for (const id of ids) seedIntegration(board, id, runningPayload(id, clock.now, 0))
    const initial = new Map(ids.map(id => [`run-${id}`, modelRun({ output: `data-${id}\n` })] as const))
    let inFlight = 0
    let maxInFlight = 0
    let entered = 0
    const gates: Array<{ promise: Promise<void>; resolve(): void }> = []
    const fake = createFakeSsh(initial, async command => {
      if (!command.startsWith('TASK_BOARD_SSH_STATE=')) return
      inFlight += 1
      entered += 1
      maxInFlight = Math.max(maxInFlight, inFlight)
      const gate = deferred()
      gates.push(gate)
      await gate.promise
      inFlight -= 1
    })
    const harness = createHarness({ board, ssh: fake.service, clock })
    seedRunningJobs(harness.engine, board)
    await (harness.engine as unknown as { remote: SshRemote }).remote.stateDir('box')

    // When one tick starts and the first four reads stay parked on their gates
    const state = { finished: false }
    const tick = harness.poll().then(() => { state.finished = true })
    const yieldTurn = (): Promise<void> => new Promise<void>(resolve => { setImmediate(resolve) })
    for (let turn = 0; turn < 50 && gates.length < 4; turn += 1) await yieldTurn()
    await yieldTurn()

    // Then exactly four remote reads are in flight, no fifth worker overtakes them, and none finishes early
    expect(inFlight).toBe(4)
    expect(maxInFlight).toBe(4)
    expect(state.finished).toBe(false)

    // When all remaining gates are released batch by batch until the tick settles
    for (let round = 0; round < 200 && !state.finished; round += 1) {
      for (const gate of gates.splice(0)) gate.resolve()
      await yieldTurn()
    }
    for (const gate of gates.splice(0)) gate.resolve()
    await tick

    // Then peak overlap never exceeds four, all thirty runs were read once and persisted once
    expect(maxInFlight).toBe(4)
    expect(inFlight).toBe(0)
    expect(entered).toBe(30)
    expect(board.writes).toHaveLength(30)
    for (const id of ids) {
      expect(readHostPayload(board.host.integration.read(id))?.activeRun?.bytes)
        .toBe(new TextEncoder().encode(`data-${id}\n`).length)
    }
    expect(harness.logs).toEqual([])
  })

  it('operator running 80 random arrival orders concurrently matches serial poll outcomes', async () => {
    // Given a fixed PRNG generating 80 worlds with varied output sizes, exit states and shuffled task arrival orders
    const rng = createPrng(0xc0ffee)
    const pieces = ['x', '\n', '\u{4e2d}', '\u{1f600}', '{"type":"text","text":"ok"}']
    const makeOutput = (chars: number): string => {
      let out = ''
      for (let i = 0; i < chars; i += 1) out += pieces[rng.int(0, pieces.length - 1)]
      return out
    }
    for (let trial = 0; trial < 80; trial += 1) {
      const count = rng.int(4, 12)
      const ids = Array.from({ length: count }, (_unused, index) => `task-${String(index)}`)
      const shuffled = [...ids]
      for (let i = shuffled.length - 1; i > 0; i -= 1) {
        const j = rng.int(0, i)
        const tmp = shuffled[i] as string
        shuffled[i] = shuffled[j] as string
        shuffled[j] = tmp
      }
      const clock = { now: BASE_NOW + trial * 10_000 }
      const serialBoard = createFakeBoard(ids, clock)
      const concurrentBoard = createFakeBoard(shuffled, clock)
      const seedRuns = new Map<string, ModelRun>()
      for (const id of ids) {
        const initialBytes = rng.int(0, 3_000)
        seedIntegration(serialBoard, id, runningPayload(id, clock.now, initialBytes))
        seedIntegration(concurrentBoard, id, runningPayload(id, clock.now, initialBytes))
        const exited = rng.bool(0.25)
        seedRuns.set(`run-${id}`, modelRun({ output: makeOutput(rng.int(200, 9_000)), state: exited ? 'exited' : 'running', exitCode: 0 }))
      }
      const serialFake = createFakeSsh(seedRuns)
      const concurrentFake = createFakeSsh(seedRuns, async () => {
        const turns = rng.int(1, 5)
        for (let turn = 0; turn < turns; turn += 1) await new Promise<void>(resolve => { setImmediate(resolve) })
      })
      const serial = createHarness({ board: serialBoard, ssh: serialFake.service, clock, pollConcurrency: 1 })
      const concurrent = createHarness({ board: concurrentBoard, ssh: concurrentFake.service, clock, pollConcurrency: 4 })
      seedRunningJobs(serial.engine, serialBoard)
      seedRunningJobs(concurrent.engine, concurrentBoard)

      // When the serial reference and the four-wide pool each run two ticks
      const sortedIds = [...ids].sort()
      await serial.poll()
      await serial.poll()
      await concurrent.poll()
      await concurrent.poll()

      // Then every card's stored ledger payload and status view equals the serial outcome
      expect(integrationMap(concurrentBoard, sortedIds)).toEqual(integrationMap(serialBoard, sortedIds))
      expect(JSON.stringify(integrationMap(concurrentBoard, sortedIds))).toBe(JSON.stringify(integrationMap(serialBoard, sortedIds)))
      for (const id of ids) expect(concurrent.engine.statusView(id)).toEqual(serial.engine.statusView(id))
    }
  }, 45000)

  it('operator trimming arbitrary ledger payloads matches the reference byte for byte across 400 runs', () => {
    // Given a generator of large histories, multi-byte text, long pending instructions and tight to wide byte budgets
    const codePoints = [0x24, 0x41, 0x7a, 0x20, 0x0a, 0x00a2, 0x0416, 0x4e2d, 0x1f600]
    const textOf = (rng: Prng, maxLen: number): string => {
      let out = ''
      const len = rng.int(0, maxLen)
      for (let i = 0; i < len; i += 1) out += String.fromCodePoint(codePoints[rng.int(0, codePoints.length - 1)] as number)
      return out
    }
    const recordOf = (rng: Prng): SshRunRecord => ({
      runId: 'r' + textOf(rng, 30),
      phase: rng.pick(['queued', 'running', 'succeeded', 'failed', 'cancelled', 'lost'] as const),
      startedAt: rng.int(0, 2_000_000_000),
      ...(rng.bool(0.7) ? { finishedAt: rng.int(0, 2_000_000_000) } : {}),
      ...(rng.bool(0.6) ? { exitCode: rng.int(0, 255) } : {}),
      ...(rng.bool(0.6) ? { sessionId: textOf(rng, 300) } : {}),
      ...(rng.bool(0.8) ? { bytes: rng.int(0, 10_000_000) } : {}),
      ...(rng.bool(0.6) ? { branch: textOf(rng, 350) } : {}),
      ...(rng.bool(0.8) ? { summary: textOf(rng, 2_500) } : {}),
      ...(rng.bool(0.5) ? { error: textOf(rng, 2_000) } : {}),
    })
    const arb = {
      generate(rng: Prng) {
        const payload: SshLedgerPayload = {
          version: 1,
          updatedAt: rng.int(1, 2_000_000_000),
          history: Array.from({ length: rng.int(0, 60) }, () => recordOf(rng)),
        }
        if (rng.bool(0.8)) payload.target = TARGET
        if (rng.bool(0.7)) payload.activeRun = recordOf(rng)
        if (rng.bool(0.7)) payload.pending = { kind: rng.pick(['follow-up', 'rework'] as const), text: textOf(rng, 5_000) || 'p', queuedAt: 123 }
        const maxBytes = rng.pick([rng.int(24, 90), rng.int(91, 300), rng.int(301, 2_000), rng.int(2_001, 70_000)])
        const maxHistory = rng.pick([undefined, 0, 1, 3, 10, 50] as Array<number | undefined>)
        return { payload, options: { maxBytes, ...(maxHistory === undefined ? {} : { maxHistory }) } }
      },
    }

    // When trimSshLedgerPayload runs 400 generated cases
    const report = forAll(arb, ({ payload, options }) => {
      const expected = referenceTrim(payload, options)
      const actual = trimSshLedgerPayload(payload, options)
      // Then deep equality and exact serialized JSON bytes both match the reference
      expect(actual).toStrictEqual(expected)
      expect(JSON.stringify(actual)).toBe(JSON.stringify(expected))
    }, { runs: 400 })

    // Then all 400 properties passed
    expect(report.passed).toBe(400)
  }, 45000)

  it('operator skipping identical payloads still writes whenever any payload member or stored state changes', () => {
    // Given one running task whose initial integration payload is stored on the board
    const clock = { now: BASE_NOW }
    const board = createFakeBoard(['one'], clock)
    const initial = runningPayload('one', clock.now, 12)
    seedIntegration(board, 'one', runningPayload('one', clock.now, 10))
    const fake = createFakeSsh(new Map([['run-one', modelRun({ output: '0123456789' })] as const]))
    const harness = createHarness({ board, ssh: fake.service, clock })
    const writeDirect = (next: HostSshPayload): boolean => (harness.engine as unknown as {
      writePayload(taskId: string, value: HostSshPayload): boolean
    }).writePayload('one', next)

    // When identical bodies are written repeatedly on a moving clock, then byte and error fields change
    const first = writeDirect(initial)
    const writesAfterFirst = board.writes.length
    const jsonAfterFirst = JSON.stringify(board.host.integration.read('one'))
    clock.now += 5_000
    const repeat = writeDirect({ ...initial, updatedAt: clock.now })
    const afterRepeatCount = board.writes.length
    const afterRepeatJson = JSON.stringify(board.host.integration.read('one'))
    const withBytes = writeDirect({ ...initial, activeRun: { ...initial.activeRun as SshRunRecord, bytes: 42, lastActivityAt: clock.now } })
    const afterBytesCount = board.writes.length
    const failedRun: SshRunRecord = { ...initial.activeRun as SshRunRecord, phase: 'failed', error: 'boom', exitCode: 1 }
    const withError = writeDirect({ ...initial, activeRun: failedRun, history: [failedRun] })
    const afterError = JSON.parse(JSON.stringify(board.host.integration.read('one'))) as unknown

    // Then only identical bodies were skipped and every changed field reached the board
    expect(first).toBe(true)
    expect(repeat).toBe(true)
    expect(writesAfterFirst).toBe(1)
    expect(afterRepeatCount).toBe(1)
    expect(afterRepeatJson).toBe(jsonAfterFirst)
    expect(withBytes).toBe(true)
    expect(afterBytesCount).toBe(2)
    expect(withError).toBe(true)
    expect(readHostPayload(afterError)?.activeRun?.error).toBe('boom')
    expect(board.writes).toHaveLength(3)
    expect(harness.logs).toEqual([])
  })
})
