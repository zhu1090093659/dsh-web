import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type { ReactNode } from 'react'
import { MermaidFenceLayer } from './MermaidFenceLayer.tsx'
import { RENDERED_LANGUAGE } from '../core/contract.ts'

export const MERMAID_PREVIEW_ID = '@linxin666/dsh-client-ui-diagrams/mermaid'

interface DocumentPreviewRegistryLike {
  register(definition: {
    id: string
    extensions: readonly string[]
    priority: number
    title: () => string
    loading: 'text-pages'
  }): () => void
}

interface DocumentPreviewBodyProps {
  readonly content?: { readonly kind?: string; readonly text?: string }
}

export function MermaidDocumentBody({ content }: DocumentPreviewBodyProps): ReactNode {
  if (content?.kind !== 'text' || typeof content.text !== 'string') return null
  return (
    <MermaidFenceLayer lang={RENDERED_LANGUAGE} code={content.text} streaming={false}>
      <pre>{content.text}</pre>
    </MermaidFenceLayer>
  )
}

export function registerMermaidDocumentPreview(
  ctx: ClientContext,
  slots: {
    inject(name: never, fn: () => () => void): unknown
    register(opts: never, component: never): () => void
  },
): void {
  const registry = typeof ctx.get === 'function'
    ? (ctx.get('documentPreviews' as never, false) as DocumentPreviewRegistryLike | undefined)
    : undefined
  if (registry === undefined || typeof registry.register !== 'function') return
  ctx.effect(() => {
    try {
      return registry.register({
        id: MERMAID_PREVIEW_ID,
        extensions: ['.mmd', '.mermaid'],
        priority: 20,
        title: () => 'Mermaid',
        loading: 'text-pages',
      })
    } catch {
      return () => {}
    }
  }, 'diagrams: document preview metadata')
  slots.inject('sidebar.right.tab.document' as never, () => {
    try {
      return slots.register({
        name: 'sidebar.right.tab.document',
        key: MERMAID_PREVIEW_ID,
        id: MERMAID_PREVIEW_ID,
      } as never, MermaidDocumentBody as never)
    } catch {
      return () => {}
    }
  })
}
