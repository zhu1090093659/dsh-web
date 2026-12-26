import { useId } from 'react'
import type { ExecutionModelOption } from '../../core/controller.ts'
import { t } from '../locales.ts'
import { HelpHint } from '../HelpHint.tsx'
import css from '../board.module.css'
import { reasoningEffortsFor, reasoningHintKey, reasoningPickerEnabled } from './model-options.ts'

export function ReasoningEffortField({ models, modelId, value, pending, onChange, helpLabel }: {
  models: readonly ExecutionModelOption[]
  modelId: string
  value: string
  pending: boolean
  onChange: (next: string) => void
  helpLabel?: string
}) {
  const efforts = reasoningEffortsFor(models, modelId)
  const unlisted = value !== '' && !efforts.includes(value)
  const selectId = useId()
  const hintKey = reasoningHintKey(models, modelId)
  const inlineHint = hintKey === 'exec.reasoning.hint.unknownModel'
  return (
    <div className={css.field}>
      <span className={css.labelWithHelp}>
        <label className={css.fieldLabel} htmlFor={selectId}>{t('exec.reasoning')}</label>
        {!inlineHint && <HelpHint content={t(hintKey)} label={helpLabel ?? `? ${t('exec.reasoning')}`} maxWidth={320} />}
      </span>
      <select
        id={selectId}
        className={css.select}
        value={value}
        disabled={pending || !reasoningPickerEnabled(models, modelId)}
        onChange={event => { onChange(event.target.value) }}
      >
        <option value="">{t('exec.reasoning.inherit')}</option>
        {unlisted && <option value={value} disabled>{value}{t('exec.reasoning.unknown')}</option>}
        {efforts.map(effort => <option key={effort} value={effort}>{effort}</option>)}
      </select>
      {inlineHint && <p className={`${css.detailText} ${css.fieldHintFullRow}`}>{t(hintKey)}</p>}
    </div>
  )
}
