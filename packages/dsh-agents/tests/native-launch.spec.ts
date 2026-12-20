import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { Workspace } from '@deepseek-ai/dsh-workspace/types'
import { AgentsHostService } from '../src/host/service.ts'
import type { MemberRunGateway } from '../src/host/run-gateway.ts'
import type { WorkspaceRegistryFace } from '../src/host/run-gateway.ts'
import { memberBriefFor } from '../src/host/member-prompt.ts'
import { NativeLaunchCoordinator } from '../src/host/native-launch.ts'
import type { NativeAgentMirror } from '../src/host/native-mirror.ts'
import type { HarnessHostFace } from '../src/host/harness-service.ts'
import { HARNESS_PROMPT_MAX_LENGTH, type HarnessProfile, type NativeLaunchRequestBody } from '../src/protocol.ts'
import { AgentsError } from '../src/core/errors.ts'

const roots: string[] = []
const services: AgentsHostService[] = []

afterEach(() => {
  while (services.length > 0) services.pop()?.dispose()
  while (roots.length > 0) {
    const dir = roots.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
  }
})

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-agents-native-launch-'))
  roots.push(dir)
  return dir
}

function makeGateway() {
  let seq = 0
  const creates: Array<{ workspaceId?: string; cwd?: string; agentPreset?: string }> = []
  const renames: Array<{ sessionId: string; title: string }> = []
  const permissions: Array<{ sessionId: string; permission: string }> = []
  const models: Array<{ sessionId: string; model: string; effort?: string }> = []
  const gateway: MemberRunGateway = {
    listPresets: async () => [{ id: 'liangshen' }, { id: 'standard' }],
    createSession: async (input) => {
      creates.push(input)
      seq += 1
      return { sessionId: 'dsh-session-' + String(seq) }
    },
    renameSession: async (sessionId, title) => { renames.push({ sessionId, title }) },
    applyPermission: async (sessionId, permission) => { permissions.push({ sessionId, permission }) },
    selectModel: async (sessionId, route, effort) => {
      models.push({ sessionId, model: (route.provider !== undefined ? route.provider + '/' : '') + route.model, ...(effort === undefined ? {} : { effort }) })
    },
    prompt: async () => undefined,
  }
  return { gateway, creates, renames, permissions, models }
}

function harnessFaceWith(profiles: HarnessProfile[]): HarnessHostFace {
  return {
    profiles: () => profiles,
    get: (id: string) => profiles.find(profile => profile.id === id),
    adapterInfos: () => [],
    adapterLabel: (adapter: string) => adapter === 'claude-code' ? 'Claude Code' : adapter,
    toolNameFor: (profile: HarnessProfile) => 'subagent_' + profile.id,
    onChange: () => () => {},
    sshHosts: () => [],
    startRun: async () => { throw new Error('unused') },
    probe: async () => '',
    save: () => { throw new Error('unused') },
    delete: () => undefined,
  } as unknown as HarnessHostFace
}

function setup(profiles: HarnessProfile[] = []) {
  const { gateway, creates, renames, permissions, models } = makeGateway()
  const workspaces: WorkspaceRegistryFace = {
    list: () => [{ id: 'ws-team', title: 'Team repo', path: '/repos/team' } as unknown as Workspace],
  }
  const squadRunsSeen: string[] = []
  const dir = tempDir()
  const service = new AgentsHostService({
    dir,
    gateway,
    workspaces: () => workspaces,
    now: (() => { let t = 1_000; return () => { t += 1; return t } })(),
    idFactory: (() => { let n = 0; return () => 'run-id-' + String(++n) })(),
    onSquadRun: (run) => { squadRunsSeen.push(run.id) },
  })
  services.push(service)
  const mirrorOpens: Array<{ title: string; baseCwd: string; firstPromptPrefix?: string }> = []
  const mirrorPrompts: Array<{ localSessionId: string; text: string }> = []
  const mirrorDiscards: string[] = []
  let failMirrorPrompt = false
  const fakeMirror = {
    isMirror: () => false,
    open: async (input: { title: string; baseCwd: string; firstPromptPrefix?: string }) => {
      mirrorOpens.push(input)
      return { sessionId: 'mirror-local-' + String(mirrorOpens.length) }
    },
    prompt: async (input: { localSessionId: string; text: string }) => {
      mirrorPrompts.push(input)
      if (failMirrorPrompt) throw new Error('CLI rejected first prompt')
      return { accepted: true as const }
    },
    discard: async (localSessionId: string) => {
      mirrorDiscards.push(localSessionId)
    },
  } as unknown as NativeAgentMirror
  const coordinator = new NativeLaunchCoordinator({ service, harness: harnessFaceWith(profiles), mirror: fakeMirror })
  return {
    service, coordinator, creates, renames, permissions, models, squadRunsSeen, mirrorOpens, mirrorPrompts, mirrorDiscards,
    setFailMirrorPrompt: (value: boolean) => { failMirrorPrompt = value },
  }
}

async function errorCodeOf(promise: Promise<unknown>): Promise<string | undefined> {
  try {
    await promise
    return undefined
  } catch (error) {
    return error instanceof AgentsError ? error.code : 'unexpected'
  }
}

describe('native launch coordinator', () => {
  it('user launching a DSH squad member from the model menu gets a pinned DSH session with its brief and auto title', async () => {
    // Given a squad with a DSH member pinned to a preset, permission, model and brief
    const { service, coordinator, creates, renames, permissions, models } = setup()
    const team = service.saveTeam({ name: '协作反馈' })
    const withMember = service.saveMember(team.id, { name: 'lark协作agent', preset: 'liangshen', permission: 'workspace-write', model: 'magpie/deepseek-v4.1', reasoningEffort: 'max', brief: '只处理飞书反馈' })
    const memberId = withMember.members[0]!.id
    // When the operator launches that member with the current session cwd
    const request: NativeLaunchRequestBody = { target: { kind: 'member', teamId: team.id, memberId }, cwd: '/current/repo' }
    const result = await coordinator.launch(request)
    // Then a native DSH session (not a mirror) is created with member pins and brief injection, without a manual title
    expect(result).toEqual({ sessionId: 'dsh-session-1', mirror: false })
    expect(creates).toEqual([{ cwd: '/current/repo', agentPreset: 'liangshen' }])
    expect(renames).toEqual([])
    expect(permissions).toEqual([{ sessionId: 'dsh-session-1', permission: 'workspace-write' }])
    expect(models).toEqual([{ sessionId: 'dsh-session-1', model: 'magpie/deepseek-v4.1', effort: 'max' }])
    expect(memberBriefFor({ agent: { id: result.sessionId } }, service.promptView())).toBe('只处理飞书反馈')
  })

  it('user launching a whole DSH squad from the model menu starts a Team-enabled Lead session with roster context', async () => {
    // Given a squad with a lead preset and two members
    const { service, coordinator, creates, renames, squadRunsSeen } = setup()
    const team = service.saveTeam({ name: '发布小队', leadPreset: 'liangshen', workspaceId: 'ws-team' })
    service.saveMember(team.id, { name: '事实审查' })
    service.saveMember(team.id, { name: 'SEO 审查' })
    // When the operator launches the whole squad
    const result = await coordinator.launch({ target: { kind: 'squad', teamId: team.id }, cwd: '/ignored/current' })
    // Then the Lead session uses the pinned workspace, no manual title, Team-mode run hook and squad roster context
    expect(result).toEqual({ sessionId: 'dsh-session-1', mirror: false })
    expect(creates).toEqual([{ workspaceId: 'ws-team', agentPreset: 'liangshen' }])
    expect(renames).toEqual([])
    expect(squadRunsSeen).toHaveLength(1)
    expect(squadRunsSeen).toEqual(service.state.runs.map(run => run.id))
    expect(service.squadContext(result.sessionId)).toContain('事实审查')
    expect(service.squadContext(result.sessionId)).toContain('SEO 审查')
  })

  it('user launching a harness-bound member or a harness Lead gets a native mirror carrying its brief prefix', async () => {
    // Given a harness profile bound to a squad member and to a squad Lead
    const claude = { id: 'claude', name: 'Claude', adapter: 'claude-code', enabled: true, transport: 'local' as const, createdAt: 1, updatedAt: 1 }
    const { service, coordinator, mirrorOpens } = setup([claude])
    const team = service.saveTeam({ name: '外部小队' })
    const withMember = service.saveMember(team.id, { name: '外部审查', harness: 'claude', brief: '只读审查补丁' })
    const memberId = withMember.members[0]!.id
    service.saveTeam({ id: team.id, name: '外部小队', leadHarness: 'claude' })
    // When the operator launches the harness member with an initial message and later the harness Lead
    const memberResult = await coordinator.launch({ target: { kind: 'member', teamId: team.id, memberId }, cwd: '/current/repo', firstMessage: '看这里' })
    const leadResult = await coordinator.launch({ target: { kind: 'squad', teamId: team.id }, cwd: '/current/repo' })
    // Then both open native mirror sessions carrying their respective brief prefixes
    expect(memberResult).toEqual({ sessionId: 'mirror-local-1', mirror: true })
    expect(leadResult).toEqual({ sessionId: 'mirror-local-2', mirror: true })
    expect(mirrorOpens[0]).toMatchObject({ title: '外部小队 / 外部审查', baseCwd: '/current/repo', firstPromptPrefix: '只读审查补丁' })
    expect(mirrorOpens[1]?.firstPromptPrefix).toContain('You lead the agent squad "外部小队"')
  })

  it('user first prompt on a session-bound harness launches mirror on that same session id without opening a new one', async () => {
    // Given a coordinator with a session-bound mirror fake and an existing session id
    const claude = { id: 'claude', name: 'Claude', adapter: 'claude-code', enabled: true, transport: 'local' as const, createdAt: 1, updatedAt: 1 }
    const { service } = setup([claude])
    const openedOn: string[] = []
    const sent: Array<{ localSessionId: string; text: string; requestId?: string }> = []
    const newOpens: string[] = []
    const fakeMirror = {
      isMirror: () => false,
      openOnExistingSession: async (input: { sessionId: string }) => { openedOn.push(input.sessionId); return { sessionId: input.sessionId } },
      open: async () => { newOpens.push('new'); return { sessionId: 'other' } },
      prompt: async (input: { localSessionId: string; text: string; requestId?: string }) => { sent.push(input); return { accepted: true as const } },
    } as unknown as NativeAgentMirror
    const coordinator = new NativeLaunchCoordinator({ service, harness: harnessFaceWith([claude]), mirror: fakeMirror })
    // When first prompt arrives with the current session id bound to claude
    const result = await coordinator.launch({ target: { kind: 'harness', harnessId: 'claude' }, sessionId: 'hero-same-1', firstMessage: '你好', requestId: 'req-77' })
    // Then mirror runs on the exact same session id and first prompt carries requestId
    expect(result).toEqual({ sessionId: 'hero-same-1', mirror: true })
    expect(openedOn).toEqual(['hero-same-1'])
    expect(newOpens).toEqual([])
    expect(sent).toEqual([{ localSessionId: 'hero-same-1', text: '你好', requestId: 'req-77' }])
  })

  it('user first prompt on a session-bound DSH member prepares the same session with brief and pins without creating a session', async () => {
    // Given a real DSH member with brief and preset pin and an applyPreset recorder
    const { service, creates, permissions } = setup()
    const team = service.saveTeam({ name: '绑定小队' })
    const withMember = service.saveMember(team.id, { name: '简报成员', preset: 'liangshen', permission: 'workspace-write', brief: '成员专属简报' })
    const memberId = withMember.members[0]!.id
    const presetsApplied: string[] = []
    const fakeMirror = { isMirror: () => false, openOnExistingSession: async () => { throw new Error('unexpected mirror open') } } as unknown as NativeAgentMirror
    const coordinator = new NativeLaunchCoordinator({ service, mirror: fakeMirror, applyPreset: async (_sid, presetId) => { presetsApplied.push(presetId) } })
    // When first prompt prepares the current session id
    const result = await coordinator.launch({ target: { kind: 'member', teamId: team.id, memberId }, sessionId: 'hero-dsh-9', firstMessage: '开始' })
    // Then no new session is created, preset/permission apply to current session, brief seam serves this session
    expect(result).toEqual({ sessionId: 'hero-dsh-9', mirror: false })
    expect(creates).toEqual([])
    expect(presetsApplied).toEqual(['liangshen'])
    expect(permissions).toEqual([{ sessionId: 'hero-dsh-9', permission: 'workspace-write' }])
    expect(memberBriefFor({ agent: { id: 'hero-dsh-9' } }, service.promptView())).toBe('成员专属简报')
  })

  it('operator launching an unknown target or a disabled harness gets a named refusal without opening anything', async () => {
    // Given a disabled harness profile and a coordinator
    const disabled = { id: 'off', name: 'Off', adapter: 'claude-code', enabled: false, transport: 'local' as const, createdAt: 1, updatedAt: 1 }
    const { coordinator, mirrorOpens, creates } = setup([disabled])
    // When launching a disabled harness or a missing member
    const disabledCode = await errorCodeOf(coordinator.launch({ target: { kind: 'harness', harnessId: 'off' } }))
    const missingCode = await errorCodeOf(coordinator.launch({ target: { kind: 'member', teamId: 'ghost', memberId: 'm' } }))
    // Then both fail with named codes and create no session
    expect(disabledCode).toBe('harness-disabled')
    expect(missingCode).toBe('team-not-found')
    expect(mirrorOpens).toEqual([])
    expect(creates).toEqual([])
  })

  it('user launching a harness member, harness Lead or harness with oversized composed first prompt refuses before opening a mirror', async () => {
    // Given a harness profile bound to a brief-carrying member and a Lead with member briefs
    const claude = { id: 'claude', name: 'Claude', adapter: 'claude-code', enabled: true, transport: 'local' as const, createdAt: 1, updatedAt: 1 }
    const { service, coordinator, mirrorOpens, mirrorPrompts, mirrorDiscards } = setup([claude])
    const team = service.saveTeam({ name: '简报小队', leadHarness: 'claude' })
    const withMember = service.saveMember(team.id, { name: '长简报成员', harness: 'claude', brief: 'B'.repeat(200) })
    const memberId = withMember.members[0]!.id
    const nearCap = 'x'.repeat(HARNESS_PROMPT_MAX_LENGTH - 50)
    // When launching each branch with a firstMessage that overflows once its brief prefix is prepended
    const memberCode = await errorCodeOf(coordinator.launch({ target: { kind: 'member', teamId: team.id, memberId }, firstMessage: nearCap }))
    const squadCode = await errorCodeOf(coordinator.launch({ target: { kind: 'squad', teamId: team.id }, firstMessage: nearCap }))
    const harnessCode = await errorCodeOf(coordinator.launch({ target: { kind: 'harness', harnessId: 'claude' }, firstMessage: 'x'.repeat(HARNESS_PROMPT_MAX_LENGTH + 1) }))
    // Then all three fail with invalid-request before mirror.open, mirror.prompt or discard is ever called
    expect([memberCode, squadCode, harnessCode]).toEqual(['invalid-request', 'invalid-request', 'invalid-request'])
    expect(mirrorOpens).toEqual([])
    expect(mirrorPrompts).toEqual([])
    expect(mirrorDiscards).toEqual([])
  })

  it('user launching a mirror with firstMessage calls mirror.discard on prompt failure and rethrows original failure', async () => {
    // Given a coordinator whose mirror opens but first prompt delivery fails
    const claude = { id: 'claude', name: 'Claude', adapter: 'claude-code', enabled: true, transport: 'local' as const, createdAt: 1, updatedAt: 1 }
    const { coordinator, mirrorOpens, mirrorDiscards, setFailMirrorPrompt } = setup([claude])
    setFailMirrorPrompt(true)
    // When launching the harness with a firstMessage
    const message = await coordinator.launch({ target: { kind: 'harness', harnessId: 'claude' }, firstMessage: '首条消息' }).then(() => 'resolved', (error: unknown) => (error as Error).message)
    // Then discard rolled back the opened session and original failure was rethrown
    expect(message).toBe('CLI rejected first prompt')
    expect(mirrorOpens).toHaveLength(1)
    expect(mirrorDiscards).toEqual(['mirror-local-1'])
  })
})
