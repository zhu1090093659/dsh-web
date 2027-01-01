import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type { ReactNode } from 'react'
import type { SlotRegistry } from '@deepseek-ai/dsh-client-ui-renderer/client'
import type { DocumentPreviewProps } from '@deepseek-ai/dsh-client-ui-sidebar-documentpreview/client'
import { MermaidFenceLayer } from './MermaidFenceLayer.tsx'
import { RENDERED_LANGUAGE } from '../core/contract.ts'

export const MERMAID_PREVIEW_ID = '@linxin666/dsh-client-ui-diagrams/mermaid'

export function MermaidDocumentBody({ content }: Pick<DocumentPreviewProps, 'content'>): ReactNode {
  if (content.kind !== 'text') return null
  return (
    <MermaidFenceLayer lang={RENDERED_LANGUAGE} code={content.text} streaming={false}>
      <pre>{content.text}</pre>
    </MermaidFenceLayer>
  )
}

export function registerMermaidDocumentPreview(
  ctx: ClientContext,
  slots: SlotRegistry,
): void {
  const registry = ctx.get('documentPreviews')
  if (registry === undefined) return
  ctx.effect(() => {
    try {
      return registry.register({
        id: MERMAID_PREVIEW_ID,
        extensions: ['mmd', 'mermaid'],
        priority: 'extension',
        title: () => 'Mermaid',
        loading: 'text-pages',
      })
    } catch {
      return () => {}
    }
  }, 'diagrams: document preview metadata')
  slots.inject('sidebar.right.tab.document', () => {
    try {
      return slots.register({
        name: 'sidebar.right.tab.document',
        key: MERMAID_PREVIEW_ID,
      }, MermaidDocumentBody)
    } catch {
      return () => {}
    }
  })
}
