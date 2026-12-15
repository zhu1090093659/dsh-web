/** Polling lives above CDP so every wait uses the same page-side predicate and timeout rules. */

import type { CdpTransport } from './cdp.ts'
import type { TabManager } from './tabs.ts'
import { WAIT_MAX_TIMEOUT_MS } from './protocol.ts'

export type WaitState = 'visible' | 'attached' | 'hidden' | 'detached'

export interface WaitCondition {
  text?: string
  selector?: string
  url?: string
  state?: WaitState
}

export interface WaitResult {
  tabId: string
  waitedMs: number
  summary: string
}

export function waitConditionLabel(condition: WaitCondition): string {
  if (condition.selector !== undefined) return `selector ${JSON.stringify(condition.selector)} (${condition.state ?? 'visible'})`
  if (condition.text !== undefined) return `text ${JSON.stringify(condition.text)}`
  return `url containing ${JSON.stringify(condition.url ?? '')}`
}

export function buildWaitExpression(condition: WaitCondition): string {
  const conditions: string[] = []
  if (condition.text !== undefined) {
    const text = JSON.stringify(condition.text)
    conditions.push(`((document.body && document.body.innerText) || '').includes(${text})`)
  }
  if (condition.url !== undefined) conditions.push(`location.href.includes(${JSON.stringify(condition.url)})`)
  if (condition.selector !== undefined) {
    const selector = JSON.stringify(condition.selector)
    const state = condition.state ?? 'visible'
    const presence = `document.querySelector(${selector})`
    if (state === 'attached') conditions.push(`!!${presence}`)
    else if (state === 'detached') conditions.push(`!${presence}`)
    else if (state === 'hidden') conditions.push(`(() => { const el = ${presence}; if (!el) return true; const rect = el.getBoundingClientRect(); const style = getComputedStyle(el); return rect.width === 0 || rect.height === 0 || style.display === 'none' || style.visibility === 'hidden'; })()`)
    else conditions.push(`(() => { const el = ${presence}; if (!el) return false; const rect = el.getBoundingClientRect(); const style = getComputedStyle(el); return rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden'; })()`)
  }
  if (conditions.length === 0) throw new Error('browser_wait needs text, selector, or url')
  return `(() => { try { return Boolean(${conditions.join(' && ')}); } catch (_error) { return false; } })()`
}

export async function waitForCondition(
  scope: { transport: CdpTransport; tabs: TabManager },
  tabId: string,
  condition: WaitCondition,
  options: { timeoutMs?: number; pollMs?: number } = {},
): Promise<WaitResult> {
  const timeoutMs = Math.min(WAIT_MAX_TIMEOUT_MS, Math.max(0, options.timeoutMs ?? 5000))
  const pollMs = Math.max(10, options.pollMs ?? 100)
  const expression = buildWaitExpression(condition)
  const started = Date.now()
  for (;;) {
    const response = await scope.transport.send<{ result?: { value?: unknown }; exceptionDetails?: { text?: string } }>('Runtime.evaluate', {
      expression, returnByValue: true,
    }, scope.tabs.sessionOf(tabId))
    if (response.exceptionDetails !== undefined) throw new Error(`the page rejected the wait condition: ${response.exceptionDetails.text ?? 'unknown error'}`)
    if (response.result?.value === true) {
      const waitedMs = Date.now() - started
      return { tabId, waitedMs, summary: `Waited ${waitedMs} ms for ${waitConditionLabel(condition)}` }
    }
    if (Date.now() - started >= timeoutMs) throw new Error(`browser_wait timed out after ${timeoutMs} ms waiting for ${waitConditionLabel(condition)}`)
    await new Promise(resolve => setTimeout(resolve, Math.min(pollMs, Math.max(1, timeoutMs - (Date.now() - started)))))
  }
}
