import { useEffect, useState, type ReactNode } from 'react'
import type { AgentsTransport } from './host-api.ts'
import { HARNESS_LIVE_POLL_MS, useHarnessLive } from './harness-live.ts'
import type { HarnessLiveActions } from './harness-live.ts'
import { HarnessLiveTranscript, harnessStatusLabel } from './HarnessLiveTranscript.tsx'
import { t } from './locales.ts'
import css from './harness-live.module.css'

export interface DisclosureState {
  readonly expanded: boolean
  readonly setExpanded: (open: boolean) => void
  readonly toggle: () => void
}

/** Only the runtime fields this view reads, kept structural so no host UI package becomes a dependency. */
export interface HarnessToolViewProps {
  callId?: unknown
  toolName?: unknown
  phase?: unknown
  block?: unknown
  sessionId?: unknown
  transport?: AgentsTransport
  pollMs?: number
  useDisclosure?: () => DisclosureState
}

interface ToolHeaderLine {
  readonly label: string
  readonly hint: string
}

function argText(block: unknown, field: string): string | undefined {
  if (typeof block !== 'object' || block === null) return undefined
  const args = (block as { args?: unknown }).args
  if (args === undefined || args === null) return undefined
  const record = args as Record<string, unknown>
  const reader = record.text
  if (typeof reader === 'function') {
    try {
      const value = (reader as (name: string) => unknown).call(args, field)
      if (typeof value === 'string' && value.trim() !== '') return value
    } catch {
      // fall through to the plain field reader below
    }
  }
  const direct = record[field]
  return typeof direct === 'string' && direct.trim() !== '' ? direct : undefined
}

function firstLine(text: string | undefined): string | undefined {
  if (text === undefined) return undefined
  const line = text.split(/\r?\n/u)[0]?.trim()
  return line === undefined || line === '' ? undefined : line
}

function phaseHint(phase: unknown): string {
  if (phase === 'preparing') return t('harness.tool.preparing')
  if (phase === 'start') return t('harness.tool.starting')
  if (phase === 'result') return t('harness.tool.finished')
  return t('harness.tool.noSession')
}

function HeaderRow({ header }: { header: ToolHeaderLine }): ReactNode {
  return (
    <span className={css.toolHeaderRow}>
      <span className={css.toolLabel}>{header.label}</span>
      <span className={css.toolHint}>{header.hint}</span>
    </span>
  )
}

interface LiveBodyProps {
  session: Parameters<typeof HarnessLiveTranscript>[0]['session']
  actions: HarnessLiveActions
  error: string | undefined
  header: ToolHeaderLine
  disclosure?: DisclosureState
}

function LiveBody({ session, actions, error, header, disclosure }: LiveBodyProps): ReactNode {
  const transcript = <HarnessLiveTranscript session={session} actions={actions} error={error} />
  if (disclosure === undefined) {
    return (
      <details className={css.toolLive} open>
        <summary className={css.toolHeader}>
          <HeaderRow header={header} />
        </summary>
        {transcript}
      </details>
    )
  }
  return (
    <div className={css.toolLive}>
      <button
        type="button"
        className={css.toolHeader}
        aria-expanded={disclosure.expanded}
        onClick={disclosure.toggle}
      >
        <HeaderRow header={header} />
        <span className={css.toolChevron} aria-hidden="true">{disclosure.expanded ? '-' : '+'}</span>
      </button>
      {disclosure.expanded ? transcript : null}
    </div>
  )
}

function DisclosedLiveBody(props: LiveBodyProps & { useDisclosure: () => DisclosureState }): ReactNode {
  const disclosure = props.useDisclosure()
  const { useDisclosure: _ignored, ...rest } = props
  return <LiveBody {...rest} disclosure={disclosure} />
}

export function HarnessToolView(props: HarnessToolViewProps): ReactNode {
  const callId = typeof props.callId === 'string' && props.callId !== '' ? props.callId : undefined
  const toolName = typeof props.toolName === 'string' ? props.toolName : ''
  const phase = typeof props.phase === 'string'
    ? props.phase
    : typeof props.block === 'object' && props.block !== null && typeof (props.block as { phase?: unknown }).phase === 'string'
      ? (props.block as { phase: string }).phase
      : undefined
  const pollMs = props.pollMs ?? HARNESS_LIVE_POLL_MS
  const [settled, setSettled] = useState(false)
  const live = useHarnessLive(props.transport, callId === undefined ? undefined : { callId }, { pollMs: settled ? 0 : pollMs })
  const session = callId === undefined
    ? undefined
    : live.sessions.find(candidate => candidate.callId === callId) ?? live.sessions[0]
  useEffect(() => {
    if (settled || phase !== 'result' || live.loading) return
    if (session === undefined || session.status === 'closed' || session.status === 'failed') setSettled(true)
  }, [settled, phase, live.loading, session])
  const description = argText(props.block, 'description')
  const promptLine = firstLine(argText(props.block, 'prompt'))
  const header: ToolHeaderLine = session === undefined
    ? {
        label: description ?? promptLine ?? (toolName === '' ? t('harness.live.tool') : toolName),
        hint: phaseHint(phase),
      }
    : {
        label: description ?? promptLine ?? (session.profileName === '' ? toolName : session.profileName),
        hint: harnessStatusLabel(session.status) + (toolName === '' ? '' : ' · ' + toolName),
      }
  if (session === undefined) {
    return (
      <div className={css.toolCard} data-dsh-part="harness-tool-card" data-phase={phase}>
        <div className={css.toolHeader + ' ' + css.toolHeaderStatic}>
          <HeaderRow header={header} />
        </div>
      </div>
    )
  }
  const body = (
    <LiveBody
      session={session}
      actions={live}
      error={live.error}
      header={header}
    />
  )
  return (
    <div className={css.toolCard} data-dsh-part="harness-tool-card" data-phase={phase} data-status={session.status}>
      {typeof props.useDisclosure === 'function'
        ? <DisclosedLiveBody session={session} actions={live} error={live.error} header={header} useDisclosure={props.useDisclosure} />
        : body}
    </div>
  )
}
