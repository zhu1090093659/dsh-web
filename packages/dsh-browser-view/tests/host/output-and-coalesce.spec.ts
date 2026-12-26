import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { validateJsonSchemaValue } from '@deepseek-ai/dsh-tools'
import type { ToolDefinition, ToolRunContext } from '@deepseek-ai/dsh-tools'
import { WebSocket } from 'ws'
import { afterEach, describe, expect, it } from 'vitest'
import { fitSnapshotToBudget } from '../../src/core/snapshot.ts'
import type { BrowserSnapshot, BrowserViewEvent } from '../../src/core/protocol.ts'
import { OverflowStore } from '../../src/host/overflow-store.ts'
import type { BrowserViewSink } from '../../src/host/service.ts'
import { socketSink } from '../../src/host/routes.ts'
import { createBrowserTools } from '../../src/host/tools.ts'
import { createFakeBrowser } from '../helpers/fake-browser.ts'

const cleanup: Array<() => void> = []
afterEach(() => { for (const fn of cleanup.splice(0).reverse()) fn() })

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'bv-overflow-test-'))
  cleanup.push(() => { rmSync(dir, { recursive: true, force: true }) })
  return dir
}

function execCtx(callId = 'call-1', sessionId = 'session-a'): ToolRunContext {
  return {
    callId,
    agent: { session: { id: sessionId } },
    signal: new AbortController().signal,
  } as unknown as ToolRunContext
}

function frame(seq: number, tabId = 'tab-1'): Extract<BrowserViewEvent, { kind: 'frame' }> {
  return { v: 1, kind: 'frame', tabId, seq, width: 100, height: 80, data: 'JPEG-' + seq }
}

describe('browser long output: truncation, overflow pointer, toolCallId retention', () => {
  it('operator cuts oversized browser_evaluate text to max_chars and writes the full value to overflowPath', async () => {
    // Given a page expression returning a 5,000 character string
    const fullValue = 'EVAL-HEAD|' + 'q'.repeat(4980) + '|EVAL-TAIL'
    const dir = tempDir()
    const store = new OverflowStore({ dir, keepToolCalls: 3, labelPrefix: 'bv-test' })
    cleanup.push(() => store.dispose())
    const browser = createFakeBrowser({ serviceOptions: { overflowStore: store } })
    browser.transport.responses.set('Runtime.evaluate', () => ({ result: { value: fullValue, type: 'string' } }))
    const tools = createBrowserTools({ service: browser.service })
    const evaluateTool = tools.find(tool => tool.name === 'browser_evaluate') as ToolDefinition
    // When calling the browser_evaluate tool with max_chars 120
    const value = await evaluateTool.execute({ expression: '1+1', max_chars: 120 }, execCtx('call-eval-1')) as Record<string, unknown>
    // Then valueText is bounded, overflowPath exists on disk and holds the complete value, and schema accepts it
    expect(value.truncated).toBe(true)
    expect(String(value.valueText)).toHaveLength(120)
    expect(value.valueText).toBe(fullValue.slice(0, 120))
    expect(typeof value.overflowPath).toBe('string')
    expect(readFileSync(String(value.overflowPath), 'utf8')).toBe(fullValue)
    expect(validateJsonSchemaValue(evaluateTool.output.schema, value as never)).toEqual([])
    const rendered = evaluateTool.output.render({} as never, value as never)
    const text = rendered.map(block => block.type === 'text' ? block.text : '').join('\n')
    expect((JSON.parse(text) as { overflowPath?: string }).overflowPath).toBe(String(value.overflowPath))
    expect(value.summary).toContain('(full text: ' + String(value.overflowPath) + ')')
  })

  it('operator returns small browser_evaluate results without overflowPath or disk writes', async () => {
    // Given a small string evaluation result
    const store = new OverflowStore({ dir: tempDir(), labelPrefix: 'bv-test' })
    cleanup.push(() => store.dispose())
    const browser = createFakeBrowser({ serviceOptions: { overflowStore: store } })
    browser.transport.responses.set('Runtime.evaluate', () => ({ result: { value: 'small-ok', type: 'string' } }))
    // When evaluating with default max_chars
    const result = await browser.service.evaluate('session-a', '1', undefined, undefined, 'call-small')
    // Then result is unchanged and store never created a file
    expect(result).toEqual({ tabId: result.tabId, valueText: 'small-ok', valueType: 'string', truncated: false })
    expect(store.trackedFileCount).toBe(0)
  })

  it('operator cuts huge browser_snapshot nodes to the budget, spills full JSON, and keeps inline refs clickable', async () => {
    // Given a DOM snapshot payload with 80 text-heavy nodes
    const rawNodes = Array.from({ length: 80 }, (_, i) => ({
      tag: 'button',
      depth: 1,
      selector: '#node-' + i,
      role: 'button',
      name: 'Button ' + i,
      text: 'payload-' + i + '-' + 'n'.repeat(120),
    }))
    const store = new OverflowStore({ dir: tempDir(), keepToolCalls: 2, labelPrefix: 'bv-test' })
    cleanup.push(() => store.dispose())
    const browser = createFakeBrowser({ serviceOptions: { overflowStore: store } })
    browser.transport.responses.set('Runtime.evaluate', (params: Record<string, unknown>) => {
      const expression = String(params.expression ?? '')
      if (expression.includes('document.querySelector')) {
        return { result: { value: { ok: true, x: 12, y: 34, tag: 'button', name: 'Button 0', box: { x: 4, y: 24, width: 16, height: 20 } } } }
      }
      return { result: { value: { url: 'https://a.test/', title: 'Big', nodes: rawNodes, truncated: false } } }
    })
    const tools = createBrowserTools({ service: browser.service })
    const snapshotTool = tools.find(tool => tool.name === 'browser_snapshot') as ToolDefinition
    // When calling browser_snapshot with a default budget that cannot hold all 80 verbose nodes via small max_nodes and budget override
    const serviceResult = await browser.service.snapshot('session-a', undefined, { maxOutputChars: 2500, toolCallId: 'call-snap-1' })
    const toolValue = await snapshotTool.execute({ max_nodes: 4000 }, execCtx('call-snap-tool')) as Record<string, unknown>
    // Then inline snapshot is truncated, overflow file holds all 80 nodes, schema validates and a kept ref still clicks
    expect(serviceResult.truncated).toBe(true)
    expect(serviceResult.nodes.length).toBeGreaterThan(0)
    expect(serviceResult.nodes.length).toBeLessThan(80)
    expect(typeof serviceResult.overflowPath).toBe('string')
    const savedJson = JSON.parse(readFileSync(String(serviceResult.overflowPath), 'utf8')) as { nodes: unknown[] }
    expect(savedJson.nodes).toHaveLength(80)
    const firstRef = serviceResult.nodes[0]?.ref
    expect(typeof firstRef).toBe('number')
    await browser.service.click('session-a', { ref: firstRef as number })
    expect(browser.transport.callsOf('Input.dispatchMouseEvent').length).toBeGreaterThan(0)
    expect(validateJsonSchemaValue(snapshotTool.output.schema, toolValue as never)).toEqual([])
  })

  it('operator cleans old snapshot overflow files by toolCallId boundary and removes remaining files on service dispose', async () => {
    // Given a service with an overflow store that keeps newest 2 toolCallIds
    const dir = tempDir()
    const store = new OverflowStore({ dir, keepToolCalls: 2, labelPrefix: 'bv-test' })
    const rawNodes = Array.from({ length: 60 }, (_, i) => ({
      tag: 'p', depth: 1, selector: '#p-' + i, text: 'long text ' + i + ' ' + 't'.repeat(150),
    }))
    const browser = createFakeBrowser({ serviceOptions: { overflowStore: store, snapshotCharBudget: 800 } })
    browser.transport.responses.set('Runtime.evaluate', () => ({ result: { value: { url: 'https://a.test/', title: 'Big', nodes: rawNodes, truncated: false } } }))
    const paths: string[] = []
    // When four different toolCallIds trigger snapshot overflow
    for (const callId of ['c1', 'c2', 'c3', 'c4']) {
      const snap = await browser.service.snapshot('session-a', undefined, { maxOutputChars: 800, toolCallId: callId })
      if (snap.overflowPath !== undefined) paths.push(snap.overflowPath)
    }
    // Then only the newest 2 toolCallId files remain on disk
    expect(paths).toHaveLength(4)
    expect(existsPath(paths[0])).toBe(false)
    expect(existsPath(paths[1])).toBe(false)
    expect(existsPath(paths[2])).toBe(true)
    expect(existsPath(paths[3])).toBe(true)
    // And disposing the service does not touch external stores' ownership beyond its own scope
    await browser.service.dispose()
    store.dispose()
    expect(existsPath(paths[2])).toBe(false)
    expect(existsPath(paths[3])).toBe(false)
  })

  it('operator fits snapshot budget purely and preserves delta when everything fits', () => {
    // Given a small snapshot with a delta and a huge maxChars budget
    const snap: BrowserSnapshot = {
      tabId: 't', url: 'https://a.test/', title: 'A', truncated: false, revision: 4,
      nodes: [{ ref: 0, tag: 'body', depth: 0 }],
      delta: { added: [], changed: [], removedRefs: [], unchanged: 1 },
    }
    // When fitting it with a generous character budget
    const fitted = fitSnapshotToBudget(snap, 100_000)
    // Then nodes, delta and revision are kept intact and no node is omitted
    expect(fitted.omittedNodes).toBe(0)
    expect(fitted.droppedDelta).toBe(false)
    expect(fitted.snapshot).toEqual(snap)
  })
})

function existsPath(path: string | undefined): boolean {
  if (path === undefined) return false
  try { readFileSync(path); return true } catch { return false }
}

describe('browser frame streaming: coalesceLatest and socket backpressure', () => {
  it('operator collapses a synchronous burst of frames into the newest frame per sink', async () => {
    // Given an attached panel with no socket congestion
    const browser = createFakeBrowser({ serviceOptions: { frameBackpressureBytes: 1000 } })
    const events: BrowserViewEvent[] = []
    const sink: BrowserViewSink = { send: event => { events.push(event) }, close: () => undefined, bufferedAmount: 0 }
    browser.service.attach(sink)
    // When three frames are broadcast synchronously
    browser.service.broadcast(frame(1))
    browser.service.broadcast(frame(2))
    browser.service.broadcast(frame(3))
    await new Promise<void>(resolve => { setImmediate(resolve) })
    // Then only frame 3 reaches the panel while hello arrived synchronously before it
    const seqs = events.filter(event => event.kind === 'frame').map(event => event.kind === 'frame' ? event.seq : -1)
    expect(events[0]?.kind).toBe('hello')
    expect(seqs).toEqual([3])
    await browser.service.dispose()
  })

  it('operator drops stale frames for a congested socket while delivering only the latest once capacity returns', async () => {
    // Given a congested sink with controlled capacity waiters
    let buffered = 50_000
    const sent: number[] = []
    const waiters: Array<() => void> = []
    const sink: BrowserViewSink = {
      send(event) { if (event.kind === 'frame') sent.push(event.seq) },
      close: () => undefined,
      get bufferedAmount() { return buffered },
    }
    const browser = createFakeBrowser({
      serviceOptions: {
        frameBackpressureBytes: 1_000,
        waitForFrameCapacity: () => new Promise<void>((resolve) => {
          waiters.push(() => { buffered = 0; resolve() })
        }),
      },
    })
    browser.service.attach(sink)
    browser.service.broadcast(frame(1))
    await new Promise<void>(resolve => { setImmediate(resolve) })
    // When four more frames arrive while the sink is congested
    browser.service.broadcast(frame(2))
    browser.service.broadcast(frame(3))
    browser.service.broadcast(frame(4))
    browser.service.broadcast(frame(5))
    expect(sent).toEqual([])
    expect(waiters).toHaveLength(1)
    // When the capacity gate opens
    waiters.shift()?.()
    await new Promise<void>(resolve => { setImmediate(resolve) })
    // Then only the newest pending frame reached the socket
    expect(sent).toEqual([5])
    await browser.service.dispose()
  })

  it('operator exposes bufferedAmount on socketSink and still delivers non-frame events synchronously', async () => {
    // Given a socketSink over a fake OPEN websocket with buffered bytes
    const sentRaw: string[] = []
    const fakeSocket = {
      readyState: WebSocket.OPEN,
      bufferedAmount: 4321,
      send(data: string) { sentRaw.push(data) },
      close() { /* noop */ },
    }
    // When wrapping it and sending one frame
    const sink = socketSink(fakeSocket as unknown as WebSocket)
    sink.send(frame(9))
    // Then bufferedAmount reads through and the JSON payload was written immediately
    expect(sink.bufferedAmount).toBe(4321)
    expect(JSON.parse(sentRaw[0] ?? '{}')).toEqual(frame(9))
  })
})
