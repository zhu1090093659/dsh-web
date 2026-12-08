import type { ExecutionModelOption } from '../../core/controller.ts'
import { t } from '../locales.ts'
import css from '../board.module.css'
import { reasoningEffortsFor, reasoningHintKey, reasoningPickerEnabled } from './model-options.ts'

export function ReasoningEffortField({ models, modelId, value, pending, onChange }: {
  models: readonly ExecutionModelOption[]
  modelId: string
  value: string
  pending: boolean
  onChange: (next: string) => void
}) {
  const efforts = reasoningEffortsFor(models, modelId)
  const unlisted = value !== '' && !efforts.includes(value)
  return (
    <>
      <label className={css.field}>
        <span className={css.fieldLabel}>{t('exec.reasoning')}</span>
        <select
          className={css.select}
          value={value}
          disabled={pending || !reasoningPickerEnabled(models, modelId)}
          onChange={event => { onChange(event.target.value) }}
        >
          <option value="">{t('exec.reasoning.inherit')}</option>
          {unlisted && <option value={value} disabled>{value}{t('exec.reasoning.unknown')}</option>}
          {efforts.map(effort => <option key={effort} value={effort}>{effort}</option>)}
        </select>
      </label>
      <p className={css.detailText}>{t(reasoningHintKey(models, modelId))}</p>
    </>
  )
}
