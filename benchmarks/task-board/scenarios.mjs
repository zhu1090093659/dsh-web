// Benchmark scenarios for the task-board related plugins:
// dsh-task-board, dsh-task-board-ssh, dsh-task-board-github, dsh-task-board-team, dsh-task-board-remote.
// Fixtures are synthetic and deterministic: no network, no real workspace, no secrets.

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { HostTaskLedger } from '../../packages/dsh-task-board/src/host-ledger.ts'
import { parseLedgerRows } from '../../packages/dsh-task-board/src/core/store.ts'
import { projectSnapshotForWire } from '../../packages/dsh-task-board/src/core/wire-projection.ts'
import { nextRunAtMs } from '../../packages/dsh-task-board/src/core/schedule.ts'
import { groupByRecency } from '../../packages/dsh-task-board/src/client/board/card-view.ts'
import { groupTasksBySource } from '../../packages/dsh-task-board/src/client/board/source-group.ts'
import { TaskBoardHostService } from '../../packages/dsh-task-board/src/host-service.ts'
import { PowerInhibitor } from '../../packages/dsh-task-board/src/power-inhibitor.ts'
import { fixtureWorkspaces } from '../../packages/dsh-task-board/tests/workspace-fixture.ts'
import { reconcileIssueWithTask, materializeTaskFromIssue } from '../../packages/dsh-task-board-github/src/core/projection.ts'
import { resolveRepoConfig } from '../../packages/dsh-task-board-github/src/core/types.ts'
import { GitHubApiClient } from '../../packages/dsh-task-board-github/src/host/client.ts'
import { GitHubSyncService } from '../../packages/dsh-task-board-github/src/host/service.ts'
import { FakeBoard } from '../../packages/dsh-task-board-github/tests/support/fake-board.ts'
import { FakeGitHubBackend, issueFixture } from '../../packages/dsh-task-board-github/tests/support/fake-github.ts'
import { createTeamExtension } from '../../packages/dsh-task-board-team/src/host/extension.ts'
import { HubClient } from '../../packages/dsh-task-board-team/src/host/hub-client.ts'
import { FakeHub } from '../../packages/dsh-task-board-team/tests/support/fake-hub.ts'
import { processTimers } from '../../packages/dsh-task-board-team/src/core/timers.ts'
import { createBoardMethods } from '../../packages/dsh-task-board-remote/src/core/methods.ts'
import { METHOD_BOARD_SNAPSHOT } from '../../packages/dsh-task-board-remote/src/protocol.ts'
import { admitRuns } from '../../packages/dsh-task-board-ssh/src/host/queue.ts'

export const NOW = 1_800_000_000_000

const tmpRoots = []
function tempDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tmpRoots.push(dir)
  return dir
}

export function cleanupBenchFixtures() {
  for (const dir of tmpRoots.splice(0)) rmSync(dir, { recursive: true, force: true })
}

function makeExecution(taskIndex, runIndex) {
  const start = NOW - (40 - runIndex) * 100_000 + taskIndex * 13
  return {
    id: 'exec-' + taskIndex + '-' + runIndex,
    sessionId: 'session-' + taskIndex + '-' + runIndex,
    startedAt: start,
    endedAt: start + 4_000 + (runIndex % 7) * 100,
    result: runIndex % 11 === 0 ? 'failed' : 'succeeded',
    error: undefined,
    summary: { text: 'finished run ' + runIndex + ' for task ' + taskIndex, tokens: 120 + runIndex },
  }
}

function makeTask(i, { executions = 0, payloadBytes = 0 } = {}) {
  const task = {
    id: 'task-' + i,
    title: 'Task ' + i,
    description: 'Synthetic task ' + i,
    prompt: 'Implement synthetic task ' + i,
    status: ['backlog', 'todo', 'done'][i % 3],
    createdAt: NOW - 10_000_000 + i,
    updatedAt: NOW - 1_000_000 + i,
    executions: Array.from({ length: executions }, (_, k) => makeExecution(i, k)),
  }
  if (payloadBytes > 0) {
    task.integrations = {
      github: {
        provider: 'github',
        owner: 'deepseek-ai',
        repository: 'dsh',
        issueNumber: i + 1,
        issueUrl: 'https://github.com/deepseek-ai/dsh/issues/' + (i + 1),
        remoteLabels: ['dsh', 'bug'],
        remoteBody: 'body-'.repeat(Math.ceil(payloadBytes / 5)),
        nested: { token: 'secret-token', apiKey: 'secret-key', data: 'x'.repeat(payloadBytes) },
      },
    }
  }
  return task
}

function seedLedger(tasks) {
  const dir = tempDir('dsh-tb-bench-')
  writeFileSync(join(dir, 'ledger-v2.json'), JSON.stringify({
    schemaVersion: 7,
    revision: 1,
    tasks,
    scheduler: { timeZone: 'UTC', ledgerId: 'bench-ledger' },
    recentRequests: [],
  }))
  return dir
}

function scriptedGateway() {
  const sessions = []
  let created = 0
  async function invoke(request) {
    const body = (request.args.request ?? {})
    if (request.namespace === 'agentPresets' && request.method === 'list') return { presets: [{ id: 'liangshen' }, { id: 'review' }] }
    if (request.namespace === 'models' && request.method === 'catalog') return {}
    if (request.namespace !== 'session') throw new Error('unexpected namespace: ' + request.namespace)
    if (request.method === 'list') return { items: sessions.map(sessionId => ({ sessionId, running: false })) }
    if (request.method === 'create') { created += 1; const sessionId = 'session-' + created; sessions.push(sessionId); return { sessionId } }
    if (request.method === 'rename') return { title: 'x', seq: 1 }
    if (request.method === 'selectModel') return {}
    if (request.method === 'projections') return { values: {} }
    if (request.method === 'prompt') return { accepted: true }
    throw new Error('unexpected gateway call: ' + request.method)
  }
  return { invoke }
}

const ledgerWithExecutions = Array.from({ length: 1000 }, (_, i) => makeTask(i, { executions: 20 }))
const ledgerDir = seedLedger(ledgerWithExecutions)
let sharedLedger
let applySeq = 0

function faceOfGithubBoard(board) {
  let face
  const stub = { id: 'github', apiVersion: 1, start: host => { face = host } }
  board.admit(stub)
  if (face === undefined) throw new Error('the fake board did not start the provider')
  return face
}

const githubRepo = resolveRepoConfig({ owner: 'deepseek-ai', repository: 'dsh', inclusionLabel: 'dsh' })
const githubIssue = {
  number: 10,
  node_id: 'node-10',
  title: 'Issue 10',
  body: 'Synthetic issue body. '.repeat(100),
  state: 'open',
  html_url: 'https://github.com/deepseek-ai/dsh/issues/10',
  labels: ['dsh', 'bug'],
  assignees: [],
  updated_at: '2026-09-02T10:00:00Z',
}
const githubExisting = materializeTaskFromIssue(githubIssue, 'task-10', NOW - 600_000, githubRepo)

const remoteTasks = Array.from({ length: 1000 }, (_, i) => ({
  id: 'task-' + i,
  title: 'Task ' + i,
  description: 'description '.repeat(200),
  prompt: 'prompt',
  status: 'todo',
  createdAt: NOW,
  updatedAt: NOW,
  executions: [],
}))
const remoteSnapshot = { schemaVersion: 7, revision: 1, tasks: remoteTasks, scheduler: { timeZone: 'UTC', ledgerId: 'bench-ledger' } }
const remoteMethods = createBoardMethods({
  board: () => ({
    snapshot: () => remoteSnapshot,
    apply: () => remoteSnapshot,
    subscribe: () => () => {},
    modelCatalogOptions: async () => ({ catalog: { groups: [] } }),
  }),
})
const remoteCall = { connectionId: 'bench-connection' }

const queueEntries = Array.from({ length: 1000 }, (_, i) => ({
  taskId: 'task-' + i,
  runId: 'run-' + String((i * 7919) % 1000),
  startedAt: NOW - i * 1000,
}))

const recencyItems = Array.from({ length: 20_000 }, (_, i) => ({
  id: 'card-' + i,
  at: NOW - (i % 60) * 86_400_000 - (i % 24) * 3_600_000,
}))

const sourceTasks = Array.from({ length: 5000 }, (_, i) => ({
  id: 'task-' + i,
  title: 'Task ' + i,
  description: 'body',
  prompt: 'p',
  status: ['backlog', 'todo', 'done'][i % 3],
  createdAt: NOW - i * 1000,
  updatedAt: NOW - i * 1000,
  executions: [],
  integrations: i % 2 === 0
    ? { github: { owner: 'deepseek-ai', repository: 'dsh', issueNumber: i + 1 } }
    : { 'task-board-team': { issueId: 'issue_' + i, hubStatus: 'running' } },
}))
const sourceSelectors = [
  task => task.integrations?.github === undefined
    ? undefined
    : { id: 'github:deepseek-ai/dsh', label: 'GitHub · deepseek-ai/dsh' },
  task => task.integrations?.['task-board-team'] === undefined
    ? undefined
    : { id: 'team:team_1', label: 'Team · Core' },
]

const payloadSnapshot = {
  schemaVersion: 7,
  revision: 1,
  tasks: Array.from({ length: 1000 }, (_, i) => makeTask(i, { payloadBytes: 4000 })),
  scheduler: { timeZone: 'UTC', ledgerId: 'bench-ledger' },
}

export const scenarios = [
  {
    id: 'store.parseRows.1000x20',
    description: 'parseLedgerRows normalizes 1,000 tasks x 20 executions',
    units: 1000,
    run: () => { parseLedgerRows(ledgerWithExecutions); return 1000 },
  },
  {
    id: 'ledger.load.1000x20',
    description: 'HostTaskLedger constructor loads and normalizes 1,000 tasks x 20 executions',
    units: 1000,
    run: () => { const ledger = new HostTaskLedger(ledgerDir, () => NOW); ledger.dispose(); return 1000 },
  },
  {
    id: 'ledger.apply.update.1000',
    description: 'HostTaskLedger.applyRequest update commits a 1,000-task ledger atomically',
    units: 1,
    setup: () => { sharedLedger = new HostTaskLedger(ledgerDir, () => NOW) },
    run: () => {
      applySeq += 1
      sharedLedger.applyRequest('bench-' + applySeq, { kind: 'update', taskId: 'task-1', patch: { title: 'bench ' + applySeq } }, 'bench')
      return 1
    },
    teardown: () => { sharedLedger?.dispose(); sharedLedger = undefined },
  },
  {
    id: 'ledger.runtimeView.1000x20',
    description: 'HostTaskLedger.runtimeView scans 1,000 tasks x 20 executions (100 calls per run)',
    units: 100,
    setup: () => { sharedLedger = new HostTaskLedger(ledgerDir, () => NOW) },
    run: () => { for (let i = 0; i < 100; i += 1) sharedLedger.runtimeView(); return 100 },
    teardown: () => { sharedLedger?.dispose(); sharedLedger = undefined },
  },
  {
    id: 'wire.projection.1000',
    description: 'projectSnapshotForWire strips credentials from 1,000 task integration payloads',
    units: 1000,
    run: () => { projectSnapshotForWire(payloadSnapshot); return 1000 },
  },
  {
    id: 'schedule.nextRun.200',
    description: 'nextRunAtMs evaluates 200 cron rules in UTC',
    units: 200,
    run: () => {
      for (let i = 0; i < 200; i += 1) nextRunAtMs('*/5 * * * *', NOW + i * 1000, 'UTC')
      return 200
    },
  },
  {
    id: 'client.recency.20k',
    description: 'groupByRecency sorts and buckets 20,000 cards in Asia/Shanghai',
    units: 20_000,
    run: () => { groupByRecency(recencyItems, item => item.at, NOW, 'Asia/Shanghai'); return 20_000 },
  },
  {
    id: 'client.source-group.5k',
    description: 'groupTasksBySource buckets 5,000 provider-linked tasks',
    units: 5000,
    run: () => { groupTasksBySource(sourceTasks, sourceSelectors); return 5000 },
  },
  {
    id: 'github.materialize.1000',
    description: 'materializeTaskFromIssue projects 1,000 issues with a ~2 KB body',
    units: 1000,
    run: () => { for (let i = 0; i < 1000; i += 1) materializeTaskFromIssue(githubIssue, 'task-' + i, NOW, githubRepo); return 1000 },
  },
  {
    id: 'github.reconcile.1000',
    description: 'reconcileIssueWithTask reconciles 1,000 unchanged issues with a ~2 KB body',
    units: 1000,
    run: () => { for (let i = 0; i < 1000; i += 1) reconcileIssueWithTask(githubExisting, githubIssue, NOW, githubRepo); return 1000 },
  },
  {
    id: 'github.sync.300.unchanged',
    description: 'GitHubSyncService.syncRepository passes 300 unchanged 2 KB issues',
    units: 300,
    iterations: 5,
    setup: async () => {
      const board = new FakeBoard()
      const backend = new FakeGitHubBackend()
      backend.issues = Array.from({ length: 300 }, (_, i) => issueFixture(10 + i, ['dsh', 'bug'], 'Synthetic issue body. '.repeat(100)))
      const service = new GitHubSyncService({
        host: faceOfGithubBoard(board),
        client: new GitHubApiClient({ token: 'bench-token', fetch: backend.fetch }),
        repositories: [{ owner: 'deepseek-ai', repository: 'dsh', inclusionLabel: 'dsh' }],
        now: () => NOW,
      })
      await service.syncRepository('deepseek-ai', 'dsh')
      githubSyncHarness = { board, service }
    },
    run: async () => { await githubSyncHarness.service.syncRepository('deepseek-ai', 'dsh'); return 300 },
    teardown: () => { githubSyncHarness = undefined },
  },
  {
    id: 'github.sync.300.changed',
    description: 'GitHubSyncService.syncRepository updates 300 issues whose updated_at moved',
    units: 300,
    iterations: 3,
    setup: async () => {
      const board = new FakeBoard()
      const backend = new FakeGitHubBackend()
      backend.issues = Array.from({ length: 300 }, (_, i) => issueFixture(10 + i, ['dsh', 'bug'], 'Synthetic issue body. '.repeat(100)))
      const service = new GitHubSyncService({
        host: faceOfGithubBoard(board),
        client: new GitHubApiClient({ token: 'bench-token', fetch: backend.fetch }),
        repositories: [{ owner: 'deepseek-ai', repository: 'dsh', inclusionLabel: 'dsh' }],
        now: () => NOW,
      })
      await service.syncRepository('deepseek-ai', 'dsh')
      githubSyncHarness = { board, backend, service }
    },
    run: async () => {
      githubChangedTick += 1
      for (const issue of githubSyncHarness.backend.issues) issue.updated_at = new Date(NOW + githubChangedTick * 60_000).toISOString()
      for (const issue of githubSyncHarness.backend.issues) issue.title = issue.title
      await githubSyncHarness.service.syncRepository('deepseek-ai', 'dsh')
      return 300
    },
    teardown: () => { githubSyncHarness = undefined },
  },
  {
    id: 'team.sweep.claim-race.1000',
    description: 'TeamSyncService.sweep lists 1,000 claimable issues over 1,000 linked cards, every claim losing a race',
    units: 1000,
    iterations: 5,
    setup: async () => {
      teamHarness = await makeTeamHarness(1000)
    },
    run: async () => { await teamHarness.service.sweep(); return 1000 },
    teardown: () => { releaseTeamHarness(teamHarness); teamHarness = undefined },
  },
  {
    id: 'remote.snapshot.1000',
    description: 'createBoardMethods board.snapshot serializes a full 1,000-task board for a legacy bridge',
    units: 1,
    run: () => { remoteMethods[METHOD_BOARD_SNAPSHOT]({}, remoteCall); return 1 },
  },
  {
    id: 'ssh.queue.admit.1000',
    description: 'admitRuns orders and slices 1,000 queued SSH runs (100 calls per run)',
    units: 100,
    run: () => { for (let i = 0; i < 100; i += 1) admitRuns(queueEntries, 2, 8); return 100 },
  },
]

let githubSyncHarness
let githubChangedTick = 0
let teamHarness

async function makeTeamHarness(n) {
  const hub = new FakeHub()
  const gateway = scriptedGateway()
  const tasks = Array.from({ length: n }, (_, i) => ({
    id: 'task-' + (i + 1),
    title: 'Mirror issue ' + (i + 1),
    description: 'body',
    prompt: 'prompt',
    status: 'todo',
    createdAt: NOW - 100_000 + i,
    updatedAt: NOW - 50_000 + i,
    executions: [],
    integrations: {
      'task-board-team': {
        issueId: 'issue_' + (i + 1),
        issueNumber: i + 1,
        attemptId: 'attempt_' + (i + 1),
        leaseToken: 'lease_' + (i + 1),
        hubStatus: 'running',
      },
    },
  }))
  const dir = seedLedger(tasks)
  const ledger = new HostTaskLedger(dir, () => NOW)
  const board = new TaskBoardHostService(gateway, {
    ledger,
    power: new PowerInhibitor({ platform: 'linux' }),
    now: () => NOW,
    workspaceRegistry: fixtureWorkspaces(['workspace-fixture']),
  })
  const agents = [{ memberId: 'mem_builder', teamId: 'team_1', teamName: 'Core', name: 'builder', preset: 'liangshen', workspaceId: 'workspace-fixture' }]
  const hubFetch = hub.fetch
  const fetchWrapped = async (url, init) => {
    if (String(url).endsWith('/claim')) {
      return { ok: false, status: 409, text: async () => JSON.stringify({ error: { code: 'LEASE_HELD_BY_OTHER', message: 'held', details: {} } }) }
    }
    return hubFetch(url, init)
  }
  const hubClient = new HubClient({
    hubUrl: () => 'https://hub.example.com',
    teamId: () => 'team_1',
    token: async () => 'th_host_token',
    fetch: fetchWrapped,
  })
  const settings = { enabled: true, hostname: 'bench-host', bindings: [] }
  let service
  const extension = createTeamExtension({
    hub: hubClient,
    settings: () => settings,
    resolveAgents: async () => ({ agents, problems: [] }),
    connect: hub.connect,
    timers: processTimers,
    now: () => NOW,
    uuid: (() => { let counter = 0; return () => 'local-' + (++counter) })(),
    onService: live => { service = live },
    log: () => {},
  })
  const release = board.registerExtension(extension)
  for (let i = 1; i <= n; i += 1) {
    hub.addIssue({ id: 'issue_' + i, issueNumber: i, title: 'Issue ' + i, description: 'desc ' + i, assigneeAgentId: 'agent_1' })
  }
  return { hub, board, ledger, service, dir, release }
}

function releaseTeamHarness(harness) {
  if (harness === undefined) return
  try { harness.release() } catch { /* best-effort teardown */ }
  try { harness.board.dispose() } catch { /* best-effort teardown */ }
  rmSync(harness.dir, { recursive: true, force: true })
}
