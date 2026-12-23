/** The profile row owns enabled; duplicating it here would create competing writes. */

import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { SnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { ConfigForm } from '@deepseek-ai/dsh-client-ui-settings/client'
import { BooleanField, PluginSettingsCard } from './PluginSettingsCard.tsx'
import { SquadMark } from './SquadMark.tsx'
import css from './settings-card.module.css'
import { CardForm, booleanField, type CardActions, type CardShell, type FieldState as CardFieldState } from './settings-form.ts'

export interface AgentsSettings {
  announceToAgent?: boolean
  autoOpenTeamLive?: boolean
}

export interface AgentsSettingsCardState extends CardShell {
  announceToAgent: CardFieldState
  autoOpenTeamLive: CardFieldState
}

export interface AgentsSettingsCardFace extends CardActions {
  hooks: {
    agentsSettingsCard: SnapshotStore<AgentsSettingsCardState>
  }
}

export class AgentsSettingsCardController {
  private readonly form: CardForm<AgentsSettings>
  private readonly store: SnapshotStore<AgentsSettingsCardState>

  constructor(scope: ConfigForm<AgentsSettings>) {
    this.form = new CardForm(scope, [booleanField('announceToAgent'), booleanField('autoOpenTeamLive')])
    this.store = this.form.bind(() => this.projection())
  }

  private projection(): AgentsSettingsCardState {
    return {
      ...this.form.shell(),
      announceToAgent: this.form.field('announceToAgent'),
      autoOpenTeamLive: this.form.field('autoOpenTeamLive'),
    }
  }

  inject(): AgentsSettingsCardFace {
    return { hooks: { agentsSettingsCard: this.store }, ...this.form.actions() }
  }

  dispose(): void {
    this.form.dispose()
  }
}

export type AgentsSettingsCardProps =
  PropsRuntime<'web-ui.plugin.item'>
  & PropsLocale<'dsh-agents'>
  & InjectFace<AgentsSettingsCardFace>

export function AgentsSettingsCard(props: AgentsSettingsCardProps) {
  const { t } = props
  const state = props.useAgentsSettingsCard((snapshot: AgentsSettingsCardState) => snapshot)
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
      icon={<SquadMark />}
      defaultOpen={false}
      state={state}
      renderChildrenWhenNotExposed
      hideNotExposedNotice
      onSave={props.save}
      onDiscard={props.discard}
    >
      <div className={css.field}>
        <p className={css.hint}>{t('settings.enabledNote')}</p>
      </div>
      <BooleanField
        id="settings-agents-announce"
        label={t('settings.announceToAgent')}
        hint={t('settings.announceToAgentHint')}
        onLabel={t('settings.on')}
        offLabel={t('settings.off')}
        {...fieldProps}
        {...state.announceToAgent}
        onEdit={(text) => { props.edit('announceToAgent', text) }}
        onReset={() => { props.resetField('announceToAgent') }}
      />
      <BooleanField
        id="settings-agents-auto-open-team-live"
        label={t('settings.autoOpenTeamLive')}
        hint={t('settings.autoOpenTeamLiveHint')}
        onLabel={t('settings.on')}
        offLabel={t('settings.off')}
        {...fieldProps}
        {...state.autoOpenTeamLive}
        onEdit={(text) => { props.edit('autoOpenTeamLive', text) }}
        onReset={() => { props.resetField('autoOpenTeamLive') }}
      />
    </PluginSettingsCard>
  )
}
