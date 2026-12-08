import type { Context } from '@deepseek-ai/cordis'
import type { TeamAgentBinding } from './bindings.ts'
import { clearHostToken, describeHostToken, setHostToken } from './credentials.ts'
import type { TeamExtensionSummary } from './service.ts'

/** Entry ids ordered from most to least specific. */
export const TEAM_ENTRY_IDS: readonly string[] = ['web-ui-task-board-team', 'ui-task-board-team', 'task-board-team']

interface SettingsDescriptor {
  ns?: unknown
  value?: unknown
  revision?: unknown
}

type SettingsPathOp =
  | { op: 'set'; path: readonly string[]; value: unknown }
  | { op: 'unset'; path: readonly string[] }

export interface SettingsFace {
  readonly writable: boolean
  describe(options?: { redactSecrets?: boolean }): SettingsDescriptor[]
  mutate(ns: string, ops: readonly SettingsPathOp[], expectedRevision?: number): Promise<void>
}

/** Settings are optional so profile patches still configure deployments without the service. */
export function resolveSettingsFace(ctx: Context): SettingsFace | undefined {
  try {
    const get = (ctx as { get?: (name: string) => unknown }).get
    if (typeof get !== 'function') return undefined
    const face = get.call(ctx, 'settings') as SettingsFace | undefined
    if (face === undefined) return undefined
    return typeof face.describe === 'function' && typeof face.mutate === 'function' ? face : undefined
  } catch {
    return undefined
  }
}

export function findTeamSettingsEntry(face: SettingsFace): { ns: string; revision: number } | undefined {
  let descriptors: SettingsDescriptor[]
  try {
    descriptors = face.describe({ redactSecrets: true })
  } catch {
    return undefined
  }
  for (const wanted of TEAM_ENTRY_IDS) {
    const hit = descriptors.find(descriptor => descriptor.ns === wanted)
    if (hit !== undefined) {
      return { ns: wanted, revision: typeof hit.revision === 'number' ? hit.revision : 0 }
    }
  }
  return undefined
}

export interface TeamSetupStatus {
  hubUrl: string
  teamId: string
  /** Reports token presence only, never the value. */
  token: { configured: boolean; writable: boolean; ref: string; source?: string }
  agents: readonly TeamAgentBinding[]
  hostname: string
  questionWaitMinutes: number
  provider?: TeamExtensionSummary
  writable: boolean
}

export interface TeamSetupPatch {
  hubUrl?: string
  teamId?: string
  agents?: readonly TeamAgentBinding[]
  hostname?: string
  questionWaitMinutes?: number
}

export interface TeamSetupOptions {
  ctx: Context
  current: () => {
    hubUrl: string
    teamId: string
    agents: readonly TeamAgentBinding[]
    hostname: string
    tokenRef: string
    questionWaitMinutes?: number
  }
  provider: () => TeamExtensionSummary | undefined
  reload?: () => void
}

export class TeamSetup {
  readonly #options: TeamSetupOptions
  /** Cached credential status, refreshed on mount and after writes. */
  #token: { configured: boolean; writable: boolean; ref: string; source?: string } | undefined
  onWrite: (() => void) | undefined

  constructor(options: TeamSetupOptions) {
    this.#options = options
  }

  tokenConfigured(): boolean {
    return this.#token?.configured === true
  }

  async refreshToken(): Promise<void> {
    const current = this.#options.current()
    this.#token = await describeHostToken(this.#options.ctx, current.tokenRef)
  }

  /** The only token path: accept a pasted value once and never return it to a client. */
  async saveToken(value: string): Promise<void> {
    const trimmed = value.trim()
    if (trimmed === '') throw new Error('the Host Token must be a non-empty value')
    const current = this.#options.current()
    await setHostToken(this.#options.ctx, current.tokenRef, trimmed)
    await this.refreshToken()
    this.onWrite?.()
  }

  async clearToken(): Promise<void> {
    const current = this.#options.current()
    await clearHostToken(this.#options.ctx, current.tokenRef)
    await this.refreshToken()
    this.onWrite?.()
  }

  async status(): Promise<TeamSetupStatus> {
    const current = this.#options.current()
    const token = await describeHostToken(this.#options.ctx, current.tokenRef)
    this.#token = token
    const face = resolveSettingsFace(this.#options.ctx)
    return {
      hubUrl: current.hubUrl,
      teamId: current.teamId,
      agents: current.agents.map(binding => ({ ...binding })),
      hostname: current.hostname,
      questionWaitMinutes: current.questionWaitMinutes ?? 0,
      token,
      writable: face !== undefined && face.writable !== false,
      ...(this.#options.provider() === undefined ? {} : { provider: this.#options.provider() as TeamExtensionSummary }),
    }
  }

  /** Write all fields against one revision so concurrent edits cannot split related settings. */
  async save(patch: TeamSetupPatch): Promise<TeamSetupStatus> {
    const operations: SettingsPathOp[] = []
    if (patch.hubUrl !== undefined) operations.push({ op: 'set', path: ['hubUrl'], value: normalizeHubUrl(patch.hubUrl) })
    if (patch.teamId !== undefined) operations.push({ op: 'set', path: ['teamId'], value: patch.teamId.trim() })
    if (patch.hostname !== undefined) operations.push({ op: 'set', path: ['hostname'], value: patch.hostname.trim() })
    if (patch.agents !== undefined) operations.push({ op: 'set', path: ['agents'], value: normalizeBindings(patch.agents) })
    if (patch.questionWaitMinutes !== undefined) {
      const minutes = Number.isFinite(patch.questionWaitMinutes) ? Math.max(0, Math.trunc(patch.questionWaitMinutes)) : 0
      operations.push({ op: 'set', path: ['questionWaitMinutes'], value: minutes })
    }
    if (operations.length > 0) {
      const face = resolveSettingsFace(this.#options.ctx)
      if (face === undefined) throw new Error('this deployment serves no settings surface, so the team settings cannot be written')
      if (face.writable === false) throw new Error('this deployment serves configuration read-only')
      const entry = findTeamSettingsEntry(face)
      if (entry === undefined) throw new Error('this deployment exposes no settings form for the team extension')
      await face.mutate(entry.ns, operations, entry.revision)
    }
    this.#options.reload?.()
    this.onWrite?.()
    return await this.status()
  }
}

/** Normalize an absolute HTTP(S) URL; throw for any other value. */
export function normalizeHubUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, '')
  if (trimmed === '') return ''
  let url: URL
  try {
    url = new URL(trimmed)
  } catch {
    throw new Error('the hub URL must be an absolute http(s) URL')
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new Error('the hub URL must be an absolute http(s) URL')
  }
  return trimmed
}

export function normalizeBindings(raw: readonly TeamAgentBinding[]): TeamAgentBinding[] {
  const seen = new Set<string>()
  const result: TeamAgentBinding[] = []
  for (const binding of raw) {
    const memberId = typeof binding?.memberId === 'string' ? binding.memberId.trim() : ''
    if (memberId === '' || seen.has(memberId)) continue
    seen.add(memberId)
    const name = typeof binding.name === 'string' ? binding.name.trim() : ''
    result.push({ memberId, ...(name === '' ? {} : { name }) })
  }
  return result
}