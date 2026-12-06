
export const DEFAULT_SPEND_BUDGET_TOKENS = 0

export function spendCapReached(usedTokens: number, cap: number): boolean {
  return cap > 0 && usedTokens >= cap
}

export function spendCapMessage(usedTokens: number, cap: number): string {
  return `spend cap reached: ${usedTokens} tokens of ${cap} today; raise the cap in the task board settings`
}
