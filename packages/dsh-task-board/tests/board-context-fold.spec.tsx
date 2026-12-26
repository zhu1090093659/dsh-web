import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { TaskMarkdown } from '../src/client/board/task-markdown.tsx'
import { BOARD_CONTEXT_MARKER, buildBoardContextBlock, splitBoardContext } from '../src/core/board-rules.ts'
import { promptText } from '../src/host-runner.ts'
import { createTask } from '../src/core/tasks.ts'

describe('Board context client folding', () => {
  it('user sees only the task text while Board context folds inside a closed details element', () => {
    // Given a prompt with a Board context tail carrying private board details
    const source = 'Human task text\n\n' + BOARD_CONTEXT_MARKER + '\nSecret-looking board detail CARDCTXCANARY'

    // When rendering through the client markdown component
    const html = renderToStaticMarkup(<TaskMarkdown source={source} />)

    // Then a closed details element is present and context only appears inside it
    expect(html).toContain('<details')
    expect(html).not.toContain('<details open')
    const detailsStart = html.indexOf('<details')
    expect(detailsStart).toBeGreaterThan(0)
    expect(html.slice(0, detailsStart)).toContain('Human task text')
    expect(html.slice(0, detailsStart)).not.toContain('CARDCTXCANARY')
    expect(html.slice(detailsStart)).toContain('CARDCTXCANARY')
  })

  it('user sees plain text without a marker unchanged and launch prompts round-trip cleanly', () => {
    // Given text without a marker and a real launch prompt built by host-runner
    const plainHtml = renderToStaticMarkup(<TaskMarkdown source="Plain paragraph only" />)
    const task = createTask({ title: 'Fix parser', description: '', prompt: 'Fix the parser edge case' }, 1_000, 'card-xyz')
    // When building a launch prompt and rendering both
    const full = promptText(task, { boardContext: { siblings: [] } })
    const split = splitBoardContext(full)

    // Then plain text renders without fold and launch prompt splits back into exact card text
    expect(plainHtml).not.toContain('<details')
    expect(plainHtml).toContain('Plain paragraph only')
    expect(full).toContain(BOARD_CONTEXT_MARKER)
    expect(split.body).toBe('Fix the parser edge case')
    expect(split.context).toContain('card-xyz')
    expect(buildBoardContextBlock(task)).toContain(BOARD_CONTEXT_MARKER)
  })
})
