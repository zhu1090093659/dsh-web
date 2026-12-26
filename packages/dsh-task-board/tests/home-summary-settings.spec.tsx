// @vitest-environment jsdom
import { act, useEffect, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  TaskBoardSettingsCard,
  TaskBoardSettingsCardController,
  type TaskBoardSettingsCardProps,
  type TaskBoardSettingsCardState,
} from '../src/client/TaskBoardSettingsCard.tsx'
import { t } from '../src/client/locales.ts'
import { openHelpHint } from './help-hint.ts'

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const roots: Root[] = []

class StubEventSource {
  onmessage: ((message: MessageEvent<string>) => void) | null = null
  close(): void {}
}

const globalWithFaces = globalThis as { EventSource?: unknown; fetch?: unknown }

beforeEach(() => {
  document.documentElement.lang = 'zh'
  globalWithFaces.EventSource = StubEventSource
  globalWithFaces.fetch = async () => ({ ok: false, json: async () => ({}) })
})

afterEach(() => {
  for (const root of roots.splice(0)) act(() => { root.unmount() })
  document.body.replaceChildren()
  delete globalWithFaces.EventSource
  delete globalWithFaces.fetch
})

type Op = { op: 'set' | 'unset'; path: string[]; value?: unknown }

function settingsForm(initial: Record<string, unknown>) {
  const user: Record<string, unknown> = { ...initial }
  const ops: Op[] = []
  const form = {
    entryId: 'task-board',
    getSnapshot: () => ({
      status: 'ready' as const,
      value: { ...user },
      base: undefined,
      user: { ...user },
      revision: 1,
      writable: true as const,
    }),
    subscribe: () => () => {},
    set: async () => true,
    unset: async () => true,
    mutate: async (batch: Op[]) => {
      ops.push(...batch)
      for (const op of batch) {
        if (op.op === 'set') user[op.path[0]!] = op.value
        else delete user[op.path[0]!]
      }
      return true
    },
  }
  return { form, ops, user }
}

async function renderCard(stored: Record<string, unknown>) {
  const target = settingsForm(stored)
  const controller = new TaskBoardSettingsCardController(target.form as never, async () => false)
  const face = controller.inject()
  const store = face.hooks.taskBoardSettingsCard
  function Bound() {
    const [state, setState] = useState<TaskBoardSettingsCardState>(() => store.getSnapshot())
    useEffect(() => store.subscribe(() => { setState(store.getSnapshot()) }), [store])
    const props = {
      t,
      renderSlot: () => undefined,
      dispatch: async () => false,
      useTaskBoardSettingsCard: (select: (snapshot: TaskBoardSettingsCardState) => unknown) => select(state),
      edit: face.edit,
      resetField: face.resetField,
      save: face.save,
      discard: face.discard,
    } as unknown as TaskBoardSettingsCardProps
    return <TaskBoardSettingsCard {...props} />
  }
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  roots.push(root)
  await act(async () => {
    root.render(<Bound />)
    for (let round = 0; round < 5; round += 1) await Promise.resolve()
  })
  return { container, controller, ops: target.ops, user: target.user, store }
}

function header(container: HTMLElement, label: string): HTMLButtonElement {
  const found = [...container.querySelectorAll<HTMLButtonElement>('button[aria-expanded]')]
    .find(button => button.textContent?.startsWith(label) === true)
  if (found === undefined) throw new Error(`the "${label}" disclosure header did not render`)
  return found
}

async function openHomeRow(container: HTMLElement): Promise<HTMLElement> {
  await act(async () => { header(container, t('settings.title')).click() })
  await act(async () => { header(container, t('settings.enabledTopic')).click() })
  const control = container.querySelector<HTMLElement>('#settings-task-board-home-summary')
  if (control === null) throw new Error('home summary switch did not render')
  return control
}

async function clickOption(control: HTMLElement, label: string): Promise<void> {
  const button = [...control.querySelectorAll<HTMLButtonElement>('button')].find(item => item.textContent === label)
  if (button === undefined) throw new Error(`segment "${label}" did not render`)
  await act(async () => {
    button.click()
    for (let round = 0; round < 5; round += 1) await Promise.resolve()
  })
}

function activeLabel(control: HTMLElement): string | undefined {
  return control.querySelector('[aria-pressed="true"]')?.textContent ?? undefined
}

describe('task-board settings: home summary card switch', () => {
  it('user expanding the Basics topic sees the home summary switch defaulting to off when the Host omits the key', async () => {
    // Given a Host settings section that does not yet serve homeSummaryEnabled
    const { container, controller, store } = await renderCard({ enabled: true })
    // When the settings card and its Basics topic are expanded
    const control = await openHomeRow(container)
    // Then the switch renders off (not inherit) with its brief and full hints and does not throw
    expect(control.getAttribute('aria-label')).toBe(t('settings.homeSummaryEnabled'))
    expect(activeLabel(control)).toBe(t('settings.off'))
    expect(container.textContent).not.toContain(t('settings.homeSummaryEnabledHintBrief'))
    expect(container.textContent).not.toContain(t('settings.homeSummaryEnabledHint'))
    expect(openHelpHint(container, `? ${t('settings.homeSummaryEnabled')}`).textContent)
      .toBe(t('settings.homeSummaryEnabledHint'))
    expect(store.getSnapshot().homeSummaryEnabled).toEqual({ text: '', overridden: false, invalid: false })
    controller.dispose()
  })

  it('operator turning the home summary switch on and off writes explicit boolean picks for homeSummaryEnabled only', async () => {
    // Given a settings form with default-false value and other keys untouched
    const { container, controller, ops, user } = await renderCard({ enabled: true, homeSummaryEnabled: false, announceToAgent: false })
    // When the operator clicks On and then Off on the home summary switch
    let control = await openHomeRow(container)
    expect(activeLabel(control)).toBe(t('settings.off'))
    await clickOption(control, t('settings.on'))
    control = container.querySelector<HTMLElement>('#settings-task-board-home-summary')!
    expect(activeLabel(control)).toBe(t('settings.on'))
    await clickOption(control, t('settings.off'))
    // Then both picks commit explicit booleans to homeSummaryEnabled alone and the UI settles off
    expect(ops).toEqual([
      { op: 'set', path: ['homeSummaryEnabled'], value: true },
      { op: 'set', path: ['homeSummaryEnabled'], value: false },
    ])
    expect(user).toEqual({ enabled: true, homeSummaryEnabled: false, announceToAgent: false })
    control = container.querySelector<HTMLElement>('#settings-task-board-home-summary')!
    expect(activeLabel(control)).toBe(t('settings.off'))
    controller.dispose()
  })

  it('user opening settings from a form without homeSummaryEnabled can click On and commit true without crashing', async () => {
    // Given a settings form snapshot whose value has no homeSummaryEnabled key
    const { container, controller, ops, user } = await renderCard({ enabled: true })
    // When the operator turns the switch on from its displayed off state
    const control = await openHomeRow(container)
    expect(activeLabel(control)).toBe(t('settings.off'))
    await clickOption(control, t('settings.on'))
    // Then an explicit true is committed and the switch displays on
    expect(ops).toEqual([{ op: 'set', path: ['homeSummaryEnabled'], value: true }])
    expect(user.homeSummaryEnabled).toBe(true)
    const after = container.querySelector<HTMLElement>('#settings-task-board-home-summary')!
    expect(activeLabel(after)).toBe(t('settings.on'))
    controller.dispose()
  })
})
