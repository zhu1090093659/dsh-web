import { afterEach, describe, expect, it } from 'vitest'
import { evaluatePage } from '../../src/core/evaluate.ts'
import { CdpClient } from '../../src/core/cdp.ts'
import type { TabManager } from '../../src/core/tabs.ts'
import { FakeTransport } from '../helpers/fake-cdp.ts'
import { startFakeCdpEndpoint, type FakeCdpEndpoint } from '../helpers/fake-cdp-endpoint.ts'

function scope(transport: FakeTransport) {
  return { transport, tabs: { sessionOf: () => 'session-1' } as unknown as TabManager }
}

const contractEndpoints: FakeCdpEndpoint[] = []
const contractClients: CdpClient[] = []

afterEach(async () => {
  for (const client of contractClients.splice(0)) client.close()
  for (const endpoint of contractEndpoints.splice(0)) await endpoint.close()
})

async function connectScope(answers: Record<string, unknown>) {
  const endpoint = await startFakeCdpEndpoint({ answers })
  contractEndpoints.push(endpoint)
  const client = await CdpClient.connect(endpoint.wsUrl)
  contractClients.push(client)
  return {
    endpoint,
    scope: { transport: client, tabs: { sessionOf: () => 'session-1' } as unknown as TabManager },
  }
}

describe('evaluatePage', () => {
  it('operator evaluates an expression and gets the JSON-rendered value with its type', async () => {
    // Given a page returning an object
    // When it is evaluated with awaitPromise enabled
    // Then the value is JSON text and the configured type is returned
    const transport = new FakeTransport()
    transport.responses.set('Runtime.evaluate', { result: { value: { ok: true }, type: 'object' } })
    const result = await evaluatePage(scope(transport), 'tab-1', '({ ok: true })')
    expect(result.valueText).toBe('{"ok":true}')
    expect(result.valueType).toBe('object')
    expect(transport.lastCall('Runtime.evaluate')?.params.awaitPromise).toBe(true)
  })

  it('operator reads a primitive string from the unwrapped remote object', async () => {
    // Given a page returning a plain string
    // When browser_evaluate evaluates document.title
    // Then valueText is the string itself and valueType is string
    const transport = new FakeTransport()
    transport.responses.set('Runtime.evaluate', { result: { value: 'Probe', type: 'string' } })
    const result = await evaluatePage(scope(transport), 'tab-1', 'document.title')
    expect(result).toEqual({ tabId: 'tab-1', valueText: 'Probe', valueType: 'string', truncated: false })
  })

  it('operator bounds a large result and reports truncation', async () => {
    // Given a page returning more text than the budget
    // When the budget is one hundred characters
    // Then the text is bounded and truncated is true
    const transport = new FakeTransport()
    transport.responses.set('Runtime.evaluate', { result: { value: 'x'.repeat(500), type: 'string' } })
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

describe('evaluatePage over CdpClient', () => {
  it('operator evaluates 1 + 1 through the real CDP client and receives 2 as a number', async () => {
    // Given a CDP endpoint answering Runtime.evaluate with a wire result.result RemoteObject
    // When evaluatePage runs over a real CdpClient connection
    // Then the unwrapped RemoteObject value 2 is returned and the page session received the call
    const { endpoint, scope: clientScope } = await connectScope({
      'Runtime.evaluate': { result: { type: 'number', value: 2 } },
    })
    const result = await evaluatePage(clientScope, 'tab-1', '1 + 1')
    expect(result).toEqual({ tabId: 'tab-1', valueText: '2', valueType: 'number', truncated: false })
    const sent = endpoint.received.at(-1)
    expect(sent?.method).toBe('Runtime.evaluate')
    expect(sent?.sessionId).toBe('session-1')
    expect(sent?.params).toMatchObject({ expression: '1 + 1', returnByValue: true, awaitPromise: true, userGesture: true })
  })

  it('operator reads document.title and object values through the real CDP client', async () => {
    // Given a CDP endpoint answering a string RemoteObject then an object RemoteObject
    // When both expressions are evaluated over real CdpClient connections
    // Then the title is raw text and the object is JSON-rendered with its RemoteObject type
    const titleCall = await connectScope({ 'Runtime.evaluate': { result: { type: 'string', value: 'Probe' } } })
    const title = await evaluatePage(titleCall.scope, 'tab-1', 'document.title')
    const objectCall = await connectScope({ 'Runtime.evaluate': { result: { type: 'object', value: { a: 1, b: [2, 3] } } } })
    const objectResult = await evaluatePage(objectCall.scope, 'tab-1', '({ a: 1, b: [2, 3] })')
    expect(title).toEqual({ tabId: 'tab-1', valueText: 'Probe', valueType: 'string', truncated: false })
    expect(objectResult).toEqual({ tabId: 'tab-1', valueText: '{"a":1,"b":[2,3]}', valueType: 'object', truncated: false })
  })

  it('operator bounds a long string over the real CDP client', async () => {
    // Given a CDP endpoint returning 500 characters in its RemoteObject value
    // When evaluatePage runs with a 100-character budget
    // Then valueText is 100 characters long and truncated is true
    const { scope: clientScope } = await connectScope({
      'Runtime.evaluate': { result: { type: 'string', value: 'x'.repeat(500) } },
    })
    const result = await evaluatePage(clientScope, 'tab-1', "'x'.repeat(500)", 100)
    expect(result).toEqual({ tabId: 'tab-1', valueText: 'x'.repeat(100), valueType: 'string', truncated: true })
  })

  it('operator surfaces the exception description from a real CDP exceptionDetails payload', async () => {
    // Given a CDP endpoint returning exceptionDetails with a thrown Error description
    // When evaluatePage runs over a real CdpClient connection
    // Then the call rejects with the page rejection message and not an undefined value
    const { scope: clientScope } = await connectScope({
      'Runtime.evaluate': {
        result: { type: 'object', subtype: 'error', description: 'Error: probe boom' },
        exceptionDetails: { text: 'Uncaught', exception: { description: 'Error: probe boom' } },
      },
    })
    await expect(evaluatePage(clientScope, 'tab-1', "throw new Error('probe boom')"))
      .rejects.toThrow('the page rejected the expression: Error: probe boom')
  })
})
