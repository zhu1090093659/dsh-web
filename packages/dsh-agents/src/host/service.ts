import { join } from 'node:path'
import { AgentsError, isAgentsError } from '../core/errors.ts'
import { applyMemberDraft, applyTeamDraft, createMember, createTeam, findMember, findTeam, sortTeams, touchTeam, withHarnessOverrides } from '../core/definition.ts'
import { parseModelPin } from '../core/model-pin.ts'
import { AgentsLedger, AGENTS_LEDGER_FILE, AGENTS_LEDGER_LOCK_FILE, RUN_HISTORY_LIMIT, type AgentsLedgerData } from './ledger.ts'
import { agentsHomeDirectory } from './home.ts'
import { DescribeError, type SquadDescriber } from './describe.ts'
import { DiscoveryCache } from './discovery-cache.ts'
import { loadOfferedModelCatalog, preferredModelRoute, type AgentsModelCatalog } from './model-catalog.ts'
import { loadOfferedPresets, listOfferedWorkspaces, resolvePinnedPreset, workspaceRowDirectory, type MemberRunGateway, type WorkspaceRegistryFace } from './run-gateway.ts'
import { harnessLeadPrompt, squadContextText, squadRunFor, teamAgentsContextText, type SquadHarnessInfo, type TeamHarnessInfo } from './squad.ts'
import type { HarnessHostFace } from './harness-service.ts'
import type { HarnessTurnOutcome } from './harness-driver.ts'
import type { HarnessRunHandle } from './harness-runner.ts'
import { HARNESS_PROMPT_MAX_LENGTH } from '../protocol.ts'
import type {
  AgentsStateView,
  HarnessDiscoveryResult,
  DescribeRequestBody,
  HarnessAdapterInfo,
  HarnessLiveQuery,
  HarnessLiveSessionView,
  HarnessProfile,
  HarnessOptionSet,
  HarnessProfileDraft,
  HarnessRuntimePatch,
  HarnessRunResponseBody,
  MemberDefinition,
  MemberDraft,
  RunRecord,
  RunRequestBody,
  SquadDesignRequestBody,
  SquadDesignResponseBody,
  SquadRunRequestBody,
  TeamDefinition,
  TeamDraft,
} from '../protocol.ts'

export interface HarnessRunOrigin {
  /** DSH session whose tool call started this run, when one did. */
  parentSessionId?: string
  /** Tool call id inside that session, so the native tool card can attach live progress. */
  callId?: string
}

export interface AgentsHostServiceOptions {
  dir?: string
  gateway: MemberRunGateway
  /** Resolve per call because the Host registry activates after this row. */
  workspaces?: () => WorkspaceRegistryFace | undefined
  /** Runs after the squad record is durable and before the Lead prompt. */
  onSquadRun?: (run: RunRecord) => void
  describer?: SquadDescriber
  /** Harness profiles and runners; absence keeps the squad domain harness-free. */
  harness?: HarnessHostFace
  now?: () => number
  idFactory?: () => string
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

const RUN_FAILURE_MAX_LENGTH = 2_000
export const AGENTS_DISCOVERY_CACHE_TTL_MS = 30_000

function boundFailure(text: string): string {
  return text.length <= RUN_FAILURE_MAX_LENGTH ? text : text.slice(0, RUN_FAILURE_MAX_LENGTH) + '...'
}

/** The harness receives the member brief and the first message as one task text. */
export function harnessMemberPrompt(member: MemberDefinition, firstMessage: string | undefined): string | undefined {
  const parts: string[] = []
  const brief = member.brief?.trim()
  if (brief !== undefined && brief !== '') parts.push(brief)
  const message = firstMessage?.trim()
  if (message !== undefined && message !== '') parts.push(message)
  return parts.length === 0 ? undefined : parts.join('\n\n')
}

/** Keep a ledger failure and refuse every operation without touching the bytes. */
export class AgentsHostService {
  private readonly gateway: MemberRunGateway
  private readonly workspaces: (() => WorkspaceRegistryFace | undefined) | undefined
  private readonly onSquadRun: ((run: RunRecord) => void) | undefined
  private readonly describer: SquadDescriber | undefined
  private readonly harness: HarnessHostFace | undefined
  private readonly presetsCache: DiscoveryCache<readonly string[] | undefined>
  private readonly catalogCache: DiscoveryCache<AgentsModelCatalog | undefined>
  private readonly now: () => number
  private readonly idFactory: () => string
  private readonly directory: string
  private readonly ledger: AgentsLedger | undefined
  private readonly failure: Error | undefined
  private runOrder: string[] = []

  constructor(options: AgentsHostServiceOptions) {
    const now = options.now ?? Date.now
    this.gateway = options.gateway
    this.workspaces = options.workspaces
    this.onSquadRun = options.onSquadRun
    this.describer = options.describer
    this.harness = options.harness
    this.presetsCache = new DiscoveryCache({ ttlMs: AGENTS_DISCOVERY_CACHE_TTL_MS, now })
    this.catalogCache = new DiscoveryCache({ ttlMs: AGENTS_DISCOVERY_CACHE_TTL_MS, now })
    this.now = now
    this.idFactory = options.idFactory ?? (() => crypto.randomUUID())
    this.directory = options.dir ?? agentsHomeDirectory()
    try {
      this.ledger = AgentsLedger.open({ dir: this.directory, now: this.now })
    } catch (error) {
      this.ledger = undefined
      this.failure = isAgentsError(error) ? error : new AgentsError('ledger-corrupt', describe(error))
    }
    if (this.ledger !== undefined) this.seedRunOrder()
  }

  private seedRunOrder(): void {
    const ledger = this.ledger
    if (ledger === undefined) return
    const data = ledger.snapshot()
    const initial = [...ledger.snapshotHarnessRuns(), ...data.runs].sort((a, b) => b.createdAt - a.createdAt)
    this.runOrder = initial.slice(0, RUN_HISTORY_LIMIT).map(run => run.id)
  }

  private trackRun(runId: string): void {
    this.runOrder = [runId, ...this.runOrder.filter(id => id !== runId)].slice(0, RUN_HISTORY_LIMIT)
  }

  private prependHarnessRun(run: RunRecord): void {
    this.requireLedger().mutateHarnessRuns((runs) => {
      const index = runs.findIndex(candidate => candidate.id === run.id)
      if (index >= 0) runs.splice(index, 1)
      runs.unshift(structuredClone(run))
    })
    this.trackRun(run.id)
  }

  private combinedRuns(dshRuns: readonly RunRecord[]): RunRecord[] {
    const harnessRuns = this.ledger === undefined ? [] : this.ledger.snapshotHarnessRuns()
    const byId = new Map<string, RunRecord>()
    for (const run of harnessRuns) byId.set(run.id, run)
    for (const run of dshRuns) byId.set(run.id, run)
    const ordered: RunRecord[] = []
    const seen = new Set<string>()
    for (const id of this.runOrder) {
      const run = byId.get(id)
      if (run !== undefined && !seen.has(id)) {
        seen.add(id)
        ordered.push(run)
      }
    }
    for (const run of byId.values()) {
      if (!seen.has(run.id)) {
        seen.add(run.id)
        ordered.push(run)
      }
    }
    return ordered.slice(0, RUN_HISTORY_LIMIT)
  }

  get ledgerFile(): string {
    return this.ledger?.file ?? join(this.directory, AGENTS_LEDGER_FILE)
  }

  get lockFile(): string {
    return this.ledger?.lockFile ?? join(this.directory, AGENTS_LEDGER_LOCK_FILE)
  }

  get ownerPid(): number {
    return this.ledger?.ownerPid ?? process.pid
  }

  get state(): AgentsStateView {
    const data = this.requireLedger().snapshot()
    return { teams: sortTeams(data.teams), runs: this.combinedRuns(data.runs), host: { ownerPid: this.ownerPid } }
  }

  /** Omit unavailable preset, model and workspace fields; empty lists would claim none exist. */
  async stateView(): Promise<AgentsStateView> {
    const state = this.state
    const [presets, catalog] = await Promise.all([this.offeredPresets(), this.offeredModelCatalog()])
    const workspaces = listOfferedWorkspaces(this.workspaces?.())
    const harnesses = this.harnessState()
    const sshHosts = this.harness?.sshHosts()
    return {
      ...state,
      ...(presets === undefined ? {} : { presets }),
      ...(workspaces === undefined ? {} : { workspaces }),
      ...(catalog === undefined ? {} : { models: catalog.models }),
      ...(catalog === undefined || catalog.efforts.length === 0 ? {} : { efforts: catalog.efforts }),
      ...harnesses,
      ...(sshHosts === undefined ? {} : { sshHosts }),
    }
  }

  /** Drop offered presets and models when the Host announces registry or model changes. */
  invalidateDiscovery(): void {
    this.presetsCache.invalidate()
    this.catalogCache.invalidate()
  }

  private async offeredPresets(): Promise<readonly string[] | undefined> {
    return await this.presetsCache.get(() => loadOfferedPresets(this.gateway))
  }

  private async offeredModelCatalog(): Promise<AgentsModelCatalog | undefined> {
    return await this.catalogCache.get(() => loadOfferedModelCatalog(this.gateway))
  }

  /** A broken harness ledger omits the harness fields instead of failing the squad page. */
  private harnessState(): { harnesses?: readonly HarnessProfile[]; harnessAdapters?: readonly HarnessAdapterInfo[] } {
    const harness = this.harness
    if (harness === undefined) return {}
    let harnessAdapters: readonly HarnessAdapterInfo[]
    try {
      harnessAdapters = harness.adapterInfos()
    } catch {
      harnessAdapters = []
    }
    try {
      return { harnesses: harness.profiles(), harnessAdapters }
    } catch {
      return { harnessAdapters }
    }
  }

  /** Use the catalog default, then its first route, so descriptions follow session model selection. */
  async describe(request: DescribeRequestBody, signal?: AbortSignal): Promise<string> {
    if (this.describer === undefined) {
      throw new AgentsError('describe-unavailable', 'this deployment serves no model service, so no description can be written')
    }
    const route = preferredModelRoute(await this.offeredModelCatalog())
    if (route === undefined) {
      throw new AgentsError('describe-unavailable', 'this deployment publishes no model route, so no description can be written')
    }
    try {
      return await this.describer({ name: request.name, ...(request.intent === undefined ? {} : { intent: request.intent }) }, route, signal)
    } catch (error) {
      if (error instanceof DescribeError && error.code === 'no-model') {
        throw new AgentsError('describe-unavailable', 'this deployment serves no model service, so no description can be written')
      }
      throw new AgentsError('describe-failed', describe(error))
    }
  }

  /** Open an ordinary chat session whose assistant uses the squad tools to design a definition with the operator. */
  async openSquadDesigner(request: SquadDesignRequestBody): Promise<SquadDesignResponseBody> {
    const offered = await this.offeredPresets()
    const agentPreset = offered?.includes('standard') === true ? 'standard' : undefined
    let sessionId: string
    try {
      sessionId = (await this.gateway.createSession(agentPreset === undefined ? {} : { agentPreset })).sessionId
    } catch (error) {
      throw new AgentsError('session-create-failed', 'the host refused to create the squad designer session: ' + describe(error))
    }
    if (request.title !== undefined) {
      try {
        await this.gateway.renameSession(sessionId, request.title)
      } catch {
        // The title is cosmetic; a usable conversation matters more than a rename race.
      }
    }
    try {
      await this.gateway.prompt({ sessionId, text: request.prompt })
    } catch (error) {
      throw new AgentsError('session-prompt-failed', 'the guided opening message could not be queued: ' + describe(error))
    }
    return { sessionId }
  }

  /** Return an empty view while the ledger is unusable so ordinary turns continue. */
  promptView(): AgentsLedgerData {
    if (this.ledger === undefined) return { teams: [], runs: [] }
    const data = this.ledger.snapshot()
    return { teams: data.teams, runs: this.combinedRuns(data.runs) }
  }

  saveTeam(draft: TeamDraft): TeamDefinition {
    const ledger = this.requireLedger()
    if (draft.id === undefined) {
      const team = createTeam(draft, this.now(), this.idFactory())
      ledger.mutate((document) => { document.teams.push(team) })
      return team
    }
    const teamId = draft.id
    const current = findTeam(ledger.snapshot().teams, teamId)
    if (current === undefined) throw new AgentsError('team-not-found', 'no team has the id "' + teamId + '"')
    const next = applyTeamDraft(current, draft, this.now())
    ledger.mutate((document) => {
      document.teams = document.teams.map(candidate => candidate.id === teamId ? next : candidate)
    })
    return next
  }

  /** Deleting a team keeps run history because it records sessions already opened. */
  deleteTeam(teamId: string): void {
    const ledger = this.requireLedger()
    if (findTeam(ledger.snapshot().teams, teamId) === undefined) {
      throw new AgentsError('team-not-found', 'no team has the id "' + teamId + '"')
    }
    ledger.mutate((document) => {
      document.teams = document.teams.filter(candidate => candidate.id !== teamId)
    })
  }

  /** Resolve both ids inside one team so an edit cannot move a member. */
  saveMember(teamId: string, draft: MemberDraft): TeamDefinition {
    const ledger = this.requireLedger()
    const team = findTeam(ledger.snapshot().teams, teamId)
    if (team === undefined) throw new AgentsError('team-not-found', 'no team has the id "' + teamId + '"')
    const now = this.now()
    let next: TeamDefinition
    if (draft.id === undefined) {
      const member = createMember(draft, teamId, now, this.idFactory())
      next = touchTeam({ ...team, members: [...team.members, member] }, now)
    } else {
      const memberId = draft.id
      const current = findMember(team, memberId)
      if (current === undefined) {
        throw new AgentsError('member-not-found', 'no member has the id "' + memberId + '" in team "' + teamId + '"')
      }
      const replaced = applyMemberDraft(current, draft, now)
      next = touchTeam({ ...team, members: team.members.map(candidate => candidate.id === memberId ? replaced : candidate) }, now)
    }
    ledger.mutate((document) => {
      document.teams = document.teams.map(candidate => candidate.id === teamId ? next : candidate)
    })
    return next
  }

  deleteMember(teamId: string, memberId: string): TeamDefinition {
    const ledger = this.requireLedger()
    const team = findTeam(ledger.snapshot().teams, teamId)
    if (team === undefined) throw new AgentsError('team-not-found', 'no team has the id "' + teamId + '"')
    if (findMember(team, memberId) === undefined) {
      throw new AgentsError('member-not-found', 'no member has the id "' + memberId + '" in team "' + teamId + '"')
    }
    const now = this.now()
    const next = touchTeam({ ...team, members: team.members.filter(candidate => candidate.id !== memberId) }, now)
    ledger.mutate((document) => {
      document.teams = document.teams.map(candidate => candidate.id === teamId ? next : candidate)
    })
    return next
  }

  /** Validate before session creation; record every later failure on the run. */
  async run(request: RunRequestBody, origin?: HarnessRunOrigin): Promise<RunRecord> {
    const ledger = this.requireLedger()
    const data = ledger.snapshot()
    const team = findTeam(data.teams, request.teamId)
    if (team === undefined) throw new AgentsError('team-not-found', 'no team has the id "' + request.teamId + '"')
    const member = findMember(team, request.memberId)
    if (member === undefined) {
      throw new AgentsError('member-not-found', 'no member has the id "' + request.memberId + '" in team "' + request.teamId + '"')
    }

    const fallbackCwd = typeof request.cwd === 'string' && request.cwd.trim() !== '' ? request.cwd.trim() : undefined
    const workspaceId = this.resolveWorkspacePin(team) ?? this.workspaceIdForPath(fallbackCwd)

    if (member.harness !== undefined) return await this.runHarnessMember(team, member, request, workspaceId, origin)

    const route = parseModelPin(member.model)
    if (member.model !== undefined && route === undefined) {
      throw new AgentsError('model-pin-invalid', 'member "' + member.name + '" pins the model "' + member.model + '" which is not a usable route')
    }
    const agentPreset = await resolvePinnedPreset(this.gateway, member.preset)

    let sessionId: string
    try {
      sessionId = (await this.gateway.createSession({
        ...(workspaceId !== undefined ? { workspaceId } : fallbackCwd !== undefined ? { cwd: fallbackCwd } : {}),
        ...(agentPreset === undefined ? {} : { agentPreset }),
      })).sessionId
    } catch (error) {
      throw new AgentsError('session-create-failed', 'the host refused to create the member session: ' + describe(error))
    }

    if (request.autoTitle !== true) {
      const title = team.name + ' / ' + member.name
      try {
        await this.gateway.renameSession(sessionId, title)
      } catch (error) {
        throw this.failRun(team, member, sessionId, 'session-rename-failed', 'the session could not be renamed to "' + title + '": ' + describe(error))
      }
    }
    try {
      if (member.permission !== undefined) await this.gateway.applyPermission(sessionId, member.permission)
      if (route !== undefined) await this.gateway.selectModel(sessionId, route, member.reasoningEffort)
    } catch (error) {
      throw this.failRun(team, member, sessionId, 'session-pin-failed', 'the session refused the pinned permission or model: ' + describe(error))
    }
    if (request.firstMessage !== undefined) {
      try {
        await this.gateway.prompt({ sessionId, text: request.firstMessage })
      } catch (error) {
        throw this.failRun(team, member, sessionId, 'session-prompt-failed', 'the first message could not be queued: ' + describe(error))
      }
    }
    return this.recordRun(team, member, sessionId, 'running')
  }

  async prepareSessionTarget(sessionId: string, team: TeamDefinition, member: MemberDefinition | undefined, applyPreset?: (presetId: string) => Promise<void>): Promise<void> {
    const presetPin = member !== undefined ? member.preset : team.leadPreset
    const preset = await resolvePinnedPreset(this.gateway, presetPin)
    if (preset !== undefined && applyPreset !== undefined) await applyPreset(preset)
    const route = parseModelPin(member?.model)
    if (member?.model !== undefined && route === undefined) throw new AgentsError('model-pin-invalid', 'member model pin is not a usable route')
    if (member?.permission !== undefined) await this.gateway.applyPermission(sessionId, member.permission)
    if (route !== undefined) await this.gateway.selectModel(sessionId, route, member?.reasoningEffort)
    if (member !== undefined) {
      this.recordRun(team, member, sessionId, 'running')
    } else {
      const run = this.recordSquadRun(team, sessionId, undefined, 'running')
      this.onSquadRun?.(run)
    }
  }

  /** Record and start one harness-backed member run; its process settles the record when it exits. */
  private async runHarnessMember(
    team: TeamDefinition,
    member: MemberDefinition,
    request: RunRequestBody,
    workspaceId: string | undefined,
    origin: HarnessRunOrigin | undefined,
  ): Promise<RunRecord> {
    const harness = this.harness
    if (harness === undefined) throw new AgentsError('harness-adapter-unavailable', 'this deployment serves no harness host service')
    const harnessId = member.harness as string
    const profile = harness.get(harnessId)
    if (profile === undefined) throw new AgentsError('harness-not-found', 'no harness profile has the id "' + harnessId + '"')
    if (!profile.enabled) throw new AgentsError('harness-disabled', 'the harness profile "' + profile.name + '" is disabled')
    const prompt = harnessMemberPrompt(member, request.firstMessage)
    if (prompt === undefined) throw new AgentsError('invalid-request', 'a harness member run needs a member brief or a first message to hand to the harness')
    if (prompt.length > HARNESS_PROMPT_MAX_LENGTH) {
      throw new AgentsError('invalid-request', 'the harness prompt is ' + prompt.length + ' characters and the cap is ' + HARNESS_PROMPT_MAX_LENGTH)
    }
    const effectiveProfile = withHarnessOverrides(profile, member)
    const cwd = this.workspaceDirectory(workspaceId) ?? request.cwd ?? process.cwd()
    const run: RunRecord = {
      id: this.idFactory(),
      teamId: team.id,
      memberId: member.id,
      harness: profile.id,
      createdAt: this.now(),
      status: 'running',
    }
    this.prependHarnessRun(run)
    if (typeof harness.supportsProtocol === 'function' && harness.supportsProtocol(effectiveProfile)
      && harness.openSession !== undefined && harness.runSessionTurn !== undefined) {
      let sessionId: string
      try {
        const handle = await harness.openSession(effectiveProfile, {
          baseCwd: cwd,
          runId: run.id,
          ...(origin?.parentSessionId === undefined ? {} : { parentSessionId: origin.parentSessionId }),
          ...(origin?.callId === undefined ? {} : { callId: origin.callId }),
        })
        sessionId = handle.id
      } catch (error) {
        const failure = describe(error)
        this.settleRun(run.id, 'failed', boundFailure(failure))
        if (isAgentsError(error)) throw error
        throw new AgentsError('harness-start-failed', 'the harness run could not start: ' + failure)
      }
      let outcome: Promise<HarnessTurnOutcome>
      try {
        outcome = harness.runSessionTurn(sessionId, prompt)
      } catch (error) {
        outcome = Promise.reject(error)
      }
      void outcome.then((result) => {
        try {
          this.settleRun(run.id, result.ok ? 'settled' : 'failed', result.ok ? undefined : boundFailure(result.error ?? 'the harness run failed'))
        } catch { /* The ledger may already be closed while the host shuts down. */ }
      }, (error: unknown) => {
        try { this.settleRun(run.id, 'failed', boundFailure(describe(error))) } catch { /* Same shutdown window. */ }
      })
      return run
    }
    let handle: HarnessRunHandle
    try {
      handle = await harness.startRun(effectiveProfile, { prompt, cwd })
    } catch (error) {
      const failure = describe(error)
      this.settleRun(run.id, 'failed', boundFailure(failure))
      if (isAgentsError(error)) throw error
      throw new AgentsError('harness-start-failed', 'the harness run could not start: ' + failure)
    }
    void handle.result.then((outcome) => {
      try {
        this.settleRun(run.id, outcome.ok ? 'settled' : 'failed', outcome.ok ? undefined : boundFailure(outcome.error ?? 'the harness run failed'))
      } catch { /* The ledger may already be closed while the host shuts down. */ }
    }, (error: unknown) => {
      try { this.settleRun(run.id, 'failed', boundFailure(describe(error))) } catch { /* Same shutdown window. */ }
    })
    return run
  }

  workspaceDirectory(workspaceId: string | undefined): string | undefined {
    if (workspaceId === undefined) return undefined
    try {
      const face = this.workspaces?.()
      const row = face?.list().find(workspace => String(workspace.id) === workspaceId)
      return workspaceRowDirectory(face, row)
    } catch {
      return undefined
    }
  }

  /** Match a canonical workspace directory so native sessions created for a cwd attach to its Workspace account. */
  workspaceIdForPath(path: string | undefined): string | undefined {
    if (path === undefined || path === '') return undefined
    try {
      const face = this.workspaces?.()
      const row = face?.list().find(workspace => workspaceRowDirectory(face, workspace) === path)
      return row === undefined ? undefined : String(row.id)
    } catch {
      return undefined
    }
  }

  saveHarness(draft: HarnessProfileDraft): HarnessProfile {
    if (this.harness === undefined) throw new AgentsError('harness-adapter-unavailable', 'this deployment serves no harness host service')
    return this.harness.save(draft)
  }

  deleteHarness(harnessId: string): void {
    if (this.harness === undefined) throw new AgentsError('harness-adapter-unavailable', 'this deployment serves no harness host service')
    this.harness.delete(harnessId)
  }

  async probeHarness(harnessId: string, signal?: AbortSignal): Promise<string> {
    if (this.harness === undefined) throw new AgentsError('harness-adapter-unavailable', 'this deployment serves no harness host service')
    return await this.harness.probe(harnessId, signal)
  }

  async discoverHarnesses(signal?: AbortSignal): Promise<HarnessDiscoveryResult[]> {
    if (this.harness?.discover === undefined) throw new AgentsError('harness-adapter-unavailable', 'this deployment serves no harness discovery service')
    return await this.harness.discover(signal)
  }

  async harnessOptions(draft: HarnessProfileDraft, model?: string, refresh?: boolean, signal?: AbortSignal): Promise<HarnessOptionSet> {
    if (this.harness?.options === undefined) throw new AgentsError('harness-adapter-unavailable', 'harness option discovery is unavailable')
    return await this.harness.options(draft, model, refresh, signal)
  }

  async harnessConfigure(id: string, patch: HarnessRuntimePatch): Promise<HarnessLiveSessionView> {
    if (this.harness?.configureSession === undefined) throw new AgentsError('harness-adapter-unavailable', 'live harness configuration is unavailable')
    return await this.harness.configureSession(id, patch)
  }

  harnessLive(query: HarnessLiveQuery): HarnessLiveSessionView[] {
    if (this.harness?.live === undefined) return []
    return this.harness.live(query)
  }

  harnessLiveJson(query: HarnessLiveQuery): string {
    return this.harness?.liveJson?.(query) ?? JSON.stringify({ sessions: this.harnessLive(query) })
  }

  async harnessMessage(id: string, text: string): Promise<HarnessLiveSessionView> {
    if (this.harness?.message === undefined) throw new AgentsError('harness-adapter-unavailable', 'this deployment serves no live harness sessions')
    return this.harness.message(id, text)
  }

  async harnessCancel(id: string): Promise<HarnessLiveSessionView> {
    if (this.harness?.cancelSession === undefined) throw new AgentsError('harness-adapter-unavailable', 'this deployment serves no live harness sessions')
    return await this.harness.cancelSession(id)
  }

  async harnessPermission(id: string, requestId: string, optionId: string): Promise<HarnessLiveSessionView> {
    if (this.harness?.respondPermission === undefined) throw new AgentsError('harness-adapter-unavailable', 'this deployment serves no live harness sessions')
    return await this.harness.respondPermission(id, requestId, optionId)
  }

  async harnessClose(id: string): Promise<void> {
    if (this.harness?.closeSession === undefined) throw new AgentsError('harness-adapter-unavailable', 'this deployment serves no live harness sessions')
    await this.harness.closeSession(id)
  }

  /** Wake one enabled harness profile ad hoc; its live session shows under parentSessionId when supplied. */
  async harnessRun(harnessId: string, firstMessage: string, parentSessionId?: string): Promise<HarnessRunResponseBody> {
    const harness = this.harness
    if (harness === undefined) throw new AgentsError('harness-adapter-unavailable', 'this deployment serves no harness host service')
    const profile = harness.get(harnessId)
    if (profile === undefined) throw new AgentsError('harness-not-found', 'no harness profile has the id "' + harnessId + '"')
    if (!profile.enabled) throw new AgentsError('harness-disabled', 'the harness profile "' + profile.name + '" is disabled')
    const openSession = harness.openSession?.bind(harness)
    const runSessionTurn = harness.runSessionTurn?.bind(harness)
    const streamable = (typeof harness.supportsProtocol !== 'function' || harness.supportsProtocol(profile))
      && openSession !== undefined && runSessionTurn !== undefined
    if (!streamable || openSession === undefined || runSessionTurn === undefined) {
      throw new AgentsError('harness-adapter-unavailable', 'this harness profile has no streaming protocol, so it cannot be woken directly; bind it to a squad member instead')
    }
    let sessionId: string
    try {
      const handle = await openSession(profile, {
        baseCwd: process.cwd(),
        ...(parentSessionId === undefined ? {} : { parentSessionId }),
      })
      sessionId = handle.id
    } catch (error) {
      if (isAgentsError(error)) throw error
      throw new AgentsError('harness-start-failed', 'the harness run could not start: ' + describe(error))
    }
    try {
      void runSessionTurn(sessionId, firstMessage).catch(() => undefined)
    } catch {
      // A synchronous refusal already surfaces as a failed live session view.
    }
    const session = harness.live?.({ id: sessionId })[0]
    return { id: sessionId, ...(session === undefined ? {} : { session }) }
  }

  dispose(): void {
    this.invalidateDiscovery()
    this.ledger?.dispose()
  }

  /** No pin uses the Host default; a set pin must validate or the run fails. */
  resolveWorkspacePin(team: TeamDefinition): string | undefined {
    const workspaceId = team.workspaceId
    if (workspaceId === undefined) return undefined
    const registry = this.workspaces?.()
    if (registry === undefined) {
      throw new AgentsError('workspace-unavailable', 'this deployment serves no workspace registry, so the pinned workspace cannot be validated')
    }
    if (!registry.list().some(workspace => workspace.id === workspaceId)) {
      throw new AgentsError('workspace-unknown', 'the host workspace registry has no workspace "' + workspaceId + '"')
    }
    return workspaceId
  }

  /** Only the recorded Lead is a root session that Team mode may switch. */
  leadsSquadRun(sessionId: string | undefined): boolean {
    return squadRunFor(sessionId, this.promptView()) !== undefined
  }

  squadContext(sessionId: string | undefined): string {
    return squadContextText(sessionId, this.promptView(), this.harnessLookup())
  }

  /** A squad Lead keeps its run roster; any other Team-enabled root gets every callable member and harness. */
  teamContext(sessionId: string | undefined, teamMode: boolean): string {
    const view = this.promptView()
    if (squadRunFor(sessionId, view) !== undefined) return squadContextText(sessionId, view, this.harnessLookup())
    if (!teamMode) return ''
    return teamAgentsContextText(view, this.teamHarnesses())
  }

  private teamHarnesses(): TeamHarnessInfo[] {
    const harness = this.harness
    if (harness === undefined) return []
    try {
      return harness.profiles().map((profile) => {
        const label = harness.adapterLabel(profile.adapter)
        return {
          id: profile.id,
          name: profile.name,
          toolName: harness.toolNameFor(profile),
          adapterLabel: label ?? profile.adapter,
          enabled: profile.enabled,
          callable: profile.enabled && label !== undefined,
          ...(profile.description === undefined ? {} : { description: profile.description }),
          transport: profile.transport,
        }
      })
    } catch {
      return []
    }
  }

  harnessLookup(): ((id: string) => SquadHarnessInfo | undefined) | undefined {
    const harness = this.harness
    if (harness === undefined) return undefined
    return (id: string) => {
      try {
        const profile = harness.get(id)
        if (profile === undefined) return undefined
        const label = harness.adapterLabel(profile.adapter)
        return {
          name: profile.name,
          toolName: harness.toolNameFor(profile),
          adapterLabel: label ?? profile.adapter,
          enabled: profile.enabled,
          callable: profile.enabled && label !== undefined,
        }
      } catch {
        return undefined
      }
    }
  }

  /** Write the squad run before prompting so Lead assembly and Team mode can read it. */
  async runSquad(request: SquadRunRequestBody): Promise<RunRecord> {
    const ledger = this.requireLedger()
    const team = findTeam(ledger.snapshot().teams, request.teamId)
    if (team === undefined) throw new AgentsError('team-not-found', 'no team has the id "' + request.teamId + '"')
    const fallbackCwd = typeof request.cwd === 'string' && request.cwd.trim() !== '' ? request.cwd.trim() : undefined
    const workspaceId = this.resolveWorkspacePin(team) ?? this.workspaceIdForPath(fallbackCwd)
    if (team.leadHarness !== undefined) {
      return await this.runHarnessSquad(team, request.goal, request.firstMessage, workspaceId)
    }
    const agentPreset = await resolvePinnedPreset(this.gateway, team.leadPreset)

    let sessionId: string
    try {
      sessionId = (await this.gateway.createSession({
        ...(workspaceId !== undefined ? { workspaceId } : fallbackCwd !== undefined ? { cwd: fallbackCwd } : {}),
        ...(agentPreset === undefined ? {} : { agentPreset }),
      })).sessionId
    } catch (error) {
      throw new AgentsError('session-create-failed', 'the host refused to create the squad Lead session: ' + describe(error))
    }

    if (request.autoTitle !== true) {
      const title = team.name + ' / Lead'
      try {
        await this.gateway.renameSession(sessionId, title)
      } catch (error) {
        const failure = 'the session could not be renamed to "' + title + '": ' + describe(error)
        this.recordSquadRun(team, sessionId, request.goal, 'failed', failure)
        throw new AgentsError('session-rename-failed', failure)
      }
    }

    const run = this.recordSquadRun(team, sessionId, request.goal, 'running')
    this.onSquadRun?.(run)

    if (request.firstMessage !== undefined) {
      try {
        await this.gateway.prompt({ sessionId, text: request.firstMessage })
      } catch (error) {
        const failure = 'the first message could not be queued: ' + describe(error)
        this.settleRun(run.id, 'failed', failure)
        throw new AgentsError('session-prompt-failed', failure)
      }
    }
    return run
  }

  /** Record and start a whole-squad run whose Lead is one external CLI harness profile. */
  private async runHarnessSquad(
    team: TeamDefinition,
    goal: string | undefined,
    firstMessage: string | undefined,
    workspaceId: string | undefined,
  ): Promise<RunRecord> {
    const harness = this.harness
    if (harness === undefined) throw new AgentsError('harness-adapter-unavailable', 'this deployment serves no harness host service')
    const harnessId = team.leadHarness as string
    const profile = harness.get(harnessId)
    if (profile === undefined) throw new AgentsError('harness-not-found', 'no harness profile has the id "' + harnessId + '"')
    if (!profile.enabled) throw new AgentsError('harness-disabled', 'the harness profile "' + profile.name + '" is disabled')
    let prompt = harnessLeadPrompt(team, goal, this.harnessLookup())
    const message = firstMessage?.trim()
    if (message !== undefined && message !== '') prompt = prompt + '\n\n' + message
    if (prompt.length > HARNESS_PROMPT_MAX_LENGTH) {
      throw new AgentsError('invalid-request', 'the harness prompt is ' + prompt.length + ' characters and the cap is ' + HARNESS_PROMPT_MAX_LENGTH)
    }
    const cwd = this.workspaceDirectory(workspaceId) ?? process.cwd()
    const run = this.recordHarnessSquadRun(team, profile.id, goal)
    if (typeof harness.supportsProtocol === 'function' && harness.supportsProtocol(profile)
      && harness.openSession !== undefined && harness.runSessionTurn !== undefined) {
      let sessionId: string
      try {
        const handle = await harness.openSession(profile, { baseCwd: cwd, runId: run.id })
        sessionId = handle.id
      } catch (error) {
        const failure = describe(error)
        this.settleRun(run.id, 'failed', boundFailure(failure))
        if (isAgentsError(error)) throw error
        throw new AgentsError('harness-start-failed', 'the harness run could not start: ' + failure)
      }
      let outcome: Promise<HarnessTurnOutcome>
      try {
        outcome = harness.runSessionTurn(sessionId, prompt)
      } catch (error) {
        outcome = Promise.reject(error)
      }
      void outcome.then((result) => {
        try {
          this.settleRun(run.id, result.ok ? 'settled' : 'failed', result.ok ? undefined : boundFailure(result.error ?? 'the harness run failed'))
        } catch { /* The ledger may already be closed while the host shuts down. */ }
      }, (error: unknown) => {
        try { this.settleRun(run.id, 'failed', boundFailure(describe(error))) } catch { /* Same shutdown window. */ }
      })
      return run
    }
    let handle: HarnessRunHandle
    try {
      handle = await harness.startRun(profile, { prompt, cwd })
    } catch (error) {
      const failure = describe(error)
      this.settleRun(run.id, 'failed', boundFailure(failure))
      if (isAgentsError(error)) throw error
      throw new AgentsError('harness-start-failed', 'the harness run could not start: ' + failure)
    }
    void handle.result.then((outcome) => {
      try {
        this.settleRun(run.id, outcome.ok ? 'settled' : 'failed', outcome.ok ? undefined : boundFailure(outcome.error ?? 'the harness run failed'))
      } catch { /* The ledger may already be closed while the host shuts down. */ }
    }, (error: unknown) => {
      try { this.settleRun(run.id, 'failed', boundFailure(describe(error))) } catch { /* Same shutdown window. */ }
    })
    return run
  }

  private recordHarnessSquadRun(team: TeamDefinition, harnessId: string, goal: string | undefined): RunRecord {
    const run: RunRecord = {
      id: this.idFactory(),
      teamId: team.id,
      harness: harnessId,
      createdAt: this.now(),
      status: 'running',
      kind: 'squad',
      ...(goal === undefined ? {} : { goal }),
    }
    this.prependHarnessRun(run)
    return run
  }

  private recordSquadRun(
    team: TeamDefinition,
    sessionId: string,
    goal: string | undefined,
    status: RunRecord['status'],
    failure?: string,
  ): RunRecord {
    const run: RunRecord = {
      id: this.idFactory(),
      teamId: team.id,
      sessionId,
      createdAt: this.now(),
      status,
      kind: 'squad',
      ...goal === undefined ? {} : { goal },
      ...failure === undefined ? {} : { failure },
    }
    this.requireLedger().mutate((document) => {
      document.runs = [run, ...document.runs].slice(0, RUN_HISTORY_LIMIT)
    })
    this.trackRun(run.id)
    return run
  }

  private settleRun(runId: string, status: RunRecord['status'], failure?: string): void {
    const ledger = this.requireLedger()
    if (ledger.snapshotHarnessRuns().some(run => run.id === runId)) {
      ledger.mutateHarnessRuns((runs) => {
        for (let index = 0; index < runs.length; index += 1) {
          const current = runs[index]
          if (current !== undefined && current.id === runId) runs[index] = { ...current, status, ...(failure === undefined ? {} : { failure }) }
        }
      })
      return
    }
    ledger.mutate((document) => {
      document.runs = document.runs.map(run => run.id === runId
        ? { ...run, status, ...failure === undefined ? {} : { failure } }
        : run)
    })
  }

  /** Record a failure after session creation before rethrowing it. */
  private failRun(team: TeamDefinition, member: MemberDefinition, sessionId: string, code: 'session-rename-failed' | 'session-pin-failed' | 'session-prompt-failed', message: string): AgentsError {
    this.recordRun(team, member, sessionId, 'failed', message)
    return new AgentsError(code, message)
  }

  private recordRun(team: TeamDefinition, member: MemberDefinition, sessionId: string, status: RunRecord['status'], failure?: string): RunRecord {
    const run: RunRecord = {
      id: this.idFactory(),
      teamId: team.id,
      memberId: member.id,
      sessionId,
      createdAt: this.now(),
      status,
      ...(failure === undefined ? {} : { failure }),
    }
    this.requireLedger().mutate((document) => {
      document.runs = [run, ...document.runs].slice(0, RUN_HISTORY_LIMIT)
    })
    this.trackRun(run.id)
    return run
  }

  private requireLedger(): AgentsLedger {
    if (this.ledger !== undefined) return this.ledger
    const failure = this.failure
    if (failure instanceof AgentsError) throw failure
    throw new AgentsError('ledger-corrupt', failure === undefined ? 'the dsh-agents ledger is unavailable' : describe(failure))
  }
}
