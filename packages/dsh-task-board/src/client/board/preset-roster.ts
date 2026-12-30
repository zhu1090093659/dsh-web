import type { ClientRemote } from '@deepseek-ai/dsh-api-remotes/client'
import type { ExecutionPresetOption } from '../../core/controller.ts'

export type PresetRemote = ClientRemote['agentPresets']

export interface PresetRosterRow {
  id: string
  name?: string
  nameKey?: string
  description?: string
  broken?: string
  isDefault: boolean
}

/** Reads the roster only inside the caller's injected namespace; a failed read leaves options untouched. */
export async function readPresetRoster(remote: PresetRemote): Promise<{
  ok: boolean
  presets: readonly PresetRosterRow[]
  unavailable?: readonly PresetRosterRow[]
}> {
  const response = await remote.list()
  if (!response.ok) return { ok: false, presets: [] }
  const extra = (response.value as { unavailable?: readonly PresetRosterRow[] }).unavailable
  return {
    ok: true,
    presets: response.value.presets as readonly PresetRosterRow[],
    ...(Array.isArray(extra) ? { unavailable: extra } : {}),
  }
}

export function presetOptionsFromRoster(presets: readonly PresetRosterRow[]): ExecutionPresetOption[] {
  return presets.map(preset => ({
    id: preset.id,
    name: preset.name,
    ...(preset.nameKey === undefined ? {} : { nameKey: preset.nameKey }),
    description: preset.description,
    broken: preset.broken,
    isDefault: preset.isDefault,
  }))
}
