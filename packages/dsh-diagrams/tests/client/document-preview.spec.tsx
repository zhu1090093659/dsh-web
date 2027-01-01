// @vitest-environment jsdom
import { isValidElement } from 'react'
import { afterEach, describe, expect, it } from 'vitest'
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type { SlotRegistry } from '@deepseek-ai/dsh-client-ui-renderer/client'
import type { DocumentPreviewDefinition } from '@deepseek-ai/dsh-client-ui-sidebar-documentpreview/client'
import { MermaidDocumentBody, MERMAID_PREVIEW_ID, registerMermaidDocumentPreview } from '../../src/client/document-preview.tsx'
import { MermaidFenceLayer } from '../../src/client/MermaidFenceLayer.tsx'
import { RENDERED_LANGUAGE } from '../../src/core/contract.ts'

interface PreviewHarness {
  ctx: ClientContext
  slots: SlotRegistry
  definitions: DocumentPreviewDefinition[]
  removedIds: string[]
  slotRegistrations: Array<{ options: Record<string, unknown>; component: unknown }>
  injectedSlots: string[]
  disposeAll: () => void
}

function harness(hasRegistry: boolean): PreviewHarness {
  const definitions: DocumentPreviewDefinition[] = []
  const removedIds: string[] = []
  const slotRegistrations: Array<{ options: Record<string, unknown>; component: unknown }> = []
  const injectedSlots: string[] = []
  const disposers: Array<() => void> = []
  const fakeSlots = {
    inject: (name: string, fn: () => () => void) => {
      injectedSlots.push(name)
      disposers.push(fn())
      return () => {}
    },
    register: (options: Record<string, unknown>, component: unknown) => {
      slotRegistrations.push({ options, component })
      return () => {}
    },
  }
  const fakePreviews = {
    register: (definition: DocumentPreviewDefinition) => {
      definitions.push(definition)
      return () => { removedIds.push(definition.id) }
    },
  }
  const ctx = {
    get: (name: string) => (name === 'documentPreviews' && hasRegistry ? fakePreviews : undefined),
    effect: (fn: () => () => void) => {
      disposers.push(fn())
      return () => {}
    },
  } as unknown as ClientContext
  return {
    ctx,
    slots: fakeSlots as unknown as SlotRegistry,
    definitions,
    removedIds,
    slotRegistrations,
    injectedSlots,
    disposeAll: () => { for (const dispose of disposers.splice(0)) dispose() },
  }
}

afterEach(() => {
  document.body.innerHTML = ''
})

describe('mermaid document preview registration', () => {
  it('user opening an mmd or mermaid file gets extension preview metadata and a keyed slot entry without a redundant id', () => {
    // Given a context with the official documentPreviews registry and slot registry
    const h = harness(true)

    // When the mermaid document preview registers
    registerMermaidDocumentPreview(h.ctx, h.slots)

    // Then metadata carries dot-free suffixes and extension priority, and the keyed slot carries only key
    expect(h.definitions.map(def => ({
      id: def.id,
      extensions: def.extensions,
      priority: def.priority,
      loading: def.loading,
      title: def.title(),
    }))).toEqual([{
      id: MERMAID_PREVIEW_ID,
      extensions: ['mmd', 'mermaid'],
      priority: 'extension',
      loading: 'text-pages',
      title: 'Mermaid',
    }])
    expect(h.injectedSlots).toEqual(['sidebar.right.tab.document'])
    expect(h.slotRegistrations).toEqual([{
      options: {
        name: 'sidebar.right.tab.document',
        key: MERMAID_PREVIEW_ID,
      },
      component: MermaidDocumentBody,
    }])

    // When the owning effects dispose, Then the metadata registration is released
    h.disposeAll()
    expect(h.removedIds).toEqual([MERMAID_PREVIEW_ID])
  })

  it('operator without documentPreviews skips preview registration without touching slots or effects', () => {
    // Given a context whose optional documentPreviews service is absent
    const h = harness(false)

    // When preview registration runs
    registerMermaidDocumentPreview(h.ctx, h.slots)

    // Then no metadata, slot or effect side effect is produced
    expect(h.definitions).toEqual([])
    expect(h.injectedSlots).toEqual([])
    expect(h.slotRegistrations).toEqual([])
  })

  it('user mermaid text content wraps the source fence while byte content stays unrendered', () => {
    // Given loaded text content and non-text byte content
    const textContent = { kind: 'text' as const, text: 'graph TD;\nA-->B;', pages: [], eof: true }
    const bytesContent = { kind: 'bytes' as const, data: new Blob(['graph TD;']) }

    // When the preview body is evaluated
    const textNode = MermaidDocumentBody({ content: textContent })
    const bytesNode = MermaidDocumentBody({ content: bytesContent })

    // Then text renders through MermaidFenceLayer with source children and bytes render nothing
    expect(bytesNode).toBeNull()
    expect(isValidElement(textNode)).toBe(true)
    if (!isValidElement<{ children?: unknown }>(textNode)) throw new Error('expected element')
    expect(textNode.type).toBe(MermaidFenceLayer)
    expect(textNode.props).toMatchObject({ lang: RENDERED_LANGUAGE, code: textContent.text, streaming: false })
    const fallback = textNode.props.children
    expect(isValidElement(fallback) && fallback.type).toBe('pre')
  })
})
