import { describe, expect, it } from 'vitest'
import { BROWSER_DEBUG_TOOL_NAMES, BROWSER_TOOL_NAMES, createBrowserTools } from '../src/host/tools.ts'
import type { BrowserViewService } from '../src/host/service.ts'

describe('browser tool debug switch', () => {
  const service = {} as BrowserViewService

  it('operator registers all 16 browser tools by default when exposeDebugTools is true or omitted', () => {
    // Given default or explicit exposeDebugTools: true configuration
    const defaultTools = createBrowserTools({ service })
    const explicitTools = createBrowserTools({ service, exposeDebugTools: true })

    // When tool definitions are enumerated
    // Then every tool including the 4 diagnostic tools is registered
    expect(defaultTools.map(tool => tool.name)).toEqual([...BROWSER_TOOL_NAMES])
    expect(explicitTools.map(tool => tool.name)).toEqual([...BROWSER_TOOL_NAMES])
    expect(defaultTools).toHaveLength(16)
  })

  it('operator keeps only the 12 core visual browsing and screenshot tools when exposeDebugTools is false', () => {
    // Given exposeDebugTools set to false
    const tools = createBrowserTools({ service, exposeDebugTools: false })
    const names = tools.map(tool => tool.name)

    // When tool definitions are enumerated
    // Then the 4 diagnostic tools are skipped while browser_screenshot and core actions remain
    expect(names).toHaveLength(12)
    expect(names).toContain('browser_screenshot')
    expect(names).toContain('browser_navigate')
    expect(names).toContain('browser_click')
    for (const debugName of BROWSER_DEBUG_TOOL_NAMES) {
      expect(names).not.toContain(debugName)
    }
  })
})
