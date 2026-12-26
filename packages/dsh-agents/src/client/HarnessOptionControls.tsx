import { useEffect, useId, useState } from 'react'
import type { ReactNode } from 'react'
import { HARNESS_MODEL_MAX_LENGTH, type HarnessOptionItem, type HarnessOptionSet } from '../protocol.ts'
import { t } from './locales.ts'
import { harnessEffortDisabled, harnessEffortsFor } from '../core/harness-presets.ts'
import { HelpHint } from './HelpHint.tsx'
import css from './agents.module.css'

const CUSTOM_OPTION = '__custom__'

function optionText(item: HarnessOptionItem): string {
  return item.label === item.value ? item.value : item.label + ' · ' + item.value
}

export interface OptionSelectProps {
  name: string
  label?: string
  value: string
  items: readonly HarnessOptionItem[]
  emptyLabel: string
  allowCustom?: boolean
  disabled?: boolean
  hint?: string
  onChange: (value: string) => void
}

export function OptionSelect({ name, label, value, items, emptyLabel, allowCustom = false, disabled = false, hint, onChange }: OptionSelectProps): ReactNode {
  const selectId = useId()
  const uniqueItems = items.filter((item, index) => items.findIndex(other => other.value === item.value) === index)
  const listed = uniqueItems.some(item => item.value === value)
  const [customMode, setCustomMode] = useState(false)
  useEffect(() => { if (listed || value === '') setCustomMode(false) }, [listed, value])
  const selectValue = customMode ? CUSTOM_OPTION : value
  return (
    <>
      {label === undefined ? null : (
        <span className={css.labelWithHelp}>
          <label className={css.fieldLabel} htmlFor={selectId}>{label}</label>
          {hint === undefined || hint === '' ? null : <HelpHint content={hint} label={'? ' + label} maxWidth={320} />}
        </span>
      )}
      <select
        id={selectId}
        className={css.input}
        name={name}
        value={selectValue}
        disabled={disabled}
        onChange={(event) => {
          const next = event.target.value
          if (next === CUSTOM_OPTION) {
            setCustomMode(true)
            onChange('')
            return
          }
          setCustomMode(false)
          onChange(next)
        }}
      >
        <option value="">{emptyLabel}</option>
        {uniqueItems.map(item => <option key={item.value} value={item.value} title={item.description}>{optionText(item)}</option>)}
        {value !== '' && !listed ? <option value={value}>{value + t('harness.form.optionUnlisted')}</option> : null}
        {allowCustom ? <option value={CUSTOM_OPTION}>{t('harness.form.customValue')}</option> : null}
      </select>
      {allowCustom && customMode ? (
        <input
          className={css.input}
          name={name + 'Custom'}
          value={value}
          disabled={disabled}
          placeholder={t('harness.form.customValuePlaceholder')}
          onChange={event => onChange(event.target.value)}
        />
      ) : null}
    </>
  )
}

export interface HarnessModelPickersProps {
  model: string
  reasoningEffort: string
  options?: HarnessOptionSet
  loading?: boolean
  disabled?: boolean
  emptyModelLabel: string
  emptyEffortLabel: string
  onModelChange: (model: string) => void
  onEffortChange: (effort: string) => void
}

export function HarnessModelPickers({
  model,
  reasoningEffort,
  options,
  loading = false,
  disabled = false,
  emptyModelLabel,
  emptyEffortLabel,
  onModelChange,
  onEffortChange,
}: HarnessModelPickersProps): ReactNode {
  const nativeModels = options?.models ?? []
  const magpieModels = options?.magpieModels ?? []
  const modelListed = model !== '' && (nativeModels.some(item => item.value === model) || magpieModels.some(item => item.value === model))
  const [modelCustom, setModelCustom] = useState(false)
  const [effortCustom, setEffortCustom] = useState(false)
  useEffect(() => { if (model === '' || modelListed) setModelCustom(false) }, [model, modelListed])

  const efforts = harnessEffortsFor(options, model)
  const effortDisabled = disabled || harnessEffortDisabled(options, model)
  const effortListed = efforts.includes(reasoningEffort)
  useEffect(() => { if (reasoningEffort === '' || effortListed) setEffortCustom(false) }, [reasoningEffort, effortListed])

  return (
    <>
      <label className={css.field}>
        <span className={css.fieldLabel}>{t('form.model')}</span>
        <select
          className={css.input}
          name="model"
          aria-label={t('form.model')}
          value={modelCustom ? CUSTOM_OPTION : model}
          disabled={disabled}
          onChange={(event) => {
            const next = event.target.value
            if (next === CUSTOM_OPTION) {
              setModelCustom(true)
              onModelChange('')
              return
            }
            setModelCustom(false)
            onModelChange(next)
          }}
        >
          <option value="">{emptyModelLabel}</option>
          {nativeModels.length === 0 ? null : (
            <optgroup label={t('harness.form.nativeModels')}>
              {nativeModels.map(item => <option key={item.value} value={item.value} title={item.description}>{optionText(item)}</option>)}
            </optgroup>
          )}
          {magpieModels.length === 0 ? null : (
            <optgroup label={t('harness.form.magpieModels')}>
              {magpieModels.map(item => <option key={item.value} value={item.value} title={item.description}>{optionText(item)}</option>)}
            </optgroup>
          )}
          {model !== '' && !modelListed ? <option value={model}>{model + t('harness.form.optionUnlisted')}</option> : null}
          <option value={CUSTOM_OPTION}>{t('harness.form.customModel')}</option>
        </select>
        {modelCustom ? (
          <input
            className={css.input}
            name="modelCustom"
            value={model}
            maxLength={HARNESS_MODEL_MAX_LENGTH}
            disabled={disabled}
            placeholder={t('harness.form.modelCustomPlaceholder')}
            onChange={event => onModelChange(event.target.value)}
          />
        ) : null}
        {loading ? <span className={css.fieldHint} role="status">{t('harness.form.optionsLoading')}</span> : null}
      </label>
      <label className={css.field}>
        <span className={css.fieldLabel}>{t('form.reasoningEffort')}</span>
        <select
          className={css.input}
          name="reasoningEffort"
          aria-label={t('form.reasoningEffort')}
          value={effortCustom ? CUSTOM_OPTION : reasoningEffort}
          disabled={effortDisabled}
          onChange={(event) => {
            const next = event.target.value
            if (next === CUSTOM_OPTION) {
              setEffortCustom(true)
              onEffortChange('')
              return
            }
            setEffortCustom(false)
            onEffortChange(next)
          }}
        >
          <option value="">{effortDisabled ? t('form.effortNoLevels') : emptyEffortLabel}</option>
          {efforts.map(level => <option key={level} value={level}>{level}</option>)}
          {reasoningEffort !== '' && !effortListed ? <option value={reasoningEffort}>{reasoningEffort}</option> : null}
          <option value={CUSTOM_OPTION}>{t('harness.form.customValue')}</option>
        </select>
        {effortCustom && !effortDisabled ? (
          <input
            className={css.input}
            name="reasoningEffortCustom"
            value={reasoningEffort}
            maxLength={200}
            disabled={disabled}
            placeholder={t('harness.form.customValuePlaceholder')}
            onChange={event => onEffortChange(event.target.value)}
          />
        ) : null}
        {effortDisabled ? <span className={css.fieldHint}>{t('form.effortNoLevels')}</span> : null}
      </label>
    </>
  )
}
