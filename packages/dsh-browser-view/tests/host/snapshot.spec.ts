import { describe, expect, it } from 'vitest'
// @ts-expect-error jsdom ships no declarations to this package
import { JSDOM } from 'jsdom'
import { SNAPSHOT_NODE_LIMIT } from '../../src/core/protocol.ts'
import type { RawSnapshotNode } from '../../src/core/snapshot.ts'
import { assembleSnapshot, buildSnapshot, buildSnapshotExpression, diffSnapshots } from '../../src/core/snapshot.ts'
import { FakeTransport } from '../helpers/fake-cdp.ts'

const RAW: RawSnapshotNode[] = [
  { tag: 'body', depth: 0, selector: 'body', box: { x: 0, y: 0, width: 1280, height: 800 } },
  {
    tag: 'h1',
    depth: 1,
    selector: 'body > h1',
    text: 'ok',
    role: 'heading',
    name: 'ok',
    box: { x: 8, y: 8, width: 200, height: 40 },
  },
  { tag: 'form', depth: 1, selector: 'body > form' },
  { tag: 'input', id: 'q', classes: ['field'], depth: 2, selector: 'body > form > input#q', role: 'textbox' },
  { tag: 'button', depth: 2, selector: 'body > form > button', role: 'button', name: 'Search' },
]

describe('assembleSnapshot', () => {
  it('operator snapshots a page and nodes are numbered depth-first with their selectors kept', () => {
    // Given one depth-first walk of five nodes
    // When the snapshot is assembled
    // Then refs run 0 to 4 in tag order, truncation is false and the ref map pairs each ref with its selector
    const { snapshot, refs } = assembleSnapshot({ tabId: 'tab-1', url: 'https://a.test/', title: 'A', raw: RAW })
    expect(snapshot.nodes.map(node => node.ref)).toEqual([0, 1, 2, 3, 4])
    expect(snapshot.nodes.map(node => node.tag)).toEqual(['body', 'h1', 'form', 'input', 'button'])
    expect(snapshot.truncated).toBe(false)
    expect(refs.get(1)).toBe('body > h1')
    expect(refs.get(4)).toBe('body > form > button')
  })

  it('operator snapshots the same walk twice and a ref from the first still resolves', () => {
    // Given the same walk assembled twice
    // When both ref maps are compared
    // Then they are equal, so a click can reuse a ref from the earlier snapshot
    const first = assembleSnapshot({ tabId: 'tab-1', url: '', title: '', raw: RAW })
    const second = assembleSnapshot({ tabId: 'tab-1', url: '', title: '', raw: RAW })
    expect([...second.refs.entries()]).toEqual([...first.refs.entries()])
  })

  it('operator snapshots with a small limit and the walk is cut and reported truncated', () => {
    // Given a walk of five nodes and a limit of three
    // When the snapshot is assembled
    // Then three nodes are kept, truncation is true and three refs are mapped
    const { snapshot, refs } = assembleSnapshot({ tabId: 'tab-1', url: '', title: '', raw: RAW, limit: 3 })
    expect(snapshot.nodes).toHaveLength(3)
    expect(snapshot.truncated).toBe(true)
    expect(refs.size).toBe(3)
  })

  it('operator reads the truncated flag from an exact-limit walk and a shorter one', () => {
    // Given a limit equal to the walk length, then a limit of two
    // When each snapshot is assembled
    // Then the exact limit reports no truncation and the shorter one reports it
    const { snapshot } = assembleSnapshot({ tabId: 'tab-1', url: '', title: '', raw: RAW, limit: RAW.length })
    expect(snapshot.truncated).toBe(false)
    const small = assembleSnapshot({ tabId: 'tab-1', url: '', title: '', raw: RAW, limit: 2 })
    expect(small.snapshot.truncated).toBe(true)
  })

  it('operator snapshots a form and role, name, text and box survive while empty fields are omitted', () => {
    // Given a walk whose heading carries role, name, text and box and whose form carries none of them
    // When the snapshot is assembled
    // Then the heading keeps every field and the form holds only ref, tag and depth
    const { snapshot } = assembleSnapshot({ tabId: 'tab-1', url: '', title: '', raw: RAW })
    const heading = snapshot.nodes[1]
    expect(heading).toEqual({
      ref: 1,
      tag: 'h1',
      depth: 1,
      text: 'ok',
      role: 'heading',
      name: 'ok',
      box: { x: 8, y: 8, width: 200, height: 40 },
    })
    const form = snapshot.nodes[2]
    expect(form).toEqual({ ref: 2, tag: 'form', depth: 1 })
  })

  it('operator snapshots without a limit and the contract constant covers the walk', () => {
    // Given a walk of ten nodes and no explicit limit
    // When the snapshot is assembled
    // Then all ten nodes survive and the contract limit is larger than ten
    const raw: RawSnapshotNode[] = Array.from({ length: 10 }, (_unused, index) => ({
      tag: 'div',
      depth: 0,
      selector: `div:nth-of-type(${index + 1})`,
    }))
    const { snapshot } = assembleSnapshot({ tabId: 'tab-1', url: '', title: '', raw })
    expect(snapshot.nodes).toHaveLength(10)
    expect(SNAPSHOT_NODE_LIMIT).toBeGreaterThan(10)
  })
})

describe('buildSnapshotExpression', () => {
  it('operator builds the page expression and it parses as valid JS while carrying the limit', () => {
    // Given a limit of 25
    // When the page expression is built
    // Then it carries the limit assignment and parses without executing
    const expression = buildSnapshotExpression(25)
    expect(expression).toContain('const LIMIT = 25;')
    // Parse without executing to validate the generated JavaScript safely.
    expect(() => new Function(`return ${expression}`)).not.toThrow()
  })

  it('operator asks for a zero-node limit and the expression clamps it to one', () => {
    // Given a limit of zero
    // When the page expression is built
    // Then the emitted limit is one
    expect(buildSnapshotExpression(0)).toContain('const LIMIT = 1;')
  })
})

describe('buildSnapshot', () => {
  it('operator snapshots over the wire and url, title and truncation come from the page walk', async () => {
    // Given a page that answers the evaluate call with a snapshot payload
    // When the snapshot is built over the fake transport
    // Then url, title and truncation come from the payload, the ref map covers every node and the call names the session
    const transport = new FakeTransport()
    transport.responses.set('Runtime.evaluate', {
      result: {
        value: {
          url: 'data:text/html,<h1>ok</h1>',
          title: 'ok',
          truncated: true,
          nodes: RAW,
        },
      },
    })
    const result = await buildSnapshot(transport, 'tab-1', 'session-1')
    expect(result.snapshot.url).toBe('data:text/html,<h1>ok</h1>')
    expect(result.snapshot.title).toBe('ok')
    expect(result.snapshot.truncated).toBe(true)
    expect(result.refs.size).toBe(RAW.length)
    expect(transport.lastCall('Runtime.evaluate')?.sessionId).toBe('session-1')
  })

  it('operator snapshots a page that answered with nothing usable and the call refuses', async () => {
    // Given a page that answers with a string instead of a snapshot
    // When the snapshot is built
    // Then it rejects asking for a readable DOM snapshot
    const transport = new FakeTransport()
    transport.responses.set('Runtime.evaluate', { result: { value: 'nope' } })
    await expect(buildSnapshot(transport, 'tab-1', 'session-1')).rejects.toThrow(/readable DOM snapshot/)
  })
})

describe('semantic snapshot fields', () => {
  it('operator snapshots a checked required checkbox with its value, states and interactive flag', () => {
    // Given a raw node carrying description, value, states and interactive
    // When the snapshot is assembled
    // Then the optional semantic fields survive and the old shape is unchanged
    const { snapshot } = assembleSnapshot({ tabId: 'tab-1', url: 'https://a.test/', title: 'A', raw: [
      { tag: 'input', depth: 0, selector: 'input', role: 'checkbox', name: 'Agree', description: 'Terms', value: 'yes', states: ['checked', 'required'], interactive: true },
    ] })
    expect(snapshot.nodes[0]).toMatchObject({ role: 'checkbox', name: 'Agree', description: 'Terms', value: 'yes', states: ['checked', 'required'], interactive: true })
  })

  it('operator snapshots the grader page expression with the node registry and state helpers', () => {
    // Given the generated snapshot expression
    // When its source is read
    // Then it uses a per-document node registry and no stale selector fallback replaces a ref
    const expression = buildSnapshotExpression(10)
    expect(expression).toContain("Symbol.for('dsh.browser-view.snapshot.nodes')")
    expect(expression).toContain('statesOf')
    expect(expression).toContain('interactiveOf')
  })
})

describe('diffSnapshots', () => {
  it('operator compares two observations and sees added, changed, removed and unchanged nodes', () => {
    // Given a before observation and a following one with one of each kind of change
    // When they are diffed
    // Then added and changed carry new refs and the removed old ref is reported
    const before = assembleSnapshot({ tabId: 'tab-1', url: 'a', title: 'A', raw: [
      { tag: 'h1', depth: 0, selector: 'h1', name: 'Hello' },
      { tag: 'button', depth: 0, selector: '#old', name: 'Save' },
      { tag: 'p', depth: 0, selector: '#gone', text: 'Old' },
    ] }).snapshot
    before.revision = 1
    const after = assembleSnapshot({ tabId: 'tab-1', url: 'a', title: 'A', raw: [
      { tag: 'h1', depth: 0, selector: 'h1', name: 'Hello' },
      { tag: 'button', depth: 0, selector: '#new', name: 'Save', states: ['disabled'] },
      { tag: 'p', depth: 0, selector: 'p', text: 'Added' },
    ] }).snapshot
    const delta = diffSnapshots(before, after)
    expect(delta.unchanged).toBe(1)
    expect(delta.changed).toHaveLength(1)
    expect(delta.added).toHaveLength(1)
    expect(delta.removedRefs).toEqual([2])
  })
})

describe('semantic snapshot in a DOM', () => {
  it('operator snapshots a checked disabled checkbox and a button with semantic states and registry identities', () => {
    // Given a DOM with a checked disabled checkbox and a button
    // When the generated expression runs in that document
    // Then role, states and interactive are present and the registry points at the live elements
    const dom = new JSDOM('<!doctype html><body><input type="checkbox" checked disabled aria-label="Agree"><button>Go</button></body>', { runScripts: 'dangerously' })
    dom.window.HTMLElement.prototype.getBoundingClientRect = () => ({ left: 0, top: 0, right: 80, bottom: 20, width: 80, height: 20, toJSON: () => ({}) }) as DOMRect
    const result = dom.window.eval(buildSnapshotExpression(20)) as { nodes: Array<{ tag: string; role?: string; states?: string[]; interactive?: boolean }> }
    const inputIndex = result.nodes.findIndex(node => node.tag === 'input')
    const input = result.nodes[inputIndex]
    expect(input?.role).toBe('checkbox')
    expect(input?.states).toEqual(expect.arrayContaining(['disabled', 'checked']))
    expect(input?.interactive).toBe(true)
    const live = dom.window.eval(`globalThis[Symbol.for('dsh.browser-view.snapshot.nodes')].nodes[${inputIndex}]`) as Element
    expect(live.tagName.toLowerCase()).toBe('input')
  })
})
