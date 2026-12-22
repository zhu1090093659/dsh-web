

import type { ReactNode } from 'react'
import { t } from './locales.ts'
import styles from './usage.module.css'
// TODO: Uncomment PartnerBanner import and render once ModelGo sponsorship payment lands.
// import { PartnerBanner } from './PartnerBanner.tsx'
import { ChoiceField, PluginSettingsCard, ToggleSwitch, ValueField } from './PluginSettingsCard.tsx'
import { POLL_INTERVAL_RANGE, SPEND_CURRENCIES, type UsageSettingsCardFace, type UsageSettingsCardState } from './usage-settings-card.ts'


export function UsagePage(props: { card: UsageSettingsCardState; face: UsageSettingsCardFace; enabled: boolean; children: ReactNode }): ReactNode {
  const { card, face, enabled } = props
  return (
    <ul className={styles.sectionList} data-dsh-plugin="usage">
      <PluginSettingsCard
        t={t}
        titleKey="usage.title"
        titleId="settings-usage-title"
        descriptionKey={enabled ? 'usage.description' : 'usage.disabled'}
        headerAction={card.exposed
          ? (
            <ToggleSwitch
              labelledBy="settings-usage-title"
              checked={enabled}
              disabled={!card.writable}
              onChange={(next) => { face.edit('enabled', String(next)) }}
            />
          )
          : undefined}
        headerOnly={!enabled && !card.failed}
        state={card}
        alwaysOpen
        renderChildrenWhenNotExposed
        hideNotExposedNotice
        onSave={face.save}
        onDiscard={face.discard}
      >
        {/* {enabled ? <PartnerBanner /> : null} */}
        {props.children}
        {card.exposed ? <SettingsRows card={card} face={face} /> : null}
      </PluginSettingsCard>
    </ul>
  )
}


function SettingsRows(props: { card: UsageSettingsCardState; face: UsageSettingsCardFace }): ReactNode {
  const { card, face } = props
  const fieldProps = {
    overriddenLabel: t('settings.overridden'),
    resetLabel: t('settings.reset'),
    invalidLabel: t('settings.invalidNumber'),
    disabled: !card.writable,
  }
  return (
    <section className={styles.settingsGroup} aria-labelledby="settings-usage-display-title" data-dsh-part="settings-rows">
      <h3 className={styles.groupTitle} id="settings-usage-display-title">{t('usage.config.title')}</h3>
      <ValueField
        id="settings-usage-poll-interval"
        label={t('usage.config.pollIntervalSec')}
        hint={t('usage.config.pollIntervalHint')}
        numeric
        range={POLL_INTERVAL_RANGE}
        {...fieldProps}
        {...card.pollIntervalSec}
        onEdit={(text) => { face.edit('pollIntervalSec', text) }}
        onReset={() => { face.resetField('pollIntervalSec') }}
      />
      <ChoiceField
        id="settings-usage-spend-currency"
        label={t('usage.config.spendCurrency')}
        hint={t('usage.config.spendCurrencyHint')}
        inheritLabel={t('settings.inherit')}
        presentation="segment"
        choices={SPEND_CURRENCIES.map(currency => ({ value: currency, label: currency }))}
        {...fieldProps}
        {...card.spendCurrency}
        onEdit={(text) => { face.edit('spendCurrency', text) }}
        onReset={() => { face.resetField('spendCurrency') }}
      />
      {card.spendCurrency.text === 'USD'
        ? (
          <ValueField
            id="settings-usage-cny-per-usd"
            label={t('usage.config.cnyPerUsd')}
            hint={t('usage.config.cnyPerUsdHint')}
            numeric
            {...fieldProps}
            {...card.cnyPerUsd}
            onEdit={(text) => { face.edit('cnyPerUsd', text) }}
            onReset={() => { face.resetField('cnyPerUsd') }}
          />
        )
        : null}
    </section>
  )
}
