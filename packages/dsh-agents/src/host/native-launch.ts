import { AgentsError } from '../core/errors.ts'
import { withHarnessOverrides } from '../core/definition.ts'
import {
  HARNESS_PROMPT_MAX_LENGTH,
  type HarnessProfile,
  type NativeLaunchRequestBody,
  type NativeLaunchResponseBody,
  type NativeMirrorCancelBody,
  type NativeMirrorConfigureBody,
  type NativeMirrorPermissionBody,
  type NativeMirrorPromptBody,
  type NativeMirrorStatusView,
  type NativeMirrorSwitchBody,
  type MemberDefinition,
  type TeamDefinition,
} from '../protocol.ts'
import { harnessLeadPrompt } from './squad.ts'
import { harnessMemberPrompt, type AgentsHostService } from './service.ts'
import type { HarnessHostFace } from './harness-service.ts'
import type { NativeAgentMirror } from './native-mirror.ts'

export interface NativeRouteFace {
  launch(body: NativeLaunchRequestBody): Promise<NativeLaunchResponseBody>
  mirrorIds(): { sessionIds: string[] }
  mirrorPrompt(body: NativeMirrorPromptBody): Promise<{ accepted: true }>
  mirrorCancel(body: NativeMirrorCancelBody): Promise<{ accepted: true; droppedRequestIds?: string[] }>
  mirrorPermission(body: NativeMirrorPermissionBody): Promise<{ ok: true }>
  mirrorConfigure(body: NativeMirrorConfigureBody): Promise<NativeMirrorStatusView>
  mirrorSwitch(body: NativeMirrorSwitchBody): Promise<NativeLaunchResponseBody>
  mirrorStatus(localSessionId: string, refresh?: boolean): Promise<NativeMirrorStatusView>
  mirrorDiscard(body: { localSessionId: string }): Promise<{ ok: true }>
}

export interface NativeLaunchCoordinatorOptions {
  service: AgentsHostService
  harness?: HarnessHostFace
  mirror: NativeAgentMirror
  applyPreset?: (sessionId: string, presetId: string) => Promise<void>
}

export class NativeLaunchCoordinator implements NativeRouteFace {
  private readonly service: AgentsHostService
  private readonly harness: HarnessHostFace | undefined
  private readonly mirror: NativeAgentMirror
  private readonly applyPreset?: (sessionId: string, presetId: string) => Promise<void>

  constructor(options: NativeLaunchCoordinatorOptions) {
    this.service = options.service
    this.harness = options.harness
    this.mirror = options.mirror
    this.applyPreset = options.applyPreset
  }

  async launch(body: NativeLaunchRequestBody): Promise<NativeLaunchResponseBody> {
    if (body.sessionId !== undefined) return await this.launchInSession(body.sessionId, body)
    const target = body.target
    if (target.kind === 'squad') return await this.launchSquad(target.teamId, body)
    if (target.kind === 'member') return await this.launchMember(target.teamId, target.memberId, body)
    return await this.launchHarness(target.harnessId, body)
  }

  private async launchInSession(sessionId: string, body: NativeLaunchRequestBody): Promise<NativeLaunchResponseBody> {
    const target = body.target
    let team: TeamDefinition | undefined
    let member: MemberDefinition | undefined
    if (target.kind === 'squad' || target.kind === 'member') {
      team = this.service.state.teams.find(candidate => candidate.id === target.teamId)
      if (team === undefined) throw new AgentsError('team-not-found', 'team not found')
      if (target.kind === 'member') {
        member = team.members.find(candidate => candidate.id === target.memberId)
        if (member === undefined) throw new AgentsError('member-not-found', 'member not found')
      }
    }
    const dshMember = team !== undefined && member !== undefined && member.harness === undefined
    const dshSquad = team !== undefined && target.kind === 'squad' && team.leadHarness === undefined
    if (dshMember || dshSquad) {
      if (this.mirror.isMirror(sessionId)) {
        const fresh: NativeLaunchRequestBody = {
          target: body.target,
          ...(body.cwd === undefined ? {} : { cwd: body.cwd }),
          ...(body.firstMessage === undefined ? {} : { firstMessage: body.firstMessage }),
          ...(body.requestId === undefined ? {} : { requestId: body.requestId }),
        }
        if (target.kind === 'squad') return await this.launchSquad(target.teamId, fresh)
        if (target.kind === 'member') return await this.launchMember(target.teamId, target.memberId, fresh)
      }
      const applyPreset = this.applyPreset
      await this.service.prepareSessionTarget(sessionId, team as TeamDefinition, dshMember ? member : undefined, applyPreset === undefined ? undefined : (presetId) => applyPreset(sessionId, presetId))
      return { sessionId, mirror: false }
    }
    const resolved = this.resolveHarnessTarget(body.target, team, member)
    if (resolved === undefined) throw new AgentsError('harness-not-found', 'no harness profile resolved')
    const { profile, prefix, title } = resolved
    if (this.mirror.isMirror(sessionId)) {
      await this.mirror.rebind({ localSessionId: sessionId, profile, title, ...(prefix === undefined ? {} : { firstPromptPrefix: prefix }) })
    } else {
      if (body.firstMessage === undefined || body.firstMessage.trim() === '') throw new AgentsError('invalid-request', 'harness launch in current session needs prompt text')
      this.assertFirstMessageFits(prefix, body.firstMessage)
      const opened = await this.mirror.openOnExistingSession({ sessionId, profile, title, ...(prefix === undefined ? {} : { firstPromptPrefix: prefix }) })
      await this.mirror.prompt({ localSessionId: opened.sessionId, text: body.firstMessage, ...(body.requestId === undefined ? {} : { requestId: body.requestId }) })
      return { sessionId: opened.sessionId, mirror: true }
    }
    if (body.firstMessage !== undefined && body.firstMessage.trim() !== '') {
      this.assertFirstMessageFits(prefix, body.firstMessage)
      await this.mirror.prompt({ localSessionId: sessionId, text: body.firstMessage, ...(body.requestId === undefined ? {} : { requestId: body.requestId }) })
    }
    return { sessionId, mirror: true }
  }

  mirrorIds(): { sessionIds: string[] } {
    return { sessionIds: this.mirror.ids() }
  }

  async mirrorPrompt(body: NativeMirrorPromptBody): Promise<{ accepted: true }> {
    return await this.mirror.prompt({ localSessionId: body.localSessionId, text: body.text, ...(body.requestId === undefined ? {} : { requestId: body.requestId }) })
  }

  async mirrorCancel(body: NativeMirrorCancelBody): Promise<{ accepted: true; droppedRequestIds?: string[] }> {
    return await this.mirror.cancel(body.localSessionId)
  }

  async mirrorPermission(body: NativeMirrorPermissionBody): Promise<{ ok: true }> {
    return await this.mirror.permission({ localSessionId: body.localSessionId, requestId: body.requestId, optionId: body.optionId })
  }

  async mirrorConfigure(body: NativeMirrorConfigureBody): Promise<NativeMirrorStatusView> {
    return await this.mirror.configure({
      localSessionId: body.localSessionId,
      ...(body.model === undefined ? {} : { model: body.model }),
      ...(body.reasoningEffort === undefined ? {} : { reasoningEffort: body.reasoningEffort }),
      ...(body.sessionMode === undefined ? {} : { sessionMode: body.sessionMode }),
    })
  }

  async mirrorSwitch(body: NativeMirrorSwitchBody): Promise<NativeLaunchResponseBody> {
    if (!this.mirror.isMirror(body.localSessionId)) {
      throw new AgentsError('harness-session-not-found', 'the session "' + body.localSessionId + '" is not a native harness mirror session')
    }
    const target = body.target
    if (target.kind === 'squad') {
      const team = this.service.state.teams.find(candidate => candidate.id === target.teamId)
      if (team === undefined) throw new AgentsError('team-not-found', 'no team has the id "' + target.teamId + '"')
      if (team.leadHarness === undefined) return await this.launchSquad(team.id, { target: body.target })
    } else if (target.kind === 'member') {
      const team = this.service.state.teams.find(candidate => candidate.id === target.teamId)
      if (team === undefined) throw new AgentsError('team-not-found', 'no team has the id "' + target.teamId + '"')
      const member = team.members.find(candidate => candidate.id === target.memberId)
      if (member === undefined) throw new AgentsError('member-not-found', 'no member has the id "' + target.memberId + '"')
      if (member.harness === undefined) return await this.launchMember(team.id, member.id, { target: body.target })
    }
    const resolved = this.resolveHarnessTarget(target)
    if (resolved === undefined) throw new AgentsError('harness-not-found', 'no harness profile resolved')
    let { profile } = resolved
    if (body.model !== undefined) profile = { ...profile, model: body.model }
    if (body.reasoningEffort !== undefined) profile = { ...profile, reasoningEffort: body.reasoningEffort }
    await this.mirror.rebind({
      localSessionId: body.localSessionId,
      profile,
      title: resolved.title,
      ...(resolved.prefix === undefined ? {} : { firstPromptPrefix: resolved.prefix }),
    })
    return { sessionId: body.localSessionId, mirror: true }
  }

  async mirrorStatus(localSessionId: string, refresh?: boolean): Promise<NativeMirrorStatusView> {
    return await this.mirror.refreshStatus(localSessionId, refresh === true)
  }

  async mirrorDiscard(body: { localSessionId: string }): Promise<{ ok: true }> {
    await this.mirror.discard(body.localSessionId)
    return { ok: true }
  }

  private resolveHarnessTarget(
    target: NativeLaunchRequestBody['target'],
    teamHint?: TeamDefinition,
    memberHint?: MemberDefinition,
    modelOverride?: string,
  ): { profile: HarnessProfile; prefix?: string; title: string } | undefined {
    if (target.kind === 'harness') {
      const base = this.requireProfile(target.harnessId)
      const profile = modelOverride === undefined ? base : { ...base, model: modelOverride }
      return { profile, title: base.name }
    }
    const team = teamHint ?? this.service.state.teams.find(candidate => candidate.id === target.teamId)
    if (team === undefined) throw new AgentsError('team-not-found', 'team not found')
    if (target.kind === 'squad') {
      if (team.leadHarness === undefined) return undefined
      const base = this.requireProfile(team.leadHarness)
      const profile = modelOverride === undefined ? base : { ...base, model: modelOverride }
      return { profile, prefix: harnessLeadPrompt(team, undefined, this.service.harnessLookup()), title: team.name }
    }
    const member = memberHint ?? team.members.find(candidate => candidate.id === target.memberId)
    if (member === undefined) throw new AgentsError('member-not-found', 'member not found')
    if (member.harness === undefined) return undefined
    const base = withHarnessOverrides(this.requireProfile(member.harness), member)
    const profile = modelOverride === undefined ? base : { ...base, model: modelOverride }
    return { profile, prefix: harnessMemberPrompt(member, undefined), title: team.name + ' / ' + member.name }
  }

  private async launchSquad(teamId: string, body: NativeLaunchRequestBody): Promise<NativeLaunchResponseBody> {
    const team = this.service.state.teams.find(candidate => candidate.id === teamId)
    if (team === undefined) throw new AgentsError('team-not-found', 'no team has the id "' + teamId + '"')
    if (team.leadHarness === undefined) {
      const run = await this.service.runSquad({
        teamId: team.id,
        autoTitle: true,
        ...(body.cwd === undefined ? {} : { cwd: body.cwd }),
        ...(body.firstMessage === undefined ? {} : { firstMessage: body.firstMessage }),
      })
      if (run.sessionId === undefined) throw new AgentsError('session-create-failed', 'the host returned no Lead session id')
      return { sessionId: run.sessionId, mirror: false }
    }
    const profile = this.requireProfile(team.leadHarness)
    const workspaceId = this.service.resolveWorkspacePin(team)
    const baseCwd = this.service.workspaceDirectory(workspaceId) ?? body.cwd ?? process.cwd()
    const prefix = harnessLeadPrompt(team, undefined, this.service.harnessLookup())
    this.assertFirstMessageFits(prefix, body.firstMessage)
    const opened = await this.mirror.open({ profile, title: team.name, baseCwd, firstPromptPrefix: prefix })
    await this.promptMirrorWithRollback(opened.sessionId, body.firstMessage)
    return { sessionId: opened.sessionId, mirror: true }
  }

  private async launchMember(teamId: string, memberId: string, body: NativeLaunchRequestBody): Promise<NativeLaunchResponseBody> {
    const team = this.service.state.teams.find(candidate => candidate.id === teamId)
    if (team === undefined) throw new AgentsError('team-not-found', 'no team has the id "' + teamId + '"')
    const member = team.members.find(candidate => candidate.id === memberId)
    if (member === undefined) throw new AgentsError('member-not-found', 'no member has the id "' + memberId + '" in team "' + teamId + '"')
    if (member.harness === undefined) {
      const run = await this.service.run({
        teamId: team.id,
        memberId: member.id,
        autoTitle: true,
        ...(body.cwd === undefined ? {} : { cwd: body.cwd }),
        ...(body.firstMessage === undefined ? {} : { firstMessage: body.firstMessage }),
      })
      if (run.sessionId === undefined) throw new AgentsError('session-create-failed', 'the host returned no member session id')
      return { sessionId: run.sessionId, mirror: false }
    }
    const profile = withHarnessOverrides(this.requireProfile(member.harness), member)
    const workspaceId = this.service.resolveWorkspacePin(team)
    const baseCwd = this.service.workspaceDirectory(workspaceId) ?? body.cwd ?? process.cwd()
    const prefix = harnessMemberPrompt(member, undefined)
    this.assertFirstMessageFits(prefix, body.firstMessage)
    const opened = await this.mirror.open({
      profile,
      title: team.name + ' / ' + member.name,
      baseCwd,
      ...(prefix === undefined ? {} : { firstPromptPrefix: prefix }),
    })
    await this.promptMirrorWithRollback(opened.sessionId, body.firstMessage)
    return { sessionId: opened.sessionId, mirror: true }
  }

  private async launchHarness(harnessId: string, body: NativeLaunchRequestBody): Promise<NativeLaunchResponseBody> {
    const profile = this.requireProfile(harnessId)
    const baseCwd = body.cwd ?? process.cwd()
    this.assertFirstMessageFits(undefined, body.firstMessage)
    const opened = await this.mirror.open({ profile, title: profile.name, baseCwd })
    await this.promptMirrorWithRollback(opened.sessionId, body.firstMessage)
    return { sessionId: opened.sessionId, mirror: true }
  }

  private assertFirstMessageFits(prefix: string | undefined, firstMessage: string | undefined): void {
    if (firstMessage === undefined) return
    const composed = !prefix ? firstMessage.length : prefix.length + 2 + firstMessage.length
    if (composed <= HARNESS_PROMPT_MAX_LENGTH) return
    throw new AgentsError('invalid-request', 'the composed harness prompt is ' + String(composed) + ' characters and the cap is ' + String(HARNESS_PROMPT_MAX_LENGTH))
  }

  private async promptMirrorWithRollback(sessionId: string, firstMessage: string | undefined): Promise<void> {
    if (firstMessage === undefined) return
    try {
      await this.mirror.prompt({ localSessionId: sessionId, text: firstMessage })
    } catch (error) {
      try { await this.mirror.discard(sessionId) } catch { /* keep the original launch failure */ }
      throw error
    }
  }

  private requireProfile(harnessId: string): HarnessProfile {
    if (this.harness === undefined) throw new AgentsError('harness-adapter-unavailable', 'this deployment serves no harness host service')
    const profile = this.harness.get(harnessId)
    if (profile === undefined) throw new AgentsError('harness-not-found', 'no harness profile has the id "' + harnessId + '"')
    if (!profile.enabled) throw new AgentsError('harness-disabled', 'the harness profile "' + profile.name + '" is disabled')
    return profile
  }
}
