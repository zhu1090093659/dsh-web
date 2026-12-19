// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest'
import { AgentsPage } from '../src/client/AgentsPage.tsx'
import { t } from '../src/client/locales.ts'
import { buttonByText, click, flush, mount, selectOption, typeInto, unmountAll } from './render.tsx'
import { fakeTeamSource, fakeTransport, harnessOf, memberOf, squadRunOf, stateOf, teamOf } from './agents-fixtures.ts'
import type { RunRecord } from '../src/protocol.ts'

afterEach(() => { unmountAll() })

function must(container: ParentNode, selector: string): Element {
  const found = container.querySelector(selector)
  if (found === null) throw new Error('no element matching ' + selector)
  return found
}

function openSquad(container: HTMLElement): void {
  click(must(container, '[aria-label="' + t('list.open', { name: 'Squad one' }) + '"]'))
}

const HARNESSES = [
  harnessOf({ id: 'claude', name: 'Claude', adapter: 'claude-code', enabled: true }),
  harnessOf({ id: 'off', name: 'Off', adapter: 'codex', enabled: false }),
]

describe('harness Lead in the squad form and run panel', () => {
  it('user creates a squad whose Lead runs on a harness profile', async () => {
    // Given a Host reporting presets and harness profiles, When the operator switches Lead runtime to Harness and submits, Then the saved draft carries the harness and no DSH preset.
    const transport = fakeTransport({
      state: async () => ({ ...stateOf([teamOf()], [], ['xundong'], [{ id: 'ws-1', title: 'repo', path: '/repo' }]), harnesses: HARNESSES }),
      createTeam: async draft => teamOf({ ...draft, id: 'team-9', members: [] }),
    })
    const view = mount(<AgentsPage transport={transport} />)
    await flush()
    click(buttonByText(view.container, t('list.new')))
    await flush()
    const form = must(view.container, '[data-dsh-part="team-form"]')
    typeInto(must(form, 'input') as HTMLInputElement, 'Harness squad')
    selectOption(must(form, 'select[aria-label="' + t('form.leadRuntime') + '"]') as HTMLSelectElement, 'harness')
    const harnessSelect = must(form, 'select[aria-label="' + t('form.leadHarness') + '"]') as HTMLSelectElement
    expect([...harnessSelect.options].map(option => option.textContent)).toEqual(['Claude', 'Off' + t('form.harnessDisabled')])
    expect(harnessSelect.value).toBe('claude')
    expect(must(form, '[data-dsh-part="team-form-preview"]').textContent).toContain('Claude')
    click(buttonByText(form as HTMLElement, t('form.create')))
    await flush()
    expect(transport.teamSaves).toHaveLength(1)
    expect(transport.teamSaves[0]).toMatchObject({ name: 'Harness squad', leadHarness: 'claude' })
    expect(transport.teamSaves[0]?.leadPreset).toBeUndefined()
  })

  it('user switches an existing harness Lead back to a DSH preset', async () => {
    // Given a squad whose Lead is pinned to a harness, When the operator switches back to DSH and saves, Then the harness pin is cleared and the preset is stored.
    const transport = fakeTransport({
      state: async () => ({ ...stateOf([teamOf({ leadHarness: 'claude' })], [], ['xundong'], [{ id: 'ws-1', title: 'repo', path: '/repo' }]), harnesses: HARNESSES }),
      createTeam: async draft => teamOf({ ...draft, id: 'team-1', members: [] }),
    })
    const view = mount(<AgentsPage transport={transport} />)
    await flush()
    openSquad(view.container)
    click(buttonByText(view.container, t('detail.editTeam')))
    await flush()
    const form = must(view.container, '[data-dsh-part="team-form"]')
    expect((must(form, 'select[aria-label="' + t('form.leadRuntime') + '"]') as HTMLSelectElement).value).toBe('harness')
    selectOption(must(form, 'select[aria-label="' + t('form.leadRuntime') + '"]') as HTMLSelectElement, 'dsh')
    selectOption(must(form, 'select[aria-label="' + t('form.leadPreset') + '"]') as HTMLSelectElement, 'xundong')
    click(buttonByText(form as HTMLElement, t('form.save')))
    await flush()
    expect(transport.teamSaves).toHaveLength(1)
    expect(transport.teamSaves[0]).toMatchObject({ id: 'team-1', leadPreset: 'xundong' })
    expect(transport.teamSaves[0]?.leadHarness).toBeUndefined()
  })

  it('operator runs a squad on a harness Lead and sees the harness run in history', async () => {
    // Given a Host with harness profiles and a squad without a Lead pin, When the operator picks Harness and runs, Then the squad is saved with leadHarness and the panel reports the harness Lead.
    let runs: RunRecord[] = []
    const transport = fakeTransport({
      state: async () => ({ ...stateOf([teamOf({ members: [memberOf()] })], runs, ['xundong']), harnesses: HARNESSES }),
      createTeam: async draft => teamOf({ ...draft, id: 'team-1', members: [memberOf()] }),
      runSquad: async (request) => {
        const run = squadRunOf({ sessionId: undefined, harness: 'claude', ...(request.goal === undefined ? {} : { goal: request.goal }) })
        runs = [run]
        return run
      },
    })
    const view = mount(<AgentsPage transport={transport} />)
    await flush()
    openSquad(view.container)
    const panel = must(view.container, '[data-dsh-part="squad-run"]')
    selectOption(must(panel, 'select[aria-label="' + t('form.leadRuntime') + '"]') as HTMLSelectElement, 'harness')
    typeInto(must(panel, 'textarea') as HTMLTextAreaElement, 'Review the change')
    click(buttonByText(panel as HTMLElement, t('squad.run')))
    await flush()
    expect(transport.teamSaves).toHaveLength(1)
    expect(transport.teamSaves[0]).toMatchObject({ id: 'team-1', leadHarness: 'claude' })
    expect(transport.teamSaves[0]?.leadPreset).toBeUndefined()
    expect(transport.squadRequests).toEqual([{ teamId: 'team-1', goal: 'Review the change' }])
    expect(must(view.container, '[data-dsh-part="squad-run-status"]').textContent).toBe(t('squad.harnessLeadStarted', { harness: 'Claude' }))
    const row = must(view.container, '[data-dsh-variant="squad-run"]')
    expect(row.textContent).toContain(t('squad.kind.harness'))
    expect(row.textContent).toContain('Claude · ' + t('squad.goalLine', { goal: 'Review the change' }))
    expect(row.querySelector('button')).toBeNull()
    expect(must(view.container, '[data-dsh-part="squad-team-state"]').textContent).toBe(t('squad.liveHarnessLead', { harness: 'Claude' }))
  })
})

describe('harness runtime in the live squad team', () => {
  it('operator sees a harness member row name its harness instead of DSH inherit facts', async () => {
    // Given a DSH-led squad with one harness-bound member, When the Lead's catalog lists that external child, Then the row names its harness and keeps no session action.
    const member = memberOf({ id: 'm-h', name: 'Claude helper', preset: undefined, permission: undefined, model: undefined, brief: 'Review the patch', harness: 'claude' })
    const transport = fakeTransport({
      state: async () => ({ ...stateOf([teamOf({ members: [member] })], [squadRunOf({ sessionId: 'lead-1' })]), harnesses: HARNESSES }),
    })
    const teamSource = fakeTeamSource({
      state: 'ready',
      leadSessionId: 'lead-1',
      rows: [{ id: 'external-1', label: 'Claude helper', mode: 'external', createdAt: 1 }],
    })
    const view = mount(<AgentsPage transport={transport} teamSource={teamSource} />)
    await flush()
    openSquad(view.container)
    const rows = view.container.querySelectorAll('[data-dsh-part="squad-team-row"]')
    expect(rows).toHaveLength(2)
    expect(rows[1].textContent).toContain(t('member.harness'))
    expect(rows[1].textContent).toContain('Claude')
    expect(rows[1].textContent).not.toContain(t('member.inherit'))
    expect(rows[1].querySelector('button')).toBeNull()
  })
})
