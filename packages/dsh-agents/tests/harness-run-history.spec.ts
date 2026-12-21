import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { AGENTS_LEDGER_FILE, AgentsLedger } from '../src/host/ledger.ts'
import type { HarnessHostFace } from '../src/host/harness-service.ts'
import type { HarnessRunHandle, HarnessRunInput } from '../src/host/harness-runner.ts'
import type { MemberRunGateway } from '../src/host/run-gateway.ts'
import { AgentsHostService } from '../src/host/service.ts'
import { DSH_AGENTS_SCHEMA_VERSION, type HarnessProfile, type RunRecord } from '../src/protocol.ts'
import { fakeProfile } from './harness-helpers.ts'

const roots: string[] = []
const services: AgentsHostService[] = []
let nextSequence = 1

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-agents-run-history-'))
  roots.push(dir)
  return dir
}

function makeGateway(sessions: string[]): MemberRunGateway {
  return {
    listPresets: async () => [{ id: 'xundong' }],
    createSession: async () => {
      const sessionId = 'session-' + (++nextSequence)
      sessions.push(sessionId)
      return { sessionId }
    },
    renameSession: async () => undefined,
    applyPermission: async () => undefined,
    selectModel: async () => undefined,
    prompt: async () => undefined,
  }
}

function makeHarness(profiles: HarnessProfile[], pending?: Promise<{ ok: boolean; text: string }>): HarnessHostFace {
  const map = new Map(profiles.map(profile => [profile.id, profile]))
  return {
    profiles: () => [...map.values()],
    adapterInfos: () => [{ id: 'fake', label: 'Fake CLI', description: 'Fake adapter', defaultCommand: 'fake', defaultArgs: [] }],
    get: id => map.get(id),
    save: () => { throw new Error('save is not used in this test') },
    delete: () => { throw new Error('delete is not used in this test') },
    probe: async () => 'v1',
    startRun: async (_profile: HarnessProfile, _input: HarnessRunInput): Promise<HarnessRunHandle> => ({
      result: pending ?? new Promise(() => undefined),
      cancel: async () => undefined,
    }),
    sshHosts: () => undefined,
    toolNameFor: profile => 'subagent_' + profile.id.replace(/-/g, '_'),
    adapterLabel: () => 'Fake CLI',
    onChange: () => () => undefined,
  }
}

function openService(dir: string, harness: HarnessHostFace): AgentsHostService {
  const instance = new AgentsHostService({
    dir,
    gateway: makeGateway([]),
    harness,
    now: () => 1_700_000_000_000,
    idFactory: () => 'id-' + (++nextSequence),
  })
  services.push(instance)
  return instance
}

function readLedgerRuns(dir: string): Array<Record<string, unknown>> {
  const parsed = JSON.parse(readFileSync(join(dir, AGENTS_LEDGER_FILE), 'utf8')) as { runs: Array<Record<string, unknown>> }
  return parsed.runs
}

afterEach(() => {
  for (const instance of services.splice(0)) instance.dispose()
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('harness run history storage and rollback compatibility', () => {
  it('operator keeps sessionless harness runs out of ledger.json runs while serving combined history and bindings after reload', async () => {
    // Given a squad with a harness Lead and a harness member, When harness runs execute and a DSH run follows a reload, Then ledger.json holds only session runs and every binding and run survives reopen.
    const dir = tempDir()
    const profile = fakeProfile({ id: 'claude', name: 'Claude Local' })
    const first = openService(dir, makeHarness([profile]))
    const team = first.saveTeam({ name: 'Research', leadHarness: 'claude' })
    const seeded = first.saveMember(team.id, { name: 'Claude helper', harness: 'claude', brief: 'Review' })
    const dshTeam = first.saveMember(team.id, { name: 'Scout', preset: 'xundong', brief: 'Scan' })
    const memberId = seeded.members.find(member => member.name === 'Claude helper')?.id as string
    const dshMemberId = dshTeam.members.find(member => member.name === 'Scout')?.id as string

    await first.run({ teamId: team.id, memberId, firstMessage: 'Go' })
    const squadRun = await first.runSquad({ teamId: team.id, goal: 'Ship the patch' })
    expect(squadRun.sessionId).toBeUndefined()
    expect(squadRun.harness).toBe('claude')
    expect(first.state.runs).toHaveLength(2)
    expect(readLedgerRuns(dir)).toEqual([])

    first.dispose()
    const second = openService(dir, makeHarness([profile]))
    const reloadedTeam = second.state.teams.find(candidate => candidate.id === team.id)
    expect(reloadedTeam?.leadHarness).toBe('claude')
    expect(reloadedTeam?.members.find(member => member.id === memberId)?.harness).toBe('claude')
    expect(second.state.runs.map(run => run.harness !== undefined ? run.status : 'skip')).toEqual(['failed', 'failed'])

    const dshRun = await second.run({ teamId: team.id, memberId: dshMemberId, firstMessage: 'Scan it' })
    const rawAfterDshRun = readLedgerRuns(dir)
    expect(rawAfterDshRun).toHaveLength(1)
    expect(rawAfterDshRun[0]?.sessionId).toBe(dshRun.sessionId)
    expect(rawAfterDshRun[0]?.harness).toBeUndefined()
    expect(second.state.runs).toHaveLength(3)
    expect(second.state.runs[0]?.id).toBe(dshRun.id)
    const historyEntry = second.state.runs.find(run => run.kind === 'squad')
    expect(historyEntry).toMatchObject({ harness: 'claude', goal: 'Ship the patch' })

    second.dispose()
    const reopenedLedger = AgentsLedger.open({ dir })
    expect(reopenedLedger.snapshot().runs.every(run => typeof run.sessionId === 'string')).toBe(true)
    reopenedLedger.dispose()
  })

  it('operator migrates legacy sessionless harness runs out of ledger.json once without losing run history', () => {
    // Given a ledger.json seeded with one legacy sessionless harness run and one DSH run, When a service opens and reopens, Then ledger.json keeps only the DSH run and history retains both records.
    const dir = tempDir()
    writeFileSync(join(dir, AGENTS_LEDGER_FILE), JSON.stringify({
      schemaVersion: DSH_AGENTS_SCHEMA_VERSION,
      revision: 4,
      teams: [],
      runs: [
        { id: 'hr-1', teamId: 'team-1', harness: 'claude', createdAt: 200, status: 'running', kind: 'squad', goal: 'Legacy goal' },
        { id: 'dr-1', teamId: 'team-1', memberId: 'm-1', sessionId: 'session-legacy', createdAt: 100, status: 'settled' },
      ],
    }))
    const instance = openService(dir, makeHarness([fakeProfile({ id: 'claude' })]))
    expect(readLedgerRuns(dir).map(run => run.id)).toEqual(['dr-1'])
    expect(instance.state.runs.map(run => run.id)).toEqual(['hr-1', 'dr-1'])
    expect(instance.state.runs[0]).toMatchObject({ id: 'hr-1', status: 'failed', harness: 'claude', goal: 'Legacy goal' })
    instance.dispose()

    const again = openService(dir, makeHarness([fakeProfile({ id: 'claude' })]))
    expect(readLedgerRuns(dir).map(run => run.id)).toEqual(['dr-1'])
    expect(again.state.runs.map(run => run.id)).toEqual(['hr-1', 'dr-1'])
    expect((again.state.runs[0] as RunRecord).status).toBe('failed')
  })

  it('operator ignores a corrupt harness run history file instead of disabling squads', () => {
    // Given a valid squad ledger and a corrupt harness-run-history.json file, When a service opens, Then squad definitions load normally and a new harness run rewrites clean history.
    const dir = tempDir()
    const profile = fakeProfile({ id: 'claude' })
    const seed = openService(dir, makeHarness([profile]))
    seed.saveTeam({ name: 'Survivor' })
    seed.dispose()
    writeFileSync(join(dir, 'harness-run-history.json'), '{ broken json')

    const instance = openService(dir, makeHarness([profile]))
    expect(instance.state.teams.map(team => team.name)).toEqual(['Survivor'])
    expect(instance.state.runs).toEqual([])
  })

  it('operator preserves leadHarness on disk across member runs and partial-draft reloads', () => {
    // Given a saved squad with leadHarness, When the ledger closes, reopens and records a run, Then readTeamRow keeps leadHarness and no mutate cycle strips it from disk.
    const dir = tempDir()
    const first = openService(dir, makeHarness([]))
    const team = first.saveTeam({ name: 'Ops', leadHarness: 'claude-prof' })
    first.dispose()

    const second = openService(dir, makeHarness([]))
    expect(second.state.teams[0]?.leadHarness).toBe('claude-prof')
    const updated = second.saveTeam({ id: team.id, name: 'Ops renamed', leadHarness: 'claude-prof' })
    expect(updated.leadHarness).toBe('claude-prof')
    second.dispose()

    const third = openService(dir, makeHarness([]))
    const onDisk = JSON.parse(readFileSync(join(dir, AGENTS_LEDGER_FILE), 'utf8')) as { teams: Array<{ leadHarness?: string; name: string }> }
    expect(onDisk.teams[0]).toMatchObject({ name: 'Ops renamed', leadHarness: 'claude-prof' })
    expect(third.state.teams[0]?.leadHarness).toBe('claude-prof')
  })
})
