/** Server rendering cannot run the card's disclosure effect, so React's useLayoutEffect warning is expected. */
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it } from 'vitest'
import card from '../src/client/settings-card.module.css'
import styles from '../src/client/team/team.module.css'
import { TeamSettingsBody, TeamSettingsSection } from '../src/client/team/settings.tsx'
import { acceptPublishedSummaries, clearSummary } from '../src/client/team/summary.ts'
import { zh } from '../src/client/locales.ts'

function renderSection(): string {
  return renderToStaticMarkup(<TeamSettingsSection dispatch={async () => true} />)
}

function renderBody(): string {
  return renderToStaticMarkup(<TeamSettingsBody dispatch={async () => true} onSaved={() => {}} />)
}

function idPairs(html: string): { inputs: string[]; labels: string[] } {
  const inputs = [...html.matchAll(/<input[^>]*\sid="([^"]+)"/g)].map(match => match[1] ?? '')
  const labels = [...html.matchAll(/<label[^>]*\sfor="([^"]+)"/g)].map(match => match[1] ?? '')
  return { inputs, labels }
}

afterEach(() => {
  clearSummary()
})

describe('settings section', () => {
  it('member sees the block render as one card of the board topic list', () => {
    // Given the board's settings seat
    // When the section renders
    const html = renderSection()

    // Then the family card chrome owns the root, so the list keeps its card
    expect(html.startsWith('<li')).toBe(true)
    expect(html).toContain(card.cardNested)
  })

  it('member sees the card closed on arrival', () => {
    // Given the board's settings seat
    // When the section renders
    const html = renderSection()

    // Then the topic list opens collapsed, and the form is not mounted until a
    expect(html).toContain('aria-expanded="false"')
    expect(html).not.toContain('task-board-team-hub')
  })

  it('member sees every row of the opened card laid out by the shared field grid', () => {
    // Given the card body a reader opens
    // When it renders
    const html = renderBody()

    // Then each row is a shared field, not the hand-rolled flex row whose
    const fields = html.split('class="' + card.field + '"').length - 1
    expect(fields).toBeGreaterThanOrEqual(6)
    expect(html).not.toContain('class="' + styles.row + '"')
  })

  it('member sees each control bound to its own label', () => {
    // Given the card body a reader opens
    // When it renders
    const { inputs, labels } = idPairs(renderBody())

    // Then the five inputs are reachable by name, and none of them is wrapped
    expect(inputs).toHaveLength(5)
    for (const id of inputs) expect(labels).toContain(id)
  })

  it('member sees an unavailable capability explained under its name', () => {
    // Given a deployment that serves no preset pinning
    acceptPublishedSummaries({
      'task-board-team': {
        connection: { state: 'idle', reconnects: 0 },
        capabilities: { followUp: true, rework: true, run: true },
      },
    })

    // When the card body renders
    const html = renderBody()

    // Then the row reports the gap and carries the reason as its hint, instead
    expect(html).toContain(zh['section.capability.presetPinMissing'])
    expect(html).toContain('class="' + card.hint + '"')
  })
})
