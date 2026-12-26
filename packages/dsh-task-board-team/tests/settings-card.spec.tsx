// @vitest-environment jsdom
/** Server rendering cannot run the card's disclosure effect, so React's useLayoutEffect warning is expected. */
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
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

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const roots: Root[] = []

function mountBody(): HTMLElement {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  roots.push(root)
  act(() => { root.render(<TeamSettingsBody dispatch={async () => true} onSaved={() => {}} />) })
  return container
}

function hintButton(container: HTMLElement, label: string): HTMLButtonElement {
  const found = Array.from(container.querySelectorAll<HTMLButtonElement>('button[data-help-hint]'))
    .find(candidate => candidate.getAttribute('aria-label') === label)
  if (found === undefined) throw new Error('help button not found: ' + label)
  return found
}

afterEach(() => {
  for (const root of roots.splice(0)) {
    act(() => { root.unmount() })
  }
  document.body.replaceChildren()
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

  it('operator reads token, agent and wait guidance from label help buttons rather than inline hints', () => {
    // Given an opened team settings body
    const container = mountBody()

    // When it first renders
    // Then none of the three explanations sits in body text and status stays inline
    expect(container.textContent).not.toContain(zh['section.token.placeholder'])
    expect(container.textContent).not.toContain(zh['section.agents.hint'])
    expect(container.textContent).not.toContain(zh['section.questionWait.hint'])
    expect(container.querySelector('[data-dsh-part="team-token-state"]')?.textContent).toBe(zh['section.token.missing'])

    // When the operator clicks the token label help button
    const tokenHelp = hintButton(container, '? ' + zh['section.token'])
    act(() => { tokenHelp.click() })

    // Then the token guidance opens in one portaled tooltip and the trigger stays outside label
    expect(tokenHelp.closest('label')).toBeNull()
    expect(document.querySelectorAll('[role="tooltip"]')).toHaveLength(1)
    expect(document.querySelector('[role="tooltip"]')?.textContent).toBe(zh['section.token.placeholder'])
    const tokenInput = document.getElementById('task-board-team-token') as HTMLInputElement
    expect(tokenInput.type).toBe('password')
    expect(tokenInput.placeholder).toBe(zh['section.token.placeholderShort'])

    // When the operator closes it and opens the agents hint
    act(() => { tokenHelp.click() })
    expect(document.querySelector('[role="tooltip"]')).toBeNull()
    act(() => { hintButton(container, '? ' + zh['section.agents']).click() })

    // Then the agents guidance is shown in the tooltip
    expect(document.querySelector('[role="tooltip"]')?.textContent).toBe(zh['section.agents.hint'])

    // When the operator closes it and opens the question wait hint
    act(() => { hintButton(container, '? ' + zh['section.agents']).click() })
    act(() => { hintButton(container, '? ' + zh['section.questionWait']).click() })

    // Then the question wait guidance is shown in the tooltip
    expect(document.querySelectorAll('[role="tooltip"]')).toHaveLength(1)
    expect(document.querySelector('[role="tooltip"]')?.textContent).toBe(zh['section.questionWait.hint'])
  })

  it('operator sees hub and team rows without help buttons while capability gaps stay inline', () => {
    // Given a deployment without preset pinning capability
    acceptPublishedSummaries({
      'task-board-team': {
        connection: { state: 'idle', reconnects: 0 },
        capabilities: { followUp: true, rework: true, run: true },
      },
    })

    // When the body renders
    const container = mountBody()

    // Then hub and team labels carry no help button while hinted rows do
    const hubLabel = container.querySelector('label[for="task-board-team-hub"]') as HTMLLabelElement
    const teamLabel = container.querySelector('label[for="task-board-team-team"]') as HTMLLabelElement
    const agentsLabel = container.querySelector('label[for="task-board-team-agents"]') as HTMLLabelElement
    expect(hubLabel.parentElement?.querySelectorAll('[data-help-hint]')).toHaveLength(0)
    expect(teamLabel.parentElement?.querySelectorAll('[data-help-hint]')).toHaveLength(0)
    expect(agentsLabel.parentElement?.querySelectorAll('[data-help-hint]')).toHaveLength(1)

    // And an unavailable capability still explains its reason inline
    const missingParagraph = Array.from(container.querySelectorAll('p')).find(entry => entry.textContent === zh['section.capability.presetPinMissing'])
    expect(missingParagraph?.className).toBe(card.hint)
  })
})
