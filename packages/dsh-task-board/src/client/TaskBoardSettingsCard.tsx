
import type { InjectFace, PropsLocale, PropsRenderSlots, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { SnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { ConfigForm } from '@deepseek-ai/dsh-client-ui-settings/client'
import { useEffect, useState } from 'react'
import type { TaskBoardModelCatalog, TaskBoardPowerSnapshot } from '../protocol.ts'
import type { TaskBoardExtensionDispatch } from '../core/extension.ts'
import type { ExecutionPresetOption } from '../core/controller.ts'
import { TASK_PERMISSIONS } from '../core/tasks.ts'
import { parseModelRoute, type ModelCatalogView } from '../core/model-catalog.ts'
import { CardDefaultPresetField } from './CardDefaultPresetField.tsx'
import { PluginSettingsCard, BooleanField, ChoiceField, ValueField } from './PluginSettingsCard.tsx'
import { HelpHint } from './HelpHint.tsx'
import {
  modelChoiceRows,
  modelOptionsFromCatalog,
  reasoningEffortsFor,
  reasoningHintKey,
  reasoningPickerEnabled,
  reconcileReasoningEffort,
} from './board/model-options.ts'
import { SUBTASK_DEPTH_MAX, SUBTASK_DEPTH_MIN, resolveParentDispatchPreset } from '../core/subtask.ts'
import { SESSION_POLL_MAX_SECONDS, SESSION_POLL_MIN_SECONDS } from '../core/poll-cadence.ts'
import { RUN_LAUNCH_WIDTH_MAX, RUN_LAUNCH_WIDTH_MIN } from '../core/launch-width.ts'
import {
  CardForm,
  booleanField,
  choiceField,
  textField,
  type CardActions,
  type CardShell,
  type FieldSpec,
  type FieldState as CardFieldState,
} from './settings-form.ts'
import type { TaskBoardKey } from './locales.ts'
import settingsCss from './board-settings.module.css'

const SUBTASK_DEPTH_CHOICES: readonly string[] = Array.from(
  { length: SUBTASK_DEPTH_MAX - SUBTASK_DEPTH_MIN + 1 },
  (_, index) => String(SUBTASK_DEPTH_MIN + index),
)

function sessionPollField(): FieldSpec {
  return {
    field: 'sessionPollSeconds',
    entry: 'type',
    format: value => typeof value === 'number' && Number.isInteger(value) ? String(value) : '',
    parse: (text) => {
      const trimmed = text.trim()
      if (trimmed === '') return { kind: 'clear' }
      if (!/^\d+$/.test(trimmed)) return undefined
      const seconds = Number(trimmed)
      return seconds >= SESSION_POLL_MIN_SECONDS && seconds <= SESSION_POLL_MAX_SECONDS
        ? { kind: 'set', value: seconds }
        : undefined
    },
  }
}

function subtaskDepthField(): FieldSpec {
  return {
    field: 'maxSubtaskDepth',
    entry: 'pick',
    format: value => typeof value === 'number' && Number.isInteger(value) ? String(value) : '',
    parse: (text) => {
      const trimmed = text.trim()
      if (trimmed === '') return { kind: 'clear' }
      return SUBTASK_DEPTH_CHOICES.includes(trimmed) ? { kind: 'set', value: Number(trimmed) } : undefined
    },
  }
}

function runLaunchWidthField(): FieldSpec {
  return {
    field: 'runLaunchWidth',
    entry: 'type',
    format: value => typeof value === 'number' && Number.isInteger(value) ? String(value) : '',
    parse: (text) => {
      const trimmed = text.trim()
      if (trimmed === '') return { kind: 'clear' }
      if (!/^\d+$/.test(trimmed)) return undefined
      const width = Number(trimmed)
      return width >= RUN_LAUNCH_WIDTH_MIN && width <= RUN_LAUNCH_WIDTH_MAX
        ? { kind: 'set', value: width }
        : undefined
    },
  }
}

function parentDispatchPresetField(): FieldSpec {
  return {
    field: 'parentDispatchPreset',
    entry: 'type',
    format: value => resolveParentDispatchPreset(typeof value === 'string' ? value : undefined),
    parse: (text) => {
      const trimmed = text.trim()
      return trimmed === '' ? { kind: 'clear' } : { kind: 'set', value: trimmed }
    },
  }
}

function spendBudgetField(): FieldSpec {
  return {
    field: 'spendBudgetTokens',
    entry: 'type',
    format: value => typeof value === 'number' && Number.isInteger(value) ? String(value) : '',
    parse: (text) => {
      const trimmed = text.trim()
      if (trimmed === '') return { kind: 'clear' }
      if (!/^\d+$/.test(trimmed)) return undefined
      return { kind: 'set', value: Number(trimmed) }
    },
  }
}

function modelRouteField(field: string): FieldSpec {
  return {
    field,
    entry: 'pick',
    format: value => typeof value === 'string' ? value : '',
    parse: (text) => {
      const trimmed = text.trim()
      if (trimmed === '') return { kind: 'clear' }
      return parseModelRoute(trimmed) === undefined ? undefined : { kind: 'set', value: trimmed }
    },
  }
}

export interface TaskBoardSettings {
  enabled?: boolean
  homeSummaryEnabled?: boolean
  announceToAgent?: boolean
  preventIdleSleep?: boolean
  trustForwardedProxy?: boolean
  maxSubtaskDepth?: number
  sessionPollSeconds?: number
  parentDispatchPreset?: string
  runLaunchWidth?: number
  spendBudgetTokens?: number
  cardDefaultMode?: string
  cardDefaultPermission?: string
  cardDefaultModel?: string
  cardDefaultReasoningEffort?: string
}

export interface TaskBoardSettingsCardState extends CardShell {
  enabled: CardFieldState
  homeSummaryEnabled: CardFieldState
  announceToAgent: CardFieldState
  preventIdleSleep: CardFieldState
  trustForwardedProxy: CardFieldState
  maxSubtaskDepth: CardFieldState
  sessionPollSeconds: CardFieldState
  parentDispatchPreset: CardFieldState
  runLaunchWidth: CardFieldState
  spendBudgetTokens: CardFieldState
  cardDefaultMode: CardFieldState
  cardDefaultPermission: CardFieldState
  cardDefaultModel: CardFieldState
  cardDefaultReasoningEffort: CardFieldState
  presets?: readonly ExecutionPresetOption[]
}

export interface TaskBoardSettingsCardFace extends CardActions {
  hooks: {
    taskBoardSettingsCard: SnapshotStore<TaskBoardSettingsCardState>
  }
  dispatch: TaskBoardExtensionDispatch
}

export class TaskBoardSettingsCardController {
  private readonly form: CardForm<TaskBoardSettings>
  private readonly store: SnapshotStore<TaskBoardSettingsCardState>
  private presets: readonly ExecutionPresetOption[] | undefined

  constructor(scope: ConfigForm<TaskBoardSettings>, private readonly dispatch: TaskBoardExtensionDispatch) {
    this.form = new CardForm(scope, [
      booleanField('enabled'),
      booleanField('homeSummaryEnabled'),
      booleanField('announceToAgent'),
      booleanField('preventIdleSleep'),
      booleanField('trustForwardedProxy'),
      subtaskDepthField(),
      sessionPollField(),
      parentDispatchPresetField(),
      runLaunchWidthField(),
      spendBudgetField(),
      textField('cardDefaultMode', 'pick'),
      choiceField('cardDefaultPermission', TASK_PERMISSIONS),
      modelRouteField('cardDefaultModel'),
      textField('cardDefaultReasoningEffort', 'pick'),
    ])
    this.store = this.form.bind(() => this.projection())
  }

  private projection(): TaskBoardSettingsCardState {
    return {
      ...this.form.shell(),
      enabled: this.form.field('enabled'),
      homeSummaryEnabled: this.form.field('homeSummaryEnabled'),
      announceToAgent: this.form.field('announceToAgent'),
      preventIdleSleep: this.form.field('preventIdleSleep'),
      trustForwardedProxy: this.form.field('trustForwardedProxy'),
      maxSubtaskDepth: this.form.field('maxSubtaskDepth'),
      sessionPollSeconds: this.form.field('sessionPollSeconds'),
      parentDispatchPreset: this.form.field('parentDispatchPreset'),
      runLaunchWidth: this.form.field('runLaunchWidth'),
      spendBudgetTokens: this.form.field('spendBudgetTokens'),
      cardDefaultMode: this.form.field('cardDefaultMode'),
      cardDefaultPermission: this.form.field('cardDefaultPermission'),
      cardDefaultModel: this.form.field('cardDefaultModel'),
      cardDefaultReasoningEffort: this.form.field('cardDefaultReasoningEffort'),
      ...(this.presets === undefined ? {} : { presets: this.presets }),
    }
  }

  /** Publishes the late runtime roster without blocking saves when no roster exists. */
  setPresetRoster(presets: readonly ExecutionPresetOption[]): void {
    this.presets = presets
    this.store.set(this.projection())
  }

  inject(): TaskBoardSettingsCardFace {
    return { hooks: { taskBoardSettingsCard: this.store }, ...this.form.actions(), dispatch: this.dispatch }
  }

  dispose(): void {
    this.form.dispose()
  }
}

export type TaskBoardSettingsCardProps =
  PropsRuntime<'web-ui.plugin.item'>
  & PropsLocale<'task-board'>
  & InjectFace<TaskBoardSettingsCardFace>
  & PropsRenderSlots<'task-board.settings.section'>

function BoardMark() {
  return (
    <svg width="18" height="18" viewBox="0 0 18 18" fill="none" aria-hidden="true">
      <rect x="2.2" y="2.6" width="3.9" height="12.8" rx="1.95" fill="currentColor" />
      <rect x="7.05" y="2.6" width="3.9" height="7.6" rx="1.95" fill="currentColor" />
      <rect x="11.9" y="2.6" width="3.9" height="10.2" rx="1.95" fill="currentColor" />
    </svg>
  )
}

export function TaskBoardSettingsCard(props: TaskBoardSettingsCardProps) {
  const { t, renderSlot, dispatch } = props
  const state = props.useTaskBoardSettingsCard(snapshot => snapshot)
  const disabled = !state.writable
  const [power, setPower] = useState<TaskBoardPowerSnapshot | undefined>()
  const [modelCatalog, setModelCatalog] = useState<TaskBoardModelCatalog | undefined>()
  useEffect(() => {
    // The SSE channel already carries power on every real change and pushes
    // one frame on subscribe; polling the full /state snapshot every 5 s
    // re-cloned and re-serialized the whole ledger server-side for one field.
    let live = true
    void fetch('api/task-board/model-catalog')
      .then(r => r.ok ? r.json() : undefined)
      .then((data: TaskBoardModelCatalog | undefined) => {
        if (data?.catalog && live) setModelCatalog(data)
      })
      .catch(() => {})
    const events = new EventSource('api/task-board/events')
    events.onmessage = (message: MessageEvent<string>): void => {
      try {
        const frame = JSON.parse(message.data) as { power?: TaskBoardPowerSnapshot }
        if (frame.power !== undefined && live) setPower(frame.power)
      } catch {
      }
    }
    return () => { live = false; events.close() }
  }, [])
  const catalog: ModelCatalogView = modelCatalog?.catalog ?? { groups: [] }
  const fieldProps = {
    overriddenLabel: t('settings.overridden'),
    resetLabel: t('settings.reset'),
    invalidLabel: t('settings.invalidNumber'),
    disabled,
  }
  const defaultModels = modelOptionsFromCatalog(catalog)
  const defaultModel = state.cardDefaultModel.text
  const defaultEffortChoices = reasoningEffortsFor(defaultModels, defaultModel)
    .map(effort => ({ value: effort, label: effort }))
  const dropUnhonouredEffort = (nextModel: string): void => {
    const current = state.cardDefaultReasoningEffort.text
    const kept = reconcileReasoningEffort(defaultModels, nextModel, current)
    if (kept !== current) props.edit('cardDefaultReasoningEffort', kept)
  }
  const nestedShell: CardShell = {
    available: true,
    exposed: true,
    writable: state.writable,
    dirty: false,
    invalid: state.invalid,
    saving: state.saving,
    failed: false,
  }
  return (
    <PluginSettingsCard
      t={t}
      titleKey="settings.title"
      descriptionKey="settings.description"
      icon={<BoardMark />}
      defaultOpen={false}
      state={state}
      renderChildrenWhenNotExposed
      hideNotExposedNotice
      onSave={props.save}
      onDiscard={props.discard}
    >
      {}
      <ul className={settingsCss.nestedCards}>
        <PluginSettingsCard
          t={t}
          density="nested"
          titleKey="settings.enabledTopic"
          descriptionKey="settings.enabledCardHint"
          defaultOpen={false}
          hideFooter
          state={nestedShell}
          onSave={props.save}
          onDiscard={props.discard}
        >
          <BooleanField
            id="settings-task-board-enabled"
            label={t('settings.enabled')}
            hint={t('settings.enabledHintBrief')}
            hintTitle={t('settings.enabledHint')}
            inheritLabel={t('settings.inherit')}
            onLabel={t('settings.on')}
            offLabel={t('settings.off')}
            {...fieldProps}
            {...state.enabled}
            onEdit={(text) => { props.edit('enabled', text) }}
            onReset={() => { props.resetField('enabled') }}
          />
          <BooleanField
            id="settings-task-board-home-summary"
            label={t('settings.homeSummaryEnabled')}
            hint={t('settings.homeSummaryEnabledHintBrief')}
            hintTitle={t('settings.homeSummaryEnabledHint')}
            inheritLabel={t('settings.inherit')}
            onLabel={t('settings.on')}
            offLabel={t('settings.off')}
            {...fieldProps}
            {...state.homeSummaryEnabled}
            text={state.homeSummaryEnabled.text || 'false'}
            onEdit={(text) => { props.edit('homeSummaryEnabled', text) }}
            onReset={() => { props.resetField('homeSummaryEnabled') }}
          />
          <BooleanField
            id="settings-task-board-announce"
            label={t('settings.announceToAgent')}
            hint={t('settings.announceToAgentHintBrief')}
            hintTitle={t('settings.announceToAgentHint')}
            inheritLabel={t('settings.inherit')}
            onLabel={t('settings.on')}
            offLabel={t('settings.off')}
            {...fieldProps}
            {...state.announceToAgent}
            onEdit={(text) => { props.edit('announceToAgent', text) }}
            onReset={() => { props.resetField('announceToAgent') }}
          />
          <BooleanField
            id="settings-task-board-prevent-idle-sleep"
            label={t('settings.preventIdleSleep')}
            hint={t('settings.preventIdleSleepHintBrief')}
            hintTitle={t('settings.preventIdleSleepHint')}
            inheritLabel={t('settings.inherit')}
            onLabel={t('settings.on')}
            offLabel={t('settings.off')}
            {...fieldProps}
            {...state.preventIdleSleep}
            onEdit={(text) => { props.edit('preventIdleSleep', text) }}
            onReset={() => { props.resetField('preventIdleSleep') }}
          />
          <BooleanField
            id="settings-task-board-trust-forwarded-proxy"
            label={t('settings.trustForwardedProxy')}
            hint={t('settings.trustForwardedProxyHintBrief')}
            hintTitle={t('settings.trustForwardedProxyHint')}
            inheritLabel={t('settings.inherit')}
            onLabel={t('settings.on')}
            offLabel={t('settings.off')}
            {...fieldProps}
            {...state.trustForwardedProxy}
            onEdit={(text) => { props.edit('trustForwardedProxy', text) }}
            onReset={() => { props.resetField('trustForwardedProxy') }}
          />
          <ValueField
            id="settings-task-board-session-poll"
            label={t('settings.sessionPollSeconds')}
            hint={t('settings.sessionPollSecondsHintBrief')}
            hintTitle={t('settings.sessionPollSecondsHint')}
            numeric
            range={{ min: SESSION_POLL_MIN_SECONDS, max: SESSION_POLL_MAX_SECONDS, step: 1 }}
            {...fieldProps}
            {...state.sessionPollSeconds}
            onEdit={(text) => { props.edit('sessionPollSeconds', text) }}
            onReset={() => { props.resetField('sessionPollSeconds') }}
          />
          <ChoiceField
            id="settings-task-board-subtask-depth"
            label={t('settings.maxSubtaskDepth')}
            hint={t('settings.maxSubtaskDepthHintBrief')}
            hintTitle={t('settings.maxSubtaskDepthHint')}
            inheritLabel={t('settings.inherit')}
            choices={SUBTASK_DEPTH_CHOICES.map(value => ({
              value,
              label: t('settings.maxSubtaskDepthOption', { depth: value }),
            }))}
            {...fieldProps}
            {...state.maxSubtaskDepth}
            onEdit={(text) => { props.edit('maxSubtaskDepth', text) }}
            onReset={() => { props.resetField('maxSubtaskDepth') }}
          />
          <ValueField
            id="settings-task-board-parent-dispatch-preset"
            label={t('settings.parentDispatchPreset')}
            hint={t('settings.parentDispatchPresetHintBrief')}
            hintTitle={t('settings.parentDispatchPresetHint')}
            {...fieldProps}
            {...state.parentDispatchPreset}
            onEdit={(text) => { props.edit('parentDispatchPreset', text) }}
            onReset={() => { props.resetField('parentDispatchPreset') }}
          />
          <ValueField
            id="settings-task-board-run-launch-width"
            label={t('settings.runLaunchWidth')}
            hint={t('settings.runLaunchWidthHintBrief')}
            hintTitle={t('settings.runLaunchWidthHint')}
            numeric
            range={{ min: RUN_LAUNCH_WIDTH_MIN, max: RUN_LAUNCH_WIDTH_MAX, step: 1 }}
            {...fieldProps}
            {...state.runLaunchWidth}
            onEdit={(text) => { props.edit('runLaunchWidth', text) }}
            onReset={() => { props.resetField('runLaunchWidth') }}
          />
          <ValueField
            id="settings-task-board-spend-budget"
            label={t('settings.spendBudgetTokens')}
            hint={t('settings.spendBudgetTokensHintBrief')}
            hintTitle={t('settings.spendBudgetTokensHint')}
            numeric
            {...fieldProps}
            {...state.spendBudgetTokens}
            onEdit={(text) => { props.edit('spendBudgetTokens', text) }}
            onReset={() => { props.resetField('spendBudgetTokens') }}
          />
        </PluginSettingsCard>

        {}
        <PluginSettingsCard
          t={t}
          density="nested"
          titleKey="settings.cardDefaultsTitle"
          descriptionKey="settings.cardDefaultsCardBrief"
          descriptionTitleKey="settings.cardDefaultsCardHint"
          defaultOpen={false}
          hideFooter
          state={nestedShell}
          onSave={props.save}
          onDiscard={props.discard}
        >
          <CardDefaultPresetField
            id="settings-task-board-card-default-mode"
            label={t('new.agentPreset')}
            hint={t('settings.cardDefaultModeHintBrief')}
            hintTitle={t('settings.cardDefaultModeHint')}
            presets={state.presets}
            {...fieldProps}
            {...state.cardDefaultMode}
            onEdit={(text) => { props.edit('cardDefaultMode', text) }}
            onReset={() => { props.resetField('cardDefaultMode') }}
          />
          <ChoiceField
            id="settings-task-board-card-default-permission"
            label={t('new.permission')}
            hint={t('settings.cardDefaultPermissionHintBrief')}
            hintTitle={t('settings.cardDefaultPermissionHint')}
            inheritLabel={t('exec.permission.default')}
            choices={TASK_PERMISSIONS.map(id => ({ value: id, label: t(`exec.permission.${id}` as TaskBoardKey) }))}
            {...fieldProps}
            {...state.cardDefaultPermission}
            onEdit={(text) => { props.edit('cardDefaultPermission', text) }}
            onReset={() => { props.resetField('cardDefaultPermission') }}
          />
          <ChoiceField
            id="settings-task-board-card-default-model"
            label={t('new.model')}
            hint={t('settings.cardDefaultModelHintBrief')}
            hintTitle={t('settings.cardDefaultModelHint')}
            inheritLabel={t('exec.model.default')}
            choices={modelChoiceRows(defaultModels)}
            {...fieldProps}
            {...state.cardDefaultModel}
            onEdit={(text) => {
              props.edit('cardDefaultModel', text)
              dropUnhonouredEffort(text)
            }}
            onReset={() => {
              props.resetField('cardDefaultModel')
              dropUnhonouredEffort('')
            }}
          />
          <ChoiceField
            id="settings-task-board-card-default-effort"
            label={t('exec.reasoning')}
            hint={t(reasoningHintKey(defaultModels, defaultModel))}
            inheritLabel={t('exec.reasoning.inherit')}
            choices={defaultEffortChoices}
            {...fieldProps}
            {...state.cardDefaultReasoningEffort}
            disabled={disabled || !reasoningPickerEnabled(defaultModels, defaultModel)}
            onEdit={(text) => { props.edit('cardDefaultReasoningEffort', text) }}
            onReset={() => { props.resetField('cardDefaultReasoningEffort') }}
          />
        </PluginSettingsCard>

        {/* Provider sections: a family extension contributes its own nested
            settings card into this list through the seat this card declares —
            the family provider extension is the one that does. Each
            contributed card keeps its own chrome and save row, and an empty
            seat draws nothing. */}
        {renderSlot('task-board.settings.section', { dispatch })}
      </ul>
      {/* Live power facts as label/value rows; the battery caveat rides on the
          block label's help bubble and never crowds the facts or error line. */}
      <div className={settingsCss.power}>
        <dl className={settingsCss.powerFacts}>
          <dt className={settingsCss.powerTerm}>{t('settings.powerPlatform')}</dt>
          <dd className={settingsCss.powerValue}>{power?.platform ?? t('settings.powerUnknown')}</dd>
          <dt className={settingsCss.powerTerm}>
            <span className={settingsCss.powerTermLabel}>
              {t('settings.powerPhase')}
              <HelpHint content={t('settings.powerBoundary')} label={`? ${t('settings.powerPhase')}`} maxWidth={320} />
            </span>
          </dt>
          <dd className={settingsCss.powerValue}>{power?.phase ?? t('settings.powerUnknown')}</dd>
          <dt className={settingsCss.powerTerm}>{t('settings.powerRunning')}</dt>
          <dd className={settingsCss.powerValue}>{String(power?.runningSessions ?? 0)}</dd>
          <dt className={settingsCss.powerTerm}>{t('settings.powerSchedules')}</dt>
          <dd className={settingsCss.powerValue}>{String(power?.armedSchedules ?? 0)}</dd>
        </dl>
        {power?.lastError !== undefined && (
          <p className={settingsCss.powerError}>{t('settings.powerError', { error: power.lastError })}</p>
        )}
      </div>
    </PluginSettingsCard>
  )
}
