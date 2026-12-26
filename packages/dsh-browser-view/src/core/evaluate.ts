/** One bounded page evaluation, shared by browser_evaluate and explicit assertions. */

import { EVALUATE_MAX_CHARS } from './protocol.ts'
import type { CdpTransport } from './cdp.ts'
import type { TabManager } from './tabs.ts'

export interface EvaluateResult {
  tabId: string
  valueText: string
  valueType: string
  truncated: boolean
  overflowPath?: string
}

export async function evaluatePage(
  scope: { transport: CdpTransport; tabs: TabManager },
  tabId: string,
  expression: string,
  maxChars: number = EVALUATE_MAX_CHARS,
  options: { onOverflow?: (fullText: string) => string | undefined } = {},
): Promise<EvaluateResult> {
  if (expression.trim() === '') throw new Error('browser_evaluate needs a JavaScript expression')
  const response = await scope.transport.send<{ result?: { value?: unknown; type?: unknown; description?: unknown }; exceptionDetails?: { text?: string; exception?: { description?: string } } }>('Runtime.evaluate', {
    expression, returnByValue: true, awaitPromise: true, userGesture: true,
  }, scope.tabs.sessionOf(tabId))
  if (response.exceptionDetails !== undefined) {
    const detail = response.exceptionDetails.exception?.description ?? response.exceptionDetails.text ?? 'unknown error'
    throw new Error(`the page rejected the expression: ${detail}`)
  }
  const remote = response.result
  const value = remote?.value
  let valueText: string
  if (typeof value === 'string') valueText = value
  else if (value === undefined) valueText = String(remote?.description ?? 'undefined')
  else { try { valueText = JSON.stringify(value) ?? String(value) } catch { valueText = String(value) } }
  const limit = Math.max(100, Math.floor(maxChars))
  const truncated = valueText.length > limit
  const overflowPath = truncated ? options.onOverflow?.(valueText) : undefined
  return {
    tabId,
    valueText: truncated ? valueText.slice(0, limit) : valueText,
    valueType: typeof remote?.type === 'string' ? remote.type : typeof value,
    truncated,
    ...(overflowPath !== undefined ? { overflowPath } : {}),
  }
}
