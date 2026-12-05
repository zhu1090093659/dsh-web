// @vitest-environment jsdom
import { act, type ReactElement, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { BoardController } from '../src/core/controller.ts'
import type { TaskStore } from '../src/core/store.ts'
import {
  draftFromUserMessage,
  extractUserMessageText,
  registerUserMessageTaskAction,
  USER_ACTION_CREATE_TASK_ID,
  type ChatSnapshotLike,
  type UserMessageTaskActionProps,
} from '../src/client/user-message-action.tsx'
import { hasDirectoryBrowserFactory, TaskBoardPanel } from '../src/client/native-panel.tsx'
import { NEW_PROJECT_VALUE } from '../src/client/board/TaskBoard.tsx'

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const mounted: Array<{ root: Root; host: HTMLElement }> = []

function mount(element: ReactElement): { host: HTMLElement; rerender: (next: ReactElement) => void } {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  act(() => { root.render(element) })
  mounted.push({ root, host })
  return {
    host,
    rerender: (next: ReactElement) => { act(() => { root.render(next) }) },
  }
}

function setSelectValue(select: HTMLSelectElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set
  setter?.call(select, value)
  select.dispatchEvent(new Event('change', { bubbles: true }))
}

afterEach(() => {
  while (mounted.length > 0) {
    const item = mounted.pop()!
    act(() => { item.root.unmount() })
    item.host.remove()
  }
})

function makeController(onSelect?: (id: string | null) => void): BoardController {
  const store: TaskStore = { load: () => [], save: () => {}, clear: () => {} }
  const controller = new BoardController({
    store,
    panel: onSelect === undefined ? undefined : { select: onSelect },
    sessions: { current: () => undefined, open: () => {}, subscribe: () => () => {} },
  })
  controller.start()
  return controller
}

describe('task-board alpha.4 slot integrations', () => {
  it('user clicking the user-actions button opens the board with a prefilled create-task draft', () => {
    // Given a durable user message in the chat snapshot and a registered user-actions slot entry
    const selectedPanels: Array<string | null> = []
    const controller = makeController(id => { selectedPanels.push(id) })
    controller.setExecutionOptions({
      workspaces: [{ workspaceId: 'ws-1', title: 'Alpha Repo' }],
      presets: [],
    })
    let actionComponent: ((props: UserMessageTaskActionProps) => ReactNode) | undefined
    let registeredId: string | undefined
    const fakeCtx = {
      slots: {
        inject: (name: string, register: () => () => void) => {
          expect(name).toBe('conversation.chat.user-actions')
          return register()
        },
        register: (opts: { id: string }, component: (props: UserMessageTaskActionProps) => ReactNode) => {
          registeredId = opts.id
          actionComponent = component
          return () => {}
        },
      },
    }
    const dispose = registerUserMessageTaskAction(
      fakeCtx as never,
      controller,
      sessionId => (sessionId === 'sess-1' ? 'ws-1' : undefined),
    )
    expect(registeredId).toBe(USER_ACTION_CREATE_TASK_ID)
    expect(actionComponent).toBeTypeOf('function')

    const snapshot: ChatSnapshotLike = {
      nodes: {
        values: () => [
          {
            kind: 'user',
            data: {
              messageId: 'msg-42',
              content: [{ type: 'text', text: 'Ship release checklist\nVerify all gates before tagging.' }],
            },
          },
        ],
      },
    }
    expect(extractUserMessageText(snapshot, 'msg-42')).toBe('Ship release checklist\nVerify all gates before tagging.')
    expect(draftFromUserMessage('A'.repeat(100), 'ws-1').title?.length).toBe(80)

    const Action = actionComponent!
    const actionView = mount(
      <Action
        messageId="msg-42"
        sessionId="sess-1"
        useChat={selector => selector(snapshot)}
      /> as ReactElement,
    )

    // When the user clicks "Turn into task card"
    const button = actionView.host.querySelector('button[data-dsh-taskboard-action="turn-into-task"]') as HTMLButtonElement | null
    expect(button?.getAttribute('data-dsh-taskboard-action')).toBe('turn-into-task')
    act(() => { button!.click() })

    // Then the board panel opens and mounting TaskBoardPanel pops the create modal prefilled with the message
    expect(selectedPanels).toEqual(['task-board'])
    const boardView = mount(<TaskBoardPanel controller={controller} />)
    const inputs = [...boardView.host.querySelectorAll('input')].map(el => el.value)
    const textareas = [...boardView.host.querySelectorAll('textarea')].map(el => el.value)
    expect(inputs).toContain('Ship release checklist')
    expect(textareas).toContain('Ship release checklist\nVerify all gates before tagging.')

    dispose()
    controller.dispose()
  })

  it('user sees the browse button in new-project dialog only when directory.browser.dialog factory is available', () => {
    // Given a board controller capable of creating workspaces
    const controller = makeController()
    controller.setWorkspaceCreator(async () => ({ workspaceId: 'ws-new' }))

    expect(hasDirectoryBrowserFactory({ snapshot: () => [{ type: 'factory', name: 'directory.browser.dialog' }] })).toBe(true)
    expect(hasDirectoryBrowserFactory({ snapshot: () => [] })).toBe(false)
    expect(hasDirectoryBrowserFactory(undefined)).toBe(false)

    // When rendering without the factory, no browse button appears
    const view = mount(<TaskBoardPanel controller={controller} />)
    const projectSelect = view.host.querySelector('select') as HTMLSelectElement
    act(() => { setSelectValue(projectSelect, NEW_PROJECT_VALUE) })
    const findBrowse = () => [...view.host.querySelectorAll('button')].find(btn => /Browse|浏览/.test(btn.textContent ?? ''))
    expect(findBrowse()).toBeUndefined()

    // When rendering with directory.browser.dialog and clicking Browse
    const listDirectory = vi.fn(async () => ({ path: '/srv', crumbs: [], entries: [], truncated: false }))
    const renderFactorySlot = vi.fn((name: string, props: Record<string, unknown>) => {
      expect(name).toBe('directory.browser.dialog')
      return (
        <button
          type="button"
          data-testid="fake-dir-dialog-confirm"
          onClick={() => { (props.onOpen as (p: string) => void)('/srv/picked-repo') }}
        >
          Confirm
        </button>
      )
    })
    view.rerender(
      <TaskBoardPanel
        controller={controller}
        renderFactorySlot={renderFactorySlot}
        directorySource={{ listDirectory }}
        hasDirectoryDialog={() => true}
      />,
    )
    const browseBtn = findBrowse()
    expect(browseBtn?.type).toBe('button')
    act(() => { browseBtn!.click() })
    const confirmBtn = view.host.querySelector('button[data-testid="fake-dir-dialog-confirm"]') as HTMLButtonElement | null
    expect(confirmBtn?.textContent).toBe('Confirm')
    act(() => { confirmBtn!.click() })

    // Then the picked path fills the project directory input
    const values = [...view.host.querySelectorAll('input')].map(el => el.value)
    expect(values).toContain('/srv/picked-repo')
    controller.dispose()
  })
})
