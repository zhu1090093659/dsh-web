// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest'
import { AgentsPage } from '../src/client/AgentsPage.tsx'
import { AgentsApiError } from '../src/client/host-api.ts'
import { t } from '../src/client/locales.ts'
import { buttonByText, click, flush, mount, unmountAll } from './render.tsx'
import { fakeTransport, stateOf } from './agents-fixtures.ts'

afterEach(() => { unmountAll() })

function must(container: ParentNode, selector: string): Element {
  const found = container.querySelector(selector)
  if (found === null) throw new Error('no element matching ' + selector)
  return found
}

async function settle(): Promise<void> {
  for (let index = 0; index < 5; index += 1) await flush()
}

describe('conversational squad generation', () => {
  it('operator opens a guided chat from the squad button without writing any configuration directly', async () => {
    // Given a ready squad panel with an available session opener and no squads or harnesses yet
    const opened: string[] = []
    const transport = fakeTransport({
      state: async () => stateOf([], [], ['standard']),
      openSquadDesigner: async () => ({ sessionId: 'design-session-1' }),
    })
    const view = mount(<AgentsPage transport={transport} openSession={(sessionId) => { opened.push(sessionId) }} />)
    await settle()
    // When the operator presses the conversational generation button
    const button = buttonByText(view.container, t('squad.design.action'))
    expect(button.disabled).toBe(false)
    click(button)
    await settle()
    // Then a new guided design session is opened and nothing is saved on the operator's behalf
    expect(transport.squadDesignRequests).toEqual([{ title: t('squad.design.title'), prompt: t('squad.design.prompt') }])
    const request = transport.squadDesignRequests[0]
    expect(request?.prompt).toContain('squads_catalog')
    expect(request?.prompt).toContain('squads_list')
    expect(request?.prompt).toContain('squads_create')
    expect(request?.prompt).toContain('squads_read')
    expect(request?.prompt).toContain('danger-full-access')
    expect(request?.prompt).toContain('read-only')
    expect(opened).toEqual(['design-session-1'])
    expect(transport.teamSaves).toEqual([])
    expect(transport.harnessSaves).toEqual([])
  })

  it('operator sees the button disabled when this view cannot open a conversation', async () => {
    // Given a panel mounted without an available session-opening surface
    const transport = fakeTransport({ state: async () => stateOf([], [], ['standard']) })
    const view = mount(<AgentsPage transport={transport} />)
    await settle()
    // When the operator inspects the action, Then it is disabled and explains why
    const button = buttonByText(view.container, t('squad.design.action'))
    expect(button.disabled).toBe(true)
    expect(button.getAttribute('title')).toBe(t('squad.design.unavailable'))
  })

  it('operator sees an opening failure announced instead of a blank chat transition', async () => {
    // Given a host that refuses to create the design session
    const refusal = t('error.rejected', { detail: 'session unavailable' })
    const transport = fakeTransport({
      state: async () => stateOf([], [], ['standard']),
      openSquadDesigner: async () => { throw new AgentsApiError('rejected', refusal) },
    })
    const opened: string[] = []
    const view = mount(<AgentsPage transport={transport} openSession={(sessionId) => { opened.push(sessionId) }} />)
    await settle()
    // When the operator presses the button
    click(buttonByText(view.container, t('squad.design.action')))
    await settle()
    // Then no session is opened and the refusal appears in the page alert
    expect(opened).toEqual([])
    expect(must(view.container, '[data-dsh-part="agents-page-error"]').textContent).toBe(refusal)
  })
})
