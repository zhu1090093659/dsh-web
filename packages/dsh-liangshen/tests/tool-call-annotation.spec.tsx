// @vitest-environment jsdom
import { render } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { LiangShenToolAnnotation } from '../src/client/ToolCallAnnotation.tsx'
import { en, zh } from '../src/client/locales.ts'

describe('LiangShen tool annotations and preset rows', () => {
  it('user sees compact labels for LiangShen tool calls only', () => {
    // Given tool calls for tool_activate, run_code, and an unrelated tool
    const activate = render(<LiangShenToolAnnotation callId="c1" toolName="tool_activate" t={key => zh[key]} />)
    const ptc = render(<LiangShenToolAnnotation callId="c2" toolName="run_code" t={key => en[key]} />)
    const other = render(<LiangShenToolAnnotation callId="c3" toolName="read_file" t={key => en[key]} />)

    // When annotations render
    // Then only LiangShen-relevant calls produce inline labels
    expect(activate.container.textContent).toBe(zh['annotation.pagedActivate'])
    expect(ptc.container.textContent).toBe(en['annotation.ptcRun'])
    expect(other.container.innerHTML).toBe('')
  })

  it('operator loading the bundled preset gets tool-cua with exposedTool cua', () => {
    // Given the bundled LiangShen preset YAML
    const yaml = readFileSync(resolve(import.meta.dirname, '../presets/liangshen/agent.cordis.yml'), 'utf8')

    // When inspecting the declared tool rows
    // Then tool-cua is present with exposedTool set to cua
    expect(yaml).toContain("name: '@deepseek-ai/dsh-tool-cua'")
    expect(yaml).toContain('exposedTool: cua')
  })
})
