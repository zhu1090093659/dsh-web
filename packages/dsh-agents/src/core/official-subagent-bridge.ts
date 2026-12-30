import type { HarnessProfile } from '../protocol.ts'

export type OfficialSubagentProviderName = 'claude-code' | 'codex'

export interface OfficialSubagentBridgeOverrides {
  readonly model?: string
  readonly reasoningEffort?: string
}

export interface OfficialSubagentBridgeInput {
  readonly profile: HarnessProfile
  readonly executionMode?: 'session' | 'one-shot'
  readonly hasOwnAdapter: boolean
  readonly hasProvider: (name: OfficialSubagentProviderName) => boolean
  readonly overrides?: OfficialSubagentBridgeOverrides
}

export interface OfficialSubagentBridgeDecision {
  readonly useOfficial: boolean
  readonly provider?: OfficialSubagentProviderName
  readonly reason: string
}

function hasText(value: unknown): boolean {
  return typeof value === 'string' && value.trim() !== ''
}

function hasUnsupportedOverrides(
  profile: HarnessProfile,
  overrides: OfficialSubagentBridgeOverrides | undefined,
): string | undefined {
  if (hasText(profile.command)) return 'command'
  if (hasText(profile.model) || hasText(overrides?.model)) return 'model'
  if (hasText(profile.reasoningEffort) || hasText(overrides?.reasoningEffort)) return 'reasoningEffort'
  if (hasText(profile.cliProfile)) return 'cliProfile'
  if (hasText(profile.settingsPath)) return 'settingsPath'
  if (profile.settings !== undefined && typeof profile.settings === 'object' && profile.settings !== null && Object.keys(profile.settings).length > 0) {
    return 'settings'
  }
  if (hasText(profile.agent)) return 'agent'
  if (Array.isArray(profile.args) && profile.args.length > 0) return 'args'
  if (profile.env !== undefined && Object.keys(profile.env).length > 0) return 'env'
  return undefined
}

function officialProviderForAdapter(adapter: string): OfficialSubagentProviderName | undefined {
  if (adapter === 'claude-code' || adapter === 'codex') return adapter
  return undefined
}

/**
 * Decides whether a harness delegation can safely bridge to the official
 * on-demand subagent packages (`@deepseek-ai/dsh-subagent-claude-code` or
 * `@deepseek-ai/dsh-subagent-codex`). All five gates must pass; otherwise
 * execution stays on the persistent dsh-agents adapter path.
 */
export function resolveOfficialSubagentBridge(input: OfficialSubagentBridgeInput): OfficialSubagentBridgeDecision {
  const { profile, executionMode = 'session', hasOwnAdapter, hasProvider, overrides } = input
  const provider = officialProviderForAdapter(profile.adapter)
  if (provider === undefined || !hasProvider(provider)) {
    return { useOfficial: false, reason: 'official-provider-missing' }
  }
  if (executionMode !== 'one-shot' && hasOwnAdapter) {
    return { useOfficial: false, reason: 'session-mode-uses-own-adapter' }
  }
  if (profile.transport !== 'local') {
    return { useOfficial: false, reason: 'non-local-transport' }
  }
  if (profile.permissions === 'manual') {
    return { useOfficial: false, reason: 'manual-permissions-unsupported' }
  }
  const unsupported = hasUnsupportedOverrides(profile, overrides)
  if (unsupported !== undefined) {
    return { useOfficial: false, reason: 'unsupported-override:' + unsupported }
  }
  return {
    useOfficial: true,
    provider,
    reason: hasOwnAdapter ? 'one-shot-local-auto' : 'fallback-missing-own-adapter',
  }
}
