import { useEffect, useMemo, useState, useSyncExternalStore } from 'react'
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { SnapshotSelectorHook } from '@deepseek-ai/dsh-client-store'
import type { InputState } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { SessionSnapshot } from '@deepseek-ai/dsh-api-session-controller/client'
import type {
  EnhancementClientFace,
  EnhancementInputActionsLike,
  EnhancementInputFacts,
  EnhancementSubagentMode,
} from './enhancement.ts'
import css from './enhancement.module.css'

export interface EnhancementInjected {
  readonly enhancement: EnhancementClientFace
}

type StandardSlotProps<K extends 'conversation.input.right' | 'conversation.input.dock'> = Omit<
  PropsRuntime<K>,
  'useInput' | 'useSession' | 'inputActions'
> & {
  readonly useInput: SnapshotSelectorHook<InputState>
  readonly useSession: SnapshotSelectorHook<SessionSnapshot>
  readonly inputActions: EnhancementInputActionsLike
}

export type EnhancementButtonProps = StandardSlotProps<'conversation.input.right'> & EnhancementInjected
export type EnhancementPreviewDockProps = StandardSlotProps<'conversation.input.dock'> & EnhancementInjected

type SharedProps = EnhancementButtonProps | EnhancementPreviewDockProps

let observerSeq = 0

function useEnhancementObservation(props: SharedProps): {
  readonly facts: EnhancementInputFacts | undefined
  readonly currentSessionId: string
  readonly snapshot: ReturnType<EnhancementClientFace['getSnapshot']>
  readonly sessionEligible: boolean
} {
  const { enhancement, sessionId, useInput, useSession, useProjection, useAccess, inputActions } = props
  const input = useInput(s => s)
  const session = useSession(s => s)
  const projectedPreset = typeof useProjection === 'function' ? useProjection('agentPreset') : undefined
  const promptAllowed = typeof useAccess === 'function' ? useAccess('session/prompt') !== false : true
  const snapshot = useSyncExternalStore(enhancement.subscribe, enhancement.getSnapshot)
  const localeId = useSyncExternalStore(enhancement.subscribeLocale, enhancement.getLocaleId)
  void localeId
  const [observerId] = useState(() => 'enhancement-' + String(++observerSeq))

  const currentSessionId = String(sessionId)
  const subagentMode: EnhancementSubagentMode = session?.subagent === null || session?.subagent === undefined
    ? null
    : session.subagent.address.mode as EnhancementSubagentMode
  const sessionProjection = (session as unknown as { projectionValues?: { agentPreset?: unknown } } | undefined)?.projectionValues?.agentPreset
  const agentPreset: string | null | undefined = projectedPreset !== undefined
    ? projectedPreset
    : (typeof sessionProjection === 'string' || sessionProjection === null ? sessionProjection : undefined)
  const running = session?.running ?? false
  const removed = session?.removed ?? false
  const draft = input?.draft ?? ''
  const draftRev = input?.draftRev ?? -1
  const phase = input?.phase ?? 'plain'
  const occurrenceCount = input?.occurrences?.length ?? 0

  const facts: EnhancementInputFacts | undefined = useMemo(() => {
    if (input === undefined || session === undefined || inputActions === undefined) return undefined
    return {
      sessionId: currentSessionId,
      ...(agentPreset === undefined ? {} : { agentPreset }),
      running,
      removed,
      canPrompt: promptAllowed,
      draft,
      draftRev,
      phase,
      occurrenceCount,
      subagentMode,
    }
  }, [
    input,
    session,
    inputActions,
    currentSessionId,
    agentPreset,
    running,
    removed,
    promptAllowed,
    draft,
    draftRev,
    phase,
    occurrenceCount,
    subagentMode,
  ])

  useEffect(() => {
    if (facts !== undefined) enhancement.observe(facts, inputActions, observerId)
  }, [enhancement, facts, inputActions, observerId])

  useEffect(() => () => { enhancement.detach(currentSessionId, observerId) }, [enhancement, currentSessionId, observerId])

  const sessionEligible = agentPreset !== undefined
    ? enhancement.canEnhance(currentSessionId, agentPreset)
    : enhancement.canEnhance(currentSessionId)

  return { facts, currentSessionId, snapshot, sessionEligible }
}

export function EnhancementButton(props: EnhancementButtonProps) {
  const { enhancement, inputActions } = props
  const { facts, currentSessionId, snapshot, sessionEligible } = useEnhancementObservation(props)
  if (facts === undefined || !sessionEligible || inputActions === undefined) return null

  const busy = snapshot.sessionId === currentSessionId && snapshot.status === 'loading'
  const enabled = !busy && enhancement.isEnhanceable(facts)
  const keepFocus = (event: { preventDefault(): void }): void => { event.preventDefault() }

  return (
    <button
      type="button"
      className={css.trigger}
      data-dsh-plugin="liangshen"
      data-dsh-part="enhancement-button"
      data-testid="liangshen-enhancement-button"
      aria-label={enhancement.text('enhancement.buttonLabel')}
      title={enhancement.text('enhancement.buttonLabel')}
      aria-busy={busy ? 'true' : 'false'}
      disabled={!enabled}
      onMouseDown={keepFocus}
      onClick={() => {
        if (!enabled) return
        enhancement.request(currentSessionId)
      }}
    >
      {enhancement.text('enhancement.buttonLabel')}
    </button>
  )
}

export function EnhancementPreviewDock(props: EnhancementPreviewDockProps) {
  const { enhancement, inputActions } = props
  const { facts, currentSessionId, snapshot, sessionEligible } = useEnhancementObservation(props)
  const keepFocus = (event: { preventDefault(): void }): void => { event.preventDefault() }

  if (facts === undefined || !sessionEligible || inputActions === undefined) return null
  if (snapshot.sessionId !== currentSessionId || snapshot.status === 'idle') return null

  const draftUnchanged = facts.draft === snapshot.original && facts.draftRev === snapshot.draftRev
  const applyEnabled = snapshot.status === 'preview' && draftUnchanged && enhancement.isEnhanceable(facts)
  const banner = snapshot.status === 'loading'
    ? enhancement.text('enhancement.buttonBusy')
    : snapshot.status === 'stale'
      ? enhancement.text('enhancement.stale')
      : snapshot.status === 'error'
        ? enhancement.text(snapshot.reason === 'timeout' ? 'enhancement.timeout' : 'enhancement.error')
        : enhancement.text('enhancement.hint')

  return (
    <div
      className={css.root}
      data-dsh-plugin="liangshen"
      data-dsh-part="enhancement-dock"
      data-testid="liangshen-enhancement-dock"
      data-status={snapshot.status}
      role="group"
      aria-label={enhancement.text('enhancement.previewAriaLabel')}
    >
      <div className={css.bar}>
        <span className={css.hint} data-dsh-part="enhancement-status">{banner}</span>
        <button
          type="button"
          className={css.dismiss}
          aria-label={enhancement.text('enhancement.cancel')}
          data-dsh-part="enhancement-dismiss"
          onMouseDown={keepFocus}
          onClick={() => { enhancement.cancel(currentSessionId) }}
        >
          {enhancement.text('enhancement.cancel')}
        </button>
      </div>
      <div className={css.compare}>
        <div className={css.column}>
          <span className={css.label}>{enhancement.text('enhancement.originalLabel')}</span>
          <pre className={css.text} data-dsh-part="enhancement-original">{snapshot.original}</pre>
        </div>
        {snapshot.status === 'preview' ? (
          <div className={css.column}>
            <span className={css.label}>{enhancement.text('enhancement.enhancedLabel')}</span>
            <pre className={css.text} data-dsh-part="enhancement-enhanced">{snapshot.enhanced}</pre>
          </div>
        ) : null}
      </div>
      {snapshot.status === 'preview' ? (
        <div className={css.actions}>
          <button
            type="button"
            className={css.applyButton}
            disabled={!applyEnabled}
            data-dsh-part="enhancement-apply"
            data-testid="liangshen-enhancement-apply"
            onMouseDown={keepFocus}
            onClick={() => {
              if (!applyEnabled) return
              enhancement.apply(currentSessionId)
            }}
          >
            {enhancement.text('enhancement.apply')}
          </button>
        </div>
      ) : null}
    </div>
  )
}
