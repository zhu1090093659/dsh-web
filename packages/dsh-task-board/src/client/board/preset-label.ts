import type { ExecutionPresetOption } from '../../core/controller.ts'
import { t, type TaskBoardKey } from '../locales.ts'

const BUILTIN_PRESET_LABELS: Record<string, TaskBoardKey> = {
  standard: 'preset.builtin.standard',
  ptc: 'preset.builtin.ptc',
  minimal: 'preset.builtin.minimal',
  cordis: 'preset.builtin.cordis',
}

export function isBuiltinPreset(id: string): boolean {
  return BUILTIN_PRESET_LABELS[id] !== undefined
}

export function presetLabel(preset: Pick<ExecutionPresetOption, 'id' | 'name'>): string {
  const builtin = BUILTIN_PRESET_LABELS[preset.id]
  if (builtin !== undefined && (preset.name ?? '').trim() === '') return t(builtin)
  return preset.name ?? preset.id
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
