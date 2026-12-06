// Host-owned names and CSS Module fragments; contract tests pin renderer and slot changes.

export const RUNTIME_ROUTE = '/api/dsh-diagrams/vendor/mermaid.js'

export const FENCE_SLOT_NAME = 'conversation.chat.markdown.fence'

export const FENCE_LAYER_ID = '@linxin666/dsh-client-ui-diagrams/fence/mermaid'

export const FENCE_SLOT_SELECTOR = `[data-slot="${FENCE_SLOT_NAME}"]`

export const CODE_BLOCK_CLASS = 'md-code-block'

// CSS Module hashes surround this fragment across renderer versions.
export const INFOSTRING_CLASS_FRAGMENT = '_infostring'

export const LANGUAGE_CLASS_FRAGMENT = '_language'

export const RENDERED_LANGUAGE = 'mermaid'

export const DIAGRAM_CLASS = 'dsh-diagrams-figure'

// Container states: pending, rendering, done.
export const DATA_STATE = 'data-diagram-state'

export const DATA_SOURCE = 'data-diagram-source'

export const DATA_CLAIMED = 'data-diagram-claimed'

export const PLUGIN_NAME = 'diagrams'

export const PART_NAME = 'diagram'
