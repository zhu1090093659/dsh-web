// Deterministic synthetic fixtures only: no network, credentials, real CLI process or DSH_HOME access.

import { createHash } from 'node:crypto'

import { NdjsonLineReader } from '../../packages/dsh-agents/src/host/harness-driver.ts'
import { teamAgentsContextText } from '../../packages/dsh-agents/src/host/squad.ts'
import { parseCodexProfileToml } from '../../packages/dsh-agents/src/host/codex-profile.ts'
import { HarnessSessionManager } from '../../packages/dsh-agents/src/host/harness-session.ts'

const cleanups = []

export function cleanupBenchFixtures() {
  for (const cleanup of cleanups.splice(0)) cleanup()
}

function sha256(value) {
  return createHash('sha256').update(value).digest('hex')
}

function checksumLines(lines) {
  return sha256(lines.join('\n'))
}

function readLines(payload, chunkSize) {
  const lines = []
  const reader = new NdjsonLineReader(line => { lines.push(line) }, bytes => { throw new Error('unexpected oversize line: ' + bytes) })
  for (let offset = 0; offset < payload.length; offset += chunkSize) reader.push(payload.subarray(offset, Math.min(payload.length, offset + chunkSize)))
  reader.flush()
  return lines
}

function withNewline(bytes) {
  return Buffer.concat([bytes, Buffer.from('\n')])
}

const largeLine = Buffer.alloc(3 * 1024 * 1024, 'x')
const utf8Unit = Buffer.from('中\u{10000}')
const utf8Line = Buffer.alloc(utf8Unit.length * 131072)
for (let offset = 0; offset < utf8Line.length; offset += utf8Unit.length) utf8Unit.copy(utf8Line, offset)
const smallLinesPayload = Buffer.from(Array.from({ length: 20_000 }, (_, i) => JSON.stringify({ i, text: 'message-' + i })).join('\n') + '\n')

function readerScenario(id, description, payload, chunkSize, expectedLines, iterations = 11) {
  return {
    id,
    description,
    units: 1,
    iterations,
    run: () => readLines(payload, chunkSize),
    verify: lines => {
      if (lines.length !== expectedLines) throw new Error(id + ' line count changed: ' + lines.length)
      if (expectedLines === 1 && !Buffer.from(lines[0], 'utf8').equals(payload.subarray(0, payload.length - 1))) throw new Error(id + ' decoded bytes changed')
    },
    checksum: checksumLines,
  }
}

function makeTeams(teamCount, membersPerTeam) {
  return Array.from({ length: teamCount }, (_, teamIndex) => ({
    id: 'team-' + teamIndex,
    name: teamIndex < 2 ? 'Shared squad' : 'Squad ' + teamIndex,
    description: 'Deterministic benchmark squad ' + teamIndex,
    createdAt: 1_000 + teamIndex,
    updatedAt: 2_000 + teamIndex,
    members: Array.from({ length: membersPerTeam }, (_, memberIndex) => ({
      id: 'member-' + teamIndex + '-' + memberIndex,
      teamId: 'team-' + teamIndex,
      name: teamIndex < 2 && memberIndex === 0 ? 'shared-member' : 'member-' + memberIndex + '-' + teamIndex,
      preset: memberIndex % 4 === 0 ? undefined : 'standard',
      harness: memberIndex % 4 === 0 ? 'harness-' + (memberIndex % 64) : undefined,
      permission: memberIndex % 3 === 0 ? 'inherit' : undefined,
      model: memberIndex % 5 === 0 ? 'provider/model' : undefined,
      brief: 'Benchmark member ' + teamIndex + '/' + memberIndex + ' ' + 'brief-'.repeat(60),
      createdAt: 3_000 + teamIndex * membersPerTeam + memberIndex,
      updatedAt: 4_000 + teamIndex * membersPerTeam + memberIndex,
    })),
  }))
}

const teams = makeTeams(50, 40)
const harnesses = Array.from({ length: 65 }, (_, i) => ({
  id: 'harness-' + i,
  name: 'Harness ' + i,
  toolName: 'subagent_harness_' + i,
  adapterLabel: i % 2 === 0 ? 'ACP' : 'CLI',
  enabled: true,
  callable: true,
  description: 'Synthetic harness ' + i,
  transport: 'local',
}))
const teamView = { teams, runs: [] }

function teamContext() {
  return teamAgentsContextText(teamView, harnesses)
}

function verifyTeamContext(text) {
  if (!text.includes('target "team-0 / member-0-0"')) throw new Error('duplicate member handle did not fall back to stable ids')
  if (!text.includes('target "harness:harness-64"')) throw new Error('standalone harness is missing')
  if (text.split('\n').filter(line => line.startsWith('  - target "')).length !== 2000) throw new Error('team roster member count changed')
}

const tomlFixture = Array.from({ length: 7000 }, (_, i) => 'key_' + i + ' = "abcdefghij' + i + '"').join('\n')

function fakeStdio() {
  const exitListeners = new Set()
  let exited = false
  return {
    write() {},
    onData() { return () => {} },
    onStderr() { return () => {} },
    onExit(listener) { exitListeners.add(listener); return () => { exitListeners.delete(listener) } },
    async close() {
      if (exited) return
      exited = true
      for (const listener of [...exitListeners]) listener({ code: 0 })
    },
  }
}

function makeLiveFixture() {
  const drivers = []
  let tick = 10_000
  const manager = new HarnessSessionManager({
    transport: { open: async () => ({ cwd: '/bench', stdio: fakeStdio() }) },
    driverFactory: ctx => {
      const driver = {
        async start() { ctx.events.onSessionId('native-' + drivers.length) },
        async prompt() { return { ok: true, text: '' } },
        async cancel() {},
        respondPermission() {},
        async close() {},
        events: ctx.events,
      }
      drivers.push(driver)
      return driver
    },
    now: () => ++tick,
    idleTtlMs: 600_000,
    closedTtlMs: 600_000,
    maxSessions: 16,
  })
  const adapter = {
    id: 'fake', label: 'Fake', description: 'Synthetic benchmark adapter', defaultCommand: 'fake',
    invocation: () => ({ argv: ['fake'] }), interpret: () => ({ ok: true, text: '' }),
    protocol: { kind: 'acp', launch: () => ({ argv: ['fake'] }) },
  }
  return {
    async setup() {
      for (let sessionIndex = 0; sessionIndex < 16; sessionIndex += 1) {
        const profile = {
          id: 'profile-' + sessionIndex, name: 'Profile ' + sessionIndex, adapter: 'fake', enabled: true,
          transport: 'local', permissions: 'auto', createdAt: 1, updatedAt: 1,
        }
        await manager.start(profile, adapter, { parentSessionId: 'root' })
        const driver = drivers[sessionIndex]
        for (let entryIndex = 0; entryIndex < 300; entryIndex += 1) {
          driver.events.onStatus('session-' + sessionIndex + ' entry-' + entryIndex + ' ' + 'x'.repeat(4096))
        }
      }
      cleanups.push(() => { manager.dispose() })
    },
    run: () => JSON.stringify({ sessions: manager.live({}) }),
    verify: body => {
      const parsed = JSON.parse(body)
      if (parsed.sessions.length !== 16 || parsed.sessions.some(session => session.transcript.length !== 300)) {
        throw new Error('live fixture shape changed: ' + parsed.sessions.length + ' sessions; entries ' + parsed.sessions.map(session => session.transcript.length).join(',') + '; map=' + manager.sessions.size + ', max=' + manager.maxSessions + ', starting=' + manager.starting + ', disposed=' + manager.disposed)
      }
    },
    checksum: body => {
      const parsed = JSON.parse(body)
      parsed.sessions.sort((left, right) => left.profileId.localeCompare(right.profileId))
      for (const session of parsed.sessions) session.id = session.profileId
      return sha256(JSON.stringify(parsed))
    },
    dispose: () => { manager.dispose() },
  }
}

let liveFixture

export const scenarios = [
  readerScenario('reader.ndjson.3mib.4k', 'NdjsonLineReader decodes one 3 MiB line in 4 KiB chunks', withNewline(largeLine), 4096, 1, 7),
  readerScenario('reader.ndjson.3mib.64k', 'NdjsonLineReader decodes one 3 MiB line in 64 KiB chunks', withNewline(largeLine), 65_536, 1),
  readerScenario('reader.ndjson.utf8-896k.4k', 'NdjsonLineReader preserves split multibyte UTF-8 in 4 KiB chunks', withNewline(utf8Line), 4096, 1, 7),
  readerScenario('reader.ndjson.small.20k', 'NdjsonLineReader decodes 20,000 small JSON lines in 16 KiB chunks', smallLinesPayload, 16_384, 20_000),
  {
    id: 'prompt.team-context.2000',
    description: 'teamAgentsContextText renders 50 squads x 40 members with collisions and 65 harnesses',
    units: 2000,
    run: teamContext,
    verify: verifyTeamContext,
    checksum: sha256,
  },
  {
    id: 'harness.live.serialize.16x300.stable',
    description: 'HarnessSessionManager.live and JSON.stringify return 16 unchanged 300-entry transcripts',
    units: 16,
    iterations: 7,
    setup: async () => { liveFixture = makeLiveFixture(); await liveFixture.setup() },
    run: () => liveFixture.run(),
    verify: body => { liveFixture.verify(body) },
    checksum: body => liveFixture.checksum(body),
    teardown: () => { liveFixture.dispose(); liveFixture = undefined },
  },
  {
    id: 'codex.profile.parse.7000',
    description: 'parseCodexProfileToml parses 7,000 deterministic top-level keys',
    units: 7000,
    iterations: 7,
    run: () => parseCodexProfileToml(tomlFixture),
    verify: value => {
      if (Object.keys(value).length !== 7000 || value.key_6999 !== 'abcdefghij6999') throw new Error('Codex TOML projection changed')
    },
    checksum: value => sha256(JSON.stringify(value)),
  },
]
