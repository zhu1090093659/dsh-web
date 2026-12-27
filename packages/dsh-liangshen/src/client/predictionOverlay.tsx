import { useEffect, useState, useSyncExternalStore } from 'react'
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { SnapshotSelectorHook } from '@deepseek-ai/dsh-client-store'
import type { InputState } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type {} from '@deepseek-ai/dsh-client-ui-chat/client'
import type {} from '@deepseek-ai/dsh-agent/types'
import type { SessionSnapshot } from '@deepseek-ai/dsh-api-session-controller/client'
import { hasClosingAssistantText, isCompletedTurnEndReason, readTurnEndReason } from '../core/prediction.ts'
import type { PredictionClientFace, PredictionInputActionsLike } from './prediction.ts'
import css from './prediction.module.css'

export interface PredictionTurnTailInjected {
  readonly prediction: PredictionClientFace
}

export type PredictionTurnTailProps = Omit<
  PropsRuntime<'conversation.chat.turnTail'>,
  'useInput' | 'useSession' | 'inputActions'
> & {
  readonly useInput: SnapshotSelectorHook<InputState>
  readonly useSession: SnapshotSelectorHook<SessionSnapshot>
  readonly inputActions: PredictionInputActionsLike
} & PredictionTurnTailInjected

let observerSeq = 0

function readTurnClosing(turn: PredictionTurnTailProps['turn']): unknown {
  try {
    const data = turn.data as unknown as { get?(key: string): unknown } | undefined
    const tail = typeof data?.get === 'function' ? data.get('turn-tail') : undefined
    if (tail === null || typeof tail !== 'object') return undefined
    return (tail as { closing?: unknown }).closing
  } catch {
    return undefined
  }
}

function routeString(value: unknown): string | undefined {
  if (value === null || typeof value !== 'object') return undefined
  const pair = value as { provider?: unknown; model?: unknown }
  if (typeof pair.provider !== 'string' || pair.provider === '') return undefined
  if (typeof pair.model !== 'string' || pair.model === '') return undefined
  return pair.provider + '/' + pair.model
}

function modelSelectionNextRoute(projection: unknown): string | undefined {
  if (projection === null || typeof projection !== 'object') return undefined
  const record = projection as { next?: unknown; lastUsed?: unknown }
  return routeString(record.next) ?? routeString(record.lastUsed)
}

export function PredictionTurnTail(props: PredictionTurnTailProps) {
  const { prediction, turn, seq, useInput, useSession, useProjection, useAccess, inputActions } = props
  const sessionId = props.sessionId
  const input = useInput(s => s)
  const session = useSession(s => s)
  const promptAllowed = typeof useAccess === 'function' ? useAccess('session/prompt') !== false : true
  const snapshot = useSyncExternalStore(prediction.subscribe, prediction.getSnapshot)
  const localeId = useSyncExternalStore(prediction.subscribeLocale, prediction.getLocaleId)
  void localeId
  const [observerId] = useState(() => 'prediction-turn-tail-' + String(++observerSeq))

  const currentSessionId = String(sessionId)
  const turnNumber = turn.turn
  const turnClosed = turn.status === 'closed'
  const turnEndReason = readTurnEndReason(turn.end)
  const closingTextPresent = hasClosingAssistantText(readTurnClosing(turn))
  const turnQualifies = turnClosed && isCompletedTurnEndReason(turnEndReason) && closingTextPresent
  const projectedPreset = typeof useProjection === 'function' ? useProjection('agentPreset') : undefined
  const modelSelection = typeof useProjection === 'function' ? useProjection('modelSelection') : undefined
  const sessionProjectionModel = (session as unknown as { projectionValues?: { modelSelection?: unknown } } | undefined)?.projectionValues?.modelSelection
  const sessionModel = modelSelectionNextRoute(modelSelection) ?? modelSelectionNextRoute(sessionProjectionModel)
  const workingDirectory = session !== undefined && 'cwd' in session && typeof session.cwd === 'string' ? session.cwd : undefined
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
      turn: turnNumber,
      seq,
      turnClosed,
      ...(turnEndReason === undefined ? {} : { turnEndReason }),
      closingTextPresent,
      ...(sessionModel === undefined ? {} : { sessionModel }),
      ...(workingDirectory === undefined ? {} : { workingDirectory }),
    }, inputActions, observerId)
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
    turnNumber,
    seq,
    turnClosed,
    turnEndReason,
    closingTextPresent,
    sessionModel,
    workingDirectory,
    inputActions,
    observerId,
  ])

  useEffect(() => () => { prediction.detach(currentSessionId, observerId) }, [prediction, currentSessionId, observerId])

  if (session === undefined || input === undefined || inputActions === undefined) return null
  if (!canPredict || !turnQualifies) return null
  const keepFocus = (event: { preventDefault(): void }): void => { event.preventDefault() }
  const sessionReady = !running && !removed && !blank && !awaitingFirstTurn && promptAllowed
    && (subagentMode === null || subagentMode === 'continuable')
  const actionKind = snapshot.manual === true ? 'manual' : snapshot.retry === true ? 'retry' : undefined
  const actionVisible = actionKind !== undefined
    && snapshot.sessionId === currentSessionId
    && snapshot.turn === turnNumber
    && snapshot.seq === seq
    && sessionReady
    && draft === ''
    && phase === 'plain'
    && draftRev === snapshot.draftRev
  if (actionVisible) {
    const pending = snapshot.pending === true
    const isRetry = actionKind === 'retry'
    return (
      <div
        className={css.root}
        data-dsh-plugin="liangshen"
        data-dsh-part="prediction-dock"
        data-testid={isRetry ? 'liangshen-prediction-retry' : 'liangshen-prediction-manual'}
      >
        <button
          type="button"
          className={css.item}
          data-dsh-part="prediction-item"
          aria-label={prediction.text(isRetry ? 'prediction.retryAria' : 'prediction.manualAria')}
          aria-busy={pending ? 'true' : 'false'}
          disabled={pending}
          onMouseDown={keepFocus}
          onClick={() => { prediction.request(currentSessionId) }}
        >
          <svg className={css.headingIcon} width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true" focusable="false">
            <path d="M8 1.8L9.4 5.6L13.2 7L9.4 8.4L8 12.2L6.6 8.4L2.8 7L6.6 5.6L8 1.8Z" stroke="currentColor" strokeWidth="1.2" strokeLinejoin="round" />
          </svg>
          <span className={css.text}>{prediction.text(pending ? 'prediction.manualPending' : (isRetry ? 'prediction.retryGenerate' : 'prediction.manualGenerate'))}</span>
        </button>
      </div>
    )
  }
  if (!snapshot.visible || snapshot.sessionId !== currentSessionId || snapshot.candidates.length === 0) return null
  if (snapshot.turn !== turnNumber || snapshot.seq !== seq) return null
  if (running || removed || blank || awaitingFirstTurn || !promptAllowed) return null
  if (subagentMode !== null && subagentMode !== 'continuable') return null
  if (draft !== '' || phase !== 'plain' || draftRev !== snapshot.draftRev) return null

  return (
    <div
      className={css.root}
      data-dsh-plugin="liangshen"
      data-dsh-part="prediction-dock"
      data-testid="liangshen-prediction-turn-tail"
      role="group"
      aria-label={prediction.text('prediction.ariaLabel')}
      aria-keyshortcuts="Alt+ArrowUp Alt+ArrowDown Alt+Enter Escape"
      onKeyDown={(event) => {
        if ((event.key === 'Escape' || event.code === 'Escape') && !event.nativeEvent.isComposing && !event.altKey && !event.ctrlKey && !event.metaKey) {
          event.preventDefault()
          event.stopPropagation()
          prediction.dismiss()
        }
      }}
    >
      <div className={css.bar}>
        <div className={css.heading} data-dsh-part="prediction-hint" title={prediction.text('prediction.hint')}>
          <svg className={css.headingIcon} width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true" focusable="false">
            <path d="M8 1.8L9.4 5.6L13.2 7L9.4 8.4L8 12.2L6.6 8.4L2.8 7L6.6 5.6L8 1.8Z" stroke="currentColor" strokeWidth="1.2" strokeLinejoin="round" />
            <path d="M12.8 10.6L13.3 12L14.7 12.5L13.3 13L12.8 14.4L12.3 13L10.9 12.5L12.3 12L12.8 10.6Z" stroke="currentColor" strokeWidth="0.9" strokeLinejoin="round" />
          </svg>
          <span className={css.headingText}>{prediction.text('prediction.headerTitle')}</span>
        </div>
        <button
          type="button"
          className={css.dismiss}
          aria-label={prediction.text('prediction.dismiss')}
          aria-keyshortcuts="Escape"
          title={prediction.text('prediction.dismiss') + ' (Esc)'}
          onMouseDown={keepFocus}
          onClick={() => { prediction.dismiss() }}
        >
          <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true" focusable="false">
            <path d="M3 3L9 9M9 3L3 9" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
          </svg>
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
              aria-label={prediction.text('prediction.optionLabel', { index: index + 1 }) + ': ' + candidate}
              aria-keyshortcuts="Alt+Enter"
              title={candidate + '\n' + prediction.text('prediction.hint')}
              onMouseDown={keepFocus}
              onMouseEnter={() => { prediction.selectIndex(index) }}
              onFocus={() => { prediction.selectIndex(index) }}
              onClick={() => { prediction.adopt(index, { turn: turnNumber, seq }) }}
            >
              <span className={css.text}>{candidate}</span>
              <svg className={css.sendIcon} width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true" focusable="false">
                <path d="M3.5 8H12M8.5 4.5L12 8L8.5 11.5" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
            </button>
          )
        })}
      </div>
    </div>
  )
}
