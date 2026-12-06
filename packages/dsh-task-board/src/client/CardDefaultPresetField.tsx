import type { ExecutionPresetOption } from '../core/controller.ts'
import { inheritPresetLabel, presetChoiceRows } from './board/preset-label.ts'
import { t } from './locales.ts'
import type { FieldProps } from './PluginSettingsCard.tsx'
import css from './settings-card.module.css'

export interface CardDefaultPresetFieldProps extends FieldProps {
  presets: readonly ExecutionPresetOption[] | undefined
}

export function CardDefaultPresetField(props: CardDefaultPresetFieldProps) {
  const presets = props.presets
  const rows = presetChoiceRows(presets ?? [])
  const unlisted = props.text !== '' && presets !== undefined && !presets.some(preset => preset.id === props.text)
  return (
    <div className={css.field}>
      <div className={css.head}>
        <label className={css.label} htmlFor={props.id}>{props.label}</label>
        {props.overridden
          ? (
            <span className={css.badges}>
              <span className={css.badge}>{props.overriddenLabel}</span>
              <button
                type="button"
                className={css.reset}
                disabled={props.disabled}
                onClick={props.onReset}
              >
                {props.resetLabel}
              </button>
            </span>
          )
          : null}
      </div>
      <select
        id={props.id}
        className={css.select}
        value={props.text}
        disabled={props.disabled}
        aria-invalid={props.invalid || undefined}
        onChange={(event) => { props.onEdit(event.target.value) }}
      >
        <option value="">{inheritPresetLabel(presets ?? [])}</option>
        {unlisted ? <option value={props.text}>{props.text}{t('exec.mode.removed')}</option> : null}
        {rows.builtin.length > 0
          ? (
            <optgroup label={t('exec.mode.builtinGroup')}>
              {rows.builtin.map(row => (
                <option key={row.id} value={row.id} disabled={row.disabled}>{row.label}</option>
              ))}
            </optgroup>
          )
          : null}
        {rows.custom.length > 0
          ? (
            <optgroup label={t('exec.mode.customGroup')}>
              {rows.custom.map(row => (
                <option key={row.id} value={row.id} disabled={row.disabled}>{row.label}</option>
              ))}
            </optgroup>
          )
          : null}
      </select>
      <p className={props.invalid ? css.invalid : css.hint} title={props.hintTitle}>
        {props.invalid ? props.invalidLabel : props.hint}
      </p>
    </div>
  )
}
