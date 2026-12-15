import { describe, expect, it } from 'vitest'
import { assertSupportedJsonSchema, validateJsonSchemaValue } from '@deepseek-ai/dsh-tools'
import type { ToolDefinition, ToolRunContext } from '@deepseek-ai/dsh-tools'
import { createBrowserTools } from '../../src/host/tools.ts'
import { createFakeBrowser } from '../helpers/fake-browser.ts'

function exec(sessionId = 'session-a'): ToolRunContext {
  return { callId: 'call-1', rootCallId: 'call-1', token: Symbol('token'), name: 'browser_test', arguments: {}, signal: new AbortController().signal, agent: { session: { id: sessionId } }, deferContext: () => undefined, concludeTurn: () => undefined } as unknown as ToolRunContext
}

function setup() {
  const browser = createFakeBrowser()
  const tools = createBrowserTools({ service: browser.service })
  const byName = (name: string): ToolDefinition => {
    const found = tools.find(tool => tool.name === name)
    if (found === undefined) throw new Error(`missing tool ${name}`)
    return found
  }
  return { browser, tools, byName }
}

describe('AI efficiency tools', () => {
  it('operator sees the expanded documented catalog and every new output schema is supported', () => {
    // Given the tool factory over a fake browser
    // When all tool schemas are checked
    // Then find, wait, evaluate, hover and network request are present and valid
    const { tools } = setup()
    const names = tools.map(tool => tool.name)
    expect(names).toEqual(expect.arrayContaining(['browser_find', 'browser_wait', 'browser_evaluate', 'browser_hover', 'browser_network_request']))
    for (const name of names) expect(() => assertSupportedJsonSchema(tools.find(tool => tool.name === name)!.output.schema), name).not.toThrow()
  })

  it('operator snapshots twice with the prior revision and receives a compact unchanged delta', async () => {
    // Given a page whose snapshot did not change
    // When the second snapshot names the first revision
    // Then a revision is assigned and the delta reports three unchanged nodes
    const { byName } = setup()
    const first = await byName('browser_snapshot').execute({}, exec()) as { revision: number }
    const second = await byName('browser_snapshot').execute({ since_revision: first.revision }, exec()) as { revision: number; delta: { unchanged: number } }
    expect(second.revision).toBe(first.revision + 1)
    expect(second.delta.unchanged).toBe(3)
  })

  it('operator finds a named button without receiving the whole page and validates the answer', async () => {
    // Given a page with three nodes including a Go button
    // When browser_find searches for Go
    // Then only that node is returned with a ref and the value validates
    const { byName } = setup()
    const tool = byName('browser_find')
    const value = await tool.execute({ query: 'go' }, exec()) as { nodes: Array<{ name?: string }>; revision: number }
    expect(value.nodes.map(node => node.name)).toEqual(['Go'])
    expect(value.revision).toBeGreaterThan(0)
    expect(validateJsonSchemaValue(tool.output.schema, value as never)).toEqual([])
  })

  it('operator waits through browser_wait and reads a evaluated value through browser_evaluate', async () => {
    // Given a page that answers true to the wait predicate and 42 to evaluation
    // When both tools run
    // Then the wait resolves and evaluate returns a bounded typed text
    const { browser, byName } = setup()
    browser.transport.responses.set('Runtime.evaluate', { result: { value: true } })
    const waited = await byName('browser_wait').execute({ text: 'Ready', timeout_ms: 10 }, exec()) as { waitedMs: number }
    expect(waited.waitedMs).toBeGreaterThanOrEqual(0)
    browser.transport.responses.set('Runtime.evaluate', { result: { result: { value: 42, type: 'number' } } })
    const evaluated = await byName('browser_evaluate').execute({ expression: '6 * 7' }, exec()) as { valueText: string; valueType: string }
    expect(evaluated.valueText).toBe('42')
    expect(evaluated.valueType).toBe('number')
  })

  it('operator hovers after a snapshot and the result carries the new observation revision', async () => {
    // Given a snapshot and a visible button
    // When browser_hover targets its ref
    // Then a mouseMoved event is sent and an observation revision is included
    const { browser, byName } = setup()
    await byName('browser_snapshot').execute({}, exec())
    const value = await byName('browser_hover').execute({ ref: 2 }, exec()) as { observation?: { revision: number } }
    expect(value.observation?.revision).toBeGreaterThan(1)
    expect(browser.transport.callsOf('Input.dispatchMouseEvent').some(call => call.params.type === 'mouseMoved')).toBe(true)
  })
})
