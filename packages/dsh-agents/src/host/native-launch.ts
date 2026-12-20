import { AgentsError } from '../core/errors.ts'
import {
  type HarnessProfile,
  type NativeLaunchRequestBody,
  type NativeLaunchResponseBody,
  type NativeMirrorCancelBody,
  type NativeMirrorPermissionBody,
  type NativeMirrorPromptBody,
  type NativeMirrorStatusView,
} from '../protocol.ts'
import { harnessLeadPrompt } from './squad.ts'
import { harnessMemberPrompt, type AgentsHostService } from './service.ts'
import type { HarnessHostFace } from './harness-service.ts'
import type { NativeAgentMirror } from './native-mirror.ts'

export interface NativeRouteFace {
  launch(body: NativeLaunchRequestBody): Promise<NativeLaunchResponseBody>
  mirrorIds(): { sessionIds: string[] }
  mirrorPrompt(body: NativeMirrorPromptBody): Promise<{ accepted: true }>
  mirrorCancel(body: NativeMirrorCancelBody): Promise<{ accepted: true }>
  mirrorPermission(body: NativeMirrorPermissionBody): Promise<{ ok: true }>
  mirrorStatus(localSessionId: string): NativeMirrorStatusView
}

export interface NativeLaunchCoordinatorOptions {
  service: AgentsHostService
  harness?: HarnessHostFace
  mirror: NativeAgentMirror
}

export class NativeLaunchCoordinator implements NativeRouteFace {
  private readonly service: AgentsHostService
  private readonly harness: HarnessHostFace | undefined
  private readonly mirror: NativeAgentMirror

  constructor(options: NativeLaunchCoordinatorOptions) {
    this.service = options.service
    this.harness = options.harness
    this.mirror = options.mirror
  }

  async launch(body: NativeLaunchRequestBody): Promise<NativeLaunchResponseBody> {
    const target = body.target
    if (target.kind === 'squad') return await this.launchSquad(target.teamId, body)
    if (target.kind === 'member') return await this.launchMember(target.teamId, target.memberId, body)
    return await this.launchHarness(target.harnessId, body)
  }

  mirrorIds(): { sessionIds: string[] } {
    return { sessionIds: this.mirror.ids() }
  }

  async mirrorPrompt(body: NativeMirrorPromptBody): Promise<{ accepted: true }> {
    return await this.mirror.prompt({ localSessionId: body.localSessionId, text: body.text, ...(body.requestId === undefined ? {} : { requestId: body.requestId }) })
  }

  async mirrorCancel(body: NativeMirrorCancelBody): Promise<{ accepted: true }> {
    return await this.mirror.cancel(body.localSessionId)
  }

  async mirrorPermission(body: NativeMirrorPermissionBody): Promise<{ ok: true }> {
    return await this.mirror.permission({ localSessionId: body.localSessionId, requestId: body.requestId, optionId: body.optionId })
  }

  mirrorStatus(localSessionId: string): NativeMirrorStatusView {
    return this.mirror.status(localSessionId)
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
    const opened = await this.mirror.open({ profile, title: team.name, baseCwd, firstPromptPrefix: prefix })
    if (body.firstMessage !== undefined) await this.mirror.prompt({ localSessionId: opened.sessionId, text: body.firstMessage })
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
    const profile = this.requireProfile(member.harness)
    const workspaceId = this.service.resolveWorkspacePin(team)
    const baseCwd = this.service.workspaceDirectory(workspaceId) ?? body.cwd ?? process.cwd()
    const prefix = harnessMemberPrompt(member, undefined)
    const opened = await this.mirror.open({
      profile,
      title: team.name + ' / ' + member.name,
      baseCwd,
      ...(prefix === undefined ? {} : { firstPromptPrefix: prefix }),
    })
    if (body.firstMessage !== undefined) await this.mirror.prompt({ localSessionId: opened.sessionId, text: body.firstMessage })
    return { sessionId: opened.sessionId, mirror: true }
  }

  private async launchHarness(harnessId: string, body: NativeLaunchRequestBody): Promise<NativeLaunchResponseBody> {
    const profile = this.requireProfile(harnessId)
    const baseCwd = body.cwd ?? process.cwd()
    const opened = await this.mirror.open({ profile, title: profile.name, baseCwd })
    if (body.firstMessage !== undefined) await this.mirror.prompt({ localSessionId: opened.sessionId, text: body.firstMessage })
    return { sessionId: opened.sessionId, mirror: true }
  }

  private requireProfile(harnessId: string): HarnessProfile {
    if (this.harness === undefined) throw new AgentsError('harness-adapter-unavailable', 'this deployment serves no harness host service')
    const profile = this.harness.get(harnessId)
    if (profile === undefined) throw new AgentsError('harness-not-found', 'no harness profile has the id "' + harnessId + '"')
    if (!profile.enabled) throw new AgentsError('harness-disabled', 'the harness profile "' + profile.name + '" is disabled')
    return profile
  }
}
