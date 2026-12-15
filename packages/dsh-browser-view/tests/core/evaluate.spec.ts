import { describe, expect, it } from 'vitest'
import { evaluatePage } from '../../src/core/evaluate.ts'
import type { TabManager } from '../../src/core/tabs.ts'
import { FakeTransport } from '../helpers/fake-cdp.ts'

function scope(transport: FakeTransport) {
  return { transport, tabs: { sessionOf: () => 'session-1' } as unknown as TabManager }
}

describe('evaluatePage', () => {
  it('operator evaluates an expression and gets the JSON-rendered value with its type', async () => {
    // Given a page returning an object
    // When it is evaluated with awaitPromise enabled
    // Then the value is JSON text and the configured type is returned
    const transport = new FakeTransport()
    transport.responses.set('Runtime.evaluate', { result: { result: { value: { ok: true }, type: 'object' } } })
    const result = await evaluatePage(scope(transport), 'tab-1', '({ ok: true })')
    expect(result.valueText).toBe('{"ok":true}')
    expect(result.valueType).toBe('object')
    expect(transport.lastCall('Runtime.evaluate')?.params.awaitPromise).toBe(true)
  })

  it('operator bounds a large result and reports truncation', async () => {
    // Given a page returning more text than the budget
    // When the budget is one hundred characters
    // Then the text is bounded and truncated is true
    const transport = new FakeTransport()
    transport.responses.set('Runtime.evaluate', { result: { result: { value: 'x'.repeat(500), type: 'string' } } })
    const result = await evaluatePage(scope(transport), 'tab-1', 'document.body.innerText', 100)
    expect(result.valueText).toHaveLength(100)
    expect(result.truncated).toBe(true)
  })

  it('operator evaluates a page exception and the call refuses with the page message', async () => {
    // Given a page exception response
    // When it is evaluated
    // Then the call rejects and names the exception text
    const transport = new FakeTransport()
    transport.responses.set('Runtime.evaluate', { exceptionDetails: { text: 'ReferenceError: nope is not defined' } })
    await expect(evaluatePage(scope(transport), 'tab-1', 'nope')).rejects.toThrow(/ReferenceError/)
  })
})
