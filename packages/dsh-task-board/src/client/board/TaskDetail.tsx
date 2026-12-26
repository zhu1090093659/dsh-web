import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from 'react'
import type { BoardController, ControllerSnapshot } from '../../core/controller.ts'
import type { TaskBoardExtensionActionRequest, TaskBoardExtensionDispatch } from '../../core/extension.ts'
import { useTaskBoardSeats } from '../seats.tsx'
import { isValidCron } from '../../core/schedule.ts'
import { MANUAL_STATUSES, TASK_PERMISSIONS, canMoveTask, hasOpenExecution, tagTone, type ScheduleMode, type TaskPermission, type TaskRecord } from '../../core/tasks.ts'
import { canEditTaskContent } from '../../core/use-cases/task-update.ts'
import { requiresPermissionConfirmation } from '../../core/handover.ts'
import { DEFAULT_SUBTASK_DEPTH, descendantTasks, directSubtasks, joinsCascadeRun, taskDepth } from '../../core/subtask.ts'
import { t, type TaskBoardKey } from '../locales.ts'
import { HelpHint } from '../HelpHint.tsx'
import { attachmentImageUrl } from '../host-api.ts'
import { formatAttachmentBytes } from './AttachmentField.tsx'
import { SCHEDULE_PRESETS } from '../schedule-presets.ts'
import { budgetLabel, defaultZonedInputValue, endedLabel, nextRunLabel, parseZonedInput, runCapOption, skippedLabel, zonedInputValue, zoneChoices } from '../schedule-zone.ts'
import css from '../board.module.css'
import { ConfirmDialog } from './ConfirmDialog.tsx'
import { EditTaskModal, EditTagsModal } from './EditTaskModal.tsx'
import { IconClose, IconPlus } from './icons.tsx'
import { LinkSubtaskModal } from './LinkSubtaskModal.tsx'
import { NewTaskModal } from './NewTaskModal.tsx'
import { useDialog, usePresence, type OverlayPhase } from './overlay.tsx'
import { inheritPresetLabel, presetLabel } from './preset-label.ts'
import { ReasoningEffortField } from './ReasoningEffortField.tsx'
import { modelDisplayLabel, reconcileReasoningEffort } from './model-options.ts'
import { formatHostTimestamp, formatTime } from './TaskCard.tsx'
import { STATUS_KEY } from './status-key.ts'
import { ClampedMarkdown } from './ClampedMarkdown.tsx'
import { EXECUTION_RESULT_KEY, ExecutionLog } from './ExecutionLog.tsx'

interface ActionMenuItem {
  key: string
  label: string
  disabled: boolean
  title?: string
  danger?: boolean
  onSelect: () => void
}

function ActionMenu({ label, items, disabled }: {
  label: string
  items: readonly ActionMenuItem[]
  disabled: boolean
}) {
  const [open, setOpen] = useState(false)
  const rootRef = useRef<HTMLDivElement | null>(null)
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const menuRef = useRef<HTMLDivElement | null>(null)
  const menuId = useId()

  const close = useCallback((restoreFocus: boolean): void => {
    setOpen(false)
    if (restoreFocus) triggerRef.current?.focus()
  }, [])

  useEffect(() => {
    if (!open) return
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return
      event.stopPropagation()
      setOpen(false)
      triggerRef.current?.focus()
    }
    const onPointerDown = (event: Event): void => {
      const root = rootRef.current
      if (root !== null && event.target instanceof Node && root.contains(event.target)) return
      setOpen(false)
    }
    window.addEventListener('keydown', onKeyDown, true)
    document.addEventListener('mousedown', onPointerDown, true)
    return () => {
      window.removeEventListener('keydown', onKeyDown, true)
      document.removeEventListener('mousedown', onPointerDown, true)
    }
  }, [open])

  useEffect(() => {
    if (!open) return
    menuRef.current?.querySelector<HTMLElement>('[role="menuitem"]:not([disabled])')?.focus()
  }, [open])

  return (
    <div className={css.menuRoot} ref={rootRef}>
      <button
        ref={triggerRef}
        type="button"
        className={css.ghostButton}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={menuId}
        disabled={disabled}
        onClick={() => { setOpen(!open) }}
      >
        {label}
        <span className={css.menuChevron} data-open={open} aria-hidden="true" />
      </button>
      {open && (
        <div ref={menuRef} id={menuId} className={css.menuPanel} role="menu" aria-label={label}>
          {items.map(item => (
            <button
              key={item.key}
              type="button"
              role="menuitem"
              className={css.menuItem}
              data-danger={item.danger === true ? 'true' : undefined}
              disabled={item.disabled}
              title={item.title}
              onClick={() => { close(true); item.onSelect() }}
            >
              {item.label}
            </button>
          ))}
        </div>
      )}
    </div>
  )
}

function FoldSection({ title, summary, hint, children }: {
  title: string
  summary: string
  hint?: string
  children: ReactNode
}) {
  const [open, setOpen] = useState(false)
  const presence = usePresence(open)
  const panelId = useId()
  const headerRef = useRef<HTMLButtonElement | null>(null)
  const fullLine = hint ?? summary
  const toggle = (): void => {
    if (open) {
      const body = panelId === '' ? null : document.getElementById(panelId)
      if (body !== null && body.contains(document.activeElement)) headerRef.current?.focus()
    }
    setOpen(!open)
  }
  return (
    <section className={css.formSection} data-dsh-part="form-section" data-open={open ? 'true' : undefined}>
      <button
        ref={headerRef}
        type="button"
        className={css.formSectionHeader}
        aria-expanded={open}
        aria-controls={panelId}
        title={fullLine === '' ? undefined : fullLine}
        onClick={toggle}
      >
        <span className={css.formSectionChevron} aria-hidden="true" />
        <span className={css.formSectionTitle}>{title}</span>
        {!open && summary !== '' && <span className={css.formSectionSummary}>{summary}</span>}
      </button>
      {presence.mounted && (
        <div className={css.formSectionBody} id={panelId} data-state={presence.phase}>
          {children}
        </div>
      )}
    </section>
  )
}

type ContentTab = 'description' | 'prompt'

/** Description and prompt often repeat each other (a synced issue body is both), so they share one place and one tab at a time. */
function ContentTabs({ description, prompt }: { description: string; prompt: string }) {
  const [tab, setTab] = useState<ContentTab>(description.trim() !== '' ? 'description' : 'prompt')
  const [copied, setCopied] = useState(false)
  const baseId = useId()
  const tabs: readonly { id: ContentTab; label: string }[] = [
    { id: 'description', label: t('detail.description') },
    { id: 'prompt', label: t('detail.prompt') },
  ]
  const tabRefs = useRef<Partial<Record<ContentTab, HTMLButtonElement | null>>>({})
  useEffect(() => {
    if (!copied) return
    const timer = setTimeout(() => { setCopied(false) }, 1500)
    return () => { clearTimeout(timer) }
  }, [copied])
  const select = (next: ContentTab, focus: boolean): void => {
    setTab(next)
    setCopied(false)
    if (focus) tabRefs.current[next]?.focus()
  }
  const clipboard = typeof navigator === 'undefined' ? undefined : navigator.clipboard
  const source = tab === 'description' ? (description !== '' ? description : '—') : prompt
  return (
    <section className={css.detailSection} data-dsh-part="content-tabs">
      <div className={css.contentTabBar}>
        <div className={css.contentTabs} role="tablist" aria-label={t('detail.content')}>
          {tabs.map(item => (
            <button
              key={item.id}
              ref={node => { tabRefs.current[item.id] = node }}
              type="button"
              role="tab"
              id={`${baseId}-${item.id}-tab`}
              className={css.contentTab}
              aria-selected={tab === item.id}
              aria-controls={`${baseId}-panel`}
              tabIndex={tab === item.id ? 0 : -1}
              onClick={() => { select(item.id, false) }}
              onKeyDown={event => {
                if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight' && event.key !== 'Home' && event.key !== 'End') return
                event.preventDefault()
                const index = tabs.findIndex(entry => entry.id === item.id)
                const nextIndex = event.key === 'Home' ? 0
                  : event.key === 'End' ? tabs.length - 1
                    : (index + (event.key === 'ArrowRight' ? 1 : tabs.length - 1)) % tabs.length
                select(tabs[nextIndex]!.id, true)
              }}
            >
              {item.label}
            </button>
          ))}
        </div>
        {tab === 'prompt' && clipboard !== undefined && (
          <button
            type="button"
            className={css.linkButton}
            onClick={() => {
              void clipboard.writeText(prompt).then(() => { setCopied(true) }, () => { setCopied(false) })
            }}
          >
            {copied ? t('detail.copied') : t('detail.copyPrompt')}
          </button>
        )}
      </div>
      <div
        className={css.contentTabPanel}
        role="tabpanel"
        id={`${baseId}-panel`}
        aria-labelledby={`${baseId}-${tab}-tab`}
        data-content-tab={tab}
      >
        <ClampedMarkdown source={source} />
      </div>
    </section>
  )
}

function ExecutionSettingsSection({ controller, task, pending, executionOptions }: {
  controller: BoardController
  task: TaskRecord
  pending: boolean
  executionOptions: ControllerSnapshot['executionOptions']
}) {
  const options = executionOptions
  const models = options.models ?? []
  const workspaceId = task.workspaceId ?? ''
  const mode = task.mode ?? ''
  const permission = task.permission ?? ''
  const model = task.model ?? ''
  const reasoningEffort = task.reasoningEffort ?? ''
  // A pinned target may disappear from the runtime (workspace deleted,
  // preset removed); keep it selectable as a stale row instead of silently
  // dropping it, so the user sees exactly what the task will ask for.
  const workspaceKnown = workspaceId === '' || options.workspaces.some(item => item.workspaceId === workspaceId)
  const modeKnown = mode === '' || options.presets.some(item => item.id === mode)
  const modelKnown = model === '' || models.some(item => item.id === model)
  const advancedOn: string[] = []
  if (task.reuseSession === true) advancedOn.push(t('detail.settings.summary.reuseSession'))
  const advancedSummary = advancedOn.length === 0 ? t('detail.settings.summary.none') : advancedOn.join(' · ')
  return (
    <section className={`${css.detailSection} ${css.settingsGrid}`}>
      <div className={css.titleWithHelp}>
        <h4>{t('detail.executionSettings')}</h4>
        <HelpHint content={t('exec.hint')} label={`? ${t('detail.executionSettings')}`} maxWidth={320} />
      </div>
      <label className={css.field}>
        <span className={css.fieldLabel}>{t('new.workspace')}</span>
        <select
          className={css.select}
          value={workspaceId}
          disabled={pending}
          onChange={event => { controller.updateTask(task.id, { workspaceId: event.target.value }) }}
        >
          <option value="">{t('exec.workspace.recent')}</option>
          {!workspaceKnown && <option value={workspaceId}>{workspaceId}{t('exec.mode.removed')}</option>}
          {options.workspaces.map(workspace => (
            <option key={workspace.workspaceId} value={workspace.workspaceId}>{workspace.title}</option>
          ))}
        </select>
      </label>
      <label className={css.field}>
        <span className={css.fieldLabel}>{t('new.agentPreset')}</span>
        <select
          className={css.select}
          value={mode}
          disabled={pending}
          onChange={event => { controller.updateTask(task.id, { mode: event.target.value }) }}
        >
          <option value="">{inheritPresetLabel(options.presets)}</option>
          {!modeKnown && <option value={mode}>{mode}{t('exec.mode.removed')}</option>}
          {options.presets.map(preset => (
            <option key={preset.id} value={preset.id} disabled={preset.broken !== undefined}>
              {presetLabel(preset)}
              {preset.isDefault ? t('exec.mode.defaultSuffix') : ''}
              {preset.broken !== undefined ? t('exec.mode.brokenSuffix') : ''}
            </option>
          ))}
        </select>
      </label>
      <label className={css.field}>
        <span className={css.fieldLabel}>{t('new.permission')}</span>
        <select
          className={css.select}
          value={permission}
          disabled={pending}
          onChange={event => { controller.updateTask(task.id, { permission: event.target.value === '' ? undefined : event.target.value as TaskPermission }) }}
        >
          <option value="">{t('exec.permission.default')}</option>
          {TASK_PERMISSIONS.map(id => (
            <option key={id} value={id}>{t(`exec.permission.${id}` as TaskBoardKey)}</option>
          ))}
        </select>
      </label>
      <label className={css.field}>
        <span className={css.fieldLabel}>{t('new.model')}</span>
        <select
          className={css.select}
          value={model}
          disabled={pending}
          onChange={event => {
            const next = event.target.value
            const effort = reconcileReasoningEffort(models, next, reasoningEffort)
            controller.updateTask(task.id, {
              model: next,
              ...(effort === reasoningEffort ? {} : { reasoningEffort: effort }),
            })
          }}
        >
          <option value="">{t('exec.model.default')}</option>
          {!modelKnown && <option value={model}>{model}{t('exec.model.unknown')}</option>}
          {models.map(item => (
            <option key={item.id} value={item.id}>{modelDisplayLabel(item)}</option>
          ))}
        </select>
      </label>
      <ReasoningEffortField
        models={models}
        modelId={model}
        value={reasoningEffort}
        pending={pending}
        onChange={effort => { controller.updateTask(task.id, { reasoningEffort: effort }) }}
        helpLabel={`? ${t('detail.executionSettings')}: ${t('exec.reasoning')}`}
      />
      <FoldSection title={t('detail.settings.run')} summary={advancedSummary}>
        <div className={css.titleWithHelp}>
          <label className={css.scheduleToggle} title={t('exec.reuseSessionHint')}>
            <input
              type="checkbox"
              checked={task.reuseSession === true}
              disabled={pending}
              onChange={event => { controller.updateTask(task.id, { reuseSession: event.target.checked }) }}
            />
            <span>{t('exec.reuseSession')}</span>
          </label>
          <HelpHint content={t('exec.reuseSessionHint')} label={`? ${t('detail.settings.run')}: ${t('exec.reuseSession')}`} maxWidth={320} />
        </div>
      </FoldSection>
    </section>
  )
}

function ScheduleSection({ controller, task, pending }: { controller: BoardController; task: TaskRecord; pending: boolean }) {
  const schedule = task.schedule
  const hostTimeZone = controller.getSnapshot().host?.scheduler.timeZone
  const [zone, setZone] = useState<string>(schedule?.timeZone ?? '')
  const [mode, setMode] = useState<ScheduleMode>(schedule?.mode ?? 'cron')
  const [cron, setCron] = useState(schedule?.cron ?? '0 9 * * *')
  const [atText, setAtText] = useState<string>(() => schedule?.at === undefined
    ? defaultZonedInputValue(Date.now(), schedule?.timeZone ?? hostTimeZone)
    : zonedInputValue(schedule.at, schedule?.timeZone ?? hostTimeZone))
  const [maxRunsChoice, setMaxRunsChoice] = useState<string>(() => runCapOption(schedule?.maxRuns))
  const [maxRunsText, setMaxRunsText] = useState<string>(schedule?.maxRuns === undefined ? '' : String(schedule.maxRuns))
  const [enabled, setEnabled] = useState(schedule?.enabled ?? false)
  const [nextRunAt, setNextRunAt] = useState<number | undefined>(schedule?.nextRunAt)
  const [lastTriggeredAt, setLastTriggeredAt] = useState<number | undefined>(schedule?.lastTriggeredAt)
  const [error, setError] = useState<string | undefined>(undefined)
  const now = Date.now()

  useEffect(() => {
    setMode(schedule?.mode ?? 'cron')
    setCron(schedule?.cron ?? '0 9 * * *')
    setZone(schedule?.timeZone ?? '')
    setAtText(schedule?.at === undefined
      ? defaultZonedInputValue(Date.now(), schedule?.timeZone ?? hostTimeZone)
      : zonedInputValue(schedule.at, schedule?.timeZone ?? hostTimeZone))
    setMaxRunsChoice(runCapOption(schedule?.maxRuns))
    setMaxRunsText(schedule?.maxRuns === undefined ? '' : String(schedule.maxRuns))
    setEnabled(schedule?.enabled ?? false)
    setNextRunAt(schedule?.nextRunAt)
    setLastTriggeredAt(schedule?.lastTriggeredAt)
    setError(undefined)
  }, [task.id, hostTimeZone, schedule?.mode, schedule?.enabled, schedule?.cron, schedule?.at, schedule?.timeZone, schedule?.nextRunAt, schedule?.lastTriggeredAt, schedule?.maxRuns])

  const saveCron = (value: string): void => {
    const trimmed = value.trim()
    setCron(trimmed)
    if (trimmed === '' || !isValidCron(trimmed)) {
      setError(t('detail.schedule.invalid'))
      return
    }
    setError(undefined)
    controller.setSchedule(task.id, { mode: 'cron', cron: trimmed })
  }

  const saveAt = (value: string): void => {
    setAtText(value)
    const at = parseZonedInput(value, effectiveZone)
    if (at === undefined || at <= now) {
      setError(t('detail.schedule.atInvalid'))
      return
    }
    setError(undefined)
    controller.setSchedule(task.id, { mode: 'once', at })
  }

  const changeMode = (next: ScheduleMode): void => {
    if (next === 'once') {
      const at = parseZonedInput(atText, effectiveZone)
      if (at === undefined || at <= now) {
        setError(t('detail.schedule.atInvalid'))
        return
      }
      setMode('once')
      setError(undefined)
      controller.setSchedule(task.id, { mode: 'once', at })
      return
    }
    const trimmed = cron.trim()
    if (trimmed === '' || !isValidCron(trimmed)) {
      setError(t('detail.schedule.invalid'))
      return
    }
    setMode('cron')
    setError(undefined)
    controller.setSchedule(task.id, { mode: 'cron', cron: trimmed })
  }

  const changeZone = (value: string): void => {
    setZone(value)
    setError(undefined)
    if (mode === 'once' && schedule?.at !== undefined) {
      setAtText(zonedInputValue(schedule.at, value === '' ? hostTimeZone : value))
      controller.setSchedule(task.id, { mode: 'once', timeZone: value === '' ? null : value })
      return
    }
    controller.setSchedule(task.id, { timeZone: value === '' ? null : value })
  }

  const applyMaxRuns = (choice: string): void => {
    setMaxRunsChoice(choice)
    setError(undefined)
    if (choice === 'unlimited') {
      controller.setSchedule(task.id, { maxRuns: null })
      return
    }
    if (choice === 'custom') {
      setMaxRunsText(schedule?.maxRuns === undefined ? '' : String(schedule.maxRuns))
      return
    }
    controller.setSchedule(task.id, { maxRuns: Number(choice) })
  }

  const saveCustomMaxRuns = (value: string): void => {
    setMaxRunsText(value)
    const parsed = Number(value.trim())
    if (value.trim() === '' || !Number.isInteger(parsed) || parsed < 1) {
      setError(t('detail.schedule.maxRunsInvalid'))
      return
    }
    setError(undefined)
    controller.setSchedule(task.id, { maxRuns: parsed })
  }

  const toggleEnabled = (next: boolean): void => {
    if (next && mode === 'once') {
      const at = parseZonedInput(atText, effectiveZone)
      if (at === undefined || at <= now) {
        setError(t('detail.schedule.atInvalid'))
        return
      }
      setError(undefined)
      const submitted = controller.setSchedule(task.id, { mode: 'once', at, enabled: true })
      if (submitted && !controller.isHostBacked()) setEnabled(true)
      return
    }
    const trimmed = cron.trim()
    if (next && (trimmed === '' || !isValidCron(trimmed))) {
      setError(t('detail.schedule.invalid'))
      return
    }
    setError(undefined)
    const submitted = controller.setSchedule(task.id, {
      enabled: next,
      ...(next && trimmed !== schedule?.cron ? { cron: trimmed } : {}),
    })
    if (submitted && !controller.isHostBacked()) setEnabled(next)
  }

  const cancelSchedule = (): void => {
    setError(undefined)
    const submitted = controller.setSchedule(task.id, { enabled: false })
    if (submitted && !controller.isHostBacked()) setEnabled(false)
  }

  const applyPreset = (preset: string): void => {
    if (preset === '') return
    setCron(preset)
    setMode('cron')
    setError(undefined)
    controller.setSchedule(task.id, { mode: 'cron', cron: preset })
  }

  const effectiveZone = zone === '' ? hostTimeZone : zone
  const nextLabel = !enabled || nextRunAt === undefined
    ? t('detail.schedule.notScheduled')
    : nextRunAt <= now
      ? t('detail.schedule.dueSoon')
      : nextRunLabel(nextRunAt, effectiveZone, formatHostTimestamp, now)
  const lastLabel = lastTriggeredAt === undefined ? '—' : formatHostTimestamp(lastTriggeredAt, effectiveZone)
  const zones = zoneChoices(hostTimeZone, schedule?.timeZone)
  const budget = schedule === undefined ? undefined : budgetLabel(schedule)
  const ended = schedule === undefined ? undefined : endedLabel(schedule)
  const skipped = schedule === undefined ? undefined : skippedLabel(schedule)
  const plannedAt = mode === 'once' ? parseZonedInput(atText, effectiveZone) : undefined
  const planLabel = mode === 'once'
    ? t('detail.schedule.summary.planOnce', { time: plannedAt === undefined ? '—' : formatHostTimestamp(plannedAt, effectiveZone) })
    : t('detail.schedule.summary.planCron', { cron: cron.trim() === '' ? '—' : cron.trim() })
  const scheduleHint = enabled && ended === undefined
    ? t('detail.schedule.summary.onFull', { plan: planLabel, next: nextLabel })
    : undefined
  const scheduleSummary = ended !== undefined
    ? t('detail.schedule.ended', { reason: ended })
    : enabled
      ? t('detail.schedule.summary.on', { next: nextLabel })
      : skipped !== undefined
        ? t('detail.schedule.skipped', { reason: skipped })
        : t('detail.schedule.summary.off')

  return (
    <FoldSection title={t('detail.schedule')} summary={scheduleSummary} hint={scheduleHint}>
      <label className={css.scheduleToggle}>
        <input
          type="checkbox"
          checked={enabled}
          disabled={pending}
          onChange={event => { toggleEnabled(event.target.checked) }}
        />
        <span>{t('detail.schedule.enable')}</span>
      </label>
      <label className={css.scheduleZone}>
        <span>{t('detail.schedule.mode')}</span>
        <select
          className={css.schedulePreset}
          value={mode}
          disabled={pending}
          aria-label={t('detail.schedule.mode')}
          onChange={event => { changeMode(event.target.value as ScheduleMode) }}
        >
          <option value="cron">{t('detail.schedule.mode.cron')}</option>
          <option value="once">{t('detail.schedule.mode.once')}</option>
        </select>
      </label>
      {mode === 'once' ? (
        <label className={css.scheduleZone}>
          <span>{t('detail.schedule.at')}</span>
          <input
            className={css.input}
            type="datetime-local"
            value={atText}
            disabled={pending}
            aria-label={t('detail.schedule.at')}
            title={t('detail.schedule.atHint')}
            onChange={event => { setAtText(event.target.value); setError(undefined) }}
            onBlur={() => { saveAt(atText) }}
          />
        </label>
      ) : (
        <>
      <div className={css.scheduleRow}>
        <input
          className={`${css.input} ${css.scheduleInput}${error !== undefined ? ` ${css.scheduleInputInvalid}` : ''}`}
          value={cron}
          disabled={pending}
          placeholder="0 9 * * *"
          spellCheck={false}
          aria-label={t('detail.schedule.cron')}
          onChange={event => { setCron(event.target.value); setError(undefined) }}
          onBlur={() => { saveCron(cron) }}
          onKeyDown={event => { if (event.key === 'Enter') saveCron(cron) }}
        />
        <select
          className={css.schedulePreset}
          value=""
          disabled={pending}
          aria-label={t('detail.schedule.presets')}
          onChange={event => { applyPreset(event.target.value) }}
        >
          <option value="">{t('detail.schedule.presets')}…</option>
          {SCHEDULE_PRESETS.map(preset => (
            <option key={preset.cron} value={preset.cron}>{t(preset.label)}</option>
          ))}
        </select>
      </div>
          <label className={css.scheduleZone}>
            <span>{t('detail.schedule.maxRuns')}</span>
            <select
              className={css.schedulePreset}
              value={maxRunsChoice}
              disabled={pending}
              aria-label={t('detail.schedule.maxRuns')}
              onChange={event => { applyMaxRuns(event.target.value) }}
            >
              <option value="unlimited">{t('detail.schedule.maxRunsUnlimited')}</option>
              <option value="1">{t('detail.schedule.maxRunsValue', { count: '1' })}</option>
              <option value="2">{t('detail.schedule.maxRunsValue', { count: '2' })}</option>
              <option value="custom">{t('detail.schedule.maxRunsCustom')}</option>
            </select>
          </label>
          {maxRunsChoice === 'custom' && (
            <label className={css.scheduleZone}>
              <span>{t('detail.schedule.maxRuns')}</span>
              <input
                className={css.input}
                type="number"
                min={1}
                step={1}
                value={maxRunsText}
                disabled={pending}
                aria-label={t('detail.schedule.maxRuns')}
                onChange={event => { setMaxRunsText(event.target.value) }}
                onBlur={() => { saveCustomMaxRuns(maxRunsText) }}
              />
            </label>
          )}
        </>
      )}
      {}
      <label className={css.scheduleZone}>
        <span>{t('detail.schedule.timeZone')}</span>
        <select
          className={css.schedulePreset}
          value={zone}
          disabled={pending}
          aria-label={t('detail.schedule.timeZone')}
          title={mode === 'once' ? t('detail.schedule.zoneOnceHint') : t('detail.schedule.timeZoneHint')}
          onChange={event => { changeZone(event.target.value) }}
        >
          {zones.map(choice => (
            <option key={choice.id === '' ? '__host' : choice.id} value={choice.id}>{choice.label}</option>
          ))}
        </select>
      </label>
      {error !== undefined && <p className={css.formError}>{error}</p>}
      <p className={css.scheduleMeta}>
        {t('detail.schedule.nextRun')} {nextLabel}
        {' · '}{t('detail.schedule.lastTriggered')} {lastLabel}
      </p>
      {budget !== undefined && <p className={css.scheduleMeta}>{budget}</p>}
      {ended !== undefined && <p className={css.scheduleMeta}>{ended}</p>}
      {ended === undefined && skipped !== undefined && <p className={css.scheduleMeta}>{skipped}</p>}
      {enabled && (
        <button type="button" className={css.ghostButton} disabled={pending} onClick={cancelSchedule}>
          {t('detail.schedule.cancel')}
        </button>
      )}
    </FoldSection>
  )
}

function subtaskDispatchNote(task: TaskRecord, tasks: readonly TaskRecord[], maxSubtaskDepth: number): string {
  const pending = descendantTasks(tasks, task.id, maxSubtaskDepth)
    .filter(descendant => descendant.archivedAt === undefined && joinsCascadeRun(descendant, task.id))
  return pending.length > 0
    ? t('detail.subtasks.runHint', { count: String(pending.length) })
    : t('detail.subtasks.runHintSettled')
}

function SubtaskSection({ controller, task, pending, archived, snapshot }: {
  controller: BoardController
  task: TaskRecord
  pending: boolean
  archived: boolean
  snapshot: ControllerSnapshot
}) {
  const [showAdd, setShowAdd] = useState(false)
  const [showLink, setShowLink] = useState(false)
  const addPresence = usePresence(showAdd)
  const linkPresence = usePresence(showLink)
  const tasks = snapshot.tasks
  const parent = task.parentId === undefined ? undefined : tasks.find(candidate => candidate.id === task.parentId)
  const children = directSubtasks(tasks, task.id)
  const limit = snapshot.host?.maxSubtaskDepth ?? DEFAULT_SUBTASK_DEPTH
  const canAddChild = taskDepth(tasks, task.id) + 1 <= limit
  const editable = !archived && !pending
  return (
    <section className={css.detailSection} data-dsh-part="subtasks">
      <div className={css.titleWithHelp}>
        <h4>{t('detail.subtasks')}</h4>
        {children.length > 0 && (
          <HelpHint content={subtaskDispatchNote(task, tasks, limit)} label={`? ${t('detail.subtasks')}`} maxWidth={320} />
        )}
      </div>
      {parent !== undefined && (
        <p className={css.detailText}>
          {t('detail.parent')}:{' '}
          <button
            type="button"
            className={css.linkButton}
            title={t('detail.parent.open')}
            onClick={() => { controller.openTask(parent.id) }}
          >
            {parent.title}
          </button>
        </p>
      )}
      {children.length === 0
        ? <p className={css.detailText}>{t('detail.subtasks.empty')}</p>
        : (
          <ul className={css.subtaskList}>
            {children.map(child => (
              <li key={child.id} className={css.subtaskRow}>
                <button
                  type="button"
                  className={css.linkButton}
                  onClick={() => { controller.openTask(child.id) }}
                >
                  {child.title}
                </button>
                <span className={css.statusBadge} data-status={child.status}>{t(STATUS_KEY[child.status])}</span>
                {!archived && (
                  <button
                    type="button"
                    className={css.linkButton}
                    disabled={pending || hasOpenExecution(child)}
                    title={hasOpenExecution(child) ? t('detail.subtasks.runningLock') : undefined}
                    onClick={() => { void controller.setParent(child.id, null) }}
                  >
                    {t('detail.subtasks.detach')}
                  </button>
                )}
              </li>
            ))}
          </ul>
        )}
      {!archived && (canAddChild
        ? (controller.isHostBacked()
          ? (
            <div className={css.subtaskAddRow}>
              <button type="button" className={css.ghostButton} disabled={!editable} onClick={() => { setShowAdd(true) }}>
                <IconPlus size={14} />
                {t('detail.subtasks.add')}
              </button>
              <button type="button" className={css.ghostButton} disabled={!editable} onClick={() => { setShowLink(true) }}>
                {t('detail.subtasks.link')}
              </button>
            </div>
            )
          : <p className={css.detailMeta}>{t('detail.subtasks.hostOnly')}</p>)
        : <p className={css.detailMeta}>{t('detail.subtasks.depthLimit', { depth: String(limit) })}</p>)}
      {addPresence.mounted && (
        <NewTaskModal controller={controller} parentTask={task} phase={addPresence.phase} onClose={() => { setShowAdd(false) }} />
      )}
      {linkPresence.mounted && (
        <LinkSubtaskModal controller={controller} parent={task} phase={linkPresence.phase} onClose={() => { setShowLink(false) }} />
      )}
    </section>
  )
}


export function TaskDetail({ controller, task, phase = 'open' }: { controller: BoardController; task: TaskRecord; phase?: OverlayPhase }) {
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [showEdit, setShowEdit] = useState(false)
  const [showEditTags, setShowEditTags] = useState(false)
  const [showDuplicate, setShowDuplicate] = useState(false)

  const [latest, setLatest] = useState(task)
  useEffect(() => { setLatest(task) }, [task])
  useEffect(() => {
    setShowEdit(false)
    setShowEditTags(false)
    setShowDuplicate(false)
  }, [task.id])
  const current = latest
  const seats = useTaskBoardSeats()
  const dispatch = useCallback(
    (request: TaskBoardExtensionActionRequest): Promise<boolean> => controller.dispatchExtension(request),
    [controller],
  ) as TaskBoardExtensionDispatch
  const snapshot = controller.getSnapshot()
  // Busy means the runner is executing this card, which is an execution the
  // detail view can see; the column alone never locks a card.
  const busy = hasOpenExecution(current)
  const archived = current.archivedAt !== undefined
  const pending = snapshot.pendingTaskIds.includes(current.id)
  const transportError = snapshot.transportError
  const timeZone = snapshot.host?.scheduler.timeZone
  const permissionPending = requiresPermissionConfirmation(current, snapshot.host?.sessionDefaultPermission)
  const subtaskChildren = directSubtasks(snapshot.tasks, current.id)
  const subtaskDepthLimit = snapshot.host?.maxSubtaskDepth ?? DEFAULT_SUBTASK_DEPTH
  const dialog = useDialog<HTMLDivElement>(() => { controller.closeTask() }, phase)
  // One presence per nested overlay: the detail view sits under up to four of
  // them, and each has to run its own exit leg instead of the surface being
  // pulled out of the DOM the moment its flag flips.
  const editOpen = showEdit && !archived && canEditTaskContent(current)
  const tagsOpen = showEditTags && !archived && !busy
  const duplicateOpen = showDuplicate && !archived
  const confirmPresence = usePresence(confirmDelete)
  const editPresence = usePresence(editOpen)
  const tagsPresence = usePresence(tagsOpen)
  const duplicatePresence = usePresence(duplicateOpen)
  const latestExecution = current.executions[current.executions.length - 1]
  const historySummary = latestExecution === undefined
    ? t('detail.noExecution')
    : t('detail.execution.summary', {
      count: String(current.executions.length),
      time: formatTime(latestExecution.endedAt ?? latestExecution.startedAt, timeZone),
      result: latestExecution.result === undefined
        ? t('detail.result.running')
        : t(EXECUTION_RESULT_KEY[latestExecution.result]),
    })
  const headerActions: ActionMenuItem[] = []
  if (!archived) {
    headerActions.push({
      key: 'duplicate',
      label: current.executions.length === 0 ? t('detail.duplicate') : t('detail.duplicateAndEdit'),
      disabled: pending,
      onSelect: () => { setShowDuplicate(true) },
    })
    // Tags stay directly editable on executed cards (they shape the next
    // run, not the record of what ran); the full edit modal covers them too,
    // this header entry is the shortcut. Keys on execution history so it
    // survives content-edit unlocking instead of turning into dead code.
    if (current.executions.length > 0 && !busy) {
      headerActions.push({
        key: 'editTags',
        label: t('detail.editTags'),
        disabled: pending,
        onSelect: () => { setShowEditTags(true) },
      })
    }
    if (current.status === 'done' || current.status === 'failed') {
      headerActions.push({
        key: 'archive',
        label: t('detail.archive'),
        disabled: pending,
        onSelect: () => { controller.archiveTask(current.id) },
      })
    }
  }
  headerActions.push({
    key: 'delete',
    label: t('detail.delete'),
    danger: true,
    disabled: pending,
    onSelect: () => { setConfirmDelete(true) },
  })

  return (
    <div className={css.modalBackdrop} data-state={phase} onMouseDown={dialog.onMouseDown}>
      <div ref={dialog.attach} className={css.detail} role="dialog" aria-modal="true" aria-label={t('detail.title')} tabIndex={-1}>
        <header className={css.detailHeader}>
          <h2 className={css.detailTitle}>{current.title}</h2>
          <div className={css.detailHeaderActions}>
            <span className={css.statusBadge} data-status={archived ? 'archived' : current.status}>
              {archived ? t('board.archive') : t(STATUS_KEY[current.status])}
            </span>
            {!archived && (
              <ActionMenu
                label={t('detail.moveTo')}
                disabled={pending}
                items={MANUAL_STATUSES.map(status => ({
                  key: status,
                  label: t(`status.move.${status}` as TaskBoardKey),
                  disabled: !canMoveTask(current, status),
                  onSelect: () => { controller.moveTask(current.id, status) },
                }))}
              />
            )}
            <ActionMenu label={t('detail.more')} items={headerActions} disabled={pending} />
          </div>
          <button
            type="button"
            className={css.iconButton}
            aria-label={t('detail.close')}
            title={t('detail.close')}
            onClick={() => { controller.closeTask() }}
          >
            <IconClose size={16} />
          </button>
        </header>

        <div className={css.detailBody}>
          {transportError !== undefined && (
            <div className={css.formError}>
              {t('board.hostError', { error: transportError })}{' '}
              <button type="button" className={css.linkButton} onClick={() => { void controller.retryHostSync() }}>
                {t('board.retryHost')}
              </button>
            </div>
          )}

          {}
          <div className={css.detailColumns} data-detail-layout="columns">
            <div className={css.detailColumn} data-detail-column="content">
              <ContentTabs
                key={current.id}
                description={current.description}
                prompt={current.prompt !== '' ? current.prompt : current.title}
              />

              {current.lastReply !== undefined && current.lastReply !== '' && (
                <section className={css.detailSection} data-last-reply="">
                  <h4>{t('detail.lastReply')}</h4>
                  <ClampedMarkdown source={current.lastReply} />
                </section>
              )}

              {current.tags !== undefined && current.tags.length > 0 && (
                <section className={css.detailSection} data-dsh-part="tags">
                  <h4>{t('new.tags')}</h4>
                  <div className={css.cardTags}>
                    {current.tags.map(tag => (
                      <span
                        key={tag.name}
                        className={css.cardTag}
                        data-tag-tone={tagTone(tag.name)}
                        data-dsh-part="tag-badge"
                        data-tag-hint={tag.promptPrefix === undefined ? undefined : tag.promptPrefix}
                        title={tag.promptPrefix === undefined ? tag.name : tag.promptPrefix}
                      >
                        {tag.name}
                      </span>
                    ))}
                  </div>
                </section>
              )}

              {current.attachments !== undefined && current.attachments.length > 0 && (
                <section className={css.detailSection}>
                  <div className={css.titleWithHelp}>
                    <h4>{t('detail.attachments')}</h4>
                    <HelpHint content={t('detail.attachments.removeHint')} label={`? ${t('detail.attachments')}`} maxWidth={320} />
                  </div>
                  <ul className={css.attachmentList}>
                    {current.attachments.map(attachment => (
                      <li className={css.attachmentRow} key={attachment.attachmentId}>
                        {attachment.kind === 'image'
                          ? <img className={css.attachmentThumb} src={attachmentImageUrl(attachment.attachmentId)} alt={attachment.name} />
                          : null}
                        <span className={css.attachmentName}>
                          {attachment.name}
                          <span className={css.attachmentMeta}>
                            {' '}
                            {formatAttachmentBytes(attachment.bytes)}
                            {attachment.kind === 'image' && attachment.width !== undefined && attachment.height !== undefined
                              ? ` · ${attachment.width}×${attachment.height}`
                              : ''}
                          </span>
                        </span>
                      </li>
                    ))}
                  </ul>
                </section>
              )}

              <SubtaskSection controller={controller} task={current} pending={pending} archived={archived} snapshot={snapshot} />

              {current.freeze !== undefined && (
                <section className={css.detailSection} data-dsh-part="freeze">
                  <h4>{t('detail.freeze')}</h4>
                  {current.freeze.redacted === true && <p className={css.formError}>{t('detail.freeze.redacted')}</p>}
                  <p className={css.detailText}><strong>{t('detail.freeze.goal')}</strong></p>
                  <pre className={css.promptBlock}>{current.freeze.goal}</pre>
                  <p className={css.detailText}><strong>{t('detail.freeze.progress')}</strong></p>
                  <pre className={css.promptBlock}>{current.freeze.progress}</pre>
                  <p className={css.detailText}><strong>{t('detail.freeze.next')}</strong></p>
                  <pre className={css.promptBlock}>{current.freeze.next}</pre>
                  <p className={css.detailMeta}>{t('detail.freeze.frozenAt', { time: formatHostTimestamp(current.freeze.frozenAt, timeZone) })}</p>
                  {current.freeze.frozenBy !== undefined && (
                    <p className={css.detailMeta}>{t('detail.freeze.frozenBy', { session: current.freeze.frozenBy })}</p>
                  )}
                </section>
              )}

              {current.handover !== undefined && (
                <section className={css.detailSection} data-dsh-part="handover">
                  <h4>{t('detail.handover')}</h4>
                  <p className={css.detailText}>
                    {t('new.workspace')}: {current.handover.workspaceId ?? t('exec.workspace.recent')}
                    {' · '}{t('new.agentPreset')}: {current.handover.mode ?? t('exec.mode.inherit')}
                    {' · '}{t('new.permission')}: {current.handover.permission === undefined ? t('exec.permission.default') : t(`exec.permission.${current.handover.permission}` as TaskBoardKey)}
                  </p>
                  <p className={css.detailText}><strong>{t('detail.handover.references')}</strong></p>
                  <ul className={css.referenceList}>
                    {current.handover.references.map((reference, index) => (
                      <li key={`${reference}-${index}`} className={css.referenceRow}><code>{reference}</code></li>
                    ))}
                  </ul>
                  <p className={css.detailMeta}>{t('detail.handover.bundledAt', { time: formatHostTimestamp(current.handover.bundledAt, timeZone) })}</p>
                </section>
              )}
            </div>

            <div className={css.detailColumn} data-detail-column="execution">
              {permissionPending && (
                <section className={css.detailSection} data-dsh-part="permission-gate">
                  <p className={css.formError}>{t('detail.permissionPending', { permission: t(`exec.permission.${current.handover?.permission ?? current.permission}` as TaskBoardKey) })}</p>
                  <button type="button" className={css.primaryButton} disabled={pending} onClick={() => { void controller.confirmPermission(current.id) }}>
                    {t('detail.permissionConfirm')}
                  </button>
                </section>
              )}
              {current.permissionConfirmedAt !== undefined && (
                <p className={css.detailMeta}>{t('detail.permissionConfirmed', { time: formatHostTimestamp(current.permissionConfirmedAt, timeZone) })}</p>
              )}

              {/* The three folds read as one list. The settings fold closes the
                  section above it, so the group's 8px rhythm governs both the
                  gap it trails and the gap before the history fold, while the
                  blocks around the group keep the panel's 16px rhythm. */}
              <div className={css.detailFolds}>
                {!archived && (
                  <ExecutionSettingsSection
                    controller={controller}
                    task={current}
                    pending={pending}
                    executionOptions={snapshot.executionOptions}
                  />
                )}

                {/* The providers' own task-detail sections are the same decision
                    the pickers above them make — where and how this card runs —
                    so they close the settings block instead of trailing the
                    card's content. The wrapper is the rhythm: a seat is a
                    section, not a fold row, so it keeps the panel's 16px
                    section pitch inside the run stack. */}
                <div className={css.detailSeat}>
                  {seats.detailSection({ task: current, dispatch })}
                </div>

                {!archived && <ScheduleSection controller={controller} task={current} pending={pending} />}

                <FoldSection title={t('detail.execution')} summary={historySummary}>
                  {current.executions.length === 0 ? (
                    <p className={css.detailText}>{t('detail.noExecution')}</p>
                  ) : (
                    <ExecutionLog
                      executions={current.executions}
                      timeZone={timeZone}
                      onOpenSession={sessionId => { controller.openSession(sessionId) }}
                    />
                  )}
                </FoldSection>
              </div>
            </div>
          </div>
        </div>

        <footer className={css.detailFooter}>
          <span className={`${css.detailMeta} ${css.detailStamp}`}>
            {t('board.created')} {formatTime(current.createdAt, timeZone)}
            {archived && ` · ${t('detail.archivedAt', { time: formatTime(current.archivedAt!, timeZone) })}`}
          </span>
          {!archived && pending && <span className={css.detailMeta}>{t('board.pending')}…</span>}
          {!archived && canEditTaskContent(current) && (
            <button
              type="button"
              className={css.ghostButton}
              disabled={pending}
              onClick={() => { setShowEdit(true) }}
            >
              {t('detail.edit')}
            </button>
          )}
          {!archived && (
            <button
              type="button"
              className={css.primaryButton}
              disabled={busy || pending}
              title={subtaskChildren.length > 0
                ? subtaskDispatchNote(current, snapshot.tasks, subtaskDepthLimit)
                : undefined}
              onClick={() => {
                void controller.rerunTask(current.id).then(() => {
                  if (controller.getSnapshot().transportError === undefined) controller.closeTask()
                })
              }}
            >
              {current.executions.length === 0 ? t('detail.run') : t('detail.rerun')}
            </button>
          )}
          {archived && (
            <button
              type="button"
              className={css.primaryButton}
              disabled={pending}
              onClick={() => {
                controller.restoreTask(current.id)
              }}
            >
              {t('detail.restore')}
            </button>
          )}
        </footer>
      </div>

      {confirmPresence.mounted && (
        <ConfirmDialog
          title={t('delete.title')}
          message={t('delete.confirm', { name: current.title })}
          confirmLabel={t('delete.ok')}
          danger
          phase={confirmPresence.phase}
          onCancel={() => { setConfirmDelete(false) }}
          onConfirm={() => {
            setConfirmDelete(false)
            controller.deleteTask(current.id)
          }}
        />
      )}

      {editPresence.mounted && (
        <EditTaskModal controller={controller} task={current} phase={editPresence.phase} onClose={() => { setShowEdit(false) }} />
      )}

      {tagsPresence.mounted && (
        <EditTagsModal controller={controller} task={current} phase={tagsPresence.phase} onClose={() => { setShowEditTags(false) }} />
      )}

      {duplicatePresence.mounted && (
        <NewTaskModal
          controller={controller}
          initialTask={current}
          phase={duplicatePresence.phase}
          onClose={() => { setShowDuplicate(false) }}
          onDuplicateSuccess={async (sourceId) => {
            await controller.archiveTask(sourceId)
            controller.closeTask()
          }}
        />
      )}
    </div>
  )
}
