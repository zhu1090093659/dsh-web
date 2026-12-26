import { act, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import {
  TaskBoardSettingsCard,
  type TaskBoardSettingsCardProps,
  type TaskBoardSettingsCardState,
} from '../src/client/TaskBoardSettingsCard.tsx'
import type { PluginSettingsCardProps } from '../src/client/PluginSettingsCard.tsx'
import type { CardShell } from '../src/client/settings-form.ts'
import { zh } from '../src/client/locales.ts'

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

export function t(key: string): string {
  return (zh as Record<string, string>)[key] ?? key
}

const roots: Root[] = []

export class StubEventSource {
  onmessage: ((message: MessageEvent<string>) => void) | null = null
  constructor() { eventChannels.push(this) }
  close(): void {}
}

export const eventChannels: StubEventSource[] = []

const globalWithEventSource = globalThis as { EventSource?: unknown }

export function setupCardEnvironment(): void {
  document.documentElement.lang = 'zh'
  globalWithEventSource.EventSource = StubEventSource
}

export function teardownCardEnvironment(): void {
  for (const root of roots.splice(0)) {
    act(() => { root.unmount() })
  }
  document.body.replaceChildren()
  eventChannels.length = 0
  delete globalWithEventSource.EventSource
}

export function cardState(runLaunchWidth = ''): TaskBoardSettingsCardState {
  const field = { text: '', overridden: false, invalid: false }
  return {
    available: true,
    exposed: true,
    writable: true,
    dirty: false,
    invalid: false,
    saving: false,
    failed: false,
    enabled: { ...field, text: 'true' },
    homeSummaryEnabled: { ...field, text: 'false' },
    announceToAgent: field,
    preventIdleSleep: field,
    trustForwardedProxy: field,
    maxSubtaskDepth: field,
    sessionPollSeconds: field,
    parentDispatchPreset: { ...field, text: 'liangshen' },
    runLaunchWidth: { ...field, text: runLaunchWidth },
    spendBudgetTokens: { ...field, text: '0' },
    cardDefaultMode: field,
    cardDefaultPermission: field,
    cardDefaultModel: field,
    cardDefaultReasoningEffort: field,
  }
}

export const PROVIDER_CARD_LABEL = 'Provider section'

export function cardProps(withProvider = false, runLaunchWidth = ''): TaskBoardSettingsCardProps {
  const state = cardState(runLaunchWidth)
  return {
    t: (key: string) => (zh as Record<string, string>)[key] ?? key,
    renderSlot: () => withProvider
      ? (
        <li data-testid="provider-seat">
          <button type="button" aria-expanded="false">{PROVIDER_CARD_LABEL}</button>
        </li>
      )
      : undefined,
    dispatch: async () => false,
    useTaskBoardSettingsCard: (select: (snapshot: TaskBoardSettingsCardState) => unknown) => select(state),
    edit: () => {},
    resetField: () => {},
    save: () => {},
    discard: () => {},
  } as unknown as TaskBoardSettingsCardProps
}

const shellState: CardShell = {
  available: true,
  exposed: true,
  writable: true,
  dirty: false,
  invalid: false,
  saving: false,
  failed: false,
}

export const SHELL_BODY_MARKER = 'shell-body'

export function shellProps(overrides: Partial<PluginSettingsCardProps> = {}): PluginSettingsCardProps {
  return {
    t,
    titleKey: 'settings.enabled',
    descriptionKey: 'settings.enabledCardHint',
    state: shellState,
    defaultOpen: false,
    onSave: () => {},
    onDiscard: () => {},
    children: <p data-testid={SHELL_BODY_MARKER}>{t('settings.enabledHintBrief')}</p>,
    ...overrides,
  }
}

export function mount(node: ReactNode): HTMLElement {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  roots.push(root)
  act(() => { root.render(node) })
  return container
}

export function render(props: TaskBoardSettingsCardProps): HTMLElement {
  return mount(<TaskBoardSettingsCard {...props} />)
}

export function deliverFrame(frame: unknown): void {
  const channel = eventChannels[eventChannels.length - 1]
  if (channel === undefined) throw new Error('the card opened no event channel')
  act(() => {
    channel.onmessage?.({ data: JSON.stringify(frame) } as MessageEvent<string>)
  })
}

export function headers(container: HTMLElement): HTMLButtonElement[] {
  return Array.from(container.querySelectorAll('button[aria-expanded]'))
}

export function titles(container: HTMLElement): string[] {
  return [...container.querySelectorAll('p[title]')].map(node => node.getAttribute('title') ?? '')
}

export function header(container: HTMLElement, label: string): HTMLButtonElement {
  const found = headers(container).find(button => button.textContent?.startsWith(label) === true)
  if (found === undefined) throw new Error(`the "${label}" disclosure header did not render`)
  return found
}
