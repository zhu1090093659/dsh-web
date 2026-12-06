

import type { ConfigForm } from '@deepseek-ai/dsh-client-ui-settings/client'
import type { SnapshotStore } from '@deepseek-ai/dsh-client-store'
import { CardForm, booleanField, choiceField, numberField, type CardActions, type CardShell, type FieldState } from './settings-form.ts'


export interface UsageSettings {
  enabled?: boolean
  pollIntervalSec?: number

  spendCurrency?: 'CNY' | 'USD'

  cnyPerUsd?: number
}


export const SPEND_CURRENCIES = ['CNY', 'USD'] as const


export const POLL_INTERVAL_RANGE = { min: 30, max: 3600, step: 10 }


export interface UsageSettingsCardState extends CardShell {
  enabled: FieldState
  pollIntervalSec: FieldState
  spendCurrency: FieldState
  cnyPerUsd: FieldState
}


export interface UsageSettingsCardFace extends CardActions {
  store: SnapshotStore<UsageSettingsCardState>
}


export class UsageSettingsCardController {
  private readonly form: CardForm<UsageSettings>
  private readonly store: SnapshotStore<UsageSettingsCardState>


  constructor(scope: ConfigForm<UsageSettings>) {
    this.form = new CardForm(scope, [
      booleanField('enabled'),
      numberField('pollIntervalSec', { integer: true, min: POLL_INTERVAL_RANGE.min }),
      choiceField('spendCurrency', SPEND_CURRENCIES),
      numberField('cnyPerUsd', { min: 0.01 }),
    ])
    this.store = this.form.bind(() => ({
      ...this.form.shell(),
      enabled: this.form.field('enabled'),
      pollIntervalSec: this.form.field('pollIntervalSec'),
      spendCurrency: this.form.field('spendCurrency'),
      cnyPerUsd: this.form.field('cnyPerUsd'),
    }))
  }


  inject(): UsageSettingsCardFace {
    return { store: this.store, ...this.form.actions() }
  }


  dispose(): void {
    this.form.dispose()
  }
}
