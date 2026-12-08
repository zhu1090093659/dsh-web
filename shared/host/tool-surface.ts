/**
 * Shares prompt placement and visibility conventions for model-facing tools.
 * Tools register globally so scope restriction masks can withhold them; guidance renders only while a described tool remains visible.
 * Structural types avoid forcing every package onto the same SDK services.
 */

/** Family prompt band between the deployment persona and PLAN_POLICY; shared ownership prevents accidental ties. */
export const PLUGIN_TOOL_SECTION_ORDERS = {
  ssh: 150,
  'task-board': 200,
  agents: 220,
} as const

export type PluginToolSectionId = keyof typeof PLUGIN_TOOL_SECTION_ORDERS

/**
 * Places an extension immediately after the plugin band without adding provider ids to every package copy.
 */
export const EXTENSION_TOOL_SECTION_ORDER = 210

export interface ScopedToolLookup {
  get(name: string, scope?: unknown): unknown
}

export interface SectionScopeContext {
  scope?: unknown
}

/**
 * Renders guidance only while at least one described tool is visible.
 * PTC exposes only run_code to scoped lookup, so an active run_code falls back to the unscoped registry.
 * A failed lookup keeps the guidance because stale text is recoverable; text for a removed tool is not.
 */
export function visibleToolText(
  tools: ScopedToolLookup | undefined,
  toolNames: readonly string[],
  text: string,
): (context: SectionScopeContext) => string {
  if (tools === undefined) return () => text
  return (context: SectionScopeContext) => {
    for (const name of toolNames) {
      try {
        if (tools.get(name, context.scope) !== undefined) return text
      } catch {
        return text
      }
    }
    if (context.scope !== undefined && toolNames.length > 0) {
      try {
        if (tools.get('run_code', context.scope) !== undefined) {
          for (const name of toolNames) {
            if (tools.get(name) !== undefined) return text
          }
        }
      } catch {
        return text
      }
    }
    return ''
  }
}