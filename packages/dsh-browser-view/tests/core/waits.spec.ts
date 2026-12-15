import { describe, expect, it } from 'vitest'
import { buildWaitExpression, waitForCondition } from '../../src/core/waits.ts'
import type { TabManager } from '../../src/core/tabs.ts'
import { FakeTransport } from '../helpers/fake-cdp.ts'

function scope(transport: FakeTransport) {
  return { transport, tabs: { sessionOf: () => 'session-1' } as unknown as TabManager }
}

describe('browser_wait expressions', () => {
  it('operator waits for visible text and the expression is valid page JavaScript', () => {
    // Given a text condition carrying quotes
    // When its expression is built
    // Then it parses and carries the JSON encoded literal
    const expression = buildWaitExpression({ text: 'Saved "now"' })
    expect(() => new Function(`return ${expression}`)).not.toThrow()
    expect(expression).toContain('Saved')
  })

  it('operator combines selector and URL conditions with AND semantics', () => {
    // Given a visible button selector and a URL fragment
    // When the expression is built
    // Then both predicates appear in one Boolean expression
    const expression = buildWaitExpression({ selector: '#save', state: 'visible', url: '/done' })
    expect(expression).toContain('getBoundingClientRect')
    expect(expression).toContain('location.href.includes')
    expect(expression).toContain(' && ')
  })
})

describe('waitForCondition', () => {
  it('operator waits for a polled value that becomes true and reports the condition', async () => {
    // Given a page that answers false then true
    // When the wait polls for text
    // Then it resolves with the tab id and summary, and evaluated the predicate twice
    const transport = new FakeTransport()
    let calls = 0
    transport.responses.set('Runtime.evaluate', () => ({ result: { value: ++calls >= 2 } }))
    const result = await waitForCondition(scope(transport), 'tab-1', { text: 'Ready' }, { timeoutMs: 500, pollMs: 10 })
    expect(result.tabId).toBe('tab-1')
    expect(result.summary).toContain('Ready')
    expect(transport.callsOf('Runtime.evaluate')).toHaveLength(2)
  })

  it('operator waits zero milliseconds on an unmet condition and the timeout names the condition', async () => {
    // Given a page that never satisfies the condition
    // When the timeout is zero
    // Then the wait rejects without an unbounded poll
    const transport = new FakeTransport()
    transport.responses.set('Runtime.evaluate', { result: { value: false } })
    await expect(waitForCondition(scope(transport), 'tab-1', { selector: '#save' }, { timeoutMs: 0 })).rejects.toThrow(/timed out.*#save/)
  })
})
