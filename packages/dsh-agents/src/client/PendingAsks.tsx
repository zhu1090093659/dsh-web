import { useEffect, useState } from 'react'
import type { ReactNode } from 'react'
import type { UnifiedAsk, UnifiedAskQuestion } from '../core/ask.ts'
import { AgentsApiError, failureOf } from './host-api.ts'
import type { AgentsTransport } from './host-api.ts'
import { t } from './locales.ts'
import css from './agents.module.css'

export interface PendingAsksProps {
  readonly transport: AgentsTransport
  readonly asks: readonly UnifiedAsk[]
  readonly onChanged: () => void | Promise<void>
}

function AskCard(props: { readonly transport: AgentsTransport; readonly ask: UnifiedAsk; readonly onChanged: () => void | Promise<void> }): ReactNode {
  const { transport, ask, onChanged } = props
  const [selected, setSelected] = useState<Record<string, string[]>>({})
  const [custom, setCustom] = useState<Record<string, string>>({})
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | undefined>(undefined)

  useEffect(() => {
    setSelected({})
    setCustom({})
    setError(undefined)
  }, [ask.askId, ask.version])

  const toggle = (question: UnifiedAskQuestion, label: string): void => {
    setSelected((previous) => {
      const current = previous[question.id] ?? []
      if (question.multi) {
        const next = current.includes(label) ? current.filter(value => value !== label) : [...current, label]
        return { ...previous, [question.id]: next }
      }
      return { ...previous, [question.id]: current.includes(label) ? [] : [label] }
    })
  }

  const answers = ask.questions.map(question => {
    const picked = selected[question.id] ?? []
    const text = (custom[question.id] ?? '').trim()
    return { id: question.id, selected: picked, ...(text === '' ? {} : { custom: text }) }
  })
  const complete = ask.questions.every(question => (selected[question.id] ?? []).length > 0 || (custom[question.id] ?? '').trim() !== '')

  const submit = async (): Promise<void> => {
    if (!complete || busy) return
    setBusy(true)
    setError(undefined)
    try {
      await transport.answerAsk({ askId: ask.askId, version: ask.version, answers })
    } catch (failure) {
      if (failure instanceof AgentsApiError && (failure.status === 409 || failure.status === 400)) setError(t('asks.rejected'))
      else setError(failureOf(failure).message)
    } finally {
      setBusy(false)
      await onChanged()
    }
  }

  return (
    <article className={css.askCard} data-dsh-part="agents-ask" data-ask-id={ask.askId}>
      <h3 className={css.askTitle}>{ask.title}</h3>
      {ask.detail === '' ? null : <p className={css.askDetail}>{ask.detail}</p>}
      {ask.questions.map(question => (
        <div key={question.id} className={css.askQuestion}>
          {question.header === '' ? null : <p className={css.askHeader}>{question.header}</p>}
          <p className={css.askPrompt}>{question.question}</p>
          {question.options.length === 0 ? null : (
            <div className={css.askOptions} role="group" aria-label={question.question}>
              {question.options.map(option => {
                const active = (selected[question.id] ?? []).includes(option.label)
                return (
                  <div key={option.label} className={css.askOptionRow}>
                    <button
                      type="button"
                      className={active ? css.askOption + ' ' + css.askOptionActive : css.askOption}
                      aria-pressed={active}
                      title={option.description}
                      onClick={() => { toggle(question, option.label) }}
                    >
                      {option.label}
                    </button>
                    {option.description === undefined || option.description === '' ? null : <span className={css.askOptionDesc}>{option.description}</span>}
                  </div>
                )
              })}
            </div>
          )}
          {question.custom ? (
            <input
              type="text"
              className={css.input}
              value={custom[question.id] ?? ''}
              placeholder={t('asks.customPlaceholder')}
              aria-label={question.question}
              onChange={(event) => { setCustom(previous => ({ ...previous, [question.id]: event.target.value })) }}
            />
          ) : null}
        </div>
      ))}
      {error === undefined ? null : <p className={css.noticeError} role="alert">{error}</p>}
      <div className={css.formActions}>
        <button type="button" className={css.primary} disabled={!complete || busy} onClick={() => { void submit() }}>
          {busy ? t('asks.submitting') : t('asks.submit')}
        </button>
      </div>
    </article>
  )
}

export function PendingAsks(props: PendingAsksProps): ReactNode {
  if (props.asks.length === 0) return null
  return (
    <section className={css.asks} data-dsh-part="agents-asks" aria-label={t('asks.title')}>
      <h3 className={css.asksTitle}>{t('asks.title')}</h3>
      {props.asks.map(ask => (
        <AskCard key={ask.askId + ':' + String(ask.version)} transport={props.transport} ask={ask} onChanged={props.onChanged} />
      ))}
    </section>
  )
}
