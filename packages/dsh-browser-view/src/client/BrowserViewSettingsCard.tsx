import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { ConfigForm } from '@deepseek-ai/dsh-client-ui-settings/client'
import type { SnapshotStore } from '@deepseek-ai/dsh-client-store'
import { PluginSettingsCard, BooleanField, ValueField } from './PluginSettingsCard.tsx'
import { CardForm, booleanField, numberField, textField, type CardActions, type CardShell, type FieldState } from './settings-form.ts'
import { createServedEntryForm } from './settings-entry-form.ts'
import { BrowserViewGuideGlyph } from './guide-icon.tsx'

export interface BrowserViewSettings {
  realBrowserEnabled?: boolean
  cdpEndpoint?: string
  idleCloseDays?: number
  exposeDebugTools?: boolean
}

export interface BrowserViewSettingsCardState extends CardShell {
  realBrowserEnabled: FieldState
  cdpEndpoint: FieldState
  idleCloseDays: FieldState
  exposeDebugTools: FieldState
}

export interface BrowserViewSettingsCardFace extends CardActions {
  hooks: {
    browserViewSettingsCard: SnapshotStore<BrowserViewSettingsCardState>
  }
}

export function bindBrowserViewSettingsForm(ctx: ClientContext): ConfigForm<BrowserViewSettings> {
  return createServedEntryForm<BrowserViewSettings>({
    forms: ctx.configForms,
    entryIds: ['web-ui-browser-view', 'ui-browser-view', 'browser-view'],
  })

}

export class BrowserViewSettingsCardController {
  private readonly form: CardForm<BrowserViewSettings>
  private readonly store: SnapshotStore<BrowserViewSettingsCardState>

  constructor(scope: ConfigForm<BrowserViewSettings>) {
    this.form = new CardForm(scope, [
      booleanField('realBrowserEnabled'),
      textField('cdpEndpoint'),
      numberField('idleCloseDays', { integer: true, min: 0 }),
      booleanField('exposeDebugTools'),
    ])
    this.store = this.form.bind(() => this.projection())
  }

  private projection(): BrowserViewSettingsCardState {
    return {
      ...this.form.shell(),
      realBrowserEnabled: this.form.field('realBrowserEnabled'),
      cdpEndpoint: this.form.field('cdpEndpoint'),
      idleCloseDays: this.form.field('idleCloseDays'),
      exposeDebugTools: this.form.field('exposeDebugTools'),
    }
  }

  inject(): BrowserViewSettingsCardFace {
    return { hooks: { browserViewSettingsCard: this.store }, ...this.form.actions() }
  }

  dispose(): void {
    this.form.dispose()
  }
}

export type BrowserViewSettingsCardProps =
  PropsRuntime<'web-ui.plugin.item'>
  & PropsLocale<'browser-view'>
  & InjectFace<BrowserViewSettingsCardFace>

export function BrowserViewSettingsCard(props: BrowserViewSettingsCardProps) {
  const { t } = props
  const state = props.useBrowserViewSettingsCard(snapshot => snapshot)
  const shared = {
    overriddenLabel: t('settings.overridden'),
    resetLabel: t('settings.reset'),
    invalidLabel: t('settings.invalidValue'),
    disabled: !state.writable,
  }
  return (
    <PluginSettingsCard
      t={t}
      titleKey="settings.title"
      descriptionKey="settings.description"
      icon={<BrowserViewGuideGlyph size={18} />}
      defaultOpen={false}
      state={state}
      onSave={props.save}
      onDiscard={props.discard}
    >
      <BooleanField
        id="settings-browser-view-real"
        label={t('settings.enabled')}
        hint={t('settings.enabledHint')}
        inheritLabel={t('settings.inherit')}
        onLabel={t('settings.on')}
        offLabel={t('settings.off')}
        {...shared}
        {...state.realBrowserEnabled}
        onEdit={(text) => { props.edit('realBrowserEnabled', text) }}
        onReset={() => { props.resetField('realBrowserEnabled') }}
      />
      <ValueField
        id="settings-browser-view-endpoint"
        label={t('settings.cdpEndpoint')}
        hint={t('settings.cdpEndpointHint')}
        placeholder="http://127.0.0.1:9222"
        {...shared}
        {...state.cdpEndpoint}
        onEdit={(text) => { props.edit('cdpEndpoint', text) }}
        onReset={() => { props.resetField('cdpEndpoint') }}
      />
      <ValueField
        id="settings-browser-view-idle-days"
        label={t('settings.idleCloseDays')}
        hint={t('settings.idleCloseDaysHint')}
        placeholder="3"
        numeric
        {...shared}
        {...state.idleCloseDays}
        onEdit={(text) => { props.edit('idleCloseDays', text) }}
        onReset={() => { props.resetField('idleCloseDays') }}
      />
      <BooleanField
        id="settings-browser-view-debug-tools"
        label={t('settings.exposeDebugTools')}
        hint={t('settings.exposeDebugToolsHint')}
        inheritLabel={t('settings.inherit')}
        onLabel={t('settings.on')}
        offLabel={t('settings.off')}
        {...shared}
        {...state.exposeDebugTools}
        onEdit={(text) => { props.edit('exposeDebugTools', text) }}
        onReset={() => { props.resetField('exposeDebugTools') }}
      />
    </PluginSettingsCard>
  )
}
