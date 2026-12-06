/**
 * Volatile fields bind the next run without a restart through the family card's staged form.
 */
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { SnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { ConfigForm } from '@deepseek-ai/dsh-client-ui-settings/client'
import { BooleanField, ChoiceField, PluginSettingsCard, ValueField } from '../PluginSettingsCard.tsx'
import {
  booleanField,
  CardForm,
  choiceField,
  numberField,
  textField,
  type CardActions,
  type CardShell,
  type FieldSpec,
  type FieldState,
} from '../settings-form.ts'
import { validateCustomTemplate } from '../../core/adapters/index.ts'
import { HOST_ALIAS_RE, SSH_AGENT_KINDS, type SshAgentKind, type SshExecutionMode } from '../../core/target.ts'
import type { TaskBoardSshKey } from '../locales.ts'
import css from '../ssh.module.css'

export const OVERRIDE_AGENTS: readonly SshAgentKind[] = ['dsh', 'claude', 'codex']

export interface SshAgentCommandRow {
  kind: SshAgentKind
  /**
   * Start template; `{prompt_file}` is required.
   */
  command: string
  /**
   * Resume template is preserved because this card does not edit it.
   */
  resumeCommand?: string
}

export interface SshSettings {
  enabled?: boolean
  defaultHost?: string
  defaultMode?: SshExecutionMode
  defaultAgent?: SshAgentKind
  perHostCap?: number
  agentCommands?: SshAgentCommandRow[]
}

export interface SshSettingsCardState extends CardShell {
  enabled: FieldState
  defaultHost: FieldState
  defaultMode: FieldState
  defaultAgent: FieldState
  perHostCap: FieldState
  agentCommands: FieldState
}

export interface SshSettingsCardFace extends CardActions {
  hooks: {
    sshSettingsCard: SnapshotStore<SshSettingsCardState>
  }
}

/**
 * Client cap bounds restate the host normalization because the browser cannot import
 * the host half; tests pin both copies together.
 */
export const HOST_CAP = { min: 1, max: 16, step: 1, fallback: 2 } as const

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function readAgentRows(value: unknown): SshAgentCommandRow[] {
  if (!Array.isArray(value)) return []
  const rows: SshAgentCommandRow[] = []
  for (const entry of value) {
    if (!isPlainObject(entry)) continue
    const kind = SSH_AGENT_KINDS.find(candidate => candidate === entry.kind)
    const command = typeof entry.command === 'string' ? entry.command : ''
    if (kind === undefined || command.trim() === '') continue
    const row: SshAgentCommandRow = { kind, command }
    if (typeof entry.resumeCommand === 'string' && entry.resumeCommand.trim() !== '') row.resumeCommand = entry.resumeCommand
    rows.push(row)
  }
  return rows
}

export function parseAgentRowsText(text: string): SshAgentCommandRow[] {
  if (text.trim() === '') return []
  try {
    return readAgentRows(JSON.parse(text))
  } catch {
    return []
  }
}

/**
 * Clearing a template removes the row so the built-in command line applies again.
 */
export function withAgentCommand(text: string, kind: SshAgentKind, command: string): string {
  const existing = parseAgentRowsText(text)
  const previous = existing.find(row => row.kind === kind)
  const rest = existing.filter(row => row.kind !== kind)
  if (command.trim() !== '') {
    rest.push({
      kind,
      command,
      ...(previous?.resumeCommand === undefined ? {} : { resumeCommand: previous.resumeCommand }),
    })
  }
  const knownOrder = OVERRIDE_AGENTS
    .map(candidate => rest.find(row => row.kind === candidate))
    .filter((row): row is SshAgentCommandRow => row !== undefined)
  // Preserve non-form rows such as `custom` already stored in settings.
  const extra = rest.filter(row => !OVERRIDE_AGENTS.includes(row.kind))
  const ordered = [...knownOrder, ...extra]
  return ordered.length === 0 ? '' : JSON.stringify(ordered)
}

/**
 * Empty clears the inherited default; otherwise the alias must match dsh-ssh grammar.
 */
function defaultHostField(): FieldSpec {
  const base = textField('defaultHost')
  return {
    ...base,
    parse: text => {
      const trimmed = text.trim()
      if (trimmed === '') return { kind: 'clear' }
      return HOST_ALIAS_RE.test(trimmed) ? { kind: 'set', value: trimmed } : undefined
    },
  }
}

/**
 * Invalid command drafts stay unwritten and surface as unacceptable values through
 * the card's form.
 */
function agentCommandsField(): FieldSpec {
  return {
    field: 'agentCommands',
    entry: 'type',
    format: value => {
      const rows = readAgentRows(value)
      return rows.length === 0 ? '' : JSON.stringify(rows)
    },
    parse: text => {
      if (text.trim() === '') return { kind: 'clear' }
      const rows = parseAgentRowsText(text)
      if (rows.length === 0) return { kind: 'clear' }
      for (const row of rows) {
        if (validateCustomTemplate(row.command) !== undefined) return undefined
        if (row.resumeCommand !== undefined && validateCustomTemplate(row.resumeCommand) !== undefined) return undefined
      }
      return { kind: 'set', value: rows }
    },
  }
}

export class SshSettingsCardController {
  private readonly form: CardForm<SshSettings>
  private readonly store: SnapshotStore<SshSettingsCardState>

  constructor(scope: ConfigForm<SshSettings>) {
    this.form = new CardForm(scope, [
      booleanField('enabled'),
      defaultHostField(),
      choiceField('defaultMode', ['direct', 'proxy']),
      choiceField('defaultAgent', [...SSH_AGENT_KINDS]),
      numberField('perHostCap', { integer: true, min: HOST_CAP.min, max: HOST_CAP.max }),
      agentCommandsField(),
    ])
    this.store = this.form.bind(() => this.projection())
  }

  private projection(): SshSettingsCardState {
    return {
      ...this.form.shell(),
      enabled: this.form.field('enabled'),
      defaultHost: this.form.field('defaultHost'),
      defaultMode: this.form.field('defaultMode'),
      defaultAgent: this.form.field('defaultAgent'),
      perHostCap: this.form.field('perHostCap'),
      agentCommands: this.form.field('agentCommands'),
    }
  }

  inject(): SshSettingsCardFace {
    return { hooks: { sshSettingsCard: this.store }, ...this.form.actions() }
  }

  dispose(): void {
    this.form.dispose()
  }
}

export type SshSettingsSectionProps =
  PropsRuntime<'task-board.settings.section'>
  & PropsLocale<'task-board-ssh'>
  & InjectFace<SshSettingsCardFace>

function agentCommandHint(kind: SshAgentKind): TaskBoardSshKey {
  if (kind === 'claude') return 'settings.agentCommandHint.claude'
  if (kind === 'codex') return 'settings.agentCommandHint.codex'
  return 'settings.agentCommandHint.dsh'
}

export function SshSettingsSection(props: SshSettingsSectionProps) {
  const { t: translate } = props
  const label = (key: TaskBoardSshKey): string => translate(key)
  const agentName = (kind: SshAgentKind): string => label(`detail.agent.${kind}`)
  const modeName = (mode: SshExecutionMode): string => label(mode === 'direct' ? 'detail.mode.direct' : 'detail.mode.proxy')
  const state = props.useSshSettingsCard((snapshot: SshSettingsCardState) => snapshot)
  const enabled = state.enabled.text !== 'false'
  const fieldCopy = {
    overriddenLabel: label('settings.overridden'),
    resetLabel: label('settings.reset'),
    invalidLabel: label('settings.invalidValue'),
    disabled: !state.writable,
  }
  const rows = parseAgentRowsText(state.agentCommands.text)
  return (
    <PluginSettingsCard
      t={translate}
      titleKey="settings.title"
      descriptionKey="settings.description"
      density="nested"
      defaultOpen={false}
      state={state}
      onSave={props.save}
      onDiscard={props.discard}
    >
      <BooleanField
        id="settings-task-board-ssh-enabled"
        label={label('settings.enabled')}
        hint={label('settings.enabledConsequence')}
        hintTitle={label('settings.enabledHint')}
        onLabel={label('settings.on')}
        offLabel={label('settings.offLabel')}
        inheritLabel={label('settings.inherit')}
        {...fieldCopy}
        {...state.enabled}
        onEdit={text => props.edit('enabled', text)}
        onReset={() => props.resetField('enabled')}
      />
      {enabled
        ? (
            <>
              <div className={css.quietField}>
              <ChoiceField
                id="settings-task-board-ssh-mode"
                label={label('settings.defaultMode')}
                hint=""
                presentation="segment"
                inheritLabel={label('settings.inherit')}
                choices={[
                  { value: 'direct', label: modeName('direct') },
                  { value: 'proxy', label: modeName('proxy') },
                ]}
                {...fieldCopy}
                {...state.defaultMode}
                onEdit={text => props.edit('defaultMode', text)}
                onReset={() => props.resetField('defaultMode')}
              />
              </div>
              <div className={css.quietField}>
              <ChoiceField
                id="settings-task-board-ssh-agent"
                label={label('settings.defaultAgent')}
                hint=""
                inheritLabel={label('settings.inherit')}
                choices={SSH_AGENT_KINDS.map(kind => ({ value: kind, label: agentName(kind) }))}
                {...fieldCopy}
                {...state.defaultAgent}
                onEdit={text => props.edit('defaultAgent', text)}
                onReset={() => props.resetField('defaultAgent')}
              />
              </div>
              <div className={css.quietField}>
              <ValueField
                id="settings-task-board-ssh-host"
                label={label('settings.defaultHost')}
                hint=""
                placeholder={label('settings.defaultHostPlaceholder')}
                {...fieldCopy}
                {...state.defaultHost}
                onEdit={text => props.edit('defaultHost', text)}
                onReset={() => props.resetField('defaultHost')}
              />
              </div>
              <ValueField
                id="settings-task-board-ssh-cap"
                label={label('settings.perHostCap')}
                hint={label('settings.perHostCapHint')}
                numeric
                placeholder={String(HOST_CAP.fallback)}
                range={{ min: HOST_CAP.min, max: HOST_CAP.max, step: HOST_CAP.step }}
                {...fieldCopy}
                {...state.perHostCap}
                onEdit={text => props.edit('perHostCap', text)}
                onReset={() => props.resetField('perHostCap')}
              />
              {OVERRIDE_AGENTS.map(kind => {
                const row = rows.find(entry => entry.kind === kind)
                const rowInvalid = row !== undefined && (
                  validateCustomTemplate(row.command) !== undefined
                  || (row.resumeCommand !== undefined && validateCustomTemplate(row.resumeCommand) !== undefined)
                )
                return (
                  <ValueField
                    key={kind}
                    id={`settings-task-board-ssh-command-${kind}`}
                    label={agentName(kind)}
                    hint={label(agentCommandHint(kind))}
                    {...fieldCopy}
                    {...state.agentCommands}
                    text={row?.command ?? ''}
                    overridden={row !== undefined}
                    invalid={rowInvalid}
                    onEdit={text => props.edit('agentCommands', withAgentCommand(state.agentCommands.text, kind, text))}
                    onReset={() => props.edit('agentCommands', withAgentCommand(state.agentCommands.text, kind, ''))}
                  />
                )
              })}
            </>
          )
        : <p className={css.sectionHint}>{label('settings.disabledNotice')}</p>}
    </PluginSettingsCard>
  )
}
