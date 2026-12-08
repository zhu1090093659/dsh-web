import {
  CODE_BLOCK_CLASS,
  DATA_CLAIMED,
  DATA_SOURCE,
  DATA_STATE,
  DIAGRAM_CLASS,
  FENCE_SLOT_SELECTOR,
  INFOSTRING_CLASS_FRAGMENT,
  LANGUAGE_CLASS_FRAGMENT,
  PART_NAME,
  PLUGIN_NAME,
  RENDERED_LANGUAGE,
} from '../core/contract.ts'

const MERMAID_HEAD = /^\s*(?:flowchart|graph|sequenceDiagram|classDiagram|stateDiagram(?:-v2)?|erDiagram|journey|gantt|pie|quadrantChart|requirementDiagram|gitGraph|mindmap|timeline|sankey-beta|xychart-beta|block-beta|packet-beta|architecture-beta|C4Context|C4Container|C4Component|C4Dynamic|C4Deployment)\b/

const NON_LANGUAGE_LABEL = /^(?:code|text|plain|plaintext|snippet|mermaid)$/i

// Placeholder labels vary by renderer locale, so classify their shape instead of enumerating them.
function isRealLanguageLabel(label: string): boolean {
  if (!/^[A-Za-z0-9+#._-]{1,24}$/.test(label)) return false
  return !NON_LANGUAGE_LABEL.test(label)
}

export function findMermaidBlocks(scope: ParentNode): HTMLPreElement[] {
  const blocks: Element[] = []
  if (scope instanceof Element && scope.classList.contains(CODE_BLOCK_CLASS)) blocks.push(scope)
  blocks.push(...Array.from(scope.querySelectorAll(`.${CODE_BLOCK_CLASS}`)))

  const found: HTMLPreElement[] = []
  const seen = new Set<Element>()
  for (const block of blocks) {
    // The slot layer owns chat fences; the DOM fallback must never claim or mutate them.
    if (block.closest(FENCE_SLOT_SELECTOR) !== null) continue
    const pre = block.querySelector('pre')
    if (!(pre instanceof HTMLPreElement) || seen.has(pre)) continue
    seen.add(pre)
    if (pre.hasAttribute(DATA_CLAIMED)) continue
    if ((pre.textContent ?? '').trim() === '') continue
    const label = (block.querySelector(
      `[class*="${INFOSTRING_CLASS_FRAGMENT}"], [class*="${LANGUAGE_CLASS_FRAGMENT}"]`,
    )?.textContent ?? '').trim()
    if (label.toLowerCase() === RENDERED_LANGUAGE) {
      found.push(pre)
      continue
    }
    if (isRealLanguageLabel(label)) continue
    if (!MERMAID_HEAD.test(pre.textContent ?? '')) continue
    found.push(pre)
  }
  return found
}

export function claimBlock(pre: HTMLPreElement): HTMLElement {
  pre.setAttribute(DATA_CLAIMED, '1')
  const container = document.createElement('div')
  container.className = DIAGRAM_CLASS
  container.setAttribute(DATA_STATE, 'pending')
  container.setAttribute(DATA_SOURCE, pre.textContent ?? '')
  container.setAttribute('data-dsh-plugin', PLUGIN_NAME)
  container.setAttribute('data-dsh-part', PART_NAME)
  pre.insertAdjacentElement('afterend', container)
  return container
}

export function restoreBlock(pre: HTMLPreElement, container: HTMLElement): void {
  container.remove()
  pre.removeAttribute(DATA_CLAIMED)
  pre.style.removeProperty('display')
}

// Keep the source in the DOM because the host copy button still reads it.
export function hideSourceBlock(pre: HTMLPreElement): void {
  pre.style.display = 'none'
}

export function finishedContainers(scope: ParentNode): HTMLElement[] {
  return Array.from(scope.querySelectorAll<HTMLElement>(`.${DIAGRAM_CLASS}[data-diagram-state="done"]`))
}
