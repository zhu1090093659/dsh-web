export interface SpendSample {
  readonly at: number
  readonly costCny: number
  readonly tokens: number
  readonly calls: number
}

export interface SpendTotals {
  readonly costCny: number
  readonly tokens: number
  readonly calls: number
}

export interface DshUsageServiceFace {
  spendSince(sinceMs: number): SpendTotals | undefined
  onSpend(listener: (sample: SpendSample) => void): () => void
}

export const SPEND_SAMPLE_MAX = 8192
export const SPEND_SAMPLE_RETENTION_MS = 7 * 24 * 60 * 60 * 1000
export const SPEND_SAMPLES_SCHEMA_VERSION = 1 as const

function isNonNegativeFinite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

export function normalizeSpendSample(value: unknown): SpendSample | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const row = value as Record<string, unknown>
  if (!isNonNegativeFinite(row.at) || row.at <= 0) return undefined
  if (!isNonNegativeFinite(row.costCny) || !isNonNegativeFinite(row.tokens) || !isNonNegativeFinite(row.calls)) return undefined
  return { at: row.at, costCny: row.costCny, tokens: row.tokens, calls: row.calls }
}

export function pruneSpendSamples(samples: readonly SpendSample[], now: number): SpendSample[] {
  const cutoff = now - SPEND_SAMPLE_RETENTION_MS
  const kept = samples.filter(sample => sample.at >= cutoff)
  return kept.length > SPEND_SAMPLE_MAX ? kept.slice(kept.length - SPEND_SAMPLE_MAX) : kept
}

export function appendSpendSample(samples: readonly SpendSample[], sample: SpendSample, now: number): SpendSample[] {
  const valid = normalizeSpendSample(sample)
  if (valid === undefined) return [...samples]
  return pruneSpendSamples([...samples, valid], now)
}

export function sumSpendSince(samples: readonly SpendSample[], sinceMs: number): SpendTotals {
  let costCny = 0
  let tokens = 0
  let calls = 0
  for (const sample of samples) {
    if (sample.at < sinceMs) continue
    costCny += sample.costCny
    tokens += sample.tokens
    calls += sample.calls
  }
  return { costCny, tokens, calls }
}

export function deserializeSpendSamples(value: unknown): SpendSample[] {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return []
  const raw = (value as Record<string, unknown>).samples
  if (!Array.isArray(raw)) return []
  const out: SpendSample[] = []
  for (const item of raw) {
    const valid = normalizeSpendSample(item)
    if (valid !== undefined) out.push(valid)
  }
  return out.length > SPEND_SAMPLE_MAX ? out.slice(out.length - SPEND_SAMPLE_MAX) : out
}
