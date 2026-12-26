// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import { TeamLiveTab, openTeamLive, registerTeamLive, TEAM_LIVE_KIND, TEAM_LIVE_TAB_ID } from '../src/client/team-live.tsx'
import { createSessionFaces } from '../src/client/session-faces.ts'
import { t } from '../src/client/locales.ts'
import { activeTooltip, buttonByText, click, flush, helpButtonFor, mount, unmountAll } from './render.tsx'
import { fakeTeamSource, fakeTransport, liveSessionOf, memberOf, squadRunOf, stateOf, teamOf } from './agents-fixtures.ts'

afterEach(() => { unmountAll(); vi.useRealTimers() })

async function settle(): Promise<void> {
  for (let turn = 0; turn < 4; turn += 1) await flush()
}

function must(container: ParentNode, selector: string): Element {
  const found = container.querySelector(selector)
  if (found === null) throw new Error('no element matching ' + selector)
  return found
}

const now = 1_000 + 18 * 60_000

function liveFaces(snapshot: Parameters<typeof fakeTeamSource>[0]) {
  const faces = createSessionFaces()
  const source = fakeTeamSource(snapshot)
  faces.offerTeamSource(source)
  const opened: string[] = []
  faces.offerOpener((sessionId: string) => { opened.push(sessionId) })
  return { faces, source, opened }
}

describe('live squad right-sidebar page', () => {
  it('operator sees the selected pet portraits in the roster and a larger portrait in member detail', async () => {
    // Given a running squad with selected pet portraits, When the live page loads and the operator opens Reviewer, Then the roster animates both portraits and the detail shows Jyn's larger running portrait.
    const team = teamOf({ leadPetId: 'whale', members: [memberOf({ id: 'member-review', name: 'Reviewer', petId: 'jyn' })] })
    const projection = { tasks: [{ id: 'task-review', subject: 'Review the release notes', status: 'in_progress', ownerId: 'child-review', ownerName: 'Reviewer', ready: true }] }
    const transport = fakeTransport({ state: async () => stateOf([team], [squadRunOf({ sessionId: 'lead-1', createdAt: 1_000, goal: 'Ship the release notes' })]) })
    const { faces } = liveFaces({ state: 'ready', leadSessionId: 'lead-1', leadRunning: true, rows: [{ id: 'child-review', label: 'Reviewer', mode: 'continuable', createdAt: 2_000, running: true }] })
    const petCatalog = [
      { id: 'whale', name: 'Whale', renderer: 'sprite2d', image: { kind: 'atlas' as const, url: '/api/pet/assets/whale/atlas.png', columns: 8, rows: 9, cellWidth: 192, cellHeight: 208 }, tracks: {
        idle: { kind: 'atlas' as const, frames: [0, 1], durations: [500, 500], loop: true },
        running: { kind: 'atlas' as const, frames: [8, 9], durations: [500, 500], loop: true },
      } },
      { id: 'jyn', name: 'Jyn', renderer: 'frames2d', image: { kind: 'frame' as const, url: '/api/pet/assets/jyn/idle-0.png' }, tracks: {
        idle: { kind: 'frames' as const, frames: ['/api/pet/assets/jyn/idle-0.png'], durations: [500], loop: true },
        running: { kind: 'frames' as const, frames: ['/api/pet/assets/jyn/running-0.png', '/api/pet/assets/jyn/running-1.png'], durations: [500, 500], loop: true },
      } },
    ]
    const view = mount(<TeamLiveTab sessionId="lead-1" transport={transport} faces={faces} useProjection={(key: string) => key === 'agentTeam' ? projection : undefined} now={now} petCatalog={petCatalog} />)
    await settle()
    const rows = view.container.querySelectorAll('[data-dsh-part="team-live-member"]')
    const leadPortrait = rows[0]?.querySelector('[data-pet-id="whale"]')
    expect(leadPortrait?.querySelector('span')?.getAttribute('style')).toContain('/api/pet/assets/whale/atlas.png')
    expect(leadPortrait?.getAttribute('data-pet-pose')).toBe('working')
    expect(leadPortrait?.getAttribute('data-pet-track')).toBe('running')
    expect(leadPortrait?.getAttribute('data-pet-animating')).toBe('true')
    const reviewerPortrait = rows[1]?.querySelector('[data-pet-id="jyn"]')
    expect(reviewerPortrait?.querySelector('img')?.getAttribute('src')).toBe('/api/pet/assets/jyn/running-0.png')
    expect(reviewerPortrait?.getAttribute('data-pet-pose')).toBe('working')
    expect(reviewerPortrait?.getAttribute('data-pet-animating')).toBe('true')
    click(rows[1] as HTMLElement)
    const detail = must(view.container, '[data-dsh-part="team-live-detail"]')
    const large = detail.querySelector('[data-pet-id="jyn"]')
    expect(large?.getAttribute('data-pet-id')).toBe('jyn')
    expect(large?.parentElement?.className).toContain('avatarLarge')
    expect(large?.getAttribute('data-pet-track')).toBe('running')
    expect(large?.getAttribute('data-pet-animating')).toBe('true')
  })

  it('operator sees the Lead and real teammates, opens one member and follows the session link', async () => {
    // Given a DSH team whose Lead is running and whose Reviewer owns one active and one completed task
    const team = teamOf({ members: [memberOf({ id: 'member-review', name: 'Reviewer' }), memberOf({ id: 'member-writer', name: 'Writer' })] })
    const projection = { tasks: [
      { id: 'task-review', subject: 'Review the release notes', status: 'in_progress', ownerId: 'child-review', ownerName: 'Reviewer', ready: true },
      { id: 'task-done', subject: 'Confirm the change list', status: 'completed', ownerId: 'child-review', ownerName: 'Reviewer', ready: true },
    ] }
    const transport = fakeTransport({ state: async () => stateOf([team], [squadRunOf({ sessionId: 'lead-1', createdAt: 1_000, goal: 'Ship the release notes' })]) })
    const { faces, opened } = liveFaces({ state: 'ready', leadSessionId: 'lead-1', leadRunning: true, rows: [{ id: 'child-review', label: 'Reviewer', mode: 'continuable', createdAt: 2_000, running: true }] })
    const view = mount(<TeamLiveTab sessionId="lead-1" transport={transport} faces={faces} useProjection={(key: string) => key === 'agentTeam' ? projection : undefined} now={now} petCatalog={[]} />)
    await settle()
    // Then the overview names the goal, state and elapsed time without a fabricated percentage
    const root = must(view.container, '[data-dsh-part="team-live"]')
    expect(root.textContent).toContain('Ship the release notes')
    expect(root.textContent).toContain(t('teamLive.status.running'))
    expect(root.textContent).toContain(t('teamLive.elapsed.minutes', { count: '18' }))
    expect(root.textContent).toContain(t('teamLive.people', { count: '2' }))
    expect(root.textContent).not.toContain('%')
    // And only the real Lead and child appear as active, with the claimed task as the member action
    const rows = root.querySelectorAll('[data-dsh-part="team-live-member"]')
    expect(rows).toHaveLength(2)
    expect(rows[0]?.textContent).toContain('Lead')
    expect(rows[1]?.textContent).toContain('Reviewer')
    expect(rows[1]?.textContent).toContain('Review the release notes')
    expect(rows[1]?.textContent).toContain(t('teamLive.elapsed.minutes', { count: '17' }))
    // And completed work and the configured member who never appeared remain folded counts
    expect(buttonByText(root as HTMLElement, t('teamLive.completed', { count: '1' })).getAttribute('aria-expanded')).toBe('false')
    expect(buttonByText(root as HTMLElement, t('teamLive.unspawned', { count: '1' })).getAttribute('aria-expanded')).toBe('false')
    // When the operator opens the Reviewer
    click(rows[1] as HTMLElement)
    const detail = must(view.container, '[data-dsh-part="team-live-detail"]')
    expect(detail.textContent).toContain(t('teamLive.detail.recent'))
    expect(detail.textContent).toContain('Review the release notes')
    expect(detail.textContent).toContain(t('teamLive.task.inProgress'))
    expect(detail.textContent).toContain(t('teamLive.task.completed'))
    // Then the member's own detail offers the real session entry
    click(buttonByText(detail as HTMLElement, t('teamLive.detail.openSession')))
    expect(opened).toEqual(['child-review'])
    // And going back restores the overview without losing the live view
    click(buttonByText(detail as HTMLElement, t('teamLive.detail.back')))
    expect(must(view.container, '[data-dsh-part="team-live-overview"]').textContent).toContain('Ship the release notes')
  })

  it('operator reads team live overview and member detail notes from title help triggers instead of footers', async () => {
    // Given a running squad with a running Reviewer child
    const team = teamOf({ members: [memberOf({ id: 'member-review', name: 'Reviewer' })] })
    const transport = fakeTransport({ state: async () => stateOf([team], [squadRunOf({ sessionId: 'lead-1', createdAt: 1_000, goal: 'Ship the release notes' })]) })
    const { faces } = liveFaces({ state: 'ready', leadSessionId: 'lead-1', leadRunning: true, rows: [{ id: 'child-review', label: 'Reviewer', mode: 'continuable', createdAt: 2_000, running: true }] })
    const view = mount(<TeamLiveTab sessionId="lead-1" transport={transport} faces={faces} now={now} petCatalog={[]} />)
    await settle()
    // When the overview renders, Then the footer note is not standing text and has no footer element
    const overview = must(view.container, '[data-dsh-part="team-live-overview"]')
    expect(overview.textContent).not.toContain(t('teamLive.footer'))
    expect(overview.querySelector('footer')).toBeNull()
    // When the operator opens the overview title help, Then the footer note appears in the tooltip only
    const overviewHelp = helpButtonFor(overview, '? ' + t('teamLive.title'))
    click(overviewHelp)
    expect(activeTooltip().textContent).toBe(t('teamLive.footer'))
    expect(overview.textContent).not.toContain(t('teamLive.footer'))
    click(overviewHelp)
    expect(document.body.querySelector('[role="tooltip"]')).toBeNull()
    // When the operator opens the running Reviewer detail, Then its note also lives behind the name heading help
    const reviewerRow = Array.from(view.container.querySelectorAll('[data-dsh-part="team-live-member"]')).find(row => row.textContent?.includes('Reviewer'))
    if (reviewerRow === undefined) throw new Error('expected Reviewer member row')
    click(reviewerRow as HTMLElement)
    const detail = must(view.container, '[data-dsh-part="team-live-detail"]')
    expect(detail.textContent).not.toContain(t('teamLive.detail.note'))
    expect(detail.querySelector('footer')).toBeNull()
    click(helpButtonFor(detail, '? Reviewer'))
    expect(activeTooltip().textContent).toBe(t('teamLive.detail.note'))
    expect(detail.textContent).not.toContain(t('teamLive.detail.note'))
  })

  it('operator approves a real Harness permission request from the pinned card', async () => {
    // Given a squad with a Harness member that is actually waiting for permission
    const team = teamOf({ members: [memberOf({ id: 'member-release', name: 'Release check', harness: 'codex-cli' })] })
    const initial = liveSessionOf({
      id: 'live-permission', parentSessionId: 'lead-1', createdAt: 2_000, status: 'waiting-permission',
      permission: { requestId: 'permission-1', title: 'Install the browser runtime?', summary: 'Playwright needs the browser binary.', options: [
        { optionId: 'allow', name: 'Allow once', kind: 'allow_once' },
        { optionId: 'reject', name: 'Reject', kind: 'reject_once' },
      ] },
    })
    let updated = initial
    const transport = fakeTransport({
      state: async () => stateOf([team], [squadRunOf({ sessionId: 'lead-1', createdAt: 1_000, goal: 'Ship the release notes' })]),
      harnessLive: async () => ({ sessions: [updated] }),
      harnessPermission: async (_id, _requestId, _optionId) => {
        updated = { ...initial, status: 'running', permission: undefined, transcript: [{ seq: 1, kind: 'assistant', text: 'Continuing after approval.', createdAt: 3_000 }] }
        return { session: updated }
      },
    })
    const { faces } = liveFaces({ state: 'ready', leadSessionId: 'lead-1', leadRunning: true, rows: [] })
    const view = mount(<TeamLiveTab sessionId="lead-1" transport={transport} faces={faces} now={now} petCatalog={[]} />)
    await settle()
    // Then the attention card states the original request and the member is not listed as simply running
    const root = must(view.container, '[data-dsh-part="team-live"]')
    const need = must(root, '[data-dsh-part="team-live-need"]')
    expect(need.textContent).toContain(t('teamLive.needTitle'))
    expect(need.textContent).toContain('Release check')
    expect(need.textContent).toContain('Install the browser runtime?')
    expect(need.textContent).toContain('Playwright needs the browser binary.')
    expect(root.querySelectorAll('[data-dsh-part="team-live-member"]')).toHaveLength(1)
    // When the operator follows View request and answers the original permission prompt
    click(buttonByText(need as HTMLElement, t('teamLive.viewRequest')))
    const detail = must(view.container, '[data-dsh-part="team-live-detail"]')
    const prompt = must(detail, '[data-dsh-part="team-live-permission"]')
    expect(prompt.textContent).toContain('Install the browser runtime?')
    click(buttonByText(prompt as HTMLElement, t('harness.live.allowOnce')))
    await settle()
    // Then the real Host action received that exact request and option
    expect(transport.harnessPermissions).toEqual([{ id: 'live-permission', requestId: 'permission-1', optionId: 'allow' }])
    expect(view.container.querySelector('[data-dsh-part="team-live-permission"]')).toBeNull()
    expect(must(view.container, '[data-dsh-part="team-live-detail"]').textContent).toContain('Continuing after approval.')
  })

  it('operator sees a truthful empty state for a normal conversation with no squad run', async () => {
    // Given a normal conversation with no squad run, When the live tab loads, Then it states there is no run and renders no squad overview.
    const transport = fakeTransport({ state: async () => stateOf([teamOf()], []) })
    const { faces } = liveFaces({ state: 'pending' })
    const view = mount(<TeamLiveTab sessionId="normal-session" transport={transport} faces={faces} now={now} petCatalog={[]} />)
    await settle()
    const root = must(view.container, '[data-dsh-part="team-live"]')
    expect(root.textContent).toContain(t('teamLive.noRunTitle'))
    expect(root.textContent).toContain(t('teamLive.noRunHint'))
    expect(root.querySelector('[data-dsh-part="team-live-overview"]')).toBeNull()
  })

  it('operator registering the team live panel sees one official rightbar tab type open only once the Lead is mounted', async () => {
    vi.useFakeTimers()
    // Given the optional right-sidebar services exposed by the Host
    const calls: Array<{ sessionId: string; kind: string }> = []
    let definition: Record<string, unknown> | undefined
    let body: Record<string, unknown> | undefined
    let injected: unknown
    let mounted: unknown = undefined
    let disposed = 0
    const ctx = {
      get: (name: string) => name === 'sidebarRightTabs'
        ? { register: (next: Record<string, unknown>) => { definition = next; return () => { disposed += 1 } } }
        : name === 'sidebarRight' ? { openTabIn: (sessionId: string, kind: string) => { calls.push({ sessionId, kind }) }, mounted: { getSnapshot: () => mounted } } : undefined,
      slots: {
        inject: (_key: string, callback: () => () => void) => callback(),
        register: (options: Record<string, unknown>, _component: unknown) => { body = options; return () => { disposed += 1 } },
      },
    } as unknown as ClientContext
    const transport = fakeTransport({})
    const faces = createSessionFaces()
    // When the plugin contributes its page
    const dispose = registerTeamLive(ctx, transport, faces)
    // Then it owns a distinct extension type with a guide card and a page body under the same id
    expect(definition).toMatchObject({ id: TEAM_LIVE_TAB_ID, kind: TEAM_LIVE_KIND, priority: 'extension' })
    const [card] = (definition as { guide: Array<{ id: string; title: () => string }> }).guide
    if (card === undefined) throw new Error('no guide card registered')
    expect(card.id).toBe('team-live')
    expect(card.title()).toBe(t('teamLive.title'))
    expect(body).toMatchObject({ name: 'sidebar.right.pane.tab', key: TEAM_LIVE_TAB_ID })
    if (body === undefined) throw new Error('no rightbar page registered')
    injected = (body.inject as () => unknown)()
    expect(injected).toMatchObject({ transport, faces })
    // And the opener waits for the freshly launched Lead to become the on-screen Session, then expands its tab once
    expect(openTeamLive(ctx, 'lead-1')).toBe(true)
    expect(calls).toEqual([])
    mounted = 'lead-1'
    // When the scheduled opener retries, Then the newly mounted Lead receives exactly one live tab
    await vi.advanceTimersByTimeAsync(100)
    expect(calls).toEqual([{ sessionId: 'lead-1', kind: TEAM_LIVE_KIND }])
    dispose()
    expect(disposed).toBe(2)
  })
})
