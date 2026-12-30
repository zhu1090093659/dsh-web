// @vitest-environment jsdom
import { render } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { LiangShenToolAnnotation } from '../src/client/ToolCallAnnotation.tsx'
import { en, zh } from '../src/client/locales.ts'

describe('LiangShen tool annotations and preset rows', () => {
  it('user sees compact labels for LiangShen tool calls only in LiangShen sessions', () => {
    // Given tool calls for tool_activate, run_code, cua_run_code, and an unrelated tool
    const activate = render(<LiangShenToolAnnotation callId="c1" toolName="tool_activate" t={key => zh[key]} />)
    const ptcOn = render(<LiangShenToolAnnotation callId="c2" toolName="run_code" isLiangShen={() => true} t={key => en[key]} />)
    const cuaOn = render(<LiangShenToolAnnotation callId="c3" toolName="cua_run_code" isLiangShen={() => true} t={key => en[key]} />)
    const ptcOff = render(<LiangShenToolAnnotation callId="c4" toolName="run_code" isLiangShen={() => false} t={key => en[key]} />)
    const cuaOff = render(<LiangShenToolAnnotation callId="c5" toolName="cua_run_code" isLiangShen={() => false} t={key => en[key]} />)
    const ptcUnscoped = render(<LiangShenToolAnnotation callId="c6" toolName="run_code" t={key => en[key]} />)
    const other = render(<LiangShenToolAnnotation callId="c7" toolName="read_file" isLiangShen={() => true} t={key => en[key]} />)

    // When annotations render
    // Then tool_activate always labels, run_code/cua_run_code label only inside LiangShen sessions, and other tools render nothing
    expect(activate.container.textContent).toBe(zh['annotation.pagedActivate'])
    expect(ptcOn.container.textContent).toBe(en['annotation.ptcRun'])
    expect(cuaOn.container.textContent).toBe(en['annotation.ptcRun'])
    expect(ptcOff.container.innerHTML).toBe('')
    expect(cuaOff.container.innerHTML).toBe('')
    expect(ptcUnscoped.container.innerHTML).toBe('')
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
