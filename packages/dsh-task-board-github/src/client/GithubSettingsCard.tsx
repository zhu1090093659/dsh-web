
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { SnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { ConfigForm } from '@deepseek-ai/dsh-client-ui-settings/client'
import { BooleanField, PluginSettingsCard } from './PluginSettingsCard.tsx'
import { CardForm, booleanField, type CardActions, type CardShell, type FieldState as CardFieldState } from './settings-form.ts'
import { GitHubSetupPanel } from './SetupPanel.tsx'
import type { GitHubSetupApi } from './setup-api.ts'
import css from './github.module.css'

export interface GitHubSettings {
  enabled?: boolean
  announceToAgent?: boolean
}

export interface GitHubSettingsCardState extends CardShell {
  enabled: CardFieldState
  announceToAgent: CardFieldState
}

export interface GitHubSettingsCardFace extends CardActions {
  hooks: {
    githubSettingsCard: SnapshotStore<GitHubSettingsCardState>
  }
  setup: GitHubSetupApi
}

export class GithubSettingsCardController {
  private readonly form: CardForm<GitHubSettings>
  private readonly store: SnapshotStore<GitHubSettingsCardState>

  constructor(scope: ConfigForm<GitHubSettings>, private readonly setup: GitHubSetupApi) {
    this.form = new CardForm(scope, [booleanField('enabled'), booleanField('announceToAgent')])
    this.store = this.form.bind(() => this.projection())
  }

  private projection(): GitHubSettingsCardState {
    return {
      ...this.form.shell(),
      enabled: this.form.field('enabled'),
      announceToAgent: this.form.field('announceToAgent'),
    }
  }

  inject(): GitHubSettingsCardFace {
    return { hooks: { githubSettingsCard: this.store }, ...this.form.actions(), setup: this.setup }
  }

  dispose(): void {
    this.form.dispose()
  }
}

export type GitHubSettingsSectionProps =
  PropsRuntime<'task-board.settings.section'>
  & PropsLocale<'task-board-github'>
  & InjectFace<GitHubSettingsCardFace>

export function GitHubSettingsSection(props: GitHubSettingsSectionProps) {
  const { t } = props
  const state = props.useGithubSettingsCard((snapshot: GitHubSettingsCardState) => snapshot)
    // An empty draft inherits the enabled default; only explicit false disables the integration.
  const integrationEnabled = state.enabled.text !== 'false'
  return (
    <PluginSettingsCard
      t={t}
      titleKey="settings.title"
      descriptionKey="settings.description"
      density="nested"
      defaultOpen={false}
      state={state}
      onSave={props.save}
      onDiscard={props.discard}
    >
      <BooleanField
        id="settings-task-board-github-enabled"
        label={t('settings.enabled')}
        hint={t('settings.enabledHintBrief')}
        hintTitle={t('settings.enabledHint')}
        onLabel={t('settings.on')}
        offLabel={t('settings.off')}
        inheritLabel={t('settings.inherit')}
        overriddenLabel={t('settings.overridden')}
        resetLabel={t('settings.reset')}
        invalidLabel={t('settings.invalidValue')}
        disabled={!state.writable}
        {...state.enabled}
        onEdit={(text) => { props.edit('enabled', text) }}
        onReset={() => { props.resetField('enabled') }}
      />
      <BooleanField
        id="settings-task-board-github-announce"
        label={t('settings.announce')}
        hint={t('settings.announceHintBrief')}
        hintTitle={t('settings.announceHint')}
        onLabel={t('settings.on')}
        offLabel={t('settings.off')}
        inheritLabel={t('settings.inherit')}
        overriddenLabel={t('settings.overridden')}
        resetLabel={t('settings.reset')}
        invalidLabel={t('settings.invalidValue')}
        disabled={!state.writable}
        {...state.announceToAgent}
        onEdit={(text) => { props.edit('announceToAgent', text) }}
        onReset={() => { props.resetField('announceToAgent') }}
      />
      {integrationEnabled
        ? <GitHubSetupPanel t={t} api={props.setup} disabled={!state.writable} />
        : <p className={css.sectionHint}>{t('settings.integrationOff')}</p>}
    </PluginSettingsCard>
  )
}
