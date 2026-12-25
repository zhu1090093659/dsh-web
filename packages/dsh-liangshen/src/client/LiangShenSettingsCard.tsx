/** The card edits host-side preset settings; no client field mutates the preset directly. */

import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { SnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { ConfigForm } from '@deepseek-ai/dsh-client-ui-settings/client'
import { LiangShenMark } from './LiangShenMark.tsx'
import { BooleanField, ChoiceField, PluginSettingsCard, ValueField } from './PluginSettingsCard.tsx'
import { CardForm, booleanField, choiceField, numberField, textField, type CardActions, type CardShell, type FieldSpec, type FieldState as CardFieldState } from './settings-form.ts'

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
  promptEnhancement?: boolean
  predictionCandidates?: number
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
  promptEnhancement: CardFieldState
  predictionCandidates: CardFieldState
}

export interface LiangShenSettingsCardFace extends CardActions {
  hooks: {
    liangShenSettingsCard: SnapshotStore<LiangShenSettingsCardState>
  }
}

export class LiangShenSettingsCardController {
  private readonly form: CardForm<LiangShenSettings>
  private readonly store: SnapshotStore<LiangShenSettingsCardState>

  constructor(scope: ConfigForm<LiangShenSettings>) {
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
      booleanField('promptEnhancement'),
      numberField('predictionCandidates', { integer: true, min: 1, max: 3 }),
    ])
    this.store = this.form.bind(() => this.projection())
  }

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
      promptEnhancement: this.form.field('promptEnhancement'),
      predictionCandidates: this.form.field('predictionCandidates'),
    }
  }

  inject(): LiangShenSettingsCardFace {
    return { hooks: { liangShenSettingsCard: this.store }, ...this.form.actions() }
  }

  dispose(): void {
    this.form.dispose()
  }
}

export type LiangShenSettingsCardProps =
  PropsRuntime<'web-ui.plugin.item'>
  & PropsLocale<'liangshen'>
  & InjectFace<LiangShenSettingsCardFace>

export function LiangShenSettingsCard(props: LiangShenSettingsCardProps) {
  const { t } = props
  const state = props.useLiangShenSettingsCard((snapshot: LiangShenSettingsCardState) => snapshot)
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
      <ValueField
        id="settings-liangshen-prediction-candidates"
        label={t('settings.predictionCandidates')}
        hint={t('settings.predictionCandidatesHint')}
        placeholder="3"
        numeric
        {...fieldProps}
        invalidLabel={t('settings.predictionCandidatesInvalid')}
        {...state.predictionCandidates}
        onEdit={(text) => { props.edit('predictionCandidates', text) }}
        onReset={() => { props.resetField('predictionCandidates') }}
      />
    </PluginSettingsCard>
  )
}
