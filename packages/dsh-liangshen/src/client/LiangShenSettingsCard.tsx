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
  autoEnterPlanMode?: boolean
  planApprovalGuard?: boolean
  planApprovalThreshold?: number
  pagedToolPatterns?: string
  idleReclaimSteps?: number
}

export interface LiangShenSettingsCardState extends CardShell {
  enabled: CardFieldState
  announceToAgent: CardFieldState
  presentation: CardFieldState
  dispatcher: CardFieldState
  autoEnterPlanMode: CardFieldState
  planApprovalGuard: CardFieldState
  planApprovalThreshold: CardFieldState
  pagedToolPatterns: CardFieldState
  idleReclaimSteps: CardFieldState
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
      booleanField('autoEnterPlanMode'),
      booleanField('planApprovalGuard'),
      numberField('planApprovalThreshold', { min: 0.1, max: 0.9 }),
      pagedToolPatternsField('pagedToolPatterns'),
      numberField('idleReclaimSteps', { integer: true, min: 0 }),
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
      autoEnterPlanMode: this.form.field('autoEnterPlanMode'),
      planApprovalGuard: this.form.field('planApprovalGuard'),
      planApprovalThreshold: this.form.field('planApprovalThreshold'),
      pagedToolPatterns: this.form.field('pagedToolPatterns'),
      idleReclaimSteps: this.form.field('idleReclaimSteps'),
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
      <BooleanField
        id="settings-liangshen-auto-enter-plan-mode"
        label={t('settings.autoEnterPlanMode')}
        hint={t('settings.autoEnterPlanModeHint')}
        onLabel={t('settings.on')}
        offLabel={t('settings.off')}
        {...fieldProps}
        {...state.autoEnterPlanMode}
        onEdit={(text) => { props.edit('autoEnterPlanMode', text) }}
        onReset={() => { props.resetField('autoEnterPlanMode') }}
      />
      <BooleanField
        id="settings-liangshen-plan-approval-guard"
        label={t('settings.planApprovalGuard')}
        hint={t('settings.planApprovalGuardHint')}
        onLabel={t('settings.on')}
        offLabel={t('settings.off')}
        {...fieldProps}
        {...state.planApprovalGuard}
        onEdit={(text) => { props.edit('planApprovalGuard', text) }}
        onReset={() => { props.resetField('planApprovalGuard') }}
      />
      <ValueField
        id="settings-liangshen-plan-approval-threshold"
        label={t('settings.planApprovalThreshold')}
        hint={t('settings.planApprovalThresholdHint')}
        placeholder="0.5"
        {...fieldProps}
        invalidLabel={t('settings.planApprovalThresholdInvalid')}
        {...state.planApprovalThreshold}
        onEdit={(text) => { props.edit('planApprovalThreshold', text) }}
        onReset={() => { props.resetField('planApprovalThreshold') }}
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
    </PluginSettingsCard>
  )
}
