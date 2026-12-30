import type { InvokeRemoteRequest } from '@deepseek-ai/dsh-api-gateway'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { AgentsError } from '../core/errors.ts'
import { type ModelRoute } from '../core/model-pin.ts'
import type { AgentsPermission, AgentsWorkspaceOption } from '../protocol.ts'
import type { Workspace } from '@deepseek-ai/dsh-workspace/types'
import type { DiscoveryResult } from './discovery-cache.ts'

export interface PresetInfo {
  id: string
  broken?: string
  /** True when the host moved this preset out of the picker into `unavailable` (e.g. Legacy or hidden). */
  hidden?: boolean
}

export interface CreateSessionInput {
  /** Absence must omit workspaceId so the Host uses its default directory. */
  workspaceId?: string
  cwd?: string
  agentPreset?: string
}

export interface SessionPromptInput {
  sessionId: string
  text: string
}

export interface MemberRunGateway {
  listPresets(): Promise<readonly PresetInfo[] | undefined>
  /** Optional: no catalog means no model picker, not an empty picker. */
  modelCatalog?(): Promise<unknown>
  createSession(input: CreateSessionInput): Promise<{ sessionId: string }>
  renameSession(sessionId: string, title: string): Promise<void>
  applyPermission(sessionId: string, permission: AgentsPermission): Promise<void>
  selectModel(sessionId: string, route: ModelRoute, reasoningEffort: string | undefined): Promise<void>
  prompt(input: SessionPromptInput): Promise<void>
}

export interface WorkspaceRegistryFace {
  list(): readonly Workspace[]
  environments?: {
    mainDirectory(id: string): string
  }
}

/** Rows carry Workspace.path on 0.3.0-rc.4 and defaultEnvironmentId resolved via environments.mainDirectory on newer hosts. */
export function workspaceRowDirectory(face: WorkspaceRegistryFace | undefined, row: Workspace | undefined): string | undefined {
  if (row === undefined) return undefined
  if ('path' in row && typeof row.path === 'string' && row.path !== '') return row.path
  if (face?.environments === undefined || !('defaultEnvironmentId' in row)) return undefined
  const environmentId = row.defaultEnvironmentId
  if (typeof environmentId !== 'string' || environmentId === '') return undefined
  try {
    const main = face.environments.mainDirectory(environmentId)
    return typeof main === 'string' && main !== '' ? main : undefined
  } catch {
    return undefined
  }
}

/** Missing, failing, or unusable registries are absent, never empty. */
export function listOfferedWorkspaces(face: WorkspaceRegistryFace | undefined): readonly AgentsWorkspaceOption[] | undefined {
  if (face === undefined) return undefined
  let rows: readonly Workspace[]
  try {
    rows = face.list()
  } catch {
    return undefined
  }
  const offered: AgentsWorkspaceOption[] = []
  for (const row of rows) {
    const id = String(row.id)
    if (id === '') continue
    const directory = workspaceRowDirectory(face, row)
    offered.push({
      id,
      title: typeof row.title === 'string' && row.title !== '' ? row.title : id,
      ...(directory === undefined ? {} : { path: directory }),
    })
  }
  return offered.length === 0 ? undefined : offered
}

export interface CommandDispatcherFace {
  /** Read the settle record, not the handler result; kind lives on the record. */
  execute(agent: Agent, line: string, args: readonly string[], signal?: AbortSignal): Promise<CommandSettleRecord | undefined>
}

export interface CommandSettleRecord {
  commandId: string
  result: { kind: string; text?: string }
}

type GatewayPeer = InvokeRemoteRequest['peer']

export interface TypertGatewayFace {
  invoke(request: { namespace: string; method: string; args: Record<string, unknown>; peer: GatewayPeer; signal?: AbortSignal }): Promise<unknown>
}

export interface HostRunFaces {
  gateway?: TypertGatewayFace
  commands?: CommandDispatcherFace
  agents?: { get(sessionId: string): Agent | undefined }
  signal?: AbortSignal
}

function wireArgs(namespace: string, method: string, request: Record<string, unknown>): Record<string, unknown> {
  if (namespace === 'agentPresets' && method === 'list') return {}
  if (namespace === 'models' && method === 'catalog') return {}
  return { request }
}

export function createHostRunGateway(faces: HostRunFaces): MemberRunGateway {
  const call = async (namespace: string, method: string, request: Record<string, unknown>): Promise<unknown> => {
    const gateway = faces.gateway
    if (gateway === undefined) throw new Error('the host typert gateway is unavailable')
    return await gateway.invoke({
      namespace,
      method,
      args: wireArgs(namespace, method, request),
      peer: ownerPeer(faces.signal),
      ...(faces.signal === undefined ? {} : { signal: faces.signal }),
    })
  }
  return {
    async listPresets() {
      if (faces.gateway === undefined) return undefined
      try {
        type RawPreset = { id?: unknown; broken?: unknown }
        const value = await call('agentPresets', 'list', {}) as {
          presets?: readonly RawPreset[]
          unavailable?: readonly RawPreset[]
        } | null
        if (value === null || !Array.isArray(value.presets)) return undefined
        const mapRows = (rows: readonly RawPreset[], hidden: boolean): PresetInfo[] =>
          rows.flatMap((preset) => {
            if (typeof preset?.id !== 'string' || preset.id === '') return []
            return [{
              id: preset.id,
              ...(typeof preset.broken === 'string' ? { broken: preset.broken } : {}),
              ...(hidden ? { hidden: true } : {}),
            }]
          })
        const offered = mapRows(value.presets, false)
        const seen = new Set(offered.map(p => p.id))
        const unavailable = Array.isArray(value.unavailable)
          ? mapRows(value.unavailable, true).filter(p => !seen.has(p.id))
          : []
        return [...offered, ...unavailable]
      } catch {
        // An unmatched preset namespace means no registry, not an unknown preset.
        return undefined
      }
    },
    async modelCatalog() {
      return await call('models', 'catalog', {})
    },
    async createSession(input) {
      const created = await call('session', 'create', {
        ...(input.workspaceId !== undefined ? { workspaceId: input.workspaceId } : input.cwd !== undefined ? { cwd: input.cwd } : {}),
        ...(input.agentPreset === undefined ? {} : { agentPreset: input.agentPreset }),
      }) as { sessionId?: unknown }
      if (typeof created?.sessionId !== 'string' || created.sessionId === '') {
        throw new Error('the host returned no session id')
      }
      return { sessionId: created.sessionId }
    },
    async renameSession(sessionId, title) {
      await call('session', 'rename', { sessionId, title })
    },
    async applyPermission(sessionId, permission) {
      const commands = faces.commands
      if (commands === undefined) throw new Error('the host command dispatcher is unavailable')
      const agent = faces.agents?.get(sessionId)
      if (agent === undefined) throw new Error('session ' + sessionId + ' has no live agent')
      const settled = await commands.execute(agent, '/permission ' + permission, [], AbortSignal.timeout(30_000))
      const result = settled?.result
      if (result === undefined) throw new Error('the permission command was not acknowledged')
      if (result.kind !== 'success') throw new Error(result.text ?? 'the permission command failed')
    },
    async selectModel(sessionId, route, reasoningEffort) {
      await call('session', 'selectModel', {
        sessionId,
        ...(route.provider === undefined ? {} : { provider: route.provider }),
        model: route.model,
        ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
      })
    },
    async prompt(input) {
      await call('session', 'prompt', {
        sessionId: input.sessionId,
        requestId: 'dsh-agents-' + crypto.randomUUID(),
        mode: 'queue',
        content: [{ type: 'text', text: input.text }],
      })
    },
  }
}

/** In-process owner peer; it invokes methods and receives no forwarded events. */
function ownerPeer(signal?: AbortSignal): GatewayPeer {
  return {
    id: ('dsh-agents-owner:' + crypto.randomUUID()) as GatewayPeer['id'],
    principal: { kind: 'owner' },
    ...(signal === undefined ? {} : { signal }),
    interactions: 'none',
    dispose: () => Promise.resolve(),
  } as GatewayPeer
}

/** Refuse a preset the Host cannot honor before creating a session. */
export async function resolvePinnedPreset(
  gateway: Pick<MemberRunGateway, 'listPresets'>,
  preset: string | undefined,
): Promise<string | undefined> {
  if (preset === undefined) return undefined
  const presets = await gateway.listPresets()
  if (presets === undefined) {
    throw new AgentsError('preset-registry-unavailable', 'this deployment serves no host agent-preset registry, so preset "' + preset + '" cannot be resolved')
  }
  const found = presets.find(candidate => candidate.id === preset)
  if (found === undefined) {
    throw new AgentsError('preset-unknown', 'the host agent-preset registry has no preset "' + preset + '"')
  }
  if (found.broken !== undefined) {
    throw new AgentsError('preset-unavailable', 'the host agent-preset registry reports preset "' + found.id + '" unusable: ' + found.broken)
  }
  return found.id
}

export async function loadOfferedPresets(gateway: Pick<MemberRunGateway, 'listPresets'>): Promise<DiscoveryResult<readonly string[] | undefined>> {
  let presets: readonly PresetInfo[] | undefined
  try {
    presets = await gateway.listPresets()
  } catch {
    return { ok: false }
  }
  if (presets === undefined) return { ok: true, value: undefined }
  const offered = presets.filter(preset => preset.broken === undefined && preset.hidden !== true).map(preset => preset.id)
  return { ok: true, value: offered.length === 0 ? undefined : offered }
}
