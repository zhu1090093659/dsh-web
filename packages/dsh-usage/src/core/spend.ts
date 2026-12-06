


export type SpendCurrency = 'CNY' | 'USD'


export interface SpendDisplay {

  currency: SpendCurrency

  cnyPerUsd: number
}


export const DEFAULT_CNY_PER_USD = 7.2


export const DEFAULT_SPEND_DISPLAY: SpendDisplay = { currency: 'CNY', cnyPerUsd: DEFAULT_CNY_PER_USD }


export function resolveSpendDisplay(input?: { currency?: unknown; cnyPerUsd?: unknown }): SpendDisplay {
  const currency: SpendCurrency = input?.currency === 'USD' ? 'USD' : 'CNY'
  const rate = typeof input?.cnyPerUsd === 'number' && Number.isFinite(input.cnyPerUsd) && input.cnyPerUsd > 0
    ? input.cnyPerUsd
    : DEFAULT_CNY_PER_USD
  return { currency, cnyPerUsd: rate }
}


export function formatSpend(costCny: number, display: SpendDisplay = DEFAULT_SPEND_DISPLAY): string {
  const safe = Number.isFinite(costCny) && costCny > 0 ? costCny : 0
  if (display.currency === 'USD') {
    const rate = Number.isFinite(display.cnyPerUsd) && display.cnyPerUsd > 0 ? display.cnyPerUsd : DEFAULT_CNY_PER_USD
    return '$' + (safe / rate).toFixed(2)
  }
  return '¥' + safe.toFixed(2)
}
