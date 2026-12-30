import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-chat/client'
import { FENCE_LAYER_ID, FENCE_SLOT_NAME, RENDERED_LANGUAGE } from '../core/contract.ts'
import { startEnhancement } from './enhance.ts'
import { MermaidFenceLayer } from './MermaidFenceLayer.tsx'
import { sharedMermaidRenderer } from './render.ts'
import { registerMermaidDocumentPreview } from './document-preview.tsx'

export const inject = {
  slots: { required: false },
}

export function apply(ctx: ClientContext): void {
  const slots = typeof ctx.get === 'function' ? ctx.get('slots', false) : undefined
  if (slots !== undefined) {
    slots.inject(FENCE_SLOT_NAME, () => slots.register({
      name: FENCE_SLOT_NAME,
      key: RENDERED_LANGUAGE,
      id: FENCE_LAYER_ID,
    }, MermaidFenceLayer))
    registerMermaidDocumentPreview(ctx, slots)
  }
  ctx.effect(() => startEnhancement({ renderer: sharedMermaidRenderer }), 'diagrams: render mermaid fences')
}

export { MermaidFenceLayer, type MermaidFenceLayerProps } from './MermaidFenceLayer.tsx'
export { createMermaidRenderer, sharedMermaidRenderer, type MermaidRenderer, type RenderMermaidOptions } from './render.ts'
export { startEnhancement } from './enhance.ts'
export { scopesForRecords } from './enhance.ts'
export { findMermaidBlocks } from './blocks.ts'
export { sanitizeSvg } from './sanitize.ts'
export { mermaidTheme, shellIsDark, watchTheme } from './theme.ts'
export { loadRuntime, runtimeIfLoaded, type MermaidRuntime } from './runtime.ts'
