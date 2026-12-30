// @vitest-environment jsdom
import { render } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import type { UseProjection } from '@deepseek-ai/dsh-api-session-controller/client'
import { LiangShenToolAnnotation } from '../src/client/ToolCallAnnotation.tsx'
import { en, zh } from '../src/client/locales.ts'

function projectionFor(agentPreset: string | null | undefined): UseProjection {
  return ((key: string, selector: (value: unknown) => unknown) =>
    selector(key === 'agentPreset' ? agentPreset : undefined)) as unknown as UseProjection
}

describe('LiangShen tool annotations and preset rows', () => {
  it('user sees compact labels in a LiangShen session', () => {
    // Given LiangShen tool calls for tool_activate, run_code, cua_run_code, and an unrelated tool
    const useProjection = projectionFor('liangshen')
    const activate = render(<LiangShenToolAnnotation callId="c1" toolName="tool_activate" useProjection={useProjection} t={key => zh[key]} />)
    const ptc = render(<LiangShenToolAnnotation callId="c2" toolName="run_code" useProjection={useProjection} t={key => en[key]} />)
    const cuaPtc = render(<LiangShenToolAnnotation callId="c3" toolName="cua_run_code" useProjection={useProjection} t={key => en[key]} />)
    const other = render(<LiangShenToolAnnotation callId="c4" toolName="read_file" useProjection={useProjection} t={key => en[key]} />)

    // When annotations render
    // Then every LiangShen-relevant call produces its inline label and unrelated tools stay empty
    expect(activate.container.textContent).toBe(zh['annotation.pagedActivate'])
    expect(ptc.container.textContent).toBe(en['annotation.ptcRun'])
    expect(cuaPtc.container.textContent).toBe(en['annotation.ptcRun'])
    expect(other.container.innerHTML).toBe('')
  })

  it('user sees no LiangShen labels in a regular PTC session', () => {
    // Given a session using the ptc preset and calls to LiangShen-annotated tools
    const useProjection = projectionFor('ptc')
    const activate = render(<LiangShenToolAnnotation callId="c1" toolName="tool_activate" useProjection={useProjection} t={key => zh[key]} />)
    const ptc = render(<LiangShenToolAnnotation callId="c2" toolName="run_code" useProjection={useProjection} t={key => en[key]} />)
    const cuaPtc = render(<LiangShenToolAnnotation callId="c3" toolName="cua_run_code" useProjection={useProjection} t={key => en[key]} />)

    // When annotations render
    // Then the regular session stays free of LiangShen-specific labels
    expect(activate.container.innerHTML).toBe('')
    expect(ptc.container.innerHTML).toBe('')
    expect(cuaPtc.container.innerHTML).toBe('')
  })

  it('user sees no LiangShen labels before the session preset is resolved', () => {
    // Given a session whose agentPreset projection is not available yet
    const useProjection = projectionFor(undefined)
    const activate = render(<LiangShenToolAnnotation callId="c1" toolName="tool_activate" useProjection={useProjection} t={key => zh[key]} />)
    const ptc = render(<LiangShenToolAnnotation callId="c2" toolName="run_code" useProjection={useProjection} t={key => en[key]} />)

    // When annotations render
    // Then the labels stay hidden until the session is known to use LiangShen
    expect(activate.container.innerHTML).toBe('')
    expect(ptc.container.innerHTML).toBe('')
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
