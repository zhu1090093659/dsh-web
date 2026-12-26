// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { TaskDetail } from '../src/client/board/TaskDetail.tsx'
import { t, zh } from '../src/client/locales.ts'
import { openFormSection } from './form-sections.ts'
import { closeHelpHints, openHelpHint } from './help-hint.ts'
import css from '../src/client/board.module.css'
import { VISIBLE_EXECUTIONS } from '../src/client/board/ExecutionLog.tsx'
import { OVERLAY_EXIT_MS } from '../src/client/board/overlay.tsx'
import { MISSING_WORKSPACE_REASON } from '../src/core/workspace-target.ts'
import type { BoardController, ControllerSnapshot } from '../src/core/controller.ts'
import { createTask, type ExecutionRecord, type TaskRecord } from '../src/core/tasks.ts'

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const roots: Root[] = []

afterEach(() => {
  for (const root of roots.splice(0)) act(() => { root.unmount() })
  document.body.replaceChildren()
  vi.useRealTimers()
})

function card(overrides: Partial<TaskRecord> = {}): TaskRecord {
  return {
    ...createTask({ title: 'Panel card', description: 'body', prompt: 'do the thing' }, 0, 'card-1'),
    ...overrides,
  }
}

function run(id: string, startedAt: number): ExecutionRecord {
  return { id, sessionId: `session-${id}`, startedAt, endedAt: startedAt + 1000, result: 'succeeded', error: undefined }
}

function hostState(overrides: Record<string, unknown> = {}): ControllerSnapshot['host'] {
  return {
    revision: 1,
    scheduler: { timeZone: 'UTC' },
    power: { platform: 'linux', phase: 'unsupported', enabled: false, runningSessions: 0, armedSchedules: 0, sessionStateKnown: true },
    sessionDefaultPermission: 'read-only',
    ...overrides,
  } as ControllerSnapshot['host']
}

function controller(task: TaskRecord, hostOverrides: Record<string, unknown> = {}): BoardController {
  const state: ControllerSnapshot = {
    tasks: [task],
    boardOpen: true,
    archiveView: false,
    selectedTaskId: task.id,
    executionOptions: { workspaces: [], presets: [] },
    pendingTaskIds: [],
    host: hostState(hostOverrides),
  }
  return {
    getSnapshot: () => state,
    isHostBacked: () => false,
    subscribe: () => () => {},
    closeTask: vi.fn(),
    retryHostSync: vi.fn(async () => true),
    openSession: vi.fn(),
    confirmPermission: vi.fn(async () => true),
    updateTask: vi.fn(async () => true),
    moveTask: vi.fn(),
    deleteTask: vi.fn(),
    archiveTask: vi.fn(),
    restoreTask: vi.fn(),
    rerunTask: vi.fn(async () => {}),
    setSchedule: vi.fn(() => true),
    setParent: vi.fn(async () => true),
    openTask: vi.fn(),
    dispatchExtension: vi.fn(async () => true),
  } as unknown as BoardController
}

function renderDetail(task: TaskRecord, hostOverrides: Record<string, unknown> = {}): { container: HTMLElement; controller: BoardController } {
  const board = controller(task, hostOverrides)
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  roots.push(root)
  act(() => { root.render(<TaskDetail controller={board} task={task} />) })
  return { container, controller: board }
}

function buttonOf(container: ParentNode, label: string): HTMLButtonElement {
  const found = [...container.querySelectorAll('button')].find(button => button.textContent?.trim() === label)
  if (found === undefined) throw new Error('no button labelled ' + label)
  return found
}

function pressKey(node: EventTarget, key: string): void {
  act(() => {
    node.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }))
  })
}

describe('detail panel hierarchy', () => {
  it('user opening a card reads its content and its execution on two tracks', () => {
    // Given a card with a prompt and a settled run
    const { container } = renderDetail(card({ executions: [run('e1', 1_000)] }))

    // When the panel renders
    const columns = container.querySelectorAll('[data-detail-layout] > [data-detail-column]')

    // Then the two tracks exist, in reading order, and each owns its half
    expect([...columns].map(column => column.getAttribute('data-detail-column'))).toEqual(['content', 'execution'])
    expect(columns[0]!.textContent).toContain('body')
    expect(columns[1]!.textContent).toContain('执行记录')
    expect(columns[1]!.textContent).toContain('执行设置')
    expect(columns[0]!.textContent).not.toContain('执行设置')
  })

  it('user scanning a long history sees the five latest runs until they ask for all of them', () => {
    // Given a card with eight settled runs
    const executions = Array.from({ length: 8 }, (_, index) => run(`e${index}`, 1_000 + index))
    const { container } = renderDetail(card({ executions }))

    // Then the closed region echoes the ledger in one line and renders no row
    const foldHeader = [...container.querySelectorAll<HTMLButtonElement>('button[aria-expanded]')]
      .find(button => (button.textContent ?? '').startsWith(t('detail.execution')))!
    expect(foldHeader.textContent).toContain('8 次')
    expect(foldHeader.textContent).toContain(t('detail.result.succeeded'))
    expect(container.querySelectorAll('[data-execution-id]')).toHaveLength(0)

    // When the reader opens the history region
    openFormSection(container, t('detail.execution'))
    const rows = (): number => container.querySelectorAll('[data-execution-id]').length
    const disclosure = buttonOf(container, '显示全部 8 条')

    expect(VISIBLE_EXECUTIONS).toBe(5)
    expect(rows()).toBe(5)
    expect(disclosure.getAttribute('aria-expanded')).toBe('false')
    const controlled = disclosure.getAttribute('aria-controls') ?? ''
    expect(document.getElementById(controlled)?.id).toBe(controlled)

    act(() => { disclosure.click() })

    expect(rows()).toBe(8)

    vi.useFakeTimers()
    try {
      act(() => { buttonOf(container, '收起').click() })
      expect(rows()).toBe(8)
      expect(container.querySelectorAll('[data-execution-fold="closing"]')).toHaveLength(1)
      act(() => { vi.advanceTimersByTime(OVERLAY_EXIT_MS + 1) })
      expect(rows()).toBe(5)
      expect(buttonOf(container, '显示全部 8 条').getAttribute('aria-expanded')).toBe('false')
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('description and prompt tabs', () => {
  function tabs(container: HTMLElement): HTMLButtonElement[] {
    return [...container.querySelectorAll<HTMLButtonElement>('[role="tab"]')]
  }

  it('user reading a card sees the description first and switches to the prompt in place', () => {
    // Given a card with both a description and a run prompt
    const { container } = renderDetail(card())
    const panel = (): HTMLElement => container.querySelector('[role="tabpanel"]') as HTMLElement

    // When the panel renders
    // Then the two texts share one tab strip, with the description selected and only it painted
    expect(tabs(container).map(tab => tab.textContent)).toEqual([t('detail.description'), t('detail.prompt')])
    expect(tabs(container).map(tab => tab.getAttribute('aria-selected'))).toEqual(['true', 'false'])
    expect(panel().textContent).toContain('body')
    expect(panel().textContent).not.toContain('do the thing')
    expect(panel().getAttribute('aria-labelledby')).toBe(tabs(container)[0]!.id)

    // When the reader picks the prompt tab
    act(() => { tabs(container)[1]!.click() })

    // Then the prompt replaces the description in the same place
    expect(tabs(container).map(tab => tab.getAttribute('aria-selected'))).toEqual(['false', 'true'])
    expect(panel().textContent).toContain('do the thing')
    expect(panel().textContent).not.toContain('body')
  })

  it('user moving through the tab strip with arrow keys lands focus on the selected tab', () => {
    // Given the tab strip with the description selected
    const { container } = renderDetail(card())

    // When ArrowRight is pressed on the description tab
    pressKey(tabs(container)[0]!, 'ArrowRight')

    // Then the prompt tab is selected and focused, and the roving tab stop follows it
    expect(tabs(container)[1]!.getAttribute('aria-selected')).toBe('true')
    expect(document.activeElement).toBe(tabs(container)[1])
    expect(tabs(container).map(tab => tab.tabIndex)).toEqual([-1, 0])
  })

  it('user opening a card without a description lands on the prompt', () => {
    // Given a card whose description is empty
    const { container } = renderDetail(card({ description: '' }))

    // When the panel renders
    // Then the prompt tab is the one selected
    expect(tabs(container)[1]!.getAttribute('aria-selected')).toBe('true')
    expect((container.querySelector('[role="tabpanel"]') as HTMLElement).textContent).toContain('do the thing')
  })
})

describe('status moves behind one menu', () => {
  it('user moving a card opens one menu instead of five same-weight buttons and picks a column', () => {
    // Given a card in the to-do column
    const task = card()
    const { container, controller: board } = renderDetail(task)

    // When the panel renders
    const trigger = buttonOf(container, '移动到…')

    // Then the four moves are one menu in the header, next to the status they change
    expect(container.querySelector('header')!.contains(trigger)).toBe(true)
    expect(trigger.getAttribute('aria-haspopup')).toBe('menu')
    expect(trigger.getAttribute('aria-expanded')).toBe('false')
    expect(container.querySelector('[role="menu"]')).toBeNull()

    act(() => { trigger.click() })

    const items = [...container.querySelectorAll('[role="menuitem"]')]
    expect(items.map(item => item.textContent)).toEqual(['移到待办', '移到进行中', '移到已完成', '移到已失败'])
    expect(trigger.getAttribute('aria-expanded')).toBe('true')

    act(() => { buttonOf(container.querySelector('[role="menu"]') as HTMLElement, '移到已完成').click() })
    expect(board.moveTask).toHaveBeenCalledWith(task.id, 'done')
    expect(container.querySelector('[role="menu"]')).toBeNull()
    expect(document.activeElement).toBe(trigger)
  })

  it('user pressing Escape closes the menu without closing the whole detail panel', () => {
    // Given an open move menu
    const { container, controller: board } = renderDetail(card())
    const trigger = buttonOf(container, '移动到…')
    act(() => { trigger.click() })
    const item = container.querySelector('[role="menuitem"]') as HTMLButtonElement

    // When Escape is pressed from inside the menu
    pressKey(item, 'Escape')

    // Then the menu closes, focus returns to the trigger, and the panel's own
    expect(container.querySelector('[role="menu"]')).toBeNull()
    expect(document.activeElement).toBe(trigger)
    expect(board.closeTask).not.toHaveBeenCalled()
  })

  it('user pressing anywhere outside the menu closes it', () => {
    // Given an open move menu
    const { container } = renderDetail(card())
    const trigger = buttonOf(container, '移动到…')
    act(() => { trigger.click() })
    expect(container.querySelectorAll('[role="menu"]')).toHaveLength(1)

    // When the reader presses outside it
    act(() => { document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })) })

    // Then it closes
    expect(container.querySelector('[role="menu"]')).toBeNull()
  })
})

describe('detail footer actions', () => {
  it('user gets the two footer actions after the creation stamp, with the primary action last', () => {
    // Given a card that has settled
    const { container } = renderDetail(card({ executions: [run('e1', 1_000)], status: 'done' }))

    // When the footer renders
    const footer = container.querySelector('footer')
    const labels = [...footer!.querySelectorAll('button')].map(button => button.textContent?.trim())

    // Then it holds only edit and run, the stamp reads first, and the destructive action is gone from it
    expect(labels).toEqual(['编辑', '重新执行'])
    const children = [...footer!.children]
    const stampAt = children.findIndex(node => node.textContent?.includes('创建于'))
    const primaryAt = children.findIndex(node => node.tagName === 'BUTTON' && node.textContent?.trim() === '重新执行')
    expect(stampAt).toBe(0)
    expect(primaryAt).toBe(children.length - 1)
  })

  it('user finding the secondary actions uses the header menu instead of extra footer buttons', () => {
    // Given a settled card that can still be duplicated and archived
    const task = card({ executions: [run('e1', 1_000)], status: 'done' })
    const { container, controller: board } = renderDetail(task)

    // When the header renders
    const trigger = buttonOf(container.querySelector('header') as HTMLElement, '更多操作')

    // Then duplicate and archive are one press away, and out of the footer
    expect(container.querySelector('footer')!.textContent).not.toContain('归档')
    act(() => { trigger.click() })
    const items = [...container.querySelectorAll<HTMLElement>('[role="menuitem"]')]
    expect(items.map(item => item.textContent)).toEqual(['修改并新建副本', '编辑标签', '归档', '删除'])
    expect(items.at(-1)!.getAttribute('data-danger')).toBe('true')

    act(() => { buttonOf(container.querySelector('[role="menu"]') as HTMLElement, '归档').click() })
    expect(board.archiveTask).toHaveBeenCalledWith(task.id)
  })

  it('user deleting from the header menu still has to confirm', () => {
    // Given an archived card, whose header menu only offers deletion
    const task = card({ archivedAt: 5_000 })
    const { container, controller: board } = renderDetail(task)

    // When delete is picked from the menu
    act(() => { buttonOf(container.querySelector('header') as HTMLElement, '更多操作').click() })
    expect([...container.querySelectorAll('[role="menuitem"]')].map(item => item.textContent)).toEqual(['删除'])
    act(() => { buttonOf(container.querySelector('[role="menu"]') as HTMLElement, '删除').click() })

    // Then a confirmation stands between the press and the deletion
    expect(board.deleteTask).not.toHaveBeenCalled()
    expect(document.body.textContent).toContain(t('delete.title'))
  })

  it('user scrolling a long card to its end reads the last block clear of the action bar', () => {
    // Given a card with a settled run, opened in the panel
    const { container } = renderDetail(card({ executions: [run('e1', 1_000)] }))

    // When the drawer renders its three rows
    const drawer = container.querySelector('[role="dialog"]') as HTMLElement
    const body = drawer.querySelector<HTMLElement>('.' + css.detailBody) as HTMLElement
    const bar = drawer.querySelector<HTMLElement>('.' + css.detailFooter) as HTMLElement

    // Then the bar is no part of the scrollport: it is the row after it, so the
    expect(drawer.className).toBe(css.detail)
    expect([...drawer.children].map(node => (node as HTMLElement).className))
      .toEqual([css.detailHeader, css.detailBody, css.detailFooter])
    expect(body.contains(bar)).toBe(false)
    expect(body.nextElementSibling).toBe(bar)

    const content = drawer.querySelector('[data-detail-column="content"]') as HTMLElement
    expect(body.contains(content)).toBe(true)
    expect(body.contains(content.lastElementChild as HTMLElement)).toBe(true)
  })
})

describe('folded execution column', () => {
  function rightColumn(container: HTMLElement): HTMLElement {
    const column = container.querySelector('[data-detail-column="execution"]')
    if (column === null) throw new Error('no execution column')
    return column as HTMLElement
  }

  function foldHeader(container: HTMLElement, title: string): HTMLButtonElement {
    const header = [...container.querySelectorAll<HTMLButtonElement>('button[aria-expanded]')]
      .find(button => (button.textContent ?? '').startsWith(title))
    if (header === undefined) throw new Error('no folded region titled ' + title)
    return header
  }

  it('user opening a card sees no long explanation paragraph in the execution column', () => {
    // Given a card with the advanced switch already on
    const { container } = renderDetail(card({ reuseSession: true }))

    // When the panel renders in its default state
    const right = rightColumn(container)

    // Then the execution targets stay visible, the switches stay folded, and
    expect(right.querySelectorAll('select').length).toBeGreaterThanOrEqual(4)
    expect(right.querySelectorAll('input[type="checkbox"]')).toHaveLength(0)
    expect(right.textContent).not.toContain(t('exec.hint'))
    expect(right.textContent).not.toContain(t('exec.hint.short'))
    expect(right.textContent).not.toContain(t('exec.reuseSessionHint'))
    expect(openHelpHint(right, `? ${t('detail.executionSettings')}`).textContent).toBe(t('exec.hint'))
  })

  it('user reading a closed fold sees which switches are on, in the short form the view allows', () => {
    // Given: the advanced switch on, on a card whose switches read in one line
    const { container } = renderDetail(card({ reuseSession: true }))

    // When the closed region renders
    const header = foldHeader(container, t('detail.settings.run'))
    const summary = header.textContent ?? ''

    // Then the row is named exactly as the create dialog names the same section
    expect(header.textContent).toContain(t('new.section.run'))

    expect(summary).toContain(t('detail.settings.summary.reuseSession'))

    for (const key of ['exec.hint.short', 'exec.reuseSessionHint.short'] as const) {
      expect([...zh[key]].length).toBeLessThanOrEqual(30)
    }
  })

  it('user opening the advanced fold reaches the session-reuse switch and it still save immediately', () => {
    // Given a card with nothing switched on
    const { container, controller: board } = renderDetail(card())

    // When the reader opens the advanced region
    const header = openFormSection(container, t('detail.settings.run'))

    // Then the switch and its one-line explanation are there, and the
    expect(header.getAttribute('aria-expanded')).toBe('true')
    expect(document.getElementById(header.getAttribute('aria-controls') ?? '')?.id).toBe(header.getAttribute('aria-controls'))
    const boxes = [...rightColumn(container).querySelectorAll<HTMLInputElement>('input[type="checkbox"]')]
    expect(boxes).toHaveLength(1)
    expect(container.textContent).not.toContain(t('exec.reuseSessionHint.short'))
    expect(openHelpHint(container, `? ${t('detail.settings.run')}: ${t('exec.reuseSession')}`).textContent)
      .toBe(t('exec.reuseSessionHint'))
    closeHelpHints()

    act(() => { boxes[0]!.click() })
    expect(board.updateTask).toHaveBeenCalledWith('card-1', { reuseSession: true })
  })

  it('user reading the closed schedule fold sees whether it is armed and what it will do', () => {
    // Given an armed recurring rule with a future run
    const now = Date.now()
    const { container } = renderDetail(card({
      schedule: {
        enabled: true,
        mode: 'cron',
        cron: '0 9 * * *',
        nextRunAt: now + 60 * 60 * 1000,
        lastTriggeredAt: undefined,
        runCount: 2,
      },
    }))

    // When the panel renders in its default state
    const summary = foldHeader(container, t('detail.schedule')).textContent ?? ''

    // Then the row says it is armed and when it fires next, and the rule that
    expect(summary).toContain('已启用')
    expect(summary).not.toContain('0 9 * * *')
    expect(container.querySelector('input[aria-label="' + t('detail.schedule.cron') + '"]')).toBeNull()

    const hint = foldHeader(container, t('detail.schedule')).getAttribute('title') ?? ''
    expect(hint).toContain(t('detail.schedule.summary.planCron', { cron: '0 9 * * *' }))
    expect(hint).toContain('已启用')

    const { container: idle } = renderDetail(card())
    expect(foldHeader(idle, t('detail.schedule')).textContent).toContain(t('detail.schedule.summary.off'))
  })

  it('user reading the three closed folds sees one group with one tooltip each', () => {
    // Given a card whose execution column renders all three folds closed
    const { container } = renderDetail(card())
    const advanced = foldHeader(container, t('detail.settings.run'))
    const schedule = foldHeader(container, t('detail.schedule'))
    const history = foldHeader(container, t('detail.execution'))

    // When the panel paints them
    // Then the three hang off one group element, which is what spaces them as a
    const group = schedule.parentElement?.parentElement
    expect(group).toBe(history.parentElement?.parentElement)
    expect(group?.parentElement).toBe(rightColumn(container))
    expect(group?.contains(advanced)).toBe(true)

    for (const header of [advanced, schedule, history]) {
      expect(header.getAttribute('title') ?? '').not.toBe('')
    }
  })

  it('user opening the schedule fold gets the editor with every field it always had', () => {
    // Given an armed recurring rule
    const { container } = renderDetail(card({
      schedule: { enabled: true, mode: 'cron', cron: '0 9 * * *', nextRunAt: Date.now() + 60_000, lastTriggeredAt: undefined, runCount: 1, maxRuns: 2 },
    }))

    // When the reader opens the region
    openFormSection(container, t('detail.schedule'))

    // Then the cron field, the plan kind, the cap, the zone and the cancel
    expect((container.querySelector('input[aria-label="' + t('detail.schedule.cron') + '"]') as HTMLInputElement).value).toBe('0 9 * * *')
    const labels = [...container.querySelectorAll('select')].map(select => select.getAttribute('aria-label'))
    expect(labels).toContain(t('detail.schedule.mode'))
    expect(labels).toContain(t('detail.schedule.maxRuns'))
    expect(labels).toContain(t('detail.schedule.timeZone'))
    expect(buttonOf(container, t('detail.schedule.cancel')).textContent?.trim()).toBe(t('detail.schedule.cancel'))
    expect(container.textContent).toContain(t('detail.schedule.runs', { done: '1', total: '2' }))
  })

  it('user collapsing a fold from inside its body gets the focus back on the region row', () => {
    // Given an open advanced region with one of its switches focused
    const { container } = renderDetail(card())
    const header = openFormSection(container, t('detail.settings.run'))
    const box = rightColumn(container).querySelector('input[type="checkbox"]') as HTMLInputElement
    act(() => { box.focus() })
    expect(document.activeElement).toBe(box)

    // When the reader closes the region from its row
    act(() => { header.click() })

    // Then the focus is on the row that owns the folded body, not on the body
    expect(document.activeElement).toBe(header)
    expect(header.getAttribute('aria-expanded')).toBe('false')
  })

  it('user reading a run refused for pinning no workspace sees the fix, not the Host wording', () => {
    // Given a card whose latest run was refused because it pins no workspace
    const refused: ExecutionRecord = { ...run('e1', 1_000), result: 'failed', error: MISSING_WORKSPACE_REASON }
    const { container } = renderDetail(card({ executions: [refused] }))

    // When the reader opens the history region
    openFormSection(container, t('detail.execution'))

    // Then the row states what to do in the reader's language, never the raw
    const row = container.querySelector('[data-execution-id="e1"]')
    expect(row?.textContent).toContain(t('exec.error.noWorkspace'))
    expect(row?.textContent).not.toContain(MISSING_WORKSPACE_REASON)
  })

  it('user reading a run an outside agent completed sees its conclusion, not an error', () => {
    // Given an external execution that succeeded, carrying the conclusion its
    // outside agent recorded when it closed the card
    const external: ExecutionRecord = {
      ...run('e1', 1_000),
      sessionId: undefined,
      result: 'succeeded',
      external: true,
      initiatedBy: 'remote-agent',
      error: 'pong',
    }
    const { container } = renderDetail(card({ executions: [external] }))

    openFormSection(container, t('detail.execution'))

    // Then the conclusion reads on the row's neutral track instead of in the
    const row = container.querySelector('[data-execution-id="e1"]')
    const conclusion = [...(row?.querySelectorAll('span') ?? [])].find(node => node.textContent === 'pong')
    expect(conclusion?.className).toBe(css.executionTimes)
    expect(conclusion?.className).not.toBe(css.executionError)
  })

  it('user reading a succeeded conclusion that matches a Host refusal sees it verbatim', () => {
    // Given an external run that succeeded with text equal to a refusal the
    // board translates when it is a FAILURE
    const external: ExecutionRecord = {
      ...run('e1', 1_000),
      sessionId: undefined,
      result: 'succeeded',
      external: true,
      initiatedBy: 'remote-agent',
      error: MISSING_WORKSPACE_REASON,
    }
    const { container } = renderDetail(card({ executions: [external] }))

    openFormSection(container, t('detail.execution'))

    // Then a success is never rewritten into the failure sentence, because only
    const row = container.querySelector('[data-execution-id="e1"]')
    expect(row?.textContent).toContain(MISSING_WORKSPACE_REASON)
    expect(row?.textContent).not.toContain(t('exec.error.noWorkspace'))
  })

  it('user reading a run an outside agent reported failed still sees it as an error', () => {
    // Given an external execution the outside agent reported as failed
    const external: ExecutionRecord = {
      ...run('e1', 1_000),
      sessionId: undefined,
      result: 'failed',
      external: true,
      initiatedBy: 'remote-agent',
      error: MISSING_WORKSPACE_REASON,
    }
    const { container } = renderDetail(card({ executions: [external] }))

    // When the reader opens the history region
    openFormSection(container, t('detail.execution'))

    // Then it keeps the error style and the board's own translated refusal
    const row = container.querySelector('[data-execution-id="e1"]')
    const failure = [...(row?.querySelectorAll('span') ?? [])].find(node => node.textContent === t('exec.error.noWorkspace'))
    expect(failure?.className).toBe(css.executionError)
    expect(failure?.textContent).not.toContain(MISSING_WORKSPACE_REASON)
  })

  it('user reaching a fold from the keyboard toggles it from the region row itself', () => {
    // Given a card whose history is folded
    const { container } = renderDetail(card({ executions: [run('e1', 1_000)] }))

    // When the reader focuses the region row and opens it
    const header = foldHeader(container, t('detail.execution'))
    act(() => { header.focus() })
    expect(document.activeElement).toBe(header)
    expect(header.tagName).toBe('BUTTON')
    act(() => { header.click() })

    // Then the region expanded, the row kept the focus (Esc and Tab land on the
    const bodyId = header.getAttribute('aria-controls') ?? ''
    expect(header.getAttribute('aria-expanded')).toBe('true')
    expect(document.activeElement).toBe(header)
    expect(document.getElementById(bodyId)?.id).toBe(bodyId)
  })
})
