import type { ExecutionPresetOption } from '../../core/controller.ts'
import { t, type TaskBoardKey } from '../locales.ts'

const BUILTIN_PRESET_LABELS: Record<string, TaskBoardKey> = {
  ptc: 'preset.builtin.ptc',
  chat: 'preset.builtin.chat',
  standard: 'preset.builtin.standard',
  minimal: 'preset.builtin.minimal',
  cordis: 'preset.builtin.cordis',
}

const NAME_KEY_LABELS: Record<string, TaskBoardKey> = {
  presetAgentName: 'preset.builtin.ptc',
  presetPtcName: 'preset.builtin.ptc',
  presetChatName: 'preset.builtin.chat',
  presetStandardName: 'preset.builtin.standard',
  presetMinimalName: 'preset.builtin.minimal',
}

export function isBuiltinPreset(id: string): boolean {
  return BUILTIN_PRESET_LABELS[id] !== undefined
}

export function presetLabel(preset: Pick<ExecutionPresetOption, 'id' | 'name' | 'nameKey'>): string {
  if (preset.name !== undefined && preset.name.trim() !== '') return preset.name
  const fromKey = preset.nameKey === undefined ? undefined : NAME_KEY_LABELS[preset.nameKey]
  if (fromKey !== undefined) return t(fromKey)
  const builtin = BUILTIN_PRESET_LABELS[preset.id]
  if (builtin !== undefined) return t(builtin)
  return preset.id
}

export function inheritPresetLabel(presets: readonly ExecutionPresetOption[]): string {
  const fallback = presets.find(preset => preset.isDefault)
  if (fallback === undefined) return t('exec.mode.inherit')
  return t('exec.mode.inheritWith', { preset: presetLabel(fallback) })
}

export interface PresetChoiceRow {
  id: string
  label: string
  disabled: boolean
}

export function presetChoiceRows(presets: readonly ExecutionPresetOption[]): { builtin: PresetChoiceRow[]; custom: PresetChoiceRow[] } {
  const row = (preset: ExecutionPresetOption): PresetChoiceRow => ({
    id: preset.id,
    label: presetLabel(preset)
      + (preset.isDefault ? t('exec.mode.defaultSuffix') : '')
      + (preset.broken !== undefined ? t('exec.mode.brokenSuffix') : ''),
    disabled: preset.broken !== undefined,
  })
  return {
    builtin: presets.filter(preset => isBuiltinPreset(preset.id)).map(row),
    custom: presets.filter(preset => !isBuiltinPreset(preset.id)).map(row),
  }
}
