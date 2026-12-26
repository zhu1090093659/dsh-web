import type { AgentsAskAnswerPayload, AgentsTransport } from '../src/client/host-api.ts'
import type { UnifiedAsk } from '../src/core/ask.ts'
import type { SessionListFace, SessionSummaryFace, SquadTeamSnapshot, SquadTeamSource } from '../src/client/team-source.ts'
import type {
  AgentsStateView,
  AgentsWorkspaceOption,
  DescribeRequestBody,
  HarnessAdapterInfo,
  HarnessDiscoveryResult,
  HarnessLiveQuery,
  HarnessLiveSessionView,
  HarnessOptionSet,
  HarnessProfile,
  HarnessProfileDraft,
  HarnessRunResponseBody,
  NativeLaunchRequestBody,
  NativeLaunchTarget,
  NativeLaunchResponseBody,
  NativeMirrorStatusView,
  MemberDefinition,
  MemberDraft,
  RunRecord,
  SquadDesignRequestBody,
  SquadDesignResponseBody,
  SquadRunRequestBody,
  TeamDefinition,
  TeamDraft,
} from '../src/protocol.ts'

export function teamOf(overrides: Partial<TeamDefinition> = {}): TeamDefinition {
  return {
    id: 'team-1',
    name: 'Squad one',
    description: 'Two reviewers and one builder',
    workspaceId: 'workspace-main',
    createdAt: 0,
    updatedAt: 0,
    members: [],
    ...overrides,
  }
}

export function memberOf(overrides: Partial<MemberDefinition> = {}): MemberDefinition {
  return {
    id: 'member-1',
    teamId: 'team-1',
    name: 'Reviewer',
    preset: 'standard',
    permission: 'read-only',
    model: 'deepseek/deepseek-v4',
    brief: 'Reviews the diff and names the risky parts before the build runs',
    createdAt: 0,
    updatedAt: 0,
    ...overrides,
  }
}

export function runOf(overrides: Partial<RunRecord> = {}): RunRecord {
  return {
    id: 'run-1',
    teamId: 'team-1',
    memberId: 'member-1',
    sessionId: 'session-1',
    createdAt: 0,
    status: 'running',
    ...overrides,
  }
}

export function squadRunOf(overrides: Partial<RunRecord> = {}): RunRecord {
  return {
    id: 'squad-run-1',
    teamId: 'team-1',
    sessionId: 'lead-session-1',
    createdAt: 1_000,
    status: 'running',
    kind: 'squad',
    goal: 'Ship the review notes',
    ...overrides,
  }
}

export function harnessOf(overrides: Partial<HarnessProfile> = {}): HarnessProfile {
  return {
    id: 'codex-cli',
    name: 'Codex CLI',
    adapter: 'codex',
    enabled: true,
    transport: 'local',
    createdAt: 0,
    updatedAt: 0,
    ...overrides,
  }
}

export function liveSessionOf(overrides: Partial<HarnessLiveSessionView> = {}): HarnessLiveSessionView {
  return {
    id: 'live-1',
    profileId: 'codex-cli',
    profileName: 'Codex CLI',
    adapter: 'codex',
    transport: 'local',
    cwd: '/repo',
    status: 'running',
    permissions: 'auto',
    createdAt: 0,
    updatedAt: 10,
    transcript: [],
    nextSeq: 0,
    canFollowUp: false,
    ...overrides,
  }
}

export function harnessAdapterOf(overrides: Partial<HarnessAdapterInfo> = {}): HarnessAdapterInfo {
  return {
    id: 'codex',
    label: 'Codex CLI',
    description: 'Runs the Codex CLI',
    defaultCommand: 'codex',
    defaultArgs: ['exec'],
    ...overrides,
  }
}

export function subagentCatalogOf(
  members: readonly {
    id: string
    label?: string
    name?: string
    mode?: 'one-shot' | 'continuable' | 'external' | 'unknown'
    createdAt?: number
  }[],
): Array<{ id: string; mode: string; createdAt: number; label?: string; name?: string }> {
  return members.map((member, index) => ({
    id: member.id,
    mode: member.mode ?? 'continuable',
    createdAt: member.createdAt ?? 1_700_000_000_000 + index,
    ...(member.label === undefined ? {} : { label: member.label }),
    ...(member.name === undefined ? {} : { name: member.name }),
  }))
}

export function stateOf(
  teams: TeamDefinition[],
  runs: RunRecord[] = [],
  presets?: readonly string[],
  workspaces?: readonly AgentsWorkspaceOption[],
): AgentsStateView {
  return {
    teams,
    runs,
    host: { ownerPid: 4242 },
    ...(presets === undefined ? {} : { presets }),
    ...(workspaces === undefined ? {} : { workspaces }),
  }
}

export interface FakeTransportConfig {
  state?: (read: number) => Promise<AgentsStateView>
  listAsks?: (read: number) => Promise<readonly UnifiedAsk[]>
  answerAsk?: (request: AgentsAskAnswerPayload) => Promise<{ readonly askId: string; readonly version: number }>
  run?: (teamId: string, memberId: string, firstMessage?: string, parentSessionId?: string) => Promise<RunRecord>
  runSquad?: (request: SquadRunRequestBody) => Promise<RunRecord>
  createTeam?: (draft: TeamDraft) => Promise<TeamDefinition>
  deleteTeam?: (teamId: string) => Promise<void>
  openSquadDesigner?: (request: SquadDesignRequestBody) => Promise<SquadDesignResponseBody>
  saveMember?: (teamId: string, member: MemberDraft) => Promise<TeamDefinition>
  deleteMember?: (teamId: string, memberId: string) => Promise<TeamDefinition>
  describe?: (request: DescribeRequestBody) => Promise<string>
  saveHarness?: (draft: HarnessProfileDraft) => Promise<HarnessProfile>
  deleteHarness?: (harnessId: string) => Promise<void>
  discoverHarnesses?: (signal?: AbortSignal) => Promise<HarnessDiscoveryResult[]>
  probeHarness?: (harnessId: string) => Promise<string>
  harnessRun?: (harnessId: string, firstMessage: string, parentSessionId?: string) => Promise<HarnessRunResponseBody>
  harnessLive?: (query: HarnessLiveQuery, signal?: AbortSignal) => Promise<{ sessions: HarnessLiveSessionView[] }>
  harnessMessage?: (id: string, text: string) => Promise<{ session: HarnessLiveSessionView }>
  harnessCancel?: (id: string) => Promise<{ session: HarnessLiveSessionView }>
  harnessPermission?: (id: string, requestId: string, optionId: string) => Promise<{ session: HarnessLiveSessionView }>
  harnessClose?: (id: string) => Promise<{ ok: true }>
  nativeLaunch?: (request: NativeLaunchRequestBody) => Promise<NativeLaunchResponseBody>
  nativeMirrorIds?: (signal?: AbortSignal) => Promise<{ sessionIds: string[] }>
  nativeMirrorPrompt?: (request: { localSessionId: string; text: string; requestId?: string; mode?: 'queue' | 'steer' }) => Promise<{ accepted: true }>
  nativeMirrorCancel?: (request: { localSessionId: string }) => Promise<{ accepted: true }>
  nativeMirrorPermission?: (request: { localSessionId: string; requestId: string; optionId: string }) => Promise<{ ok: true }>
  nativeMirrorStatus?: (request: { localSessionId: string; refresh?: boolean }) => Promise<NativeMirrorStatusView>
  nativeMirrorConfigure?: (request: { localSessionId: string; model?: string; reasoningEffort?: string; sessionMode?: string }) => Promise<{ status: NativeMirrorStatusView }>
  nativeMirrorSwitch?: (request: { localSessionId: string; target: NativeLaunchTarget; model?: string; reasoningEffort?: string }) => Promise<NativeLaunchResponseBody>
  harnessOptions?: (request: { harness: HarnessProfileDraft; model?: string; refresh?: boolean }, signal?: AbortSignal) => Promise<HarnessOptionSet>
  harnessConfigure?: (request: { id: string; model?: string; reasoningEffort?: string; sessionMode?: string }) => Promise<{ session: HarnessLiveSessionView }>
}

export interface FakeTransport extends AgentsTransport {
  readonly reads: number
  readonly askReads: number
  readonly askAnswers: readonly AgentsAskAnswerPayload[]
  readonly runs: number
  readonly squadRuns: number
  readonly squadRequests: readonly SquadRunRequestBody[]
  readonly squadDesignRequests: readonly SquadDesignRequestBody[]
  readonly teamSaves: readonly TeamDraft[]
  readonly describes: readonly DescribeRequestBody[]
  readonly harnessSaves: readonly HarnessProfileDraft[]
  readonly harnessDeletes: readonly string[]
  readonly harnessDiscoveries: number
  readonly harnessProbes: readonly string[]
  readonly runRequests: readonly { readonly teamId: string; readonly memberId: string; readonly firstMessage?: string; readonly parentSessionId?: string }[]
  readonly harnessRunRequests: readonly { readonly harnessId: string; readonly firstMessage: string; readonly parentSessionId?: string }[]
  readonly harnessLiveQueries: readonly HarnessLiveQuery[]
  readonly harnessMessages: readonly { readonly id: string; readonly text: string }[]
  readonly harnessCancels: readonly string[]
  readonly harnessPermissions: readonly { readonly id: string; readonly requestId: string; readonly optionId: string }[]
  readonly harnessCloses: readonly string[]
  readonly nativeLaunches: readonly NativeLaunchRequestBody[]
  readonly nativeMirrorPrompts: readonly { readonly localSessionId: string; readonly text: string; readonly requestId?: string; readonly mode?: 'queue' | 'steer' }[]
  readonly nativeMirrorCancels: readonly { readonly localSessionId: string }[]
  readonly nativeMirrorPermissions: readonly { readonly localSessionId: string; readonly requestId: string; readonly optionId: string }[]
}

export function fakeTransport(config: FakeTransportConfig): FakeTransport {
  let reads = 0
  let askReads = 0
  const askAnswers: AgentsAskAnswerPayload[] = []
  let runs = 0
  let squadRuns = 0
  const squadRequests: SquadRunRequestBody[] = []
  const squadDesignRequests: SquadDesignRequestBody[] = []
  const teamSaves: TeamDraft[] = []
  const describes: DescribeRequestBody[] = []
  const harnessSaves: HarnessProfileDraft[] = []
  const harnessDeletes: string[] = []
  let harnessDiscoveries = 0
  const harnessProbes: string[] = []
  const runRequests: Array<{ teamId: string; memberId: string; firstMessage?: string; parentSessionId?: string }> = []
  const harnessRunRequests: Array<{ harnessId: string; firstMessage: string; parentSessionId?: string }> = []
  const harnessLiveQueries: HarnessLiveQuery[] = []
  const harnessMessages: Array<{ id: string; text: string }> = []
  const harnessCancels: string[] = []
  const harnessPermissions: Array<{ id: string; requestId: string; optionId: string }> = []
  const harnessCloses: string[] = []
  const nativeLaunches: NativeLaunchRequestBody[] = []
  const nativeMirrorPrompts: Array<{ localSessionId: string; text: string; requestId?: string; mode?: 'queue' | 'steer' }> = []
  const nativeMirrorCancels: Array<{ localSessionId: string }> = []
  const nativeMirrorPermissions: Array<{ localSessionId: string; requestId: string; optionId: string }> = []
  const missing = (route: string): never => { throw new Error(route + ' is not configured in this fake') }
  return {
    get reads(): number { return reads },
    get askReads(): number { return askReads },
    get askAnswers(): readonly AgentsAskAnswerPayload[] { return askAnswers },
    get runs(): number { return runs },
    get squadRuns(): number { return squadRuns },
    get squadRequests(): readonly SquadRunRequestBody[] { return squadRequests },
    get squadDesignRequests(): readonly SquadDesignRequestBody[] { return squadDesignRequests },
    get teamSaves(): readonly TeamDraft[] { return teamSaves },
    get describes(): readonly DescribeRequestBody[] { return describes },
    get harnessSaves(): readonly HarnessProfileDraft[] { return harnessSaves },
    get harnessDeletes(): readonly string[] { return harnessDeletes },
    get harnessDiscoveries(): number { return harnessDiscoveries },
    get harnessProbes(): readonly string[] { return harnessProbes },
    get runRequests(): readonly { readonly teamId: string; readonly memberId: string; readonly firstMessage?: string; readonly parentSessionId?: string }[] { return runRequests },
    get harnessRunRequests(): readonly { readonly harnessId: string; readonly firstMessage: string; readonly parentSessionId?: string }[] { return harnessRunRequests },
    get harnessLiveQueries(): readonly HarnessLiveQuery[] { return harnessLiveQueries },
    get harnessMessages(): readonly { readonly id: string; readonly text: string }[] { return harnessMessages },
    get harnessCancels(): readonly string[] { return harnessCancels },
    get harnessPermissions(): readonly { readonly id: string; readonly requestId: string; readonly optionId: string }[] { return harnessPermissions },
    get harnessCloses(): readonly string[] { return harnessCloses },
    get nativeLaunches(): readonly NativeLaunchRequestBody[] { return nativeLaunches },
    get nativeMirrorPrompts(): readonly { readonly localSessionId: string; readonly text: string; readonly requestId?: string; readonly mode?: 'queue' | 'steer' }[] { return nativeMirrorPrompts },
    get nativeMirrorCancels(): readonly { readonly localSessionId: string }[] { return nativeMirrorCancels },
    get nativeMirrorPermissions(): readonly { readonly localSessionId: string; readonly requestId: string; readonly optionId: string }[] { return nativeMirrorPermissions },
    async state(_signal?: AbortSignal): Promise<AgentsStateView> {
      reads += 1
      return config.state === undefined ? stateOf([]) : config.state(reads)
    },
    async listAsks(_signal?: AbortSignal): Promise<readonly UnifiedAsk[]> {
      askReads += 1
      return config.listAsks === undefined ? [] : config.listAsks(askReads)
    },
    async answerAsk(request: AgentsAskAnswerPayload): Promise<{ readonly askId: string; readonly version: number }> {
      askAnswers.push(request)
      return config.answerAsk === undefined ? { askId: request.askId, version: request.version } : config.answerAsk(request)
    },
    async run(teamId: string, memberId: string, firstMessage?: string, parentSessionId?: string): Promise<RunRecord> {
      runs += 1
      runRequests.push({
        teamId,
        memberId,
        ...(firstMessage === undefined ? {} : { firstMessage }),
        ...(parentSessionId === undefined ? {} : { parentSessionId }),
      })
      return config.run === undefined ? missing('run') : config.run(teamId, memberId, firstMessage, parentSessionId)
    },
    async runSquad(request: SquadRunRequestBody): Promise<RunRecord> {
      squadRuns += 1
      squadRequests.push(request)
      return config.runSquad === undefined ? missing('runSquad') : config.runSquad(request)
    },
    async openSquadDesigner(request: SquadDesignRequestBody): Promise<SquadDesignResponseBody> {
      squadDesignRequests.push(request)
      return config.openSquadDesigner === undefined ? missing('openSquadDesigner') : config.openSquadDesigner(request)
    },
    async createTeam(draft: TeamDraft): Promise<TeamDefinition> {
      teamSaves.push(draft)
      return config.createTeam === undefined ? missing('createTeam') : config.createTeam(draft)
    },
    async deleteTeam(teamId: string): Promise<void> {
      return config.deleteTeam === undefined ? missing('deleteTeam') : config.deleteTeam(teamId)
    },
    async saveMember(teamId: string, member: MemberDraft): Promise<TeamDefinition> {
      return config.saveMember === undefined ? missing('saveMember') : config.saveMember(teamId, member)
    },
    async deleteMember(teamId: string, memberId: string): Promise<TeamDefinition> {
      return config.deleteMember === undefined ? missing('deleteMember') : config.deleteMember(teamId, memberId)
    },
    async describe(request: DescribeRequestBody): Promise<string> {
      describes.push(request)
      return config.describe === undefined ? missing('describe') : config.describe(request)
    },
    async saveHarness(draft: HarnessProfileDraft): Promise<HarnessProfile> {
      harnessSaves.push(draft)
      return config.saveHarness === undefined ? missing('saveHarness') : config.saveHarness(draft)
    },
    async deleteHarness(harnessId: string): Promise<void> {
      harnessDeletes.push(harnessId)
      return config.deleteHarness === undefined ? missing('deleteHarness') : config.deleteHarness(harnessId)
    },
    async discoverHarnesses(signal?: AbortSignal): Promise<HarnessDiscoveryResult[]> {
      harnessDiscoveries += 1
      return config.discoverHarnesses === undefined ? [] : config.discoverHarnesses(signal)
    },
    async probeHarness(harnessId: string): Promise<string> {
      harnessProbes.push(harnessId)
      return config.probeHarness === undefined ? missing('probeHarness') : config.probeHarness(harnessId)
    },
    async harnessRun(harnessId: string, firstMessage: string, parentSessionId?: string): Promise<HarnessRunResponseBody> {
      harnessRunRequests.push({
        harnessId,
        firstMessage,
        ...(parentSessionId === undefined ? {} : { parentSessionId }),
      })
      return config.harnessRun === undefined ? missing('harnessRun') : config.harnessRun(harnessId, firstMessage, parentSessionId)
    },
    async harnessLive(query: HarnessLiveQuery, signal?: AbortSignal): Promise<{ sessions: HarnessLiveSessionView[] }> {
      harnessLiveQueries.push(query)
      return config.harnessLive === undefined ? { sessions: [] } : config.harnessLive(query, signal)
    },
    async harnessMessage(id: string, text: string): Promise<{ session: HarnessLiveSessionView }> {
      harnessMessages.push({ id, text })
      return config.harnessMessage === undefined ? missing('harnessMessage') : config.harnessMessage(id, text)
    },
    async harnessCancel(id: string): Promise<{ session: HarnessLiveSessionView }> {
      harnessCancels.push(id)
      return config.harnessCancel === undefined ? missing('harnessCancel') : config.harnessCancel(id)
    },
    async harnessPermission(id: string, requestId: string, optionId: string): Promise<{ session: HarnessLiveSessionView }> {
      harnessPermissions.push({ id, requestId, optionId })
      return config.harnessPermission === undefined ? missing('harnessPermission') : config.harnessPermission(id, requestId, optionId)
    },
    async harnessClose(id: string): Promise<{ ok: true }> {
      harnessCloses.push(id)
      return config.harnessClose === undefined ? missing('harnessClose') : config.harnessClose(id)
    },
    async nativeLaunch(request: NativeLaunchRequestBody): Promise<NativeLaunchResponseBody> {
      nativeLaunches.push(request)
      return config.nativeLaunch === undefined ? missing('nativeLaunch') : config.nativeLaunch(request)
    },
    async nativeMirrorIds(signal?: AbortSignal): Promise<{ sessionIds: string[] }> {
      return config.nativeMirrorIds === undefined ? { sessionIds: [] } : config.nativeMirrorIds(signal)
    },
    async nativeMirrorPrompt(request: { localSessionId: string; text: string; requestId?: string; mode?: 'queue' | 'steer' }): Promise<{ accepted: true }> {
      nativeMirrorPrompts.push(request)
      return config.nativeMirrorPrompt === undefined ? { accepted: true } : config.nativeMirrorPrompt(request)
    },
    async nativeMirrorCancel(request: { localSessionId: string }): Promise<{ accepted: true }> {
      nativeMirrorCancels.push(request)
      return config.nativeMirrorCancel === undefined ? { accepted: true } : config.nativeMirrorCancel(request)
    },
    async nativeMirrorPermission(request: { localSessionId: string; requestId: string; optionId: string }): Promise<{ ok: true }> {
      nativeMirrorPermissions.push(request)
      return config.nativeMirrorPermission === undefined ? { ok: true } : config.nativeMirrorPermission(request)
    },
    async nativeMirrorStatus(request: { localSessionId: string; refresh?: boolean }): Promise<NativeMirrorStatusView> {
      if (config.nativeMirrorStatus !== undefined) return await config.nativeMirrorStatus(request)
      return { localSessionId: request.localSessionId, title: '', profileName: '', status: 'idle', running: false }
    },
    async nativeMirrorConfigure(request: { localSessionId: string; model?: string; reasoningEffort?: string; sessionMode?: string }): Promise<{ status: NativeMirrorStatusView }> {
      return config.nativeMirrorConfigure === undefined ? { status: { localSessionId: request.localSessionId, title: '', profileName: '', status: 'idle', running: false } } : config.nativeMirrorConfigure(request)
    },
    async nativeMirrorSwitch(request: { localSessionId: string; target: NativeLaunchTarget; model?: string; reasoningEffort?: string }): Promise<NativeLaunchResponseBody> {
      return config.nativeMirrorSwitch === undefined ? { sessionId: request.localSessionId, mirror: true } : config.nativeMirrorSwitch(request)
    },
    async harnessOptions(request: { harness: HarnessProfileDraft; model?: string; refresh?: boolean }, signal?: AbortSignal): Promise<HarnessOptionSet> {
      return config.harnessOptions === undefined ? { models: [], efforts: [], modes: [], agents: [], authMethods: [], cliProfiles: [] } : config.harnessOptions(request, signal)
    },
    async harnessConfigure(request: { id: string; model?: string; reasoningEffort?: string; sessionMode?: string }): Promise<{ session: HarnessLiveSessionView }> {
      if (config.harnessConfigure !== undefined) return await config.harnessConfigure(request)
      throw new Error('harnessConfigure is not configured in this fake')
    },
  }
}

export interface FakeTeamSource extends SquadTeamSource {
  readonly watches: readonly string[]
  readonly watchers: number
  publish(snapshot: SquadTeamSnapshot): void
}

export function fakeTeamSource(initial: SquadTeamSnapshot | undefined): FakeTeamSource {
  const watches: string[] = []
  let listeners: Array<(snapshot: SquadTeamSnapshot) => void> = []
  let current = initial
  return {
    kind: 'catalog',
    get watches(): readonly string[] { return watches },
    get watchers(): number { return listeners.length },
    watch(sessionId: string, onChange: (snapshot: SquadTeamSnapshot) => void): () => void {
      watches.push(sessionId)
      if (current !== undefined) onChange(current)
      listeners = [...listeners, onChange]
      return () => { listeners = listeners.filter(candidate => candidate !== onChange) }
    },
    publish(snapshot: SquadTeamSnapshot): void {
      current = snapshot
      for (const listener of listeners) listener(snapshot)
    },
  }
}

export interface FakeSessionList extends SessionListFace {
  set(sessionId: string, values: Readonly<Record<string, unknown>>): void
}

export function sessionListOf(
  initial: Readonly<Record<string, Readonly<Record<string, unknown>>>> = {},
  byId: Readonly<Record<string, SessionSummaryFace>> = {},
): FakeSessionList {
  const bySession: Record<string, { values: Readonly<Record<string, unknown>> }> = {}
  for (const [sessionId, values] of Object.entries(initial)) bySession[sessionId] = { values }
  let listeners: Array<() => void> = []
  return {
    getSnapshot() {
      return { projectionsBySession: bySession, byId }
    },
    subscribe(listener: () => void): () => void {
      listeners = [...listeners, listener]
      return () => { listeners = listeners.filter(candidate => candidate !== listener) }
    },
    set(sessionId: string, values: Readonly<Record<string, unknown>>): void {
      bySession[sessionId] = { values }
      for (const listener of listeners) listener()
    },
  }
}
