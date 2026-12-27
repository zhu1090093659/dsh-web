/** The card edits host-side preset settings; no client field mutates the preset directly. */

import { useEffect } from 'react'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { SnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { ConfigForm } from '@deepseek-ai/dsh-client-ui-settings/client'
import { parsePredictionModelRoute, PREDICTION_TIMING_CHOICES } from '../core/prediction.ts'
import { LiangShenMark } from './LiangShenMark.tsx'
import { BooleanField, ChoiceField, PluginSettingsCard, SegmentField, ValueField, type FieldProps } from './PluginSettingsCard.tsx'
import { CardForm, booleanField, choiceField, numberField, textField, type CardActions, type CardShell, type FieldSpec, type FieldState as CardFieldState } from './settings-form.ts'
import cardCss from './settings-card.module.css'
import predictionSettingsCss from './prediction-settings.module.css'
import { HelpHint } from './HelpHint.tsx'
import { PredictionModelCatalogStore, type PredictionModelCatalogSnapshot } from './prediction.ts'

const FAMILY_ENTRY_RE = /^[^*]+\*$/

/** Blank clears the list; a malformed entry keeps the draft unwritten. */
export function pagedToolPatternsField(field: string): FieldSpec {
  return {
    ...textField(field),
    parse: (text) => {
      const entries = text.split(',').map(entry => entry.trim()).filter(entry => entry !== '')
      if (entries.length === 0) return { kind: 'clear' }
      if (!entries.every(entry => FAMILY_ENTRY_RE.test(entry))) return undefined
      return { kind: 'set', value: entries.join(', ') }
    },
  }
}

export const PRESENTATION_CHOICES = ['ptc', 'native'] as const
export const PREDICTION_CANDIDATE_CHOICES = ['1', '2', '3'] as const

/** Picks write immediately; an empty value clears the override so prediction follows the session model. */
export function predictionModelField(field: string): FieldSpec {
  return {
    field,
    entry: 'pick',
    format: value => typeof value === 'string' ? value : '',
    parse: (text) => {
      if (text === '') return { kind: 'clear' }
      return parsePredictionModelRoute(text) === undefined ? undefined : { kind: 'set', value: text }
    },
  }
}

export function predictionCandidatesField(field: string): FieldSpec {
  return {
    field,
    entry: 'pick',
    format: value => typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 3 ? String(value) : '',
    parse: (text) => {
      if (text === '') return { kind: 'clear' }
      return (PREDICTION_CANDIDATE_CHOICES as readonly string[]).includes(text) ? { kind: 'set', value: Number(text) } : undefined
    },
  }
}

export interface LiangShenSettings {
  enabled?: boolean
  announceToAgent?: boolean
  presentation?: string
  dispatcher?: boolean
  pagedToolPatterns?: string
  idleReclaimSteps?: number
  autoPlanEntry?: boolean
  planApprovalGate?: boolean
  promptPrediction?: boolean
  predictionHistoryReference?: boolean
  promptEnhancement?: boolean
  predictionCandidates?: number
  predictionModel?: string
  predictionTiming?: (typeof PREDICTION_TIMING_CHOICES)[number]
  enhancementModel?: string
}

export interface LiangShenSettingsCardState extends CardShell {
  enabled: CardFieldState
  announceToAgent: CardFieldState
  presentation: CardFieldState
  dispatcher: CardFieldState
  pagedToolPatterns: CardFieldState
  idleReclaimSteps: CardFieldState
  autoPlanEntry: CardFieldState
  planApprovalGate: CardFieldState
  promptPrediction: CardFieldState
  predictionHistoryReference: CardFieldState
  promptEnhancement: CardFieldState
  predictionCandidates: CardFieldState
  predictionModel: CardFieldState
  predictionTiming: CardFieldState
  enhancementModel: CardFieldState
}

export interface LiangShenSettingsCardFace extends CardActions {
  hooks: {
    liangShenSettingsCard: SnapshotStore<LiangShenSettingsCardState>
    predictionModelCatalog: PredictionModelCatalogStore
  }
  loadPredictionModels: () => Promise<void>
}

export class LiangShenSettingsCardController {
  private readonly form: CardForm<LiangShenSettings>
  private readonly store: SnapshotStore<LiangShenSettingsCardState>
  private readonly modelCatalog: PredictionModelCatalogStore

  constructor(scope: ConfigForm<LiangShenSettings>, modelCatalog?: PredictionModelCatalogStore) {
    this.form = new CardForm(scope, [
      booleanField('enabled'),
      booleanField('announceToAgent'),
      choiceField('presentation', PRESENTATION_CHOICES),
      booleanField('dispatcher'),
      pagedToolPatternsField('pagedToolPatterns'),
      numberField('idleReclaimSteps', { integer: true, min: 0 }),
      booleanField('autoPlanEntry'),
      booleanField('planApprovalGate'),
      booleanField('promptPrediction'),
      booleanField('predictionHistoryReference'),
      booleanField('promptEnhancement'),
      predictionCandidatesField('predictionCandidates'),
      predictionModelField('predictionModel'),
      choiceField('predictionTiming', PREDICTION_TIMING_CHOICES),
      predictionModelField('enhancementModel'),
    ])
    this.modelCatalog = modelCatalog ?? new PredictionModelCatalogStore()
    this.store = this.form.bind(() => this.projection())
  }

  loadPredictionModels = (): Promise<void> => this.modelCatalog.load()

  private projection(): LiangShenSettingsCardState {
    return {
      ...this.form.shell(),
      enabled: this.form.field('enabled'),
      announceToAgent: this.form.field('announceToAgent'),
      presentation: this.form.field('presentation'),
      dispatcher: this.form.field('dispatcher'),
      pagedToolPatterns: this.form.field('pagedToolPatterns'),
      idleReclaimSteps: this.form.field('idleReclaimSteps'),
      autoPlanEntry: this.form.field('autoPlanEntry'),
      planApprovalGate: this.form.field('planApprovalGate'),
      promptPrediction: this.form.field('promptPrediction'),
      predictionHistoryReference: this.form.field('predictionHistoryReference'),
      promptEnhancement: this.form.field('promptEnhancement'),
      predictionCandidates: this.form.field('predictionCandidates'),
      predictionModel: this.form.field('predictionModel'),
      predictionTiming: this.form.field('predictionTiming'),
      enhancementModel: this.form.field('enhancementModel'),
    }
  }

  inject(): LiangShenSettingsCardFace {
    return {
      hooks: { liangShenSettingsCard: this.store, predictionModelCatalog: this.modelCatalog },
      ...this.form.actions(),
      loadPredictionModels: this.loadPredictionModels,
    }
  }

  dispose(): void {
    this.form.dispose()
    this.modelCatalog.dispose()
  }
}

interface PredictionModelFieldProps extends FieldProps {
  inheritLabel: string
  unavailableLabel: string
  loadingHint: string
  emptyHint: string
  partialHint: string
  errorHint: string
  unavailableHint: string
  retryLabel: string
  retryTestId?: string
  catalog: PredictionModelCatalogSnapshot
  onRetry: () => void
}

function PredictionModelField(props: PredictionModelFieldProps) {
  const { catalog, text } = props
  const inCatalog = text !== '' && catalog.models.some(item => item.provider + '/' + item.model === text)
  const showStored = text !== '' && !inCatalog
  const storedUnavailable = catalog.status === 'ready'
  let hint = props.hint
  if (catalog.status === 'idle' || catalog.status === 'loading') hint = props.loadingHint
  else if (catalog.status === 'error') hint = props.errorHint
  else if (showStored) hint = props.unavailableHint
  else if (catalog.partial) hint = props.partialHint
  else if (catalog.models.length === 0) hint = props.emptyHint

  const retryButton = catalog.status === 'error'
    ? (
      <button
        type="button"
        className={cardCss.reset}
        disabled={props.disabled}
        data-testid={props.retryTestId ?? 'liangshen-prediction-model-retry'}
        onClick={props.onRetry}
      >
        {props.retryLabel}
      </button>
    )
    : null

  return (
    <div className={cardCss.field} data-catalog-status={catalog.status}>
      <div className={cardCss.head}>
        <span className={cardCss.labelGroup}>
          <label className={cardCss.label} htmlFor={props.id}>{props.label}</label>
          <HelpHint content={props.hint} label={`? ${props.label}`} />
        </span>
        {props.overridden
          ? (
            <span className={cardCss.badges}>
              <span className={cardCss.badge}>{props.overriddenLabel}</span>
              <button
                type="button"
                className={cardCss.reset}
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
        className={cardCss.select}
        title={text === '' ? props.inheritLabel : text}
        value={text}
        disabled={props.disabled}
        aria-invalid={props.invalid || undefined}
        aria-busy={catalog.status === 'loading' ? 'true' : 'false'}
        onChange={(event) => { props.onEdit(event.target.value) }}
      >
        <option value="">{props.inheritLabel}</option>
        {showStored
          ? (
            <option value={text}>
              {storedUnavailable ? `${text} (${props.unavailableLabel})` : text}
            </option>
          )
          : null}
        {catalog.models.map((item) => {
          const value = item.provider + '/' + item.model
          return (
            <option key={value} value={value}>
              {item.label === item.model ? value : `${item.label} (${value})`}
            </option>
          )
        })}
      </select>
      {props.invalid ? <p className={cardCss.invalid}>{props.invalidLabel}</p> : null}
      {!props.invalid && hint !== props.hint
        ? (
          <p className={cardCss.hint} title={hint}>
            {hint}
            {retryButton !== null ? <>{' '}{retryButton}</> : null}
          </p>
        )
        : retryButton !== null
          ? <p className={cardCss.hint}>{retryButton}</p>
          : null}
    </div>
  )
}

export type LiangShenSettingsCardProps =
  PropsRuntime<'web-ui.plugin.item'>
  & PropsLocale<'liangshen'>
  & InjectFace<LiangShenSettingsCardFace>

export function LiangShenSettingsCard(props: LiangShenSettingsCardProps) {
  const { t } = props
  const state = props.useLiangShenSettingsCard((snapshot: LiangShenSettingsCardState) => snapshot)
  const catalog = props.usePredictionModelCatalog((snapshot: PredictionModelCatalogSnapshot) => snapshot)
  const loadModels = props.loadPredictionModels
  useEffect(() => {
    if (typeof loadModels === 'function') void loadModels()
  }, [loadModels])
  const fieldProps = {
    overriddenLabel: t('settings.overridden'),
    resetLabel: t('settings.reset'),
    invalidLabel: t('settings.invalidValue'),
    disabled: !state.writable,
    inheritLabel: t('settings.inherit'),
  }
  return (
    <PluginSettingsCard
      t={t}
      titleKey="settings.title"
      descriptionKey="settings.description"
      icon={<LiangShenMark />}
      defaultOpen={false}
      state={state}
      renderChildrenWhenNotExposed
      hideNotExposedNotice
      onSave={props.save}
      onDiscard={props.discard}
    >
      <BooleanField
        id="settings-liangshen-enabled"
        label={t('settings.enabled')}
        hint={t('settings.enabledHint')}
        onLabel={t('settings.on')}
        offLabel={t('settings.off')}
        {...fieldProps}
        {...state.enabled}
        onEdit={(text) => { props.edit('enabled', text) }}
        onReset={() => { props.resetField('enabled') }}
      />
      <BooleanField
        id="settings-liangshen-announce"
        label={t('settings.announceToAgent')}
        hint={t('settings.announceToAgentHint')}
        onLabel={t('settings.on')}
        offLabel={t('settings.off')}
        {...fieldProps}
        {...state.announceToAgent}
        onEdit={(text) => { props.edit('announceToAgent', text) }}
        onReset={() => { props.resetField('announceToAgent') }}
      />
      <ChoiceField
        id="settings-liangshen-presentation"
        label={t('settings.presentation')}
        hint={t('settings.presentationHint')}
        choices={PRESENTATION_CHOICES.map(choice => ({ value: choice, label: t(`presentation.${choice}`) }))}
        presentation="segment"
        {...fieldProps}
        {...state.presentation}
        onEdit={(text) => { props.edit('presentation', text) }}
        onReset={() => { props.resetField('presentation') }}
      />
      <BooleanField
        id="settings-liangshen-dispatcher"
        label={t('settings.dispatcher')}
        hint={t('settings.dispatcherHint')}
        onLabel={t('settings.on')}
        offLabel={t('settings.off')}
        {...fieldProps}
        {...state.dispatcher}
        onEdit={(text) => { props.edit('dispatcher', text) }}
        onReset={() => { props.resetField('dispatcher') }}
      />
      <ValueField
        id="settings-liangshen-paged-tool-patterns"
        label={t('settings.pagedToolPatterns')}
        hint={t('settings.pagedToolPatternsHint')}
        placeholder="browser_*, task_board_*"
        {...fieldProps}
        invalidLabel={t('settings.pagedToolPatternsInvalid')}
        {...state.pagedToolPatterns}
        onEdit={(text) => { props.edit('pagedToolPatterns', text) }}
        onReset={() => { props.resetField('pagedToolPatterns') }}
      />
      <ValueField
        id="settings-liangshen-idle-reclaim-steps"
        label={t('settings.idleReclaimSteps')}
        hint={t('settings.idleReclaimStepsHint')}
        placeholder="0"
        numeric
        {...fieldProps}
        invalidLabel={t('settings.idleReclaimStepsInvalid')}
        {...state.idleReclaimSteps}
        onEdit={(text) => { props.edit('idleReclaimSteps', text) }}
        onReset={() => { props.resetField('idleReclaimSteps') }}
      />
      <BooleanField
        id="settings-liangshen-auto-plan-entry"
        label={t('settings.autoPlanEntry')}
        hint={t('settings.autoPlanEntryHint')}
        onLabel={t('settings.on')}
        offLabel={t('settings.off')}
        {...fieldProps}
        {...state.autoPlanEntry}
        onEdit={(text) => { props.edit('autoPlanEntry', text) }}
        onReset={() => { props.resetField('autoPlanEntry') }}
      />
      <BooleanField
        id="settings-liangshen-plan-approval-gate"
        label={t('settings.planApprovalGate')}
        hint={t('settings.planApprovalGateHint')}
        onLabel={t('settings.on')}
        offLabel={t('settings.off')}
        {...fieldProps}
        {...state.planApprovalGate}
        onEdit={(text) => { props.edit('planApprovalGate', text) }}
        onReset={() => { props.resetField('planApprovalGate') }}
      />
      <BooleanField
        id="settings-liangshen-prompt-prediction"
        label={t('settings.promptPrediction')}
        hint={t('settings.promptPredictionHint')}
        onLabel={t('settings.on')}
        offLabel={t('settings.off')}
        {...fieldProps}
        {...state.promptPrediction}
        onEdit={(text) => { props.edit('promptPrediction', text) }}
        onReset={() => { props.resetField('promptPrediction') }}
      />
      <ChoiceField
        id="settings-liangshen-prediction-timing"
        label={t('settings.predictionTiming')}
        hint={t('settings.predictionTimingHint')}
        choices={PREDICTION_TIMING_CHOICES.map(choice => ({ value: choice, label: t(`predictionTiming.${choice}`) }))}
        presentation="segment"
        groupClassName={predictionSettingsCss.timingSegmentGroup}
        {...fieldProps}
        {...state.predictionTiming}
        onEdit={(text) => { props.edit('predictionTiming', text) }}
        onReset={() => { props.resetField('predictionTiming') }}
      />
      <BooleanField
        id="settings-liangshen-prediction-history-reference"
        label={t('settings.predictionHistoryReference')}
        hint={t('settings.predictionHistoryReferenceHint')}
        onLabel={t('settings.on')}
        offLabel={t('settings.off')}
        {...fieldProps}
        {...state.predictionHistoryReference}
        onEdit={(text) => { props.edit('predictionHistoryReference', text) }}
        onReset={() => { props.resetField('predictionHistoryReference') }}
      />
      <PredictionModelField
        {...fieldProps}
        {...state.predictionModel}
        id="settings-liangshen-prediction-model"
        label={t('settings.predictionModel')}
        hint={t('settings.predictionModelHint')}
        invalidLabel={t('settings.predictionModelInvalid')}
        inheritLabel={t('settings.predictionModelFollow')}
        unavailableLabel={t('settings.predictionModelUnavailable')}
        loadingHint={t('settings.predictionModelLoading')}
        emptyHint={t('settings.predictionModelEmptyHint')}
        partialHint={t('settings.predictionModelPartialHint')}
        errorHint={t('settings.predictionModelLoadError')}
        unavailableHint={t('settings.predictionModelUnavailableHint')}
        retryLabel={t('settings.predictionModelRetry')}
        catalog={catalog}
        onRetry={() => { if (typeof loadModels === 'function') void loadModels() }}
        onEdit={(text) => { props.edit('predictionModel', text) }}
        onReset={() => { props.resetField('predictionModel') }}
      />
      <div className={cardCss.field}>
        <div className={cardCss.head}>
          <span className={cardCss.labelGroup}>
            <span className={cardCss.label}>{t('settings.predictionCandidates')}</span>
            <HelpHint content={t('settings.predictionCandidatesHint')} label={`? ${t('settings.predictionCandidates')}`} />
          </span>
          {state.predictionCandidates.overridden
            ? (
              <span className={cardCss.badges}>
                <span className={cardCss.badge}>{fieldProps.overriddenLabel}</span>
                <button
                  type="button"
                  className={cardCss.reset}
                  disabled={fieldProps.disabled}
                  onClick={() => { props.resetField('predictionCandidates') }}
                >
                  {fieldProps.resetLabel}
                </button>
              </span>
            )
            : null}
        </div>
        <SegmentField
          id="settings-liangshen-prediction-candidates"
          label={t('settings.predictionCandidates')}
          options={PREDICTION_CANDIDATE_CHOICES.map(value => ({ value, label: value }))}
          value={state.predictionCandidates.text}
          disabled={fieldProps.disabled}
          invalid={state.predictionCandidates.invalid}
          onEdit={(text) => { props.edit('predictionCandidates', text) }}
        />
        {state.predictionCandidates.invalid
          ? <p className={cardCss.invalid}>{t('settings.predictionCandidatesInvalid')}</p>
          : null}
      </div>
      <BooleanField
        id="settings-liangshen-prompt-enhancement"
        label={t('settings.promptEnhancement')}
        hint={t('settings.promptEnhancementHint')}
        onLabel={t('settings.on')}
        offLabel={t('settings.off')}
        {...fieldProps}
        {...state.promptEnhancement}
        onEdit={(text) => { props.edit('promptEnhancement', text) }}
        onReset={() => { props.resetField('promptEnhancement') }}
      />
      <PredictionModelField
        {...fieldProps}
        {...state.enhancementModel}
        id="settings-liangshen-enhancement-model"
        label={t('settings.enhancementModel')}
        hint={t('settings.enhancementModelHint')}
        invalidLabel={t('settings.predictionModelInvalid')}
        inheritLabel={t('settings.predictionModelFollow')}
        unavailableLabel={t('settings.predictionModelUnavailable')}
        loadingHint={t('settings.predictionModelLoading')}
        emptyHint={t('settings.predictionModelEmptyHint')}
        partialHint={t('settings.predictionModelPartialHint')}
        errorHint={t('settings.predictionModelLoadError')}
        unavailableHint={t('settings.predictionModelUnavailableHint')}
        retryLabel={t('settings.predictionModelRetry')}
        retryTestId="liangshen-enhancement-model-retry"
        catalog={catalog}
        onRetry={() => { if (typeof loadModels === 'function') void loadModels() }}
        onEdit={(text) => { props.edit('enhancementModel', text) }}
        onReset={() => { props.resetField('enhancementModel') }}
      />
    </PluginSettingsCard>
  )
}
