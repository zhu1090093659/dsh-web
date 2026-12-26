/**
 * Snapshot refs are depth-first array indexes, reproducible for one document
 * and valid only for the observation that produced their selector map.
 *
 * Walk inside the page so the node limit applies before a large DOM crosses the
 * protocol, unlike DOM.getDocument.
 */

import type { CdpTransport } from './cdp.ts'
import { SNAPSHOT_NODE_LIMIT, type BrowserSnapshot, type BrowserSnapshotDelta, type BrowserSnapshotNode } from './protocol.ts'

export interface RawSnapshotNode {
  tag: string
  id?: string
  classes?: string[]
  role?: string
  name?: string
  description?: string
  text?: string
  value?: string
  states?: string[]
  interactive?: boolean
  box?: { x: number; y: number; width: number; height: number }
  depth: number
  selector: string
}

export interface RawSnapshotPayload {
  url?: string
  title?: string
  nodes?: RawSnapshotNode[]
  truncated?: boolean
}

export interface SnapshotResult {
  snapshot: BrowserSnapshot
  refs: Map<number, string>
}

/**
 * Nodes must stay in depth-first order because their array indexes become refs.
 */
export function assembleSnapshot(input: {
  tabId: string
  url: string
  title: string
  raw: readonly RawSnapshotNode[]
  limit?: number
}): SnapshotResult {
  const limit = input.limit ?? SNAPSHOT_NODE_LIMIT
  const refs = new Map<number, string>()
  const nodes: BrowserSnapshotNode[] = []
  let truncated = input.raw.length > limit
  for (const raw of input.raw) {
    if (nodes.length >= limit) {
      truncated = true
      break
    }
    const ref = nodes.length
    const node: BrowserSnapshotNode = { ref, tag: raw.tag, depth: raw.depth }
    if (raw.id !== undefined && raw.id !== '') node.id = raw.id
    if (raw.classes !== undefined && raw.classes.length > 0) node.classes = [...raw.classes]
    if (raw.role !== undefined && raw.role !== '') node.role = raw.role
    if (raw.name !== undefined && raw.name !== '') node.name = raw.name
    if (raw.description !== undefined && raw.description !== '') node.description = raw.description
    if (raw.text !== undefined && raw.text !== '') node.text = raw.text
    if (raw.value !== undefined && raw.value !== '') node.value = raw.value
    if (raw.states !== undefined && raw.states.length > 0) node.states = [...raw.states]
    if (raw.interactive === true) node.interactive = true
    if (raw.box !== undefined) node.box = { ...raw.box }
    nodes.push(node)
    refs.set(ref, raw.selector)
  }
  return {
    snapshot: {
      tabId: input.tabId,
      url: input.url,
      title: input.title,
      nodes,
      truncated,
    },
    refs,
  }
}

function snapshotNodeKey(node: BrowserSnapshotNode): string {
  if (node.id !== undefined && node.id !== '') return `id:${node.tag}#${node.id}`
  return `${node.tag}|${node.role ?? ''}|${node.name ?? ''}|${node.text ?? ''}`
}

function snapshotNodeShape(node: BrowserSnapshotNode): string {
  return JSON.stringify([node.tag, node.role, node.name, node.description, node.text, node.value, node.states, node.interactive, node.box, node.depth])
}

/**
 * Diff two full observations without pretending refs are portable. Callers
 * should use the new node objects (and their refs) from this delta.
 */
export function diffSnapshots(previous: BrowserSnapshot, next: BrowserSnapshot): BrowserSnapshotDelta {
  const buckets = new Map<string, BrowserSnapshotNode[]>()
  for (const node of previous.nodes) {
    const key = snapshotNodeKey(node)
    const bucket = buckets.get(key)
    if (bucket === undefined) buckets.set(key, [node])
    else bucket.push(node)
  }
  const added: BrowserSnapshotNode[] = []
  const changed: BrowserSnapshotNode[] = []
  let unchanged = 0
  for (const node of next.nodes) {
    const bucket = buckets.get(snapshotNodeKey(node))
    const match = bucket?.shift()
    if (match === undefined) {
      added.push(node)
      continue
    }
    if (snapshotNodeShape(match) === snapshotNodeShape(node)) unchanged += 1
    else changed.push(node)
  }
  const removedRefs: number[] = []
  for (const bucket of buckets.values()) for (const node of bucket) removedRefs.push(node.ref)
  return { added, changed, removedRefs, unchanged }
}

/**
 * Bake the numeric limit into the expression because Runtime.evaluate has no
 * non-expression argument channel; the value is module-controlled, not input.
 */
export function buildSnapshotExpression(limit: number = SNAPSHOT_NODE_LIMIT): string {
  return `(() => {
  const LIMIT = ${Math.max(1, Math.floor(limit))};
  const SKIP = { script: 1, style: 1, noscript: 1, template: 1, meta: 1, link: 1, title: 1, base: 1 };
  const ROLES = {
    a: 'link', button: 'button', img: 'img', input: 'textbox', textarea: 'textbox',
    select: 'combobox', option: 'option', nav: 'navigation', main: 'main', header: 'banner',
    footer: 'contentinfo', aside: 'complementary', section: 'region', form: 'form',
    ul: 'list', ol: 'list', li: 'listitem', table: 'table', tr: 'row', td: 'cell',
    th: 'columnheader', h1: 'heading', h2: 'heading', h3: 'heading', h4: 'heading',
    h5: 'heading', h6: 'heading', p: 'paragraph', label: 'label', dialog: 'dialog',
  };
  const nodes = [];
  const elementRefs = [];
  let truncated = false;
  const clip = (value, max) => {
    const text = String(value == null ? '' : value).replace(/\\s+/g, ' ').trim();
    return text.length > max ? text.slice(0, max) + '...' : text;
  };
  const selectorOf = (el) => {
    const parts = [];
    let node = el;
    while (node && node.nodeType === 1 && node !== document.documentElement) {
      if (node.id) {
        parts.unshift(node.tagName.toLowerCase() + '#' + CSS.escape(node.id));
        break;
      }
      let part = node.tagName.toLowerCase();
      const parent = node.parentElement;
      if (parent) {
        const sameTag = Array.prototype.filter.call(parent.children, (child) => child.tagName === node.tagName);
        if (sameTag.length > 1) part += ':nth-of-type(' + (sameTag.indexOf(node) + 1) + ')';
      }
      parts.unshift(part);
      node = parent;
    }
    return parts.join(' > ');
  };
  const nameOf = (el, tag) => {
    const aria = el.getAttribute && el.getAttribute('aria-label');
    if (aria) return clip(aria, 80);
    const labelledBy = el.getAttribute && el.getAttribute('aria-labelledby');
    if (labelledBy) {
      const labelled = labelledBy.split(/\\s+/).map((id) => {
        const owner = document.getElementById(id);
        return owner ? owner.textContent || '' : '';
      }).join(' ').trim();
      if (labelled) return clip(labelled, 80);
    }
    if (tag === 'img' && el.getAttribute('alt')) return clip(el.getAttribute('alt'), 80);
    if (el.getAttribute && el.getAttribute('title')) return clip(el.getAttribute('title'), 80);
    if (el.labels && el.labels.length > 0) return clip(el.labels[0].textContent, 80);
    if (el.getAttribute && el.getAttribute('placeholder')) return clip(el.getAttribute('placeholder'), 80);
    if (el.children.length === 0) return clip(el.textContent, 80);
    return undefined;
  };
  const roleOf = (el, tag) => {
    const explicit = (el.getAttribute('role') || '').trim();
    if (explicit) return explicit;
    if (tag === 'input') {
      const inputType = (el.getAttribute('type') || 'text').toLowerCase();
      const inputRoles = { checkbox: 'checkbox', radio: 'radio', range: 'slider', number: 'spinbutton', search: 'searchbox', button: 'button', submit: 'button', reset: 'button' };
      return inputRoles[inputType] || ROLES.input;
    }
    if (tag === 'a' && el.hasAttribute && el.hasAttribute('href')) return 'link';
    return ROLES[tag] || '';
  };
  const statesOf = (el) => {
    const states = [];
    const attr = (name) => el.getAttribute && el.getAttribute(name);
    const aria = (name) => attr('aria-' + name);
    if (el.disabled === true || aria('disabled') === 'true') states.push('disabled');
    if (el.readOnly === true || aria('readonly') === 'true') states.push('readonly');
    if (el.required === true || aria('required') === 'true') states.push('required');
    if (aria('invalid') === 'true') states.push('invalid');
    if ((el.type === 'checkbox' || el.type === 'radio') && typeof el.checked === 'boolean') states.push(el.checked ? 'checked' : 'unchecked');
    const expanded = aria('expanded');
    if (expanded === 'true') states.push('expanded');
    if (expanded === 'false') states.push('collapsed');
    if (aria('pressed') === 'true') states.push('pressed');
    if (aria('selected') === 'true' || el.selected === true) states.push('selected');
    return states;
  };
  const interactiveOf = (el, tag, role) => {
    if (['button', 'link', 'textbox', 'searchbox', 'checkbox', 'radio', 'combobox', 'option', 'slider', 'spinbutton'].includes(role)) return true;
    if (['button', 'input', 'select', 'textarea', 'summary'].includes(tag)) return true;
    if (el.isContentEditable === true) return true;
    return typeof el.tabIndex === 'number' && el.tabIndex >= 0;
  };
  const walk = (el, depth) => {
    if (nodes.length >= LIMIT) { truncated = true; return; }
    const tag = el.tagName.toLowerCase();
    if (SKIP[tag]) return;
    const rect = el.getBoundingClientRect();
    const visible = rect.width > 0 && rect.height > 0;
    if (visible) {
      const node = { tag: tag, depth: depth, selector: selectorOf(el) };
      if (el.id) node.id = el.id;
      const classes = (el.getAttribute('class') || '').split(/\\s+/).filter(Boolean).slice(0, 8);
      if (classes.length > 0) node.classes = classes;
      const role = roleOf(el, tag);
      if (role) node.role = role;
      const name = nameOf(el, tag);
      if (name) node.name = name;
      const description = (el.getAttribute('aria-description') || '').trim();
      if (description) node.description = clip(description, 160);
      if (el.children.length === 0) {
        const text = clip(el.textContent, 160);
        if (text) node.text = text;
      }
      if (tag === 'input' || tag === 'textarea' || tag === 'select') {
        const inputType = (el.getAttribute('type') || '').toLowerCase();
        if (inputType !== 'password' && typeof el.value === 'string' && el.value !== '') node.value = clip(el.value, 160);
      }
      const states = statesOf(el);
      if (states.length > 0) node.states = states;
      if (interactiveOf(el, tag, role)) node.interactive = true;
      node.box = {
        x: Math.round(rect.left), y: Math.round(rect.top),
        width: Math.round(rect.width), height: Math.round(rect.height),
      };
      nodes.push(node);
      elementRefs.push(el);
    }
    if (nodes.length >= LIMIT) { truncated = true; return; }
    for (let index = 0; index < el.children.length; index += 1) walk(el.children[index], depth + 1);
  };
  const root = document.body || document.documentElement;
  if (root) walk(root, 0);
  globalThis[Symbol.for('dsh.browser-view.snapshot.nodes')] = { nodes: elementRefs };
  return { url: location.href, title: document.title, nodes: nodes, truncated: truncated };
})()`
}

export const SNAPSHOT_OUTPUT_CHAR_BUDGET = 120_000

export function fitSnapshotToBudget(
  snapshot: BrowserSnapshot,
  maxChars: number = SNAPSHOT_OUTPUT_CHAR_BUDGET,
): { snapshot: BrowserSnapshot; omittedNodes: number; droppedDelta: boolean } {
  const budget = Math.max(0, Math.floor(maxChars))
  const nodes: BrowserSnapshotNode[] = []
  let used = 0
  for (const node of snapshot.nodes) {
    const cost = JSON.stringify(node).length + 2
    if (used + cost > budget) break
    nodes.push(node)
    used += cost
  }
  const omittedNodes = snapshot.nodes.length - nodes.length
  const keepDelta = snapshot.delta !== undefined
    && omittedNodes === 0
    && JSON.stringify(snapshot.delta).length + used <= budget
  const fitted: BrowserSnapshot = { ...snapshot, nodes, truncated: omittedNodes > 0 || snapshot.truncated }
  if (keepDelta && snapshot.delta !== undefined) fitted.delta = snapshot.delta
  else delete fitted.delta
  return {
    snapshot: fitted,
    omittedNodes,
    droppedDelta: snapshot.delta !== undefined && !keepDelta,
  }
}

export async function buildSnapshot(
  transport: CdpTransport,
  tabId: string,
  sessionId: string,
  options: { limit?: number; url?: string; title?: string } = {},
): Promise<SnapshotResult> {
  const limit = options.limit ?? SNAPSHOT_NODE_LIMIT
  const result = await transport.send<{ result?: { value?: unknown } }>('Runtime.evaluate', {
    expression: buildSnapshotExpression(limit),
    returnByValue: true,
  }, sessionId)
  const value = result.result?.value
  if (typeof value !== 'object' || value === null) {
    throw new Error('the page did not return a readable DOM snapshot')
  }
  const payload = value as RawSnapshotPayload
  const raw = Array.isArray(payload.nodes) ? payload.nodes : []
  const assembled = assembleSnapshot({
    tabId,
    url: typeof payload.url === 'string' ? payload.url : options.url ?? '',
    title: typeof payload.title === 'string' ? payload.title : options.title ?? '',
    raw,
    limit,
  })
  if (payload.truncated === true) assembled.snapshot.truncated = true
  return assembled
}
