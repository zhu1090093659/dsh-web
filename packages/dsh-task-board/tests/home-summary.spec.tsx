// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { act, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { BoardController, ControllerSnapshot } from '../src/core/controller.ts'
import type { TaskRecord } from '../src/core/tasks.ts'
import { setRuntimeTranslate, t } from '../src/client/locales.ts'
import { HomeHeroFrame, HomeTaskSummary, type HomeFlagSource, type HomeWorkspaceSource } from '../src/client/HomeTaskSummary.tsx'
import { countHomeTasks, filterHomeTasksByScope, HOME_SUMMARY_LIMIT, isHomeSummaryToggleOn, selectHomeActiveTasks, selectHomeBaseTasks, selectHomeSummary } from '../src/client/home-summary-model.ts'

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const NOW = 1_700_000_000_000
const WORKSPACES = [{ workspaceId: 'ws-1', title: 'Alpha' }, { workspaceId: 'ws-2', title: 'Beta' }]
const HOST_MIRROR = { revision: 1, scheduler: { timeZone: 'UTC' }, power: {} } as unknown as NonNullable<ControllerSnapshot['host']>

const roots: Root[] = []

beforeEach(() => {
  setRuntimeTranslate(undefined)
  document.documentElement.lang = 'zh-CN'
})

afterEach(() => {
  for (const root of roots.splice(0)) act(() => { root.unmount() })
  document.body.replaceChildren()
  document.documentElement.lang = ''
  setRuntimeTranslate(undefined)
})

function task(id: string, overrides: Partial<TaskRecord> = {}): TaskRecord {
  return {
    id,
    title: `Task ${id}`,
    description: '',
    prompt: '',
    status: 'todo',
    createdAt: NOW,
    updatedAt: NOW,
    executions: [],
    ...overrides,
  }
}

function makeController(initial: Partial<ControllerSnapshot> = {}) {
  let snapshot: ControllerSnapshot = {
    tasks: [],
    boardOpen: false,
    archiveView: false,
    selectedTaskId: undefined,
    executionOptions: { workspaces: WORKSPACES, presets: [], models: [] },
    pendingTaskIds: [],
    ...initial,
  }
  const listeners = new Set<() => void>()
  let retries = 0
  const controller = {
    getSnapshot: () => snapshot,
    subscribe: (fn: () => void) => {
      listeners.add(fn)
      return () => { listeners.delete(fn) }
    },
    retryHostSync: async () => {
      retries += 1
      return true
    },
  } as unknown as BoardController
  return {
    controller,
    listeners,
    setSnapshot: (patch: Partial<ControllerSnapshot>) => {
      snapshot = { ...snapshot, ...patch }
      for (const fn of [...listeners]) fn()
    },
    retries: () => retries,
  }
}

function workspaceSource(id: string | undefined): HomeWorkspaceSource {
  return { getSnapshot: () => id, subscribe: () => () => {} }
}

function flagSource(initial: boolean) {
  let value = initial
  const listeners = new Set<() => void>()
  const source: HomeFlagSource = {
    getSnapshot: () => value,
    subscribe: (fn) => { listeners.add(fn); return () => { listeners.delete(fn) } },
  }
  return {
    source,
    listeners,
    set: (next: boolean) => {
      value = next
      for (const fn of [...listeners]) fn()
    },
  }
}

function renderNode(node: ReactNode) {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  roots.push(root)
  act(() => { root.render(node) })
  return {
    container,
    rerender: (next: ReactNode) => { act(() => { root.render(next) }) },
    unmount: () => { act(() => { root.unmount() }) },
  }
}

function click(el: Element): void {
  act(() => { (el as HTMLButtonElement).click() })
}

function scopeButtons(container: HTMLElement): { all: HTMLButtonElement; current: HTMLButtonElement } {
  const group = container.querySelector('[data-dsh-part="home-scope"]')!
  const all = [...group.querySelectorAll('button')].find(b => b.textContent === t('board.projectAll'))!
  const current = [...group.querySelectorAll('button')].find(b => b.textContent === t('board.home.scopeCurrent'))!
  return { all, current }
}

function rowButtons(container: HTMLElement): HTMLButtonElement[] {
  return [...container.querySelectorAll<HTMLButtonElement>('button[data-dsh-part="home-task"]')]
}

describe('home summary pure selection model', () => {
  it('user sees needs-you first, then running, todo by manual order, and failed, with deterministic ties', () => {
    // Given tasks across all priority groups with ties on updatedAt and order
    const tasks = [
      task('failed-a', { status: 'failed', updatedAt: 500 }),
      task('todo-late', { status: 'todo', updatedAt: 50, order: 3 }),
      task('todo-first-no-order', { status: 'todo', updatedAt: 900 }),
      task('todo-order-0-b', { status: 'todo', updatedAt: 100, order: 0 }),
      task('todo-order-0-a', { status: 'todo', updatedAt: 200, order: 0 }),
      task('running-old', { status: 'running', updatedAt: 300 }),
      task('running-new', { status: 'running', updatedAt: 800 }),
      task('needs-todo', { status: 'todo', needsYou: true, updatedAt: 50 }),
      task('needs-run-b', { status: 'running', needsYou: true, updatedAt: 700 }),
      task('needs-run-a', { status: 'running', needsYou: true, updatedAt: 700 }),
      task('failed-new', { status: 'failed', updatedAt: 950 }),
    ]
    // When active tasks are selected in summary order
    const picked = selectHomeActiveTasks(tasks, 20)
    // Then group precedence, todo order, updatedAt desc and id tie-breaks all hold
    expect(picked.items.map(item => item.id)).toEqual([
      'needs-run-a', 'needs-run-b', 'needs-todo',
      'running-new', 'running-old',
      'todo-order-0-a', 'todo-order-0-b', 'todo-late', 'todo-first-no-order',
      'failed-new', 'failed-a',
    ])
    expect(picked).toMatchObject({ totalActive: 11, remainingCount: 0 })
  })

  it('user never sees done, archived, hidden, subtask or visibility-filtered tasks in active rows or base counts', () => {
    // Given a mix of done, archived, hidden, subtask, predicate-blocked and active tasks
    const tasks = [
      task('done-needs-you', { status: 'done', needsYou: true }),
      task('archived', { status: 'running', archivedAt: NOW + 10 }),
      task('hidden', { status: 'todo', hidden: true }),
      task('subtask-todo', { status: 'todo', parentId: 'keep-running' }),
      task('filtered', { status: 'running', workspaceId: 'ws-blocked' }),
      task('keep-running', { status: 'running' }),
      task('keep-failed', { status: 'failed' }),
    ]
    const visibility = [(item: TaskRecord) => item.workspaceId !== 'ws-blocked']
    // When base tasks and active items are computed
    const base = selectHomeBaseTasks(tasks, visibility)
    const active = selectHomeActiveTasks(base)
    // Then only the two allowed non-done tasks remain active while base also includes done
    expect(base.map(item => item.id)).toEqual(['done-needs-you', 'keep-running', 'keep-failed'])
    expect(active.items.map(item => item.id)).toEqual(['keep-running', 'keep-failed'])
  })

  it('user switching between all and current project gets scope counts including done and excludes unassigned tasks in current scope', () => {
    // Given tasks in ws-1, ws-2 and no workspace, including a done task in each
    const tasks = [
      task('ws1-run', { status: 'running', workspaceId: 'ws-1' }),
      task('ws1-done', { status: 'done', workspaceId: 'ws-1' }),
      task('ws2-todo', { status: 'todo', workspaceId: 'ws-2' }),
      task('no-ws-todo', { status: 'todo' }),
    ]
    // When all-project and current-project views are selected for ws-1
    const allView = selectHomeSummary({ tasks, scope: 'all', currentWorkspaceId: 'ws-1', boardWorkspaceIds: ['ws-1', 'ws-2'] })
    const currentView = selectHomeSummary({ tasks, scope: 'current', currentWorkspaceId: 'ws-1', boardWorkspaceIds: ['ws-1', 'ws-2'] })
    // Then counts reflect the scoped base including done, and current scope drops unassigned and other projects
    expect(allView.counts).toEqual({ running: 1, todo: 2, failed: 0, done: 1 })
    expect(allView.items).toHaveLength(3)
    expect(currentView.scope).toBe('current')
    expect(currentView.counts).toEqual({ running: 1, todo: 0, failed: 0, done: 1 })
    expect(currentView.items.map(item => item.id)).toEqual(['ws1-run'])
    expect(filterHomeTasksByScope(tasks, 'current', undefined)).toEqual([])
  })

  it('user has the home summary toggle strictly opt-in on boolean true only', () => {
    // Given missing, malformed and explicit values of the homeSummaryEnabled config field
    const offValues: unknown[] = [undefined, null, {}, { homeSummaryEnabled: false }, { homeSummaryEnabled: 'true' }, { homeSummaryEnabled: 1 }, 'true', 0]
    // When the toggle predicate reads each value
    // Then only strict boolean true turns the card on
    for (const value of offValues) expect(isHomeSummaryToggleOn(value)).toBe(false)
    expect(isHomeSummaryToggleOn({ homeSummaryEnabled: true })).toBe(true)
  })

  it('user with unresolved or unregistered current workspace falls back to all projects', () => {
    // Given tasks in ws-1 and ws-2
    const tasks = [task('a', { workspaceId: 'ws-1' }), task('b', { workspaceId: 'ws-2' })]
    // When current project scope is requested without a resolvable or registered workspace id
    const missing = selectHomeSummary({ tasks, scope: 'current', currentWorkspaceId: undefined, boardWorkspaceIds: ['ws-1'] })
    const foreign = selectHomeSummary({ tasks, scope: 'current', currentWorkspaceId: 'ws-remote', boardWorkspaceIds: ['ws-1'] })
    // Then both report current scope unusable and serve all-project scope
    expect(missing).toMatchObject({ scope: 'all', canUseCurrent: false })
    expect(foreign).toMatchObject({ scope: 'all', canUseCurrent: false })
    expect(foreign.items).toHaveLength(2)
  })

  it('user with many active tasks gets the first five items and the exact remaining count', () => {
    // Given seven active tasks plus two done tasks
    const tasks = [
      ...Array.from({ length: 7 }, (_, index) => task(`t-${index}`, { status: 'running', updatedAt: NOW - index })),
      task('d-0', { status: 'done' }),
      task('d-1', { status: 'done' }),
    ]
    // When the summary is built with the default limit
    const view = selectHomeSummary({ tasks, scope: 'all' })
    // Then five active items are returned, two done are counted only in counts, and two remain
    expect(HOME_SUMMARY_LIMIT).toBe(5)
    expect(view.items).toHaveLength(5)
    expect(view.totalActive).toBe(7)
    expect(view.remainingCount).toBe(2)
    expect(countHomeTasks(tasks).done).toBe(2)
  })
})

describe('HomeHeroFrame HOC wrapper behavior', () => {
  it('user opening a popup above the home summary composer is not clipped by the shrunk scroll body overflow', () => {
    // Given the home summary stylesheet and a rendered hero frame wrapping the official scroll body
    const cleanCss = readFileSync(resolve(process.cwd(), 'src/client/home-summary.module.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')
    const hostHeroRule = ".root[data-phase='hero'] :where(:scope, *) .scrollBody"
    const classAndAttrCount = (selector: string): number => (selector.match(/\.[\w-]+|\[[^\]]*\]/g) ?? []).length
    const flag = flagSource(true)
    const { container } = renderNode(
      <HomeHeroFrame
        hero={true}
        controller={makeController({ host: HOST_MIRROR }).controller}
        onOpenBoard={() => {}}
        onOpenTask={() => {}}
        onNewTask={() => {}}
        currentWorkspace={workspaceSource('ws-1')}
        homeSummaryEnabledSource={flag.source}
      >
        <div data-conversation-scroll=""><div>composer</div></div>
      </HomeHeroFrame>,
    )
    // When the descendant rule overriding the scroll body's overflow is selected from the stylesheet
    const override = cleanCss.split('}')
      .map(chunk => chunk.split('{'))
      .map(parts => ({ selector: (parts[0] ?? '').trim(), body: parts.slice(1).join('{').trim() }))
      .find(rule => rule.selector.includes('[data-conversation-scroll]') && rule.body.includes('overflow: visible'))
    // Then the wrapper exposes the official scroll body and the override outranks the host hero overflow-y: auto rule
    expect(container.querySelector('[data-dsh-taskboard-hero-frame]')?.firstElementChild?.hasAttribute('data-conversation-scroll')).toBe(true)
    expect(override?.body ?? '').toContain('flex: none')
    expect(override?.body ?? '').toContain('overflow: visible')
    expect(override?.body ?? '').not.toContain('!important')
    expect(classAndAttrCount(override?.selector ?? '')).toBeGreaterThan(classAndAttrCount(hostHeroRule))
  })

  it('user on a non-home phase or toggling phase gets zero extra wrapper or card DOM, and home gets card after children', () => {
    // Given a mounted HomeHeroFrame around a conversation scroll body with the summary switch on
    const body = <div data-testid="scroll-body">composer</div>
    const flag = flagSource(true)
    const make = (hero: boolean | undefined) => (
      <HomeHeroFrame
        hero={hero}
        controller={makeController({ host: HOST_MIRROR }).controller}
        onOpenBoard={() => {}}
        onOpenTask={() => {}}
        onNewTask={() => {}}
        currentWorkspace={workspaceSource('ws-1')}
        homeSummaryEnabledSource={flag.source}
      >
        {body}
      </HomeHeroFrame>
    )
    const { container, rerender, unmount } = renderNode(make(false))
    // When hero is false, undefined, true and false again on the same instance
    expect(container.querySelector('[data-dsh-part="home-summary"]')).toBeNull()
    expect(container.querySelector('[data-dsh-taskboard-hero-frame]')).toBeNull()
    expect(container.firstElementChild?.getAttribute('data-testid')).toBe('scroll-body')
    rerender(make(undefined))
    expect(container.querySelector('[data-dsh-part="home-summary"]')).toBeNull()
    expect(container.firstElementChild?.getAttribute('data-testid')).toBe('scroll-body')

    rerender(make(true))
    const frame = container.querySelector('[data-dsh-taskboard-hero-frame]')
    const summary = container.querySelector('[data-dsh-part="home-summary"]')
    // Then home true renders children first and the card second without nesting plugin roots on the frame
    expect(frame?.firstElementChild?.getAttribute('data-testid')).toBe('scroll-body')
    expect(frame?.lastElementChild).toBe(summary)
    expect(frame?.hasAttribute('data-dsh-plugin')).toBe(false)
    expect(summary?.getAttribute('data-dsh-plugin')).toBe('task-board')

    rerender(make(false))
    expect(container.querySelector('[data-dsh-part="home-summary"]')).toBeNull()
    expect(container.querySelector('[data-dsh-taskboard-hero-frame]')).toBeNull()
    expect(container.firstElementChild?.getAttribute('data-testid')).toBe('scroll-body')
    unmount()
    expect(flag.listeners.size).toBe(0)
  })

  it('user with homeSummaryEnabled off on hero gets exact children DOM with no wrapper and no card', () => {
    // Given hero children carrying the official scroll container and a disabled toggle source
    const body = <div data-conversation-scroll=""><div data-testid="scroll-body">composer</div></div>
    const reference = renderNode(body).container.innerHTML
    const flag = flagSource(false)
    // When rendered on the hero phase with the switch off
    const { container } = renderNode(
      <HomeHeroFrame
        hero={true}
        controller={makeController({ host: HOST_MIRROR }).controller}
        onOpenBoard={() => {}}
        onOpenTask={() => {}}
        onNewTask={() => {}}
        currentWorkspace={workspaceSource('ws-1')}
        homeSummaryEnabledSource={flag.source}
      >
        {body}
      </HomeHeroFrame>,
    )
    // Then DOM matches raw children with zero wrapper and zero card
    expect(container.innerHTML).toBe(reference)
    expect(container.querySelector('[data-dsh-taskboard-hero-frame]')).toBeNull()
    expect(container.querySelector('[data-dsh-part="home-summary"]')).toBeNull()
    expect(container.firstElementChild?.hasAttribute('data-conversation-scroll')).toBe(true)
    expect(container.firstElementChild?.parentElement).toBe(container)
  })

  it('user flipping homeSummaryEnabled false to true to false mounts and unmounts the card while keeping children', () => {
    // Given a hero frame with a live toggle source starting off
    const body = <div data-conversation-scroll=""><div data-testid="scroll-body">composer</div></div>
    const initialHtml = renderNode(body).container.innerHTML
    const flag = flagSource(false)
    const fake = makeController({ host: HOST_MIRROR, tasks: [task('t-live', { title: 'Live task' })] })
    const { container, unmount } = renderNode(
      <HomeHeroFrame
        hero={true}
        controller={fake.controller}
        onOpenBoard={() => {}}
        onOpenTask={() => {}}
        onNewTask={() => {}}
        currentWorkspace={workspaceSource('ws-1')}
        homeSummaryEnabledSource={flag.source}
      >
        {body}
      </HomeHeroFrame>,
    )
    // When toggling false -> true -> false through the source subscription
    expect(container.querySelector('[data-dsh-part="home-summary"]')).toBeNull()
    expect(flag.listeners.size).toBe(1)

    act(() => { flag.set(true) })
    // Then enabled switch mounts wrapper and card after children
    const frame = container.querySelector('[data-dsh-taskboard-hero-frame]')
    expect(frame?.getAttribute('data-dsh-taskboard-hero-frame')).toBe('')
    expect(frame?.firstElementChild?.hasAttribute('data-conversation-scroll')).toBe(true)
    expect(frame?.lastElementChild?.getAttribute('data-dsh-part')).toBe('home-summary')
    expect(container.querySelector('[data-testid="scroll-body"]')?.textContent).toBe('composer')

    act(() => { flag.set(false) })
    // And turning off removes both card and wrapper so scroll container sits directly under host again
    expect(container.querySelector('[data-dsh-taskboard-hero-frame]')).toBeNull()
    expect(container.querySelector('[data-dsh-part="home-summary"]')).toBeNull()
    expect(container.innerHTML).toBe(initialHtml)
    expect(container.firstElementChild?.hasAttribute('data-conversation-scroll')).toBe(true)
    expect(container.firstElementChild?.parentElement).toBe(container)

    unmount()
    expect(flag.listeners.size).toBe(0)
    expect(fake.listeners.size).toBe(0)
  })

  it('user with hero false sees only children even when homeSummaryEnabled is true', () => {
    // Given a non-hero page whose summary switch is on
    const flag = flagSource(true)
    const { container } = renderNode(
      <HomeHeroFrame
        hero={false}
        controller={makeController({ host: HOST_MIRROR }).controller}
        onOpenBoard={() => {}}
        onOpenTask={() => {}}
        onNewTask={() => {}}
        currentWorkspace={workspaceSource('ws-1')}
        homeSummaryEnabledSource={flag.source}
      >
        <div data-conversation-scroll="">session</div>
      </HomeHeroFrame>,
    )
    // When rendered with hero false and switch true
    // Then neither the hero wrapper nor the summary card appears
    expect(container.querySelector('[data-dsh-taskboard-hero-frame]')).toBeNull()
    expect(container.querySelector('[data-dsh-part="home-summary"]')).toBeNull()
    expect(container.children).toHaveLength(1)
    expect(container.firstElementChild?.hasAttribute('data-conversation-scroll')).toBe(true)
  })
})

describe('HomeTaskSummary card interactions and states', () => {
  it('user clicking a task row opens that task, and clicking open-board opens the board', () => {
    // Given a hydrated board with one todo task and one done task
    const fake = makeController({ host: HOST_MIRROR, tasks: [task('t-open', { title: 'Open me' }), task('t-done', { status: 'done' })] })
    const openedTasks: string[] = []
    let boardOpens = 0
    // When the row and the open-board button are clicked
    const { container } = renderNode(
      <HomeTaskSummary
        controller={fake.controller}
        onOpenBoard={() => { boardOpens += 1 }}
        onOpenTask={id => { openedTasks.push(id) }}
        onNewTask={() => {}}
      />,
    )
    const rows = rowButtons(container)
    expect(rows).toHaveLength(1)
    expect(rows[0]!.getAttribute('type')).toBe('button')
    click(rows[0]!)
    const openBtn = container.querySelector('[data-dsh-part="home-open-board"]')!
    click(openBtn)
    // Then onOpenTask receives the clicked task id and onOpenBoard fires once
    expect(openedTasks).toEqual(['t-open'])
    expect(boardOpens).toBe(1)
    expect(rows[0]!.textContent).toContain('Open me')
  })

  it('user toggling project scope sees project labels only in all-project scope and disabled current when unresolved', () => {
    // Given tasks in ws-1, ws-2 and without a workspace
    const tasks = [
      task('in-ws1', { title: 'Row in first project', workspaceId: 'ws-1', status: 'running' }),
      task('in-ws2', { title: 'Row in second project', workspaceId: 'ws-2', status: 'running' }),
      task('no-ws', { title: 'Row without project', status: 'todo' }),
    ]
    const fake = makeController({ host: HOST_MIRROR, tasks })
    // When scope starts on all and switches to current
    const { container, rerender } = renderNode(
      <HomeTaskSummary controller={fake.controller} onOpenBoard={() => {}} onOpenTask={() => {}} onNewTask={() => {}} currentWorkspaceId="ws-1" />,
    )
    const initialRows = rowButtons(container)
    expect(initialRows.map(r => r.textContent).join('|')).toContain('Alpha')
    expect(initialRows.map(r => r.textContent).join('|')).toContain('Beta')
    const { all, current } = scopeButtons(container)
    expect(all.getAttribute('aria-pressed')).toBe('true')
    expect(current.disabled).toBe(false)
    // Then switching to current scope narrows the list

    click(current)
    const currentRows = rowButtons(container)
    // Then current scope filters rows and hides repeated project labels
    expect(currentRows.map(r => r.getAttribute('data-task-id'))).toEqual(['in-ws1'])
    expect(currentRows[0]!.textContent).not.toContain('Alpha')
    expect(current.getAttribute('aria-pressed')).toBe('true')

    // When current workspace later becomes unresolvable, scope falls back to all automatically
    rerender(<HomeTaskSummary controller={fake.controller} onOpenBoard={() => {}} onOpenTask={() => {}} onNewTask={() => {}} currentWorkspaceId={undefined} />)
    const after = scopeButtons(container)
    expect(after.current.disabled).toBe(true)
    expect(after.current.getAttribute('aria-pressed')).toBe('false')
    expect(after.all.getAttribute('aria-pressed')).toBe('true')
    expect(after.current.title).toBe(t('board.home.scopeCurrentUnavailable'))
    expect(after.current.getAttribute('aria-label')).toContain(t('board.home.scopeCurrentUnavailable'))
    expect(rowButtons(container)).toHaveLength(3)

    // And an unresolved workspace id outside board workspaces also disables current scope
    rerender(<HomeTaskSummary controller={fake.controller} onOpenBoard={() => {}} onOpenTask={() => {}} onNewTask={() => {}} currentWorkspaceId="ws-ssh-remote" />)
    expect(scopeButtons(container).current.disabled).toBe(true)
  })

  it('user clicking new task from an empty scoped list passes workspaceId only in current project scope', () => {
    // Given ws-1 has only a done task while ws-2 has an active task
    const fake = makeController({
      host: HOST_MIRROR,
      tasks: [task('ws1-done', { status: 'done', workspaceId: 'ws-1' }), task('ws2-todo', { status: 'todo', workspaceId: 'ws-2' })],
    })
    const drafts: Array<string | null> = []
    const { container } = renderNode(
      <HomeTaskSummary
        controller={fake.controller}
        onOpenBoard={() => {}}
        onOpenTask={() => {}}
        onNewTask={id => { drafts.push(id ?? null) }}
        currentWorkspaceId="ws-1"
      />,
    )
    // When current scope is chosen (empty active list despite done count) and new task clicked
    click(scopeButtons(container).current)
    const doneCount = container.querySelector('[data-dsh-part="home-counts"] [data-status="done"]')
    const newBtn = container.querySelector('[data-dsh-part="home-new-task"]')
    expect(rowButtons(container)).toHaveLength(0)
    expect(doneCount?.textContent).toBe(`${t('board.status.done')} 1`)
    expect(newBtn?.textContent).toBe(t('board.new'))
    click(newBtn!)

    // And in all-project empty state new task passes no workspace prefill
    const emptyAll = makeController({ host: HOST_MIRROR, tasks: [] })
    const { container: allContainer } = renderNode(
      <HomeTaskSummary controller={emptyAll.controller} onOpenBoard={() => {}} onOpenTask={() => {}} onNewTask={id => { drafts.push(id ?? null) }} currentWorkspaceId="ws-1" />,
    )
    click(allContainer.querySelector('[data-dsh-part="home-new-task"]')!)
    // Then first call prefilled ws-1 and second call passed undefined
    expect(drafts).toEqual(['ws-1', null])
  })

  it('user sees loading before first host snapshot and retry on transport error, and retry triggers sync', () => {
    // Given a controller without host snapshot and without transportError
    const fake = makeController({ tasks: [task('t1')] })
    const { container, rerender } = renderNode(
      <HomeTaskSummary controller={fake.controller} onOpenBoard={() => {}} onOpenTask={() => {}} onNewTask={() => {}} />,
    )
    // Then loading copy replaces the list before any host snapshot arrives
    expect(container.textContent).toContain(t('board.home.loading'))
    expect(rowButtons(container)).toHaveLength(0)

    // When transport fails, retry button replaces loading and invokes retryHostSync on click
    act(() => { fake.setSnapshot({ transportError: 'network down' }) })
    rerender(<HomeTaskSummary controller={fake.controller} onOpenBoard={() => {}} onOpenTask={() => {}} onNewTask={() => {}} />)
    // Then retry control is shown and clicking it triggers a sync retry
    const retry = container.querySelector('[data-dsh-part="home-retry"]')
    expect(retry?.textContent).toBe(t('board.home.retry'))
    expect(container.textContent).not.toContain(t('board.home.loading'))
    expect(rowButtons(container)).toHaveLength(0)
    click(retry!)
    expect(fake.retries()).toBe(1)
  })

  it('user seeing more than five active tasks gets a view-all button with total count that opens the board', () => {
    // Given eight active tasks on the board
    const tasks = Array.from({ length: 8 }, (_, index) => task(`t-${index}`, { updatedAt: NOW - index }))
    const fake = makeController({ host: HOST_MIRROR, tasks })
    let opens = 0
    // When the summary renders
    const { container } = renderNode(
      <HomeTaskSummary controller={fake.controller} onOpenBoard={() => { opens += 1 }} onOpenTask={() => {}} onNewTask={() => {}} />,
    )
    const viewAll = container.querySelector('[data-dsh-part="home-view-all"]')
    // Then only five rows paint and the footer button shows total count and opens the board
    expect(rowButtons(container)).toHaveLength(5)
    expect(viewAll?.textContent).toBe(t('board.home.viewAll', { count: '8' }))
    click(viewAll!)
    expect(opens).toBe(1)
  })

  it('user sees live updates when controller or current workspace source notifies and unsubscribes on unmount', () => {
    // Given a live controller and a live current-workspace source
    const fake = makeController({ host: HOST_MIRROR, tasks: [task('a1', { workspaceId: 'ws-1', title: 'First' })] })
    let currentId: string | undefined
    const wsListeners = new Set<() => void>()
    const wsSource: HomeWorkspaceSource = {
      getSnapshot: () => currentId,
      subscribe: fn => { wsListeners.add(fn); return () => { wsListeners.delete(fn) } },
    }
    const homeFlag = flagSource(true)
    const { container, unmount } = renderNode(
      <HomeHeroFrame controller={fake.controller} onOpenBoard={() => {}} onOpenTask={() => {}} onNewTask={() => {}} currentWorkspace={wsSource} homeSummaryEnabledSource={homeFlag.source} hero={true}>
        <div data-testid="scroll-body">body</div>
      </HomeHeroFrame>,
    )
    // When controller gains a second task and workspace resolves then unmounts
    act(() => { fake.setSnapshot({ tasks: [...fake.controller.getSnapshot().tasks, task('a2', { workspaceId: 'ws-1', title: 'Second' })] }) })
    expect(rowButtons(container)).toHaveLength(2)
    act(() => {
      currentId = 'ws-1'
      for (const fn of [...wsListeners]) fn()
    })
    expect(scopeButtons(container).current.disabled).toBe(false)
    expect(fake.listeners.size).toBe(1)
    expect(wsListeners.size).toBe(1)
    expect(homeFlag.listeners.size).toBe(1)

    unmount()
    // Then both subscriptions are cleaned up without leaks
    expect(fake.listeners.size).toBe(0)
    expect(wsListeners.size).toBe(0)
    expect(homeFlag.listeners.size).toBe(0)
  })
})
