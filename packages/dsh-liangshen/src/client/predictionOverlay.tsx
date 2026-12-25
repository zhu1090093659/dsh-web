import { useEffect, useSyncExternalStore } from 'react'
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { SnapshotSelectorHook } from '@deepseek-ai/dsh-client-store'
import type { InputState } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { SessionSnapshot } from '@deepseek-ai/dsh-api-session-controller/client'
import type { PredictionClientFace, PredictionInputActionsLike } from './prediction.ts'
import css from './prediction.module.css'

export interface PredictionDockInjected {
  readonly prediction: PredictionClientFace
}

export type PredictionDockProps = Omit<
  PropsRuntime<'conversation.input.dock'>,
  'useInput' | 'useSession' | 'inputActions'
> & {
  readonly useInput: SnapshotSelectorHook<InputState>
  readonly useSession: SnapshotSelectorHook<SessionSnapshot>
  readonly inputActions: PredictionInputActionsLike
} & PredictionDockInjected

export function PredictionDock(props: PredictionDockProps) {
  const { prediction, sessionId, useInput, useSession, useProjection, useAccess, inputActions } = props
  const input = useInput(s => s)
  const session = useSession(s => s)
  const promptAllowed = typeof useAccess === 'function' ? useAccess('session/prompt') !== false : true
  const snapshot = useSyncExternalStore(prediction.subscribe, prediction.getSnapshot)
  const localeId = useSyncExternalStore(prediction.subscribeLocale, prediction.getLocaleId)
  void localeId

  const currentSessionId = String(sessionId)
  const projectedPreset = typeof useProjection === 'function' ? useProjection('agentPreset') : undefined
  const canPredict = prediction.canPredict(currentSessionId, projectedPreset)
  const subagentMode = session?.subagent === null || session?.subagent === undefined
    ? null
    : session.subagent.address.mode
  const running = session?.running ?? false
  const removed = session?.removed ?? false
  const blank = session?.blank ?? false
  const awaitingFirstTurn = session?.awaitingFirstTurn ?? false
  const draft = input?.draft ?? ''
  const draftRev = input?.draftRev ?? -1
  const phase = input?.phase ?? 'plain'

  useEffect(() => {
    prediction.observe({
      sessionId: currentSessionId,
      ...(projectedPreset === undefined ? {} : { agentPreset: projectedPreset }),
      running,
      blank,
      removed,
      awaitingFirstTurn,
      subagentMode,
      canPrompt: promptAllowed,
      draft,
      draftRev,
      phase,
    }, inputActions)
  }, [
    prediction,
    currentSessionId,
    projectedPreset,
    running,
    blank,
    removed,
    awaitingFirstTurn,
    subagentMode,
    promptAllowed,
    draft,
    draftRev,
    phase,
    inputActions,
  ])

  useEffect(() => () => { prediction.detach(currentSessionId) }, [prediction, currentSessionId])

  if (session === undefined || input === undefined || inputActions === undefined) return null
  if (!canPredict) return null
  if (!snapshot.visible || snapshot.sessionId !== currentSessionId || snapshot.candidates.length === 0) return null
  if (running || removed || blank || awaitingFirstTurn || !promptAllowed) return null
  if (subagentMode !== null && subagentMode !== 'continuable') return null
  if (draft !== '' || phase !== 'plain' || draftRev !== snapshot.draftRev) return null

  const keepFocus = (event: { preventDefault(): void }): void => { event.preventDefault() }

  return (
    <div
      className={css.root}
      data-dsh-plugin="liangshen"
      data-dsh-part="prediction-dock"
      data-testid="liangshen-prediction-dock"
      role="group"
      aria-label={prediction.text('prediction.ariaLabel')}
    >
      <div className={css.bar}>
        <span className={css.hint} data-dsh-part="prediction-hint">{prediction.text('prediction.hint')}</span>
        <button
          type="button"
          className={css.dismiss}
          tabIndex={-1}
          aria-label={prediction.text('prediction.dismiss')}
          onMouseDown={keepFocus}
          onClick={() => { prediction.dismiss() }}
        >
          Esc
        </button>
      </div>
      <div className={css.list}>
        {snapshot.candidates.map((candidate, index) => {
          const active = index === snapshot.activeIndex
          return (
            <button
              key={candidate}
              type="button"
              className={active ? css.itemActive : css.item}
              data-dsh-part="prediction-item"
              data-active={active ? 'true' : 'false'}
              data-index={index}
              tabIndex={-1}
              aria-label={prediction.text('prediction.optionLabel', { index: index + 1 })}
              onMouseDown={keepFocus}
              onMouseEnter={() => { prediction.selectIndex(index) }}
              onClick={() => { prediction.adopt(index) }}
            >
              <span className={css.index} aria-hidden="true">{index + 1}</span>
              <span className={css.text}>{candidate}</span>
            </button>
          )
        })}
      </div>
    </div>
  )
}
