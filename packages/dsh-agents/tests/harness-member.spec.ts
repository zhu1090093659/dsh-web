import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { AgentsError } from '../src/core/errors.ts'
import type { HarnessHostFace } from '../src/host/harness-service.ts'
import type { HarnessRunHandle, HarnessRunInput } from '../src/host/harness-runner.ts'
import type { MemberRunGateway } from '../src/host/run-gateway.ts'
import { AgentsHostService } from '../src/host/service.ts'
import type { HarnessProfile, RunRecord } from '../src/protocol.ts'
import type { Workspace } from '@deepseek-ai/dsh-workspace/types'
import { fakeProfile } from './harness-helpers.ts'

const roots: string[] = []
const services: AgentsHostService[] = []

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-agents-harness-member-'))
  roots.push(dir)
  return dir
}

interface GatewayProbe {
  gateway: MemberRunGateway
  readonly created: boolean[]
}

function gateway(): GatewayProbe {
  const created: boolean[] = []
  return {
    created,
    gateway: {
      listPresets: async () => [{ id: 'xundong' }],
      createSession: async () => { created.push(true); return { sessionId: 'lead-session' } },
      renameSession: async () => undefined,
      applyPermission: async () => undefined,
      selectModel: async () => undefined,
      prompt: async () => undefined,
    },
  }
}

function workspaces(dir: string): () => { list(): readonly Workspace[] } {
  return () => ({ list: (): readonly Workspace[] => [{ id: 'ws-1', name: 'repo', path: dir } as unknown as Workspace] })
}

interface RecordingHarness {
  readonly face: HarnessHostFace
  readonly starts: Array<{ profile: HarnessProfile; input: HarnessRunInput }>
  resolve(outcome: { ok: boolean; text: string; error?: string; aborted?: boolean }): void
  reject(error: unknown): void
}

function recordingHarness(profiles: HarnessProfile[], options: { controlled?: boolean; startError?: unknown } = {}): RecordingHarness {
  const map = new Map(profiles.map(profile => [profile.id, profile]))
  const starts: Array<{ profile: HarnessProfile; input: HarnessRunInput }> = []
  let resolveOutcome: (outcome: { ok: boolean; text: string; error?: string; aborted?: boolean }) => void = () => undefined
  let rejectStart: (error: unknown) => void = () => undefined
  const result = new Promise<{ ok: boolean; text: string; error?: string; aborted?: boolean }>((resolve, reject) => {
    resolveOutcome = resolve
    rejectStart = reject
  })
  void result.catch(() => undefined)
  const face: HarnessHostFace = {
    profiles: () => [...map.values()],
    adapterInfos: () => [{ id: 'fake', label: 'Fake CLI', description: 'Fake adapter', defaultCommand: 'fake', defaultArgs: [] }],
    get: id => map.get(id),
    save: () => { throw new Error('save is not used in this test') },
    delete: () => { throw new Error('delete is not used in this test') },
    probe: async () => 'v1',
    startRun: async (profile, input) => {
      starts.push({ profile, input })
      if (options.startError !== undefined) throw options.startError
      const handle: HarnessRunHandle = {
        result: options.controlled === true ? result : Promise.resolve({ ok: true, text: 'done' }),
        cancel: async () => undefined,
      }
      return handle
    },
    sshHosts: () => undefined,
    toolNameFor: profile => 'subagent_' + profile.id.replace(/-/g, '_'),
    adapterLabel: adapterId => adapterId === 'fake' ? 'Fake CLI' : undefined,
    onChange: () => () => undefined,
  }
  return { face, starts, resolve: resolveOutcome, reject: rejectStart }
}

function build(dir: string, harness: HarnessHostFace, probe = gateway()): AgentsHostService {
  const instance = new AgentsHostService({
    dir,
    gateway: probe.gateway,
    workspaces: workspaces(dir),
    harness,
    now: () => 1_700_000_000_000,
    idFactory: (() => { let n = 0; return () => 'id-' + (++n) })(),
  })
  services.push(instance)
  return instance
}

async function codeOf(action: () => Promise<unknown>): Promise<string> {
  try {
    await action()
  } catch (error) {
    if (error instanceof AgentsError) return error.code
    throw error
  }
  throw new Error('the operation did not refuse')
}

afterEach(() => {
  for (const instance of services.splice(0)) instance.dispose()
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('harness-backed member runs', () => {
  it('operator runs a harness member without a DSH session and settles the run record when the CLI exits', async () => {
    // Given a team with a harness member, When the member run starts and its CLI settles, Then no DSH session exists and the run record moves to settled.
    const dir = tempDir()
    const probe = gateway()
    const harness = recordingHarness([fakeProfile({ id: 'claude', name: 'Claude Local' })], { controlled: true })
    const instance = build(dir, harness.face, probe)
    const team = instance.saveTeam({ name: 'Squad', workspaceId: 'ws-1' })
    const seeded = instance.saveMember(team.id, { name: 'Claude helper', harness: 'claude', brief: 'Review the diff' })
    const member = seeded.members[0]
    const run = await instance.run({ teamId: team.id, memberId: member.id, firstMessage: 'Ship it' })
    expect(run).toMatchObject({ harness: 'claude', status: 'running' })
    expect(run.kind).toBeUndefined()
    expect(run.sessionId).toBeUndefined()
    expect(probe.created).toEqual([])
    expect(harness.starts[0]?.input).toMatchObject({ prompt: 'Review the diff\n\nShip it', cwd: dir })
    expect(instance.state.runs[0]).toMatchObject({ harness: 'claude', status: 'running' })
    harness.resolve({ ok: true, text: 'done' })
    await Promise.resolve()
    await Promise.resolve()
    expect(instance.state.runs[0]?.status).toBe('settled')
    const view = await instance.stateView()
    expect(view.harnesses?.map(profile => profile.id)).toEqual(['claude'])
    expect(view.harnessAdapters?.[0]?.label).toBe('Fake CLI')
  })

  it('operator records a failed harness run with the CLI diagnostic when the harness reports failure', async () => {
    // Given a controlled harness CLI, When it settles failed with text, Then the run record is failed and carries the diagnostic.
    const dir = tempDir()
    const harness = recordingHarness([fakeProfile({ id: 'claude', name: 'Claude Local' })], { controlled: true })
    const instance = build(dir, harness.face)
    const team = instance.saveTeam({ name: 'Squad' })
    const seeded = instance.saveMember(team.id, { name: 'Claude helper', harness: 'claude', brief: 'Run it' })
    await instance.run({ teamId: team.id, memberId: seeded.members[0].id })
    harness.resolve({ ok: false, text: '', error: 'boom from the CLI' })
    await Promise.resolve()
    await Promise.resolve()
    expect(instance.state.runs[0]).toMatchObject({ status: 'failed', failure: 'boom from the CLI', harness: 'claude' })
  })

  it('operator refuses harness member runs for missing or disabled profiles and empty prompts', async () => {
    // Given a missing profile, a disabled profile and a member with no brief, When each runs, Then each refusal carries its named code.
    const dir = tempDir()
    const harness = recordingHarness([fakeProfile({ id: 'claude', name: 'Claude Local' }), fakeProfile({ id: 'off', name: 'Off', enabled: false })])
    const instance = build(dir, harness.face)
    const team = instance.saveTeam({ name: 'Squad' })
    const missing = instance.saveMember(team.id, { name: 'Missing', harness: 'ghost' })
    expect(await codeOf(() => instance.run({ teamId: team.id, memberId: missing.members[0].id, firstMessage: 'x' }))).toBe('harness-not-found')
    const disabled = instance.saveMember(team.id, { name: 'Disabled', harness: 'off', brief: 'x' })
    expect(await codeOf(() => instance.run({ teamId: team.id, memberId: disabled.members[1].id }))).toBe('harness-disabled')
    const silent = instance.saveMember(team.id, { name: 'Silent', harness: 'claude' })
    expect(await codeOf(() => instance.run({ teamId: team.id, memberId: silent.members[2].id }))).toBe('invalid-request')
  })

  it('operator records a failed run and rethrows when the harness start itself refuses', async () => {
    // Given a start that refuses as harness-ssh-unavailable, When the member run is requested, Then the refusal surfaces and the recorded run is failed.
    const dir = tempDir()
    const harness = recordingHarness([fakeProfile({ id: 'remote', name: 'Remote', transport: 'ssh', sshHost: 'dev' })], { startError: new AgentsError('harness-ssh-unavailable', 'dsh-ssh is down') })
    const instance = build(dir, harness.face)
    const team = instance.saveTeam({ name: 'Squad' })
    const seeded = instance.saveMember(team.id, { name: 'Remote helper', harness: 'remote', brief: 'x' })
    expect(await codeOf(() => instance.run({ teamId: team.id, memberId: seeded.members[0].id }))).toBe('harness-ssh-unavailable')
    expect(instance.state.runs[0]).toMatchObject({ status: 'failed', failure: 'dsh-ssh is down' })
  })

  it('operator announces a harness member with its callable tool in the squad roster', async () => {
    // Given a squad holding a preset member and a harness member, When the Lead context is assembled, Then the harness row names its harness, callable tool and brief and the guidance explains the harness tool.
    const dir = tempDir()
    const harness = recordingHarness([fakeProfile({ id: 'claude', name: 'Claude Local' })])
    const instance = build(dir, harness.face)
    const team = instance.saveTeam({ name: 'Research', leadPreset: 'xundong' })
    instance.saveMember(team.id, { name: 'Scout', preset: 'xundong', brief: 'Reads the diff' })
    instance.saveMember(team.id, { name: 'Claude helper', harness: 'claude', brief: 'Reviews the patch' })
    const squadRun = await instance.runSquad({ teamId: team.id, goal: 'Review the change' })
    const text = instance.squadContext(squadRun.sessionId)
    expect(text).toContain('Claude helper | harness Claude Local (Fake CLI) | callable tool subagent_claude | brief: Reviews the patch')
    expect(text).toContain('Start each harness member with the callable harness tool')
  })

  it('operator marks a disabled harness member as having no callable tool in the roster', async () => {
    // Given a squad whose harness member binds a disabled profile, When the Lead context is assembled, Then the row reports the tool as unavailable.
    const dir = tempDir()
    const harness = recordingHarness([fakeProfile({ id: 'claude', name: 'Claude Local', enabled: false })])
    const instance = build(dir, harness.face)
    const team = instance.saveTeam({ name: 'Research', leadPreset: 'xundong' })
    instance.saveMember(team.id, { name: 'Claude helper', harness: 'claude', brief: 'Reviews the patch' })
    const squadRun = await instance.runSquad({ teamId: team.id, goal: 'Review the change' })
    const text = instance.squadContext(squadRun.sessionId)
    expect(text).toContain('callable tool unavailable (disabled)')
  })

  it('operator does not let a run settling after dispose overwrite a reloaded owner ledger', async () => {
    // Given a run in flight when its host disposes, and a reloaded host that saves a squad, When the old run settles, Then the reloaded squad survives on disk.
    const dir = tempDir()
    const harness = recordingHarness([fakeProfile({ id: 'claude', name: 'Claude Local' })], { controlled: true })
    const first = build(dir, harness.face)
    const team = first.saveTeam({ name: 'Before reload' })
    const seeded = first.saveMember(team.id, { name: 'Helper', harness: 'claude', brief: 'Work' })
    await first.run({ teamId: team.id, memberId: seeded.members[0].id })
    first.dispose()
    const second = build(dir, harness.face)
    second.saveTeam({ name: 'After reload' })
    harness.resolve({ ok: true, text: 'late' })
    await Promise.resolve()
    await Promise.resolve()
    const onDisk = JSON.parse(readFileSync(join(dir, 'ledger.json'), 'utf8')) as { teams: Array<{ name: string }>; runs: Array<{ sessionId?: string }> }
    // The reloaded owner's save survives, and the stale run stays reconciled rather than becoming settled from the old instance.
    expect(onDisk.teams.map(entry => entry.name)).toContain('After reload')
    expect(onDisk.runs.every(entry => typeof entry.sessionId === 'string')).toBe(true)
    expect(second.state.runs[0]?.status).toBe('failed')
  })

  it('operator runs a harness member through a persistent session and settles the ledger when the turn completes', async () => {
    // Given a protocol-capable harness face, When a member run starts from a DSH session, Then it opens a live session with the run origin and settles on turn completion.
    const dir = tempDir()
    const profile = fakeProfile({ id: 'claude', name: 'Claude Local' })
    const base = recordingHarness([profile])
    const opened: Array<Record<string, unknown>> = []
    let resolveTurn: (outcome: { ok: boolean; text: string; error?: string }) => void = () => undefined
    const face: HarnessHostFace = {
      ...base.face,
      supportsProtocol: candidate => candidate.id === 'claude',
      openSession: async (_profile, options) => {
        opened.push(options as unknown as Record<string, unknown>)
        return { id: 'live-9' }
      },
      runSessionTurn: async () => await new Promise((resolve) => { resolveTurn = resolve }),
    }
    const instance = build(dir, face)
    const team = instance.saveTeam({ name: 'Squad', workspaceId: 'ws-1' })
    const seeded = instance.saveMember(team.id, { name: 'Claude helper', harness: 'claude', brief: 'Review' })
    const run = await instance.run(
      { teamId: team.id, memberId: seeded.members[0].id, firstMessage: 'go' },
      { parentSessionId: 'sess-9', callId: 'call-9' },
    )
    expect(run.status).toBe('running')
    expect(opened[0]).toMatchObject({ baseCwd: dir, runId: run.id, parentSessionId: 'sess-9', callId: 'call-9' })
    expect(base.starts).toEqual([])
    resolveTurn({ ok: true, text: 'finished' })
    await new Promise(resolve => setImmediate(resolve))
    expect(instance.state.runs.find(candidate => candidate.id === run.id)?.status).toBe('settled')
  })

  it('operator marks a persistent harness member run failed when its turn returns an error', async () => {
    // Given a turn that fails, When it settles, Then the ledger run records the bounded failure instead of staying running.
    const dir = tempDir()
    const profile = fakeProfile({ id: 'claude', name: 'Claude Local' })
    const base = recordingHarness([profile])
    const face: HarnessHostFace = {
      ...base.face,
      supportsProtocol: () => true,
      openSession: async () => ({ id: 'live-10' }),
      runSessionTurn: async () => ({ ok: false, text: '', error: 'the CLI refused the task' }),
    }
    const instance = build(dir, face)
    const team = instance.saveTeam({ name: 'Squad' })
    const seeded = instance.saveMember(team.id, { name: 'Claude helper', harness: 'claude', brief: 'Work' })
    const run = await instance.run({ teamId: team.id, memberId: seeded.members[0].id })
    await new Promise(resolve => setImmediate(resolve))
    const settled = instance.state.runs.find(candidate => candidate.id === run.id)
    expect(settled).toMatchObject({ status: 'failed', failure: 'the CLI refused the task' })
  })

  it('operator reconciles a running harness run to failed after the host restarts', async () => {
    // Given a running harness run in the ledger, When a fresh host opens the same directory, Then the stale run is marked failed with the restart reason.
    const dir = tempDir()
    const harness = recordingHarness([fakeProfile({ id: 'claude', name: 'Claude Local' })], { controlled: true })
    const first = build(dir, harness.face)
    const team = first.saveTeam({ name: 'Squad' })
    const seeded = first.saveMember(team.id, { name: 'Claude helper', harness: 'claude', brief: 'x' })
    await first.run({ teamId: team.id, memberId: seeded.members[0].id })
    expect(first.state.runs[0]?.status).toBe('running')
    first.dispose()
    const second = build(dir, harness.face)
    const run = second.state.runs[0] as RunRecord
    expect(run.status).toBe('failed')
    expect(run.failure).toContain('host restarted')
  })
})

describe('harness-led squad runs', () => {
  it('operator runs a whole squad on a harness Lead and settles the run when the turn completes', async () => {
    // Given a squad whose Lead is a harness profile and both DSH and harness members, When the squad runs, Then a harness turn starts with the roster and no DSH Lead session exists.
    const dir = tempDir()
    const probe = gateway()
    const profile = fakeProfile({ id: 'claude', name: 'Claude Local' })
    const base = recordingHarness([profile])
    const opened: Array<Record<string, unknown>> = []
    const prompts: Array<{ sessionId: string; prompt: string }> = []
    let resolveTurn: (outcome: { ok: boolean; text: string; error?: string }) => void = () => undefined
    const face: HarnessHostFace = {
      ...base.face,
      supportsProtocol: candidate => candidate.id === 'claude',
      openSession: async (_profile, options) => {
        opened.push(options as unknown as Record<string, unknown>)
        return { id: 'live-squad' }
      },
      runSessionTurn: async (sessionId, prompt) => {
        prompts.push({ sessionId, prompt })
        return await new Promise((resolve) => { resolveTurn = resolve })
      },
    }
    const instance = build(dir, face, probe)
    const team = instance.saveTeam({ name: 'Research', workspaceId: 'ws-1', leadHarness: 'claude' })
    instance.saveMember(team.id, { name: 'Scout', preset: 'xundong', brief: 'Reads the diff' })
    instance.saveMember(team.id, { name: 'Claude helper', harness: 'claude', brief: 'Reviews the patch' })
    const run = await instance.runSquad({ teamId: team.id, goal: 'Review the change' })
    expect(run).toMatchObject({ kind: 'squad', harness: 'claude', goal: 'Review the change', status: 'running' })
    expect(run.sessionId).toBeUndefined()
    expect(probe.created).toEqual([])
    expect(opened[0]).toMatchObject({ baseCwd: dir, runId: run.id })
    expect(prompts[0]?.sessionId).toBe('live-squad')
    expect(prompts[0]?.prompt).toContain('You lead the agent squad "Research".')
    expect(prompts[0]?.prompt).toContain('Squad goal: Review the change')
    expect(prompts[0]?.prompt).toContain('Scout | preset xundong')
    expect(prompts[0]?.prompt).toContain('Claude helper | harness Claude Local (Fake CLI)')
    expect(prompts[0]?.prompt).toContain('external CLI harness')
    resolveTurn({ ok: true, text: 'finished' })
    await new Promise(resolve => setImmediate(resolve))
    expect(instance.state.runs.find(candidate => candidate.id === run.id)?.status).toBe('settled')
  })

  it('operator refuses a harness-led squad whose Lead profile is missing or disabled', async () => {
    // Given a squad lead naming an absent or disabled harness profile, When the squad runs, Then each refusal carries its own code before any session exists.
    const dir = tempDir()
    const harness = recordingHarness([fakeProfile({ id: 'off', name: 'Off', enabled: false })])
    const instance = build(dir, harness.face)
    const missing = instance.saveTeam({ name: 'Missing', leadHarness: 'ghost' })
    expect(await codeOf(() => instance.runSquad({ teamId: missing.id }))).toBe('harness-not-found')
    const disabled = instance.saveTeam({ name: 'Disabled', leadHarness: 'off' })
    expect(await codeOf(() => instance.runSquad({ teamId: disabled.id }))).toBe('harness-disabled')
    expect(instance.state.runs).toEqual([])
  })

  it('operator marks a harness-led squad run failed when its turn reports an error', async () => {
    // Given a harness Lead whose turn fails, When it settles, Then the squad run records the bounded failure.
    const dir = tempDir()
    const profile = fakeProfile({ id: 'claude', name: 'Claude Local' })
    const base = recordingHarness([profile])
    const face: HarnessHostFace = {
      ...base.face,
      supportsProtocol: () => true,
      openSession: async () => ({ id: 'live-squad' }),
      runSessionTurn: async () => ({ ok: false, text: '', error: 'the CLI refused the squad' }),
    }
    const instance = build(dir, face)
    const team = instance.saveTeam({ name: 'Research', leadHarness: 'claude' })
    const run = await instance.runSquad({ teamId: team.id, goal: 'Ship it' })
    await new Promise(resolve => setImmediate(resolve))
    expect(instance.state.runs.find(candidate => candidate.id === run.id)).toMatchObject({
      kind: 'squad',
      harness: 'claude',
      status: 'failed',
      failure: 'the CLI refused the squad',
    })
  })
})

describe('standalone harness wake', () => {
  it('operator wakes one enabled harness with the task and parent session while its live session keeps streaming', async () => {
    // Given a protocol-capable harness face, When a standalone wake runs with a parent session, Then the session opens under that parent and receives the task.
    const dir = tempDir()
    const profile = fakeProfile({ id: 'claude', name: 'Claude Local' })
    const base = recordingHarness([profile])
    const opened: Array<Record<string, unknown>> = []
    const prompts: string[] = []
    const face: HarnessHostFace = {
      ...base.face,
      supportsProtocol: () => true,
      openSession: async (_profile, options) => {
        opened.push(options as unknown as Record<string, unknown>)
        return { id: 'live-wake' }
      },
      runSessionTurn: async (_sessionId, prompt) => {
        prompts.push(prompt)
        return { ok: true, text: 'done' }
      },
    }
    const instance = build(dir, face)
    const result = await instance.harnessRun('claude', 'Check the tests', 'sess-1')
    expect(result.id).toBe('live-wake')
    expect(opened[0]).toMatchObject({ baseCwd: process.cwd(), parentSessionId: 'sess-1' })
    expect(prompts).toEqual(['Check the tests'])
  })

  it('operator refuses a missing, disabled or non-streaming harness wake', async () => {
    // Given profiles that are absent, disabled or without a streaming protocol, When woken directly, Then each refuses with its stable code.
    const dir = tempDir()
    const harness = recordingHarness([fakeProfile({ id: 'off', name: 'Off', enabled: false }), fakeProfile({ id: 'oneshot', name: 'One Shot' })])
    const instance = build(dir, harness.face)
    expect(await codeOf(() => instance.harnessRun('ghost', 'go'))).toBe('harness-not-found')
    expect(await codeOf(() => instance.harnessRun('off', 'go'))).toBe('harness-disabled')
    expect(await codeOf(() => instance.harnessRun('oneshot', 'go'))).toBe('harness-adapter-unavailable')
  })
})

describe('team roster for a Team-enabled root', () => {
  it('operator gets every squad member and enabled standalone harness, and no roster while Team mode is off', async () => {
    // Given a squad with one DSH and one harness member plus a standalone and a disabled profile, When the Team roster renders for a non-Lead root, Then all callable targets appear and the disabled profile does not.
    const dir = tempDir()
    const harness = recordingHarness([
      fakeProfile({ id: 'claude', name: 'Claude Local' }),
      fakeProfile({ id: 'codex', name: 'Codex Local', description: 'Writes tests' }),
      fakeProfile({ id: 'off', name: 'Off', enabled: false }),
    ])
    const instance = build(dir, harness.face)
    const team = instance.saveTeam({ name: 'Research', description: 'Researches the repo' })
    instance.saveMember(team.id, { name: 'Scout', preset: 'xundong', brief: 'Reads the diff' })
    instance.saveMember(team.id, { name: 'Claude helper', harness: 'claude', brief: 'Reviews the patch' })
    expect(instance.teamContext('root-session', false)).toBe('')
    const roster = instance.teamContext('root-session', true)
    expect(roster).toContain('Agent Teams is enabled in this session')
    expect(roster).toContain('target "Research / Scout" | DSH | preset xundong')
    expect(roster).toContain('target "Research / Claude helper" | harness Claude Local (Fake CLI) | brief: Reviews the patch')
    expect(roster).toContain('target "harness:codex" | Codex Local (Fake CLI, local) | Writes tests')
    expect(roster).not.toContain('harness:off')
  })

  it('operator leading a squad run keeps the squad goal roster instead of the global Team roster', async () => {
    // Given a squad Lead run, When its context is rendered with Team mode on, Then it carries the goal and the squad roster, not the global Team header.
    const dir = tempDir()
    const harness = recordingHarness([fakeProfile({ id: 'claude', name: 'Claude Local' })])
    const instance = build(dir, harness.face)
    const team = instance.saveTeam({ name: 'Research', leadPreset: 'xundong' })
    instance.saveMember(team.id, { name: 'Scout', preset: 'xundong', brief: 'Reads the diff' })
    const run = await instance.runSquad({ teamId: team.id, goal: 'Review the change' })
    const roster = instance.teamContext(run.sessionId, true)
    expect(roster).toContain('Squad goal: Review the change')
    expect(roster).toContain('Members (1):')
    expect(roster).toContain('Start every member with agents_delegate whenever that tool is visible')
    expect(roster).toContain('Do not start a squad member with subagent or a per-harness tool directly')
    expect(roster).not.toContain('Agent Teams is enabled in this session')
  })
})
