import assert from 'node:assert/strict'
import { performance } from 'node:perf_hooks'
import { SshRunEngine } from '../../packages/dsh-task-board-ssh/src/host/engine.ts'
import { trimSshLedgerPayload, SSH_LEDGER_LIMIT_BYTES } from '../../packages/dsh-task-board-ssh/src/core/ledger.ts'
import { writeHostPayload } from '../../packages/dsh-task-board-ssh/src/host/payload.ts'
import { TASK_BOARD_MESSAGE_MAX_LENGTH } from '../../packages/dsh-task-board-ssh/src/core/contract.ts'

const RTT_MS = 10
const ACTIVE_RUNS = 16
const STATE_DIR = '/home/runner/.dsh/task-board-ssh'
const HOME_EXEC = 'printf %s "$HOME"'
const TAG_LINE = '\n__dsh_tb_ssh_status_tail__\n'
const TARGET = { mode: 'direct', host: 'box', agent: { kind: 'dsh' }, workspace: { kind: 'in-place', path: '/srv/work' } }
const PARSER = /'sh' '[^']+' '(status|tail|stderr)' '([^']+)'(?: '(\d+)')?(?: '(\d+)')?$/

const tStart = performance.now()

const median = values => {
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid]
}
const round2 = value => Number(value.toFixed(2))
const byteLength = text => new TextEncoder().encode(text).length

function legacyBoundText(text, max) {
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

function legacyBoundRun(record) {
  const opt = (text, max) => (text === undefined || text.length === 0 ? undefined : legacyBoundText(text, max))
  const next = { runId: legacyBoundText(record.runId, 128), phase: record.phase, startedAt: record.startedAt }
  const sessionId = opt(record.sessionId, 200)
  const branch = opt(record.branch, 200)
  const summary = opt(record.summary, 512)
  const error = opt(record.error, 512)
  if (record.finishedAt !== undefined) next.finishedAt = record.finishedAt
  if (record.exitCode !== undefined) next.exitCode = record.exitCode
  if (sessionId !== undefined) next.sessionId = sessionId
  if (record.bytes !== undefined) next.bytes = record.bytes
  if (branch !== undefined) next.branch = branch
  if (summary !== undefined) next.summary = summary
  if (error !== undefined) next.error = error
  if (record.followUps !== undefined) next.followUps = record.followUps
  if (record.executionId !== undefined) next.executionId = legacyBoundText(record.executionId, 128)
  if (record.lastActivityAt !== undefined) next.lastActivityAt = record.lastActivityAt
  if (record.errorCode !== undefined) next.errorCode = legacyBoundText(record.errorCode, 64)
  return next
}

function legacyStripRunText(record) {
  const s = { runId: record.runId, phase: record.phase, startedAt: record.startedAt }
  if (record.finishedAt !== undefined) s.finishedAt = record.finishedAt
  if (record.exitCode !== undefined) s.exitCode = record.exitCode
  if (record.sessionId !== undefined) s.sessionId = record.sessionId
  if (record.bytes !== undefined) s.bytes = record.bytes
  if (record.followUps !== undefined) s.followUps = record.followUps
  if (record.executionId !== undefined) s.executionId = record.executionId
  if (record.lastActivityAt !== undefined) s.lastActivityAt = record.lastActivityAt
  return s
}

function legacyTrim(payload, options = {}) {
  const maxBytes = options.maxBytes ?? SSH_LEDGER_LIMIT_BYTES
  const maxHistory = Math.max(0, options.maxHistory ?? 50)
  const initialHistory = payload.history.map(legacyBoundRun)
  const capped = initialHistory.length > maxHistory ? initialHistory.slice(initialHistory.length - maxHistory) : initialHistory
  const initActive = payload.activeRun === undefined ? undefined : legacyBoundRun(payload.activeRun)
  const initTarget = payload.target
  let history = [...capped]
  let activeRun = initActive
  let target = initTarget
  let pending = payload.pending === undefined ? undefined : {
    kind: payload.pending.kind,
    text: legacyBoundText(payload.pending.text, TASK_BOARD_MESSAGE_MAX_LENGTH),
    queuedAt: payload.pending.queuedAt,
    ...(payload.pending.resumeSessionId === undefined ? {} : { resumeSessionId: legacyBoundText(payload.pending.resumeSessionId, 200) }),
  }
  const jsonBytes = value => new TextEncoder().encode(JSON.stringify(value)).length
  const build = () => {
    const next = { version: 1, updatedAt: payload.updatedAt, history }
    if (target !== undefined) next.target = target
    if (activeRun !== undefined) next.activeRun = activeRun
    if (pending !== undefined) next.pending = pending
    return next
  }
  const shrink = budget => {
    let candidate = build()
    while (jsonBytes(candidate) >= budget) {
      if (history.length > 0) { history = history.slice(1); candidate = build(); continue }
      if (activeRun !== undefined && (activeRun.branch !== undefined || activeRun.summary !== undefined || activeRun.error !== undefined)) {
        activeRun = legacyStripRunText(activeRun); candidate = build(); continue
      }
      if (activeRun !== undefined) { activeRun = undefined; candidate = build(); continue }
      if (target !== undefined) { target = undefined; candidate = build(); continue }
      break
    }
    return candidate
  }
  const candidate = shrink(maxBytes)
  if (jsonBytes(candidate) < maxBytes || pending === undefined) return candidate
  pending = undefined
  history = [...capped]
  activeRun = initActive
  target = initTarget
  return shrink(maxBytes)
}

function statusLine(run) {
  return `state=running pid=4242 bytes=${String(byteLength(run.output))}\n`
}

function createRttSsh(initialRuns) {
  const runs = new Map([...initialRuns].map(([k, v]) => [k, { ...v }]))
  let execs = 0
  const runSegment = segment => {
    const m = PARSER.exec(segment)
    if (m === null) return ''
    const run = runs.get(m[2])
    if (m[1] === 'status') return statusLine(run)
    const offset = Number(m[3] ?? '0')
    const limit = m[4] === undefined ? undefined : Number(m[4])
    const buf = Buffer.from(run.output, 'utf8')
    return buf.subarray(offset, limit === undefined ? undefined : offset + limit).toString('utf8')
  }
  const ok = stdout => ({ success: true, exitCode: 0, timedOut: false, stdout, stderr: '', durationMs: RTT_MS })
  const service = {
    apiVersion: 1,
    hosts: { list: () => [], find: () => undefined },
    async exec(_alias, command) {
      execs += 1
      await new Promise(resolve => { setTimeout(resolve, RTT_MS) })
      if (command === HOME_EXEC) return ok('/home/runner')
      let out = ''
      for (const part of command.split('; ')) out += part.startsWith('printf ') ? TAG_LINE : runSegment(part)
      return ok(out)
    },
    upload: async () => ({ bytes: 1, files: 1 }),
    download: async () => ({ bytes: 1 }),
  }
  return { service, runs, execs: () => execs, resetExecs: () => { execs = 0 } }
}
const BASE_NOW = 1_700_000_000_000
const activeIds = Array.from({ length: ACTIVE_RUNS }, (_u, i) => `task-${String(i).padStart(2, '0')}`)

async function createWorld({ runs, splitFallback = false, pollConcurrency }) {
  const clock = { now: BASE_NOW }
  const ssh = createRttSsh(runs)
  const taskMap = new Map()
  for (const id of activeIds) {
    const payload = {
      updatedAt: clock.now, target: TARGET, history: [],
      activeRun: { runId: `run-${id}`, phase: 'running', startedAt: clock.now - 60_000, bytes: 0 },
    }
    taskMap.set(id, {
      id, title: id, description: '', prompt: 'work', status: 'running',
      createdAt: clock.now, updatedAt: clock.now, executions: [],
      integrations: { ssh: writeHostPayload(payload, clock.now) },
    })
  }
  const fillerHistory = Array.from({ length: 14 }, (_u, i) => ({
    runId: `hist-${i}`, phase: 'succeeded', startedAt: i, finishedAt: i + 1, summary: 'h'.repeat(360),
  }))
  const fillerTasks = []
  for (let i = 0; i < 300; i += 1) {
    if (i >= 10 && Buffer.byteLength(JSON.stringify([...taskMap.values(), ...fillerTasks])) >= 495_000) break
    fillerTasks.push({
      id: `filler-${i}`, status: 'done',
      integrations: { ssh: writeHostPayload({ updatedAt: 1, history: fillerHistory }, 1) },
    })
  }
  const allTasks = () => [...taskMap.values(), ...fillerTasks]
  const document = { schemaVersion: 7, revision: 1, tasks: allTasks(), scheduler: { rules: [] } }
  const ledgerBytes = Buffer.byteLength(JSON.stringify(document))
  let writes = 0
  const integration = {
    read: taskId => taskMap.get(taskId)?.integrations?.ssh,
    write: (taskId, payload) => {
      writes += 1
      if (byteLength(JSON.stringify(payload)) >= 65_536) throw new Error('payload over 64 KiB ceiling')
      const task = taskMap.get(taskId)
      const merged = { ...task.integrations.ssh }
      for (const [key, value] of Object.entries(payload)) {
        if (value === undefined) delete merged[key]
        else merged[key] = value
      }
      taskMap.set(taskId, { ...task, updatedAt: clock.now, integrations: { ssh: merged } })
      document.revision += 1
      document.tasks = allTasks()
      if (JSON.stringify(document).length === 0) throw new Error('empty ledger')
    },
  }
  const host = {
    tasks: {
      list: () => [...taskMap.values()],
      get: id => taskMap.get(id),
      create: () => { throw new Error('unexpected create') },
      patchContent: () => {},
      setStatus: () => {},
      linked: () => activeIds.map(id => ({ task: taskMap.get(id), payload: integration.read(id) })),
    },
    integration,
    events: { onStatusChanged: () => () => {}, onExecutionSettled: () => () => {}, onTaskDeleted: () => () => {} },
    publish: () => {},
    registerTool: () => () => {},
  }
  const engine = new SshRunEngine({
    host, ssh: ssh.service,
    timers: { timeout: () => () => {}, interval: () => () => {} },
    settings: () => ({ enabled: true, defaultHost: 'box', defaultAgent: 'dsh', defaultMode: 'direct', perHostCap: 64, agentCommands: {} }),
    now: () => clock.now,
    log: (msg, detail) => { throw new Error('engine log: ' + msg + ' ' + String(detail)) },
    ...(pollConcurrency === undefined ? {} : { pollConcurrency }),
  })
  const realRemote = engine.remote
  for (const id of activeIds) {
    const run = integration.read(id).activeRun
    engine.jobs.set(id, { taskId: id, runId: run.runId, alias: 'box', target: TARGET, workspaceRunId: run.runId, abort: new AbortController(), failures: 0, degraded: false, starting: false })
    engine.logs.adopt(id, run.runId, run.bytes ?? 0)
  }
  await realRemote.stateDir('box')
  ssh.resetExecs()
  if (splitFallback) {
    engine.remote = {
      stateDir: a => realRemote.stateDir(a),
      status: r => realRemote.status(r),
      tail: (r, o, l) => realRemote.tail(r, o, l),
      forget: a => realRemote.forget(a),
    }
  }
  return { engine, clock, ssh, ledgerBytes, realRemote, integration, writesCount: () => writes, poll: () => engine.poll() }
}

/** Pre-change reference baseline: serial status + tail per run plus an unconditional full-ledger commit. */
async function legacySerialTick(world) {
  const { integration, realRemote, clock } = world
  for (const id of activeIds) {
    const payload = integration.read(id)
    const run = payload.activeRun
    const ref = { alias: 'box', stateDir: STATE_DIR, runId: run.runId }
    const status = await realRemote.status(ref)
    if (status.state !== 'running') continue
    const bytes = status.bytes ?? run.bytes ?? 0
    const cursor = world.engine.logs.cursor(id, run.runId) ?? run.bytes ?? 0
    const page = await realRemote.tail(ref, cursor, 8 * 1024)
    if (bytes > cursor && page.text !== '') world.engine.logs.push(id, run.runId, cursor, page.text, bytes)
    const lastActivityAt = bytes !== run.bytes ? clock.now : run.lastActivityAt
    integration.write(id, writeHostPayload({ ...payload, activeRun: { ...run, bytes, ...(lastActivityAt === undefined ? {} : { lastActivityAt }) } }, clock.now))
  }
}
function snapshotBodies(world) {
  const out = {}
  for (const id of activeIds) {
    const { updatedAt: _u, ...body } = world.integration.read(id)
    out[id] = body
  }
  return JSON.stringify(out)
}

function snapshotFull(world) {
  const out = {}
  for (const id of activeIds) out[id] = world.integration.read(id)
  return JSON.stringify(out)
}

async function runScenario(mode) {
  const seed = new Map(activeIds.map(id => [`run-${id}`, { output: `initial-${id}\n` }]))
  const wLegacy = await createWorld({ runs: seed })
  const wSerial = await createWorld({ runs: seed, splitFallback: true, pollConcurrency: 1 })
  const wNew = await createWorld({ runs: seed })
  const worlds = [wLegacy, wSerial, wNew]
  const rounds = mode === 'cold' ? 4 : 5
  const rows = []
  for (let r = 0; r < rounds; r += 1) {
    for (const w of worlds) {
      if (mode === 'cold') {
        for (const id of activeIds) w.ssh.runs.get(`run-${id}`).output += `round-${r}-${id}-` + 'a'.repeat(1024) + '\n'
      }
      w.clock.now += 1_000
    }
    const sample = async (fn, w) => {
      const e0 = w.ssh.execs()
      const wr0 = w.writesCount()
      const t0 = performance.now()
      await fn()
      const ms = performance.now() - t0
      return { ms, exec: w.ssh.execs() - e0, write: w.writesCount() - wr0 }
    }
    const legacy = await sample(() => legacySerialTick(wLegacy), wLegacy)
    const serial = await sample(() => wSerial.poll(), wSerial)
    const merged = await sample(() => wNew.poll(), wNew)
    if (mode === 'cold') assert.strictEqual(snapshotFull(wNew), snapshotFull(wLegacy))
    assert.strictEqual(snapshotBodies(wSerial), snapshotBodies(wLegacy))
    assert.strictEqual(snapshotBodies(wNew), snapshotBodies(wLegacy))
    if (r > 0) rows.push({ legacy, serial, merged })
  }
  for (const w of worlds) w.engine.stop()
  const summarize = () => {
    const before = median(rows.map(row => row.legacy.ms))
    const after = median(rows.map(row => row.merged.ms))
    const serialMs = median(rows.map(row => row.serial.ms))
    return {
      legacyBaseline: { medianMs: round2(before), execs: rows[0].legacy.exec, writes: rows[0].legacy.write },
      realEngineSplitSerial: { medianMs: round2(serialMs), execs: rows[0].serial.exec, writes: rows[0].serial.write },
      newMergedPool4: { medianMs: round2(after), execs: rows[0].merged.exec, writes: rows[0].merged.write },
      speedupVsLegacy: Number((before / after).toFixed(2)),
      speedupVsRealSerialSplit: Number((serialMs / after).toFixed(2)),
    }
  }
  return { ledgerBytes: wNew.ledgerBytes, ...summarize() }
}
function trimBenchmark() {
  const mkRun = (i, ch) => ({
    runId: `run-history-${String(i).padStart(4, '0')}`, phase: 'failed', startedAt: i * 1_000, finishedAt: i * 1_000 + 500,
    exitCode: 1, sessionId: `sess-${'s'.repeat(180)}`, bytes: 123_456,
    branch: `dsh-task/${'b'.repeat(180)}`, summary: ch.repeat(1_800), error: `e${i}-` + ch.repeat(1_600), errorCode: 'agent-exit',
  })
  const heavy = {
    version: 1, updatedAt: BASE_NOW, target: TARGET, activeRun: mkRun(99, 'A'),
    history: Array.from({ length: 50 }, (_u, i) => mkRun(i, 's')),
    pending: { kind: 'follow-up', text: 'p'.repeat(3_000), queuedAt: BASE_NOW },
  }
  assert.deepStrictEqual(trimSshLedgerPayload(heavy, { maxBytes: 20_000 }), legacyTrim(heavy, { maxBytes: 20_000 }))
  const maxBytes = 20_000
  for (let i = 0; i < 10; i += 1) {
    legacyTrim(heavy, { maxBytes })
    trimSshLedgerPayload(heavy, { maxBytes })
  }
  const b = []
  const a = []
  for (let r = 0; r < 40; r += 1) {
    const t0 = performance.now()
    legacyTrim(heavy, { maxBytes })
    b.push(performance.now() - t0)
    const t1 = performance.now()
    trimSshLedgerPayload(heavy, { maxBytes })
    a.push(performance.now() - t1)
  }
  const ref = legacyTrim(heavy, { maxBytes })
  const cur = trimSshLedgerPayload(heavy, { maxBytes })
  assert.deepStrictEqual(cur, ref)
  assert.strictEqual(JSON.stringify(cur), JSON.stringify(ref))
  return {
    maxBytes,
    medianBeforeMs: Number(median(b).toFixed(4)),
    medianAfterMs: Number(median(a).toFixed(4)),
    speedup: Number((median(b) / median(a)).toFixed(2)),
  }
}

const cold = await runScenario('cold')
const steady = await runScenario('steady')
const trim = trimBenchmark()
const totalScriptMs = round2(performance.now() - tStart)
const summary = {
  rttMs: RTT_MS, activeRuns: ACTIVE_RUNS, pollConcurrency: 4, ledgerBytes: cold.ledgerBytes,
  coldChangingTick: cold, steadyTick: steady, trimSshLedgerPayload: trim, totalScriptMs,
  equivalence: 'verified (byte-equal JSON.stringify + deepStrictEqual, outside timing)',
  metricNote: 'execs/writes are per-tick counts; ms are medians of 3 cold / 4 steady measured rounds after 1 warmup. In-memory ~500KB ledger serializes whole document per integration.write (no disk fsync). legacyBaseline is the labeled pre-change serial status+tail + write-every-tick reference; realEngineSplitSerial runs real SshRunEngine with pollConcurrency:1 and status/tail fallback.',
}
console.log('Task-board SSH poll tick benchmark (16 active runs, 10ms simulated exec RTT, ~500KB in-memory ledger)')
for (const [name, s] of [['cold changing tick', cold], ['steady tick', steady]]) {
  console.log(`\n${name} (ledger ${s.ledgerBytes} bytes):`)
  for (const key of ['legacyBaseline', 'realEngineSplitSerial', 'newMergedPool4']) {
    const row = s[key]
    console.log(`  ${key.padEnd(24)} ${row.medianMs.toFixed(2)} ms, exec ${row.execs}, write ${row.writes}`)
  }
  console.log(`  speedup vs legacyBaseline: ${s.speedupVsLegacy}x | vs realEngineSplitSerial: ${s.speedupVsRealSerialSplit}x`)
}
console.log(`\ntrimSshLedgerPayload (maxBytes=${trim.maxBytes}): before ${trim.medianBeforeMs} ms, after ${trim.medianAfterMs} ms, speedup ${trim.speedup}x`)
console.log('total script time: ' + totalScriptMs + ' ms')
console.log('JSON: ' + JSON.stringify(summary))
