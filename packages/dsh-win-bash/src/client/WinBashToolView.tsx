import { useMemo, useState, type ReactNode } from 'react'
import { DisclosureRow, IconTerminalOutlineRegular, TerminalBlock, type TerminalBlockLabels } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { WinBashKey } from './locales.ts'
import css from './win-bash-tool-view.module.css'

export interface WinBashDisclosureState {
  readonly expanded: boolean
  readonly toggle: () => void
}

export type WinBashToolViewProps = PropsLocale<'win-bash'> & {
  readonly phase?: unknown
  readonly block?: unknown
  readonly cwd?: unknown
  readonly useDisclosure?: () => WinBashDisclosureState
}

type Args = Record<string, unknown>

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function lazyArg(args: Args, name: string): unknown {
  const reader = args.text
  if (typeof reader === 'function') {
    try {
      const value = (reader as (key: string) => unknown).call(args, name)
      if (value !== undefined) return value
    } catch {
      // Preparing arguments may still be partially decoded; fall through to direct fields.
    }
  }
  return Object.prototype.hasOwnProperty.call(args, name) ? args[name] : undefined
}

function readArgs(block: unknown, phase: unknown): Args {
  if (!isRecord(block)) return {}
  if (phase === 'preparing' || block.phase === 'preparing') {
    if (!isRecord(block.args)) return {}
    const out: Args = {}
    for (const name of ['command', 'description', 'workdir', 'run_in_background']) {
      const value = lazyArg(block.args, name)
      if (value !== undefined) out[name] = value
    }
    return out
  }
  const call = 'kind' in block ? block.call : block
  if (!isRecord(call) || typeof call.argsRaw !== 'string') return {}
  try {
    const parsed: unknown = JSON.parse(call.argsRaw)
    return isRecord(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

function resultText(block: unknown): string | undefined {
  if (!isRecord(block) || !('kind' in block)) return undefined
  const parts: string[] = []
  if (Array.isArray(block.content)) {
    for (const item of block.content) {
      if (!isRecord(item)) continue
      if (item.type === 'text' && typeof item.text === 'string') parts.push(item.text)
      else parts.push(JSON.stringify(item, null, 2))
    }
  }
  if (parts.length === 0 && isRecord(block.error)) {
    const name = typeof block.error.name === 'string' ? block.error.name : 'Error'
    const code = typeof block.error.code === 'string' ? block.error.code : 'UNKNOWN'
    parts.push(name + ': ' + code)
  }
  return parts.join('\n')
}

function splitExitCode(text: string | undefined): { output?: string; exitCode?: number } {
  if (text === undefined) return {}
  const match = /\n\[exit code: (-?\d+)\]\s*$/.exec(text)
  if (match === null) return { output: text, exitCode: 0 }
  return { output: text.slice(0, match.index), exitCode: Number(match[1]) }
}

interface WinBashModel {
  readonly command?: string
  readonly workdir?: string
  readonly background: boolean
  readonly running: boolean
  readonly state: 'preparing' | 'running' | 'ok' | 'error'
  readonly output?: string
  readonly exitCode?: number | null
}

function deriveModel(props: WinBashToolViewProps): WinBashModel {
  const args = readArgs(props.block, props.phase)
  const command = typeof args.command === 'string' && args.command.trim() !== '' ? args.command : undefined
  const workdir = typeof args.workdir === 'string' && args.workdir !== '' ? args.workdir : undefined
  const background = args.run_in_background === true
  const settled = props.phase === 'result'
    || (props.phase === undefined && isRecord(props.block) && 'kind' in props.block)
  const running = !settled
  const text = settled ? resultText(props.block) : undefined
  const parsed = splitExitCode(text)
  const isError = isRecord(props.block) && props.block.isError === true
  const exitCode = !settled
    ? undefined
    : isError && parsed.exitCode === 0
      ? null
      : parsed.exitCode
  const failed = isError || (exitCode !== undefined && exitCode !== null && exitCode !== 0)
  return {
    ...(command === undefined ? {} : { command }),
    ...(workdir === undefined ? {} : { workdir }),
    background,
    running,
    state: running ? (props.phase === 'preparing' ? 'preparing' : 'running') : failed ? 'error' : 'ok',
    ...(parsed.output === undefined ? {} : { output: parsed.output }),
    ...(exitCode === undefined ? {} : { exitCode }),
  }
}

function firstLine(text: string): string {
  const newline = text.indexOf('\n')
  return newline === -1 ? text : text.slice(0, newline)
}

function terminalLabels(t: (key: WinBashKey, params?: Record<string, string | number>) => string): TerminalBlockLabels {
  return {
    commandLine: (n) => t('terminal.commandLine', { n }),
    signal: (signal) => t('terminal.signal', { signal }),
    exitCode: (code) => t('terminal.exitCode', { code }),
    noExitCode: t('terminal.noExitCode'),
    running: t('terminal.running'),
    failed: t('terminal.failed'),
    done: t('terminal.done'),
    copy: t('terminal.copy'),
    copied: t('terminal.copied'),
    noOutput: t('terminal.noOutput'),
    collapseAria: t('terminal.collapseAria'),
    collapse: t('terminal.collapse'),
    expandAria: (hidden) => t('terminal.expandAria', { n: hidden }),
    expand: (hidden) => t('terminal.expand', { n: hidden }),
  }
}

const TERMINAL_ICON = <IconTerminalOutlineRegular size={14} />

function WinBashCard(props: WinBashToolViewProps & { readonly disclosure: WinBashDisclosureState }): ReactNode {
  const { disclosure, t } = props
  const model = useMemo(() => deriveModel(props), [props.block, props.phase])
  const labels = useMemo(() => terminalLabels(t), [t])
  const title = t(model.background ? 'tool.titleBackground' : 'tool.title')
  const summary = model.command === undefined ? t('tool.preparing') : firstLine(model.command)
  const expandable = model.command !== undefined
  const open = disclosure.expanded && expandable
  const cwd = model.workdir ?? (typeof props.cwd === 'string' ? props.cwd : undefined)

  return (
    <div className={css.card} data-dsh-plugin="win-bash" data-state={model.state}>
      <DisclosureRow
        icon={TERMINAL_ICON}
        title={title}
        running={model.running}
        open={open}
        expandable={expandable}
        expandOnRowClick
        keepContentWhenOpen
        onToggle={disclosure.toggle}
        collapsedContent={(
          <>
            <span className={css.sep} aria-hidden="true" />
            <span className={css.summary}>{summary}</span>
          </>
        )}
      >
        {open && model.command !== undefined && (
          <div className={css.bodyWrap}>
            <TerminalBlock
              className={css.terminal}
              command={model.command}
              cwd={cwd}
              output={model.output}
              exitCode={model.exitCode}
              running={model.running}
              background={model.background}
              maxLines={Infinity}
              labels={labels}
            />
          </div>
        )}
      </DisclosureRow>
    </div>
  )
}

function ControlledWinBashView(props: WinBashToolViewProps & { readonly useDisclosure: () => WinBashDisclosureState }): ReactNode {
  const { useDisclosure, ...rest } = props
  const disclosure = useDisclosure()
  return <WinBashCard {...rest} disclosure={disclosure} />
}

function LocalWinBashView(props: WinBashToolViewProps): ReactNode {
  const [expanded, setExpanded] = useState(false)
  return (
    <WinBashCard
      {...props}
      disclosure={{ expanded, toggle: () => { setExpanded((value) => !value) } }}
    />
  )
}

export function WinBashToolView(props: WinBashToolViewProps): ReactNode {
  if (typeof props.useDisclosure === 'function') {
    return <ControlledWinBashView {...props} useDisclosure={props.useDisclosure} />
  }
  return <LocalWinBashView {...props} />
}
