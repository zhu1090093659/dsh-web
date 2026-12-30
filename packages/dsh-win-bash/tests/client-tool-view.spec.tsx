/** @vitest-environment jsdom */

import { useState } from 'react'
import { cleanup, fireEvent, render } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { WinBashToolView, type WinBashToolViewProps } from '../src/client/WinBashToolView.tsx'
import { registerWinBashToolview } from '../src/client/toolview-slot.ts'
import { WIN_BASH_LOCALE_NAMESPACE, zh } from '../src/client/locales.ts'

afterEach(() => { cleanup() })

function translate(key: string, params?: Record<string, string | number>): string {
  let text = (zh as Record<string, string>)[key] ?? key
  if (params !== undefined) {
    for (const [name, value] of Object.entries(params)) text = text.replaceAll('{' + name + '}', String(value))
  }
  return text
}

const t = translate as WinBashToolViewProps['t']

function callBlock(args: Record<string, unknown>, result?: { text: string; isError?: boolean }) {
  const call = { name: 'win_bash', argsRaw: JSON.stringify(args) }
  return result === undefined
    ? { id: 'call-1', name: 'win_bash', argsRaw: JSON.stringify(args) }
    : {
        kind: 'tool-result',
        call,
        content: [{ type: 'text', text: result.text }],
        isError: result.isError === true,
      }
}

function ControlledView(props: { readonly phase: 'start' | 'result'; readonly block: ReturnType<typeof callBlock> }) {
  const [expanded, setExpanded] = useState(false)
  return (
    <WinBashToolView
      phase={props.phase}
      block={props.block}
      cwd="C:\\work"
      t={t}
      useDisclosure={() => ({ expanded, toggle: () => { setExpanded((value) => !value) } })}
    />
  )
}

describe('registerWinBashToolview', () => {
  it('user gets the wire-name keyed view registered in the official toolview slot', () => {
    // Given a client slot registry that records keyed tool views
    let injected: string | undefined
    let options: unknown
    let component: unknown
    const slots = {
      inject(name: string, seats: () => unknown) {
        injected = name
        return seats()
      },
      register(next: unknown, view: unknown) {
        options = next
        component = view
        return () => {}
      },
    }

    // When the descriptor registers its browser half
    registerWinBashToolview({ slots }, WIN_BASH_LOCALE_NAMESPACE)

    // Then only the win_bash wire name is claimed, with the package locale
    expect(injected).toBe('tool.call.toolview')
    expect(options).toEqual({ name: 'tool.call.toolview', key: 'win_bash', locale: 'win-bash' })
    expect(component).toBe(WinBashToolView)
  })
})

describe('WinBashToolView', () => {
  it('user sees a running command as a terminal card and expands to its command', () => {
    // Given a started persistent-shell call with a command
    const block = callBlock({ command: 'printf hello' })
    const { container } = render(<ControlledView phase="start" block={block} />)

    // When the row renders
    const row = container.querySelector('[data-disclosure-row]')
    expect(container.querySelector('[data-dsh-plugin="win-bash"]')?.getAttribute('data-state')).toBe('running')
    expect(row?.textContent).toContain('运行命令')
    expect(row?.textContent).toContain('printf hello')

    // When the user expands it
    fireEvent.click(row!)

    // Then the terminal surface carries the running command
    expect(container.querySelector('[data-terminal]')?.textContent).toContain('printf hello')
    expect(container.textContent).toContain('运行中')
  })

  it('user sees settled output and the exit code in the expanded terminal card', () => {
    // Given a command that wrote stdout/stderr and failed with exit code 7
    const block = callBlock({ command: 'node check.js' }, { text: 'hello\n[stderr]\nbroken\n[exit code: 7]' })
    const { container } = render(<ControlledView phase="result" block={block} />)

    // When the user opens the result row
    fireEvent.click(container.querySelector('[data-disclosure-row]')!)

    // Then the command, output and failure status are all visible
    const terminal = container.querySelector('[data-terminal]')
    expect(terminal?.textContent).toContain('node check.js')
    expect(terminal?.textContent).toContain('hello')
    expect(terminal?.textContent).toContain('broken')
    expect(terminal?.textContent).toContain('退出码 7')
    expect(container.querySelector('[data-dsh-plugin="win-bash"]')?.getAttribute('data-state')).toBe('error')
  })

  it('user keeps background launches distinguishable without changing their arguments', () => {
    // Given a background launch request
    const args = { command: 'sleep 30', run_in_background: true }
    const block = callBlock(args)
    const { container } = render(<WinBashToolView phase="start" block={block} t={t} />)

    // When the row renders with the wire arguments still intact
    // Then the background title stays distinct and the command argument is displayed unchanged
    expect(container.textContent).toContain('运行命令 · 后台任务')
    expect(container.textContent).toContain('sleep 30')
    expect(JSON.parse((block as { argsRaw: string }).argsRaw)).toEqual(args)
  })
})
