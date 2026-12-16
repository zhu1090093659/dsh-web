/**
 * Dispatch trusted input at resolved coordinates: scripted `element.click()`
 * skips focus, hover, and `isTrusted` behavior.
 */

import type { CdpTransport } from './cdp.ts'
import { ACTION_WAIT_TIMEOUT_MS, type BrowserActionBox, type BrowserActionFeedback, type BrowserActionObservation, type BrowserActionPoint } from './protocol.ts'
import type { TabManager } from './tabs.ts'

export interface ActionScope {
  transport: CdpTransport
  tabs: TabManager
}

export interface ActionOutcome {
  tabId: string
  summary: string
  observation?: BrowserActionObservation
  feedback?: BrowserActionFeedback
}

export interface ElementTarget {
  ref?: number
  selector?: string
  x?: number
  y?: number
}

interface ElementProbe {
  ok: boolean
  x?: number
  y?: number
  tag?: string
  name?: string
  reason?: string
  connected?: boolean
  disabled?: boolean
  covered?: boolean
  editable?: boolean
  box?: BrowserActionBox
}

async function evaluateJson(
  transport: CdpTransport,
  sessionId: string,
  expression: string,
): Promise<unknown> {
  const result = await transport.send<{ result?: { value?: unknown }; exceptionDetails?: { text?: string } }>(
    'Runtime.evaluate',
    { expression, returnByValue: true, awaitPromise: true },
    sessionId,
  )
  if (result.exceptionDetails !== undefined) {
    throw new Error(`the page rejected the script: ${result.exceptionDetails.text ?? 'unknown error'}`)
  }
  return result.result?.value
}

async function probeElement(
  transport: CdpTransport,
  sessionId: string,
  selector: string,
  ref?: number,
  requireEditable = false,
): Promise<ElementProbe> {
  const useRef = ref !== undefined
  const refLiteral = useRef ? String(ref) : 'null'
  const expression = `(() => {
    const ref = ${refLiteral};
    const registry = globalThis[Symbol.for('dsh.browser-view.snapshot.nodes')];
    let el = null;
    if (ref !== null) {
      el = registry && Array.isArray(registry.nodes) ? registry.nodes[ref] : null;
      if (!el || el.isConnected === false) return { ok: false, connected: false, reason: 'the element this ref identified is gone; call browser_snapshot again' };
    } else {
      el = document.querySelector(${JSON.stringify(selector)});
      if (el === null) return { ok: false, reason: 'no element matches the selector' };
    }
    el.scrollIntoView({ block: 'center', inline: 'center' });
    const rect = el.getBoundingClientRect();
    const x = Math.round(rect.left + rect.width / 2);
    const y = Math.round(rect.top + rect.height / 2);
    const label = el.getAttribute('aria-label') || el.getAttribute('title') || (el.textContent || '').trim().slice(0, 60);
    const box = { x: Math.round(rect.left), y: Math.round(rect.top), width: Math.round(rect.width), height: Math.round(rect.height) };
    const visible = rect.width > 0 && rect.height > 0;
    const disabled = el.disabled === true || el.getAttribute('aria-disabled') === 'true' || (el.closest && el.closest('[inert]') !== null);
    const editable = !(el.readOnly === true || el.getAttribute('aria-readonly') === 'true' || el.disabled === true);
    const top = visible ? document.elementFromPoint(x, y) : null;
    const covered = visible && top !== null && top !== el && !(el.contains && el.contains(top));
    const ok = visible && !disabled && !covered && (!${requireEditable} || editable);
    let reason;
    if (!visible) reason = 'the element has no visible box';
    else if (disabled) reason = 'the element is disabled or inert';
    else if (covered) reason = 'another element covers the click point';
    else if (${requireEditable} && !editable) reason = 'the element is not editable';
    return { ok, x, y, tag: el.tagName.toLowerCase(), name: label, reason, connected: true, disabled, covered, editable, box };
  })()`
  const raw = await evaluateJson(transport, sessionId, expression)
  if (typeof raw !== 'object' || raw === null) return { ok: false, reason: 'the page could not describe the element' }
  return raw as ElementProbe
}

function describeProbe(probe: ElementProbe): string {
  const tag = probe.tag ?? 'element'
  const name = probe.name ?? ''
  return name === '' ? tag : `${tag} "${name}"`
}

const ACTION_WAIT_POLL_MS = 50

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

async function probeUntilActionable(
  scope: ActionScope,
  tabId: string,
  selector: string,
  options: { ref?: number; requireEditable?: boolean; timeoutMs?: number } = {},
): Promise<ElementProbe> {
  const timeoutMs = Math.max(0, options.timeoutMs ?? ACTION_WAIT_TIMEOUT_MS)
  const deadline = Date.now() + timeoutMs
  let probe = await probeElement(scope.transport, scope.tabs.sessionOf(tabId), selector, options.ref, options.requireEditable === true)
  while (probe.ok !== true && Date.now() < deadline) {
    await sleep(Math.min(ACTION_WAIT_POLL_MS, Math.max(1, deadline - Date.now())))
    probe = await probeElement(scope.transport, scope.tabs.sessionOf(tabId), selector, options.ref, options.requireEditable === true)
  }
  if (probe.ok === true && probe.x !== undefined && probe.y !== undefined) return probe
  const reason = probe.reason ?? 'unknown reason'
  if (options.ref !== undefined) {
    throw new Error(`ref ${options.ref} is not actionable (${reason}); call browser_snapshot again`)
  }
  throw new Error(`selector "${selector}" is not actionable after ${timeoutMs} ms (${reason})`)
}

async function resolvePoint(
  scope: ActionScope,
  tabId: string,
  target: ElementTarget,
  options: { requireEditable?: boolean; timeoutMs?: number } = {},
): Promise<{ x: number; y: number; description: string; box?: BrowserActionBox }> {
  if (target.ref !== undefined) {
    const record = scope.tabs.refFor(tabId, target.ref)
    const probe = await probeUntilActionable(scope, tabId, record.selector, {
      ref: target.ref,
      requireEditable: options.requireEditable,
      timeoutMs: options.timeoutMs,
    })
    return { x: probe.x!, y: probe.y!, description: `ref ${target.ref} (${describeProbe(probe)})`, ...(probe.box === undefined ? {} : { box: probe.box }) }
  }
  if (target.selector !== undefined && target.selector !== '') {
    const probe = await probeUntilActionable(scope, tabId, target.selector, {
      requireEditable: options.requireEditable,
      timeoutMs: options.timeoutMs,
    })
    return { x: probe.x!, y: probe.y!, description: `${target.selector} (${describeProbe(probe)})`, ...(probe.box === undefined ? {} : { box: probe.box }) }
  }
  if (target.x !== undefined && target.y !== undefined) {
    return { x: target.x, y: target.y, description: `viewport ${target.x},${target.y}` }
  }
  throw new Error('click needs one of: ref (from browser_snapshot), selector, or both x and y')
}

function actionFeedback(
  scope: ActionScope,
  tabId: string,
  gesture: BrowserActionFeedback['gesture'],
  geometry: { pointer?: BrowserActionPoint; target?: BrowserActionBox } = {},
): BrowserActionFeedback {
  const url = scope.tabs.list().find(tab => tab.id === tabId)?.url
  return {
    tabId,
    gesture,
    ...(url === undefined || url === '' ? {} : { url }),
    ...(geometry.pointer === undefined ? {} : { pointer: geometry.pointer }),
    ...(geometry.target === undefined ? {} : { target: geometry.target }),
  }
}

function targetGeometry(point: { x: number; y: number; box?: BrowserActionBox }): { pointer: BrowserActionPoint; target?: BrowserActionBox } {
  return { pointer: { x: point.x, y: point.y }, ...(point.box === undefined ? {} : { target: point.box }) }
}

async function clickAt(transport: CdpTransport, sessionId: string, x: number, y: number): Promise<void> {
  const base = { x, y, button: 'left', buttons: 1, clickCount: 1, modifiers: 0 }
  await transport.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none', buttons: 0 }, sessionId)
  await transport.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...base }, sessionId)
  await transport.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...base, buttons: 0 }, sessionId)
}

export async function navigateTo(scope: ActionScope, tabId: string, url: string): Promise<ActionOutcome> {
  const tab = await scope.tabs.navigate(tabId, url)
  await scope.tabs.refreshFrame(tabId)
  return { tabId, summary: `Navigated to ${tab.url === '' ? url : tab.url}` }
}

export async function clickElement(scope: ActionScope, tabId: string, target: ElementTarget, timeoutMs?: number): Promise<ActionOutcome> {
  const point = await resolvePoint(scope, tabId, target, { timeoutMs })
  const feedback = actionFeedback(scope, tabId, 'click', targetGeometry(point))
  await clickAt(scope.transport, scope.tabs.sessionOf(tabId), point.x, point.y)
  await scope.tabs.refreshFrame(tabId)
  return { tabId, summary: `Clicked ${point.description}`, feedback }
}

export async function hoverElement(scope: ActionScope, tabId: string, target: ElementTarget, timeoutMs?: number): Promise<ActionOutcome> {
  const point = await resolvePoint(scope, tabId, target, { timeoutMs })
  const feedback = actionFeedback(scope, tabId, 'hover', targetGeometry(point))
  await scope.transport.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: point.x, y: point.y, button: 'none', buttons: 0 }, scope.tabs.sessionOf(tabId))
  await scope.tabs.refreshFrame(tabId)
  return { tabId, summary: `Hovered ${point.description}`, feedback }
}

export async function typeText(
  scope: ActionScope,
  tabId: string,
  text: string,
  target: ElementTarget = {},
  timeoutMs?: number,
): Promise<ActionOutcome> {
  const sessionId = scope.tabs.sessionOf(tabId)
  let where = 'the focused element'
  let feedback = actionFeedback(scope, tabId, 'type')
  if (target.ref !== undefined || (target.selector !== undefined && target.selector !== '')) {
    const point = await resolvePoint(scope, tabId, target, { requireEditable: true, timeoutMs })
    feedback = actionFeedback(scope, tabId, 'type', targetGeometry(point))
    await clickAt(scope.transport, sessionId, point.x, point.y)
    where = point.description
  }
  await scope.transport.send('Input.insertText', { text }, sessionId)
  await scope.tabs.refreshFrame(tabId)
  const count = [...text].length
  return { tabId, summary: `Typed ${count} character${count === 1 ? '' : 's'} into ${where}`, feedback }
}

interface KeyDefinition {
  key: string
  code: string
  windowsVirtualKeyCode: number
  text?: string
}

const KEYS: Readonly<Record<string, KeyDefinition>> = {
  Enter: { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' },
  Tab: { key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 },
  Escape: { key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 },
  Backspace: { key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 },
  Delete: { key: 'Delete', code: 'Delete', windowsVirtualKeyCode: 46 },
  Space: { key: ' ', code: 'Space', windowsVirtualKeyCode: 32, text: ' ' },
  ArrowUp: { key: 'ArrowUp', code: 'ArrowUp', windowsVirtualKeyCode: 38 },
  ArrowDown: { key: 'ArrowDown', code: 'ArrowDown', windowsVirtualKeyCode: 40 },
  ArrowLeft: { key: 'ArrowLeft', code: 'ArrowLeft', windowsVirtualKeyCode: 37 },
  ArrowRight: { key: 'ArrowRight', code: 'ArrowRight', windowsVirtualKeyCode: 39 },
  Home: { key: 'Home', code: 'Home', windowsVirtualKeyCode: 36 },
  End: { key: 'End', code: 'End', windowsVirtualKeyCode: 35 },
  PageUp: { key: 'PageUp', code: 'PageUp', windowsVirtualKeyCode: 33 },
  PageDown: { key: 'PageDown', code: 'PageDown', windowsVirtualKeyCode: 34 },
}

export function keyDefinition(key: string): KeyDefinition {
  const named = Object.hasOwn(KEYS, key) ? KEYS[key] : undefined
  if (named !== undefined) return named
  if ([...key].length === 1) {
    // Printable characters use a char event with text, matching a real keystroke.
    return { key, code: `Key${key.toUpperCase()}`, windowsVirtualKeyCode: key.toUpperCase().charCodeAt(0), text: key }
  }
  throw new Error(`unsupported key "${key}"; use a single character or one of ${Object.keys(KEYS).join(', ')}`)
}

export async function pressKey(scope: ActionScope, tabId: string, key: string): Promise<ActionOutcome> {
  const definition = keyDefinition(key)
  const sessionId = scope.tabs.sessionOf(tabId)
  const feedback = actionFeedback(scope, tabId, 'press')
  await scope.transport.send('Input.dispatchKeyEvent', {
    type: 'keyDown',
    key: definition.key,
    code: definition.code,
    windowsVirtualKeyCode: definition.windowsVirtualKeyCode,
    nativeVirtualKeyCode: definition.windowsVirtualKeyCode,
    ...definition.text === undefined ? {} : { text: definition.text },
  }, sessionId)
  if (definition.text !== undefined) {
    await scope.transport.send('Input.dispatchKeyEvent', {
      type: 'char',
      key: definition.key,
      code: definition.code,
      text: definition.text,
      unmodifiedText: definition.text,
    }, sessionId)
  }
  await scope.transport.send('Input.dispatchKeyEvent', {
    type: 'keyUp',
    key: definition.key,
    code: definition.code,
    windowsVirtualKeyCode: definition.windowsVirtualKeyCode,
    nativeVirtualKeyCode: definition.windowsVirtualKeyCode,
  }, sessionId)
  await scope.tabs.refreshFrame(tabId)
  return { tabId, summary: `Pressed ${key}`, feedback }
}

export async function scrollBy(
  scope: ActionScope,
  tabId: string,
  delta: { deltaX?: number; deltaY?: number; x?: number; y?: number },
): Promise<ActionOutcome> {
  const deltaX = Math.round(delta.deltaX ?? 0)
  const deltaY = Math.round(delta.deltaY ?? 0)
  if (deltaX === 0 && deltaY === 0) {
    throw new Error('scroll needs a non-zero deltaY (or deltaX)')
  }
  const x = Math.round(delta.x ?? 640)
  const y = Math.round(delta.y ?? 400)
  const feedback = actionFeedback(scope, tabId, 'scroll', { pointer: { x, y } })
  await scope.transport.send('Input.dispatchMouseEvent', {
    type: 'mouseWheel',
    x,
    y,
    deltaX,
    deltaY,
  }, scope.tabs.sessionOf(tabId))
  await scope.tabs.refreshFrame(tabId)
  const directions: string[] = []
  if (deltaY !== 0) directions.push(`${deltaY > 0 ? 'down' : 'up'} ${Math.abs(deltaY)} px`)
  if (deltaX !== 0) directions.push(`${deltaX > 0 ? 'right' : 'left'} ${Math.abs(deltaX)} px`)
  return { tabId, summary: `Scrolled ${directions.join(' and ')}`, feedback }
}
