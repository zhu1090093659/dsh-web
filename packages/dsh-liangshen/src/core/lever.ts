
export const LIANGSHEN_PRESET_ID = 'liangshen'

export type LeverState =
  | 'on'
  | 'off'
  | 'locked'
  | 'missing'

export interface LeverFacts {
  blank: boolean
  agentPreset?: string
  available: readonly string[]
  fallback?: string
  previous?: string
}

export function leverState(facts: LeverFacts): LeverState {
  if (!facts.available.includes(LIANGSHEN_PRESET_ID)) return 'missing'
  if (!facts.blank) return 'locked'
  return facts.agentPreset === LIANGSHEN_PRESET_ID ? 'on' : 'off'
}

/**
 * Skip LiangShen and stale roster ids when choosing a restore target; the
 * fallback keeps push-up usable when the deployment default is LiangShen.
 */
export function restoreTarget(facts: LeverFacts): string | undefined {
  for (const candidate of [facts.previous, facts.fallback]) {
    if (candidate === undefined || candidate === LIANGSHEN_PRESET_ID) continue
    if (facts.available.includes(candidate)) return candidate
  }
  return facts.available.find(candidate => candidate !== LIANGSHEN_PRESET_ID)
}

export function isActionable(state: LeverState): boolean {
  return state === 'on' || state === 'off'
}
