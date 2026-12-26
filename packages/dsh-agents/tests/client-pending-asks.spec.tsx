// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest'
import { AgentsPage } from '../src/client/AgentsPage.tsx'
import { AgentsApiError } from '../src/client/host-api.ts'
import { t } from '../src/client/locales.ts'
import type { UnifiedAsk } from '../src/core/ask.ts'
import { buttonByText, click, flush, mount, typeInto, unmountAll } from './render.tsx'
import { fakeTransport, stateOf } from './agents-fixtures.ts'

afterEach(() => { unmountAll() })

function briefingAsk(): UnifiedAsk {
  return {
    askId: 'ask-1',
    version: 1,
    source: 'question',
    title: 'Confirm formation briefing: Squad (cover)',
    detail: 'Formation plan detail',
    code: 'formation-briefing',
    questions: [{
      id: 'briefing',
      header: 'Briefing',
      question: 'Approve this formation briefing and open battle?',
      multi: false,
      custom: true,
      options: [
        { label: 'Go', description: 'Approve the plan and allow engineer rounds to start.' },
        { label: 'End operation' },
      ],
    }],
    createdAt: 1,
  }
}

describe('pending Unified Ask card', () => {
  it('operator sees no pending-confirmations section when the host lists no open ask', async () => {
    // Given a host with no open ask
    const transport = fakeTransport({ state: async () => stateOf([]) })
    // When the page mounts and settles
    const view = mount(<AgentsPage transport={transport} />)
    await flush()
    // Then the page renders no empty confirmations section
    expect(view.container.querySelector('[data-dsh-part="agents-asks"]')).toBeNull()
  })

  it('operator answers a briefing confirmation from the squad page and sees the list refresh', async () => {
    // Given a host listing one briefing ask that clears once answered
    let open: readonly UnifiedAsk[] = [briefingAsk()]
    const transport = fakeTransport({
      state: async () => stateOf([]),
      listAsks: async () => open,
      answerAsk: async () => { open = []; return { askId: 'ask-1', version: 1 } },
    })
    // When the page shows the ask and the operator approves it
    const view = mount(<AgentsPage transport={transport} />)
    await flush()
    const section = view.container.querySelector('[data-dsh-part="agents-asks"]')
    expect(section?.textContent).toContain(t('asks.title'))
    expect(section?.textContent).toContain('Approve this formation briefing and open battle?')
    click(buttonByText(view.container, 'Go'))
    click(buttonByText(view.container, t('asks.submit')))
    await flush()
    // Then the host receives the selected option and the card disappears after refresh
    expect(transport.askAnswers).toEqual([{ askId: 'ask-1', version: 1, answers: [{ id: 'briefing', selected: ['Go'] }] }])
    expect(view.container.querySelector('[data-dsh-part="agents-asks"]')).toBeNull()
  })

  it('operator sees an error and a refreshed list when an answer was already handled elsewhere', async () => {
    // Given a host that rejects the answer with a 409 conflict
    const transport = fakeTransport({
      state: async () => stateOf([]),
      listAsks: async () => [briefingAsk()],
      answerAsk: async () => { throw new AgentsApiError('rejected', 'conflict', 409) },
    })
    const view = mount(<AgentsPage transport={transport} />)
    await flush()
    const before = transport.askReads
    // When the operator submits the answer
    click(buttonByText(view.container, 'Go'))
    click(buttonByText(view.container, t('asks.submit')))
    await flush()
    // Then a localized stale message appears and the list is fetched again
    expect(view.container.textContent).toContain(t('asks.rejected'))
    expect(transport.askReads).toBeGreaterThan(before)
  })

  it('operator submits multiple selected options and custom notes for a multi-select question', async () => {
    // Given a multi-select question with custom text allowed
    const ask: UnifiedAsk = {
      askId: 'ask-2',
      version: 3,
      source: 'question',
      title: 'Budget',
      detail: '',
      code: 'formation-budget',
      questions: [{
        id: 'budget',
        header: 'Budget',
        question: 'Choose actions',
        multi: true,
        custom: true,
        options: [{ label: 'Raise budget' }, { label: 'End operation' }],
      }],
      createdAt: 2,
    }
    const transport = fakeTransport({ state: async () => stateOf([]), listAsks: async () => [ask] })
    const view = mount(<AgentsPage transport={transport} />)
    await flush()
    // When the operator picks both options and types a custom note
    click(buttonByText(view.container, 'Raise budget'))
    click(buttonByText(view.container, 'End operation'))
    typeInto(view.container.querySelector('input[type="text"]') as HTMLInputElement, 'increase to 50 CNY')
    await flush()
    click(buttonByText(view.container, t('asks.submit')))
    await flush()
    // Then the host receives both selected labels with the trimmed custom note
    expect(transport.askAnswers).toEqual([{
      askId: 'ask-2',
      version: 3,
      answers: [{ id: 'budget', selected: ['Raise budget', 'End operation'], custom: 'increase to 50 CNY' }],
    }])
  })
})
