/**
 * Shared settings-card chrome that writes picks immediately and typed values after a pause.
 * It renders nothing while the namespace is unavailable so an uncomposed plugin leaves no UI.
 */

import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import type { CardShell } from './settings-form.ts'
import { HelpHint } from './HelpHint.tsx'
import { RangeBubble } from './RangeBubble.tsx'

export { HelpHint } from './HelpHint.tsx'
import { SegmentGroup } from './SegmentGroup.tsx'
import css from './settings-card.module.css'

export const CARD_COPY_KEYS = [
  'settings.collapse',
  'settings.expand',
  'settings.notExposed',
  'settings.readOnly',
  'settings.saveFailed',
] as const

const CardApply = createContext<{ commit(): void, revert(): void } | null>(null)

export type CardCopyKey = (typeof CARD_COPY_KEYS)[number]

export type SettingsCardKey<TKey extends string = string> = TKey | CardCopyKey

export interface PluginSettingsCardProps<TKey extends string = string> {
  t: (key: SettingsCardKey<TKey>, params?: Record<string, string | number>) => string
  titleKey: TKey
  descriptionKey: TKey
  descriptionNode?: ReactNode
  /** Locale key for the full sentence behind a shortened visible description; defaults to descriptionKey. */
  descriptionTitleKey?: TKey
  icon?: ReactNode
  state: CardShell
  onSave: () => void
  onDiscard: () => void
  /** Title element id used by headerAction for aria-labelledby. */
  titleId?: string
  /** Omits the body region so a header-only card draws no empty divider. */
  headerOnly?: boolean
  /** Defaults to true so promoted sections open on arrival. */
  defaultOpen?: boolean
  alwaysOpen?: boolean
  hideFooter?: boolean
  /** Trailing header control for a setting applied outside the card form. */
  headerAction?: ReactNode
  /** Keeps rows visible when the namespace is unserved; the notice remains unless hidden. */
  renderChildrenWhenNotExposed?: boolean
  hideNotExposedNotice?: boolean
  density?: 'nested'
  children: ReactNode
}

/** Matches --settings-card-motion on the card root. */
const BODY_MOTION_MS = 180

type BodyPhase = 'hidden' | 'collapsed' | 'entering' | 'shown' | 'closing'

export function PluginSettingsCard<TKey extends string = string>(props: PluginSettingsCardProps<TKey>) {
  const [open, setOpen] = useState(props.defaultOpen ?? true)
  const { state, alwaysOpen } = props
  const expanded = alwaysOpen === true || open
  const [bodyPhase, setBodyPhase] = useState<BodyPhase>(expanded ? 'shown' : 'hidden')
  const bodyRef = useRef<HTMLDivElement | null>(null)
  // Mount an opening body closed for one frame so its transition has a state to leave.
  // Keep a closing body mounted until its transition ends.
  useLayoutEffect(() => {
    if (expanded) {
      if (bodyPhase === 'hidden') setBodyPhase('collapsed')
      else if (bodyPhase === 'collapsed') {
        const node = bodyRef.current
        if (node !== null) void node.offsetHeight
        setBodyPhase('entering')
      } else if (bodyPhase === 'closing') setBodyPhase('entering')
      return
    }
    if (bodyPhase === 'collapsed') setBodyPhase('hidden')
    else if (bodyPhase === 'entering' || bodyPhase === 'shown') setBodyPhase('closing')
  }, [expanded, bodyPhase])
  useEffect(() => {
    if (bodyPhase !== 'entering' && bodyPhase !== 'closing') return
    const timer = setTimeout(() => {
      setBodyPhase(bodyPhase === 'entering' ? 'shown' : 'hidden')
    }, BODY_MOTION_MS)
    return () => { clearTimeout(timer) }
  }, [bodyPhase])
  if (!state.available) return null
  const title = props.t(props.titleKey)
  const description = props.t(props.descriptionKey)
  const descriptionTitle = props.descriptionTitleKey === undefined ? description : props.t(props.descriptionTitleKey)
  const baseClass = expanded ? `${css.cardOpen} ${css.card}` : css.card
  const cardClass = props.density === 'nested' ? `${baseClass} ${css.cardNested}` : baseClass
  const bodyRegion = (content: ReactNode) => bodyPhase === 'hidden'
    ? null
    : (
      <div className={css.disclosure} data-state={bodyPhase} ref={bodyRef}>
        <div className={css.body}>{content}</div>
      </div>
    )
  const header = alwaysOpen === true
    ? (
      <div className={css.headerStatic}>
        {props.icon !== undefined ? <span className={css.mark} aria-hidden="true">{props.icon}</span> : null}
        <span className={css.headText}>
          <span className={css.name} id={props.titleId} title={title}>{title}</span>
          <span className={css.description} title={descriptionTitle}>{props.descriptionNode ?? description}</span>
        </span>
        {props.headerAction !== undefined ? <span className={css.headerAction}>{props.headerAction}</span> : null}
      </div>
    )
    : (
      <button
        type="button"
        className={css.header}
        aria-expanded={open}
        aria-label={`${props.t(open ? 'settings.collapse' : 'settings.expand')}: ${title}`}
        onClick={() => { setOpen(!open) }}
      >
        {props.icon !== undefined ? <span className={css.mark} aria-hidden="true">{props.icon}</span> : null}
        <span className={css.headText}>
          <span className={css.name} id={props.titleId} title={title}>{title}</span>
          <span className={css.description} title={descriptionTitle}>{props.descriptionNode ?? description}</span>
        </span>
        {props.headerAction !== undefined ? <span className={css.headerAction}>{props.headerAction}</span> : null}
        <svg
          width="14"
          height="14"
          viewBox="0 0 14 14"
          fill="none"
          xmlns="http://www.w3.org/2000/svg"
          className={open ? `${css.chevron} ${css.chevronOpen}` : css.chevron}
        >
          <path
            d="M11.8486 5.5L11.4238 5.92383L8.69727 8.65137C8.44157 8.90706 8.21562 9.13382 8.01172 9.29785C7.79912 9.46883 7.55595 9.61756 7.25 9.66602C7.08435 9.69222 6.91565 9.69222 6.75 9.66602C6.44405 9.61756 6.20088 9.46883 5.98828 9.29785C5.78438 9.13382 5.55843 8.90706 5.30273 8.65137L2.57617 5.92383L2.15137 5.5L3 4.65137L3.42383 5.07617L6.15137 7.80273C6.42595 8.07732 6.59876 8.24849 6.74023 8.3623C6.87291 8.46904 6.92272 8.47813 6.9375 8.48047C6.97895 8.48703 7.02105 8.48703 7.0625 8.48047C7.07728 8.47813 7.12709 8.46904 7.25977 8.3623C7.40124 8.24849 7.57405 8.07732 7.84863 7.80273L10.5762 5.07617L11 4.65137L11.8486 5.5Z"
            fill="currentColor"
          />
        </svg>
      </button>
    )
  // Explain an unserved namespace so a missing card is not mistaken for a missing plugin.
  const notExposedNotice = state.exposed || props.hideNotExposedNotice === true
    ? null
    : <p className={css.notExposed} role="status">{props.t('settings.notExposed')}</p>
  if (!state.exposed && props.renderChildrenWhenNotExposed !== true) {
    return (
      <li className={cardClass}>
        {header}
        {bodyRegion(notExposedNotice)}
      </li>
    )
  }
  const bodyVisible = props.headerOnly !== true
  return (
    <li className={cardClass}>
      {header}
      {bodyVisible
        ? bodyRegion(
          <>
            {notExposedNotice}
            {!state.writable ? <p className={css.readOnly} role="status">{props.t('settings.readOnly')}</p> : null}
            <CardApply.Provider value={{ commit: props.onSave, revert: props.onDiscard }}>
              {props.children}
            </CardApply.Provider>
            {props.hideFooter !== true && state.failed
              ? (
                <p className={css.failed} role="status">
                  {props.t('settings.saveFailed')}{state.failedReason ? ' - ' + state.failedReason : ''}
                </p>
              )
              : null}
          </>,
        )
        : null}
    </li>
  )
}

export interface FieldProps {
  id: string
  label: string
  hint: string
  /** Full hint text shown inside the help bubble when a shorter label is desired. */
  hintTitle?: string
  /** Accessible name for the help trigger; defaults to label. */
  helpLabel?: string
  text: string
  /** True when the effective value comes from the user layer. */
  overridden: boolean
  invalid: boolean
  overriddenLabel: string
  resetLabel: string
  invalidLabel: string
  disabled: boolean
  onEdit: (text: string) => void
  /** Clears the field so it re-inherits the composition layer. */
  onReset: () => void
}

function FieldHeadLabel(props: { id?: string, label: string, hint?: string, hintTitle?: string, helpLabel?: string }) {
  return (
    <span className={css.labelGroup}>
      {props.id === undefined
        ? <span className={css.label}>{props.label}</span>
        : <label className={css.label} htmlFor={props.id}>{props.label}</label>}
      {props.hint !== undefined && props.hint !== ''
        ? <HelpHint content={props.hintTitle ?? props.hint} label={props.helpLabel ?? `? ${props.label}`} />
        : null}
    </span>
  )
}

/**
 * Writes typed text after a pause, on Enter, or on blur; Escape restores the stored value.
 * `numeric` changes only the keypad; the field spec still validates every draft.
 */
export function ValueField(props: FieldProps & {
  numeric?: boolean
  placeholder?: string
  /** Slider bounds for coarse adjustment; the field spec still validates drafts. */
  range?: { min: number, max: number, step: number }
}) {
  const apply = useContext(CardApply)
  // Enter and Escape settle the draft before blur, so the resulting blur must not write again.
  const settledByKey = useRef(false)
  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (apply === null || (event.key !== 'Enter' && event.key !== 'Escape')) return
    event.preventDefault()
    settledByKey.current = true
    if (event.key === 'Enter') apply.commit()
    else apply.revert()
    event.currentTarget.blur()
  }
  const { range } = props
  const baseInputClass = props.invalid ? css.inputInvalid : css.input
  const inputClass = props.numeric === true && range === undefined
    ? `${baseInputClass} ${css.inputNumeric}`
    : baseInputClass
  const input = (
    <input
      id={props.id}
      className={inputClass}
      type="text"
      {...props.numeric === true ? { inputMode: 'numeric' as const } : {}}
      {...props.invalid ? { 'aria-invalid': true } : {}}
      value={props.text}
      placeholder={props.placeholder ?? ''}
      disabled={props.disabled}
      onChange={(event) => { props.onEdit(event.target.value) }}
      onKeyDown={onKeyDown}
      onFocus={() => { settledByKey.current = false }}
      onBlur={() => {
        if (settledByKey.current) {
          settledByKey.current = false
          return
        }
        apply?.commit()
      }}
    />
  )
  const typed = Number(props.text)
  return (
    <div className={css.field}>
      <div className={css.head}>
        <FieldHeadLabel id={props.id} label={props.label} hint={props.hint} hintTitle={props.hintTitle} helpLabel={props.helpLabel} />
        {props.overridden
          ? (
            <span className={css.badges}>
              <span className={css.badge}>{props.overriddenLabel}</span>
              <button
                type="button"
                className={css.reset}
                disabled={props.disabled}
                onClick={props.onReset}
              >
                {props.resetLabel}
              </button>
            </span>
          )
          : null}
      </div>
      {range === undefined
        ? input
        : (
          <RangeBubble
            min={range.min}
            max={range.max}
            step={range.step}
            value={props.text.trim() === '' || Number.isNaN(typed) ? range.min : typed}
            label={`${props.label} ${range.min}–${range.max}`}
            disabled={props.disabled}
            onInput={(value) => { props.onEdit(String(value)) }}
            onCommit={(value) => {
              props.onEdit(String(value))
              apply?.commit()
            }}
          >
            {input}
          </RangeBubble>
        )}
      {props.invalid ? <p className={css.invalid}>{props.invalidLabel}</p> : null}
    </div>
  )
}

const NON_SKIN_BODY_MARKERS = new Set(['dshSkinCenter', 'dshSidebarCollapsed'])
// Active skins style native select elements, so fall back to avoid selector conflicts.
function isSkinActive(): boolean {
  const datasetList = Object.keys(document.body.dataset)
  const isActive = datasetList.some(key => key.startsWith('dsh') && !NON_SKIN_BODY_MARKERS.has(key))
  return isActive
}

interface SelectOption {
  value: string
  label: string
}

const SELECT_CLOSE_MS = 100

/**
 * Uses the native select under appearance skins so element-level selectors keep working.
 * The default appearance renders an animated role="listbox" popup.
 */
export function SelectField(props: {
  id: string
  options: ReadonlyArray<SelectOption>
  value: string
  disabled: boolean
  invalid: boolean
  onEdit: (text: string) => void
}) {
  const { id, options, value } = props
  const [open, setOpen] = useState(false)
  const [closing, setClosing] = useState(false)
  const [phase, setPhase] = useState<'initial' | 'open'>('initial')
  const [activeIndex, setActiveIndex] = useState(0)
  const closeTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const wrapRef = useRef<HTMLDivElement | null>(null)
  const popupRef = useRef<HTMLDivElement | null>(null)

  const currentIndex = () => {
    const index = options.findIndex(option => option.value === value)
    return index >= 0 ? index : 0
  }

  const close = useCallback(() => {
    if (closeTimer.current !== undefined) clearTimeout(closeTimer.current)
    setClosing(true)
    closeTimer.current = setTimeout(() => {
      setClosing(false)
      setOpen(false)
    }, SELECT_CLOSE_MS)
  }, [])

  const openPopup = () => {
    if (closeTimer.current !== undefined) clearTimeout(closeTimer.current)
    setActiveIndex(currentIndex())
    setPhase('initial')
    setClosing(false)
    setOpen(true)
  }

  const commit = (index: number) => {
    const option = options[index]
    if (option) props.onEdit(option.value)
    close()
  }

  const onTriggerClick = () => {
    if (props.disabled) return
    if (open && !closing) close()
    else openPopup()
  }

  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (props.disabled) return
    const count = options.length
    switch (event.key) {
      case 'ArrowDown':
      case 'ArrowUp':
      case 'Enter':
      case ' ':
        event.preventDefault()
        if (!open) {
          openPopup()
        } else if (!closing) {
          if (event.key === 'ArrowDown') setActiveIndex(index => (index + 1) % count)
          else if (event.key === 'ArrowUp') setActiveIndex(index => (index - 1 + count) % count)
          else commit(activeIndex)
        }
        break
      case 'Escape':
        if (open) {
          event.preventDefault()
          event.stopPropagation()
          close()
        }
        break
      case 'Tab':
        if (open) close()
        break
    }
  }

  useEffect(() => () => {
    if (closeTimer.current !== undefined) clearTimeout(closeTimer.current)
  }, [])
  useLayoutEffect(() => {
    if (open && !closing && phase === 'initial') {
      void popupRef.current?.offsetHeight
      setPhase('open')
    }
  }, [open, closing, phase])

  useEffect(() => {
    if (!open) return
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target
      if (target instanceof Node && !wrapRef.current?.contains(target)) close()
    }
    document.addEventListener('pointerdown', onPointerDown)
    return () => document.removeEventListener('pointerdown', onPointerDown)
  }, [open, close])

  useEffect(() => {
    if (props.disabled && open) close()
  }, [props.disabled, open, close])

  if (isSkinActive()) {
    return (
      <select
        id={id}
        className={css.select}
        value={value}
        disabled={props.disabled}
        onChange={(event) => { props.onEdit(event.target.value) }}
      >
        {options.map(option => (
          <option key={option.value} value={option.value}>{option.label}</option>
        ))}
      </select>
    )
  }

  const label = options.find(option => option.value === value)?.label ?? ''
  const popupClass = closing
    ? `${css.selectPopup} ${css.selectPopupClose}`
    : phase === 'open'
      ? `${css.selectPopup} ${css.selectPopupOpen}`
      : css.selectPopup
  return (
    <div className={css.selectWrap} ref={wrapRef}>
      <button
        type="button"
        id={id}
        className={`${css.select} ${css.selectButton}`}
        disabled={props.disabled}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-activedescendant={open ? `${id}-o${activeIndex}` : undefined}
        aria-invalid={props.invalid || undefined}
        onClick={onTriggerClick}
        onKeyDown={onKeyDown}
      >
        <span className={css.selectLabel} title={label}>{label}</span>
        <svg
          width="14"
          height="14"
          viewBox="0 0 14 14"
          fill="none"
          xmlns="http://www.w3.org/2000/svg"
          className={open ? `${css.selectChevron} ${css.selectChevronOpen}` : css.selectChevron}
          aria-hidden="true"
        >
          <path
            d="M11.8486 5.5L11.4238 5.92383L8.69727 8.65137C8.44157 8.90706 8.21562 9.13382 8.01172 9.29785C7.79912 9.46883 7.55595 9.61756 7.25 9.66602C7.08435 9.69222 6.91565 9.69222 6.75 9.66602C6.44405 9.61756 6.20088 9.46883 5.98828 9.29785C5.78438 9.13382 5.55843 8.90706 5.30273 8.65137L2.57617 5.92383L2.15137 5.5L3 4.65137L3.42383 5.07617L6.15137 7.80273C6.42595 8.07732 6.59876 8.24849 6.74023 8.3623C6.87291 8.46904 6.92272 8.47813 6.9375 8.48047C6.97895 8.48703 7.02105 8.48703 7.0625 8.48047C7.07728 8.47813 7.12709 8.46904 7.25977 8.3623C7.40124 8.24849 7.57405 8.07732 7.84863 7.80273L10.5762 5.07617L11 4.65137L11.8486 5.5Z"
            fill="currentColor"
          />
        </svg>
      </button>
      {open
        ? (
          <div className={popupClass} role="listbox" ref={popupRef}>
            {options.map((option, index) => (
              <div
                key={option.value}
                id={`${id}-o${index}`}
                role="option"
                aria-selected={option.value === value}
                className={`${css.selectOption}${option.value === value ? ` ${css.selectOptionSelected}` : ''}${index === activeIndex && !closing ? ` ${css.selectOptionActive}` : ''}`}
                onClick={() => { commit(index) }}
              >
                {option.label}
              </div>
            ))}
          </div>
        )
        : null}
    </div>
  )
}

export function SegmentField(props: {
  id: string
  label: string
  options: ReadonlyArray<SelectOption>
  value: string
  disabled: boolean
  invalid: boolean
  onEdit: (text: string) => void
  groupClassName?: string
}) {
  return (
    <SegmentGroup
      id={props.id}
      role="group"
      aria-label={props.label}
      aria-invalid={props.invalid || undefined}
      className={props.groupClassName}
    >
      {props.options.map((option, index) => {
        const active = option.value === props.value
        return (
          <button
            key={option.value}
            type="button"
            className={css.segment}
            aria-pressed={active}
            disabled={props.disabled}
            data-active={active ? '' : undefined}
            data-segment-index={index}
            onClick={() => {
              if (!active) props.onEdit(option.value)
            }}
          >
            {option.label}
          </button>
        )
      })}
    </SegmentGroup>
  )
}

export type FieldPresentation = 'select' | 'segment'

/** Four options or wide labels take a full row under the label rather than wrapping inside one pill track. */
export function shouldStackSegmentOptions(options: ReadonlyArray<{ label: string }>): boolean {
  if (options.length > 3) return true
  let units = 0
  for (const option of options) {
    for (const ch of option.label) units += (ch.codePointAt(0) ?? 0) > 0x2e7f ? 2 : 1
  }
  return units > 24
}

export function BooleanField(props: FieldProps & {
  inheritLabel: string
  onLabel: string
  offLabel: string
  /** Defaults to segments because all three labels fit on one row. */
  presentation?: FieldPresentation
}) {
  const segmented = props.presentation !== 'select'
  const options = [
    { value: '', label: props.inheritLabel },
    { value: 'true', label: props.onLabel },
    { value: 'false', label: props.offLabel },
  ]
  const stacked = segmented && shouldStackSegmentOptions(options)
  return (
    <div className={stacked ? `${css.field} ${css.fieldWide}` : css.field}>
      <div className={css.head}>
        <FieldHeadLabel id={segmented ? undefined : props.id} label={props.label} hint={props.hint} hintTitle={props.hintTitle} helpLabel={props.helpLabel} />
        {props.overridden
          ? (
            <span className={css.badges}>
              <span className={css.badge}>{props.overriddenLabel}</span>
              <button
                type="button"
                className={css.reset}
                disabled={props.disabled}
                onClick={props.onReset}
              >
                {props.resetLabel}
              </button>
            </span>
          )
          : null}
      </div>
      {segmented
        ? (
          <SegmentField
            id={props.id}
            label={props.label}
            options={options}
            value={props.text}
            disabled={props.disabled}
            invalid={props.invalid}
            onEdit={props.onEdit}
          />
        )
        : (
          <SelectField
            id={props.id}
            options={options}
            value={props.text}
            disabled={props.disabled}
            invalid={props.invalid}
            onEdit={props.onEdit}
          />
        )}
      {props.invalid ? <p className={css.invalid}>{props.invalidLabel}</p> : null}
    </div>
  )
}

export function ChoiceField(props: FieldProps & {
  inheritLabel: string
  choices: ReadonlyArray<{ value: string; label: string }>
  /** Defaults to select because deployment-defined choice lists may outgrow a segment row. */
  presentation?: FieldPresentation
  groupClassName?: string
}) {
  const segmented = props.presentation === 'segment'
  const options = [{ value: '', label: props.inheritLabel }, ...props.choices]
  const stacked = segmented && shouldStackSegmentOptions(options)
  return (
    <div className={stacked ? `${css.field} ${css.fieldWide}` : css.field}>
      <div className={css.head}>
        <FieldHeadLabel id={segmented ? undefined : props.id} label={props.label} hint={props.hint} hintTitle={props.hintTitle} helpLabel={props.helpLabel} />
        {props.overridden
          ? (
            <span className={css.badges}>
              <span className={css.badge}>{props.overriddenLabel}</span>
              <button
                type="button"
                className={css.reset}
                disabled={props.disabled}
                onClick={props.onReset}
              >
                {props.resetLabel}
              </button>
            </span>
          )
          : null}
      </div>
      {segmented
        ? (
          <SegmentField
            id={props.id}
            label={props.label}
            options={options}
            value={props.text}
            disabled={props.disabled}
            invalid={props.invalid}
            onEdit={props.onEdit}
            groupClassName={props.groupClassName}
          />
        )
        : (
          <SelectField
            id={props.id}
            options={options}
            value={props.text}
            disabled={props.disabled}
            invalid={props.invalid}
            onEdit={props.onEdit}
          />
        )}
      {props.invalid ? <p className={css.invalid}>{props.invalidLabel}</p> : null}
    </div>
  )
}

/**
 * Uses a real button with role="switch" so keyboard and assistive activation announce state.
 * The thumb animates only after a local press, not when external values or tab restoration redraw it.
 */
export function ToggleSwitch(props: {
  labelledBy?: string
  ariaLabel?: string
  checked: boolean
  disabled?: boolean
  onChange: (next: boolean) => void
}) {
  const [moved, setMoved] = useState(false)
  return (
    <button
      type="button"
      className={css.toggle}
      role="switch"
      aria-checked={props.checked}
      aria-labelledby={props.labelledBy}
      aria-label={props.labelledBy === undefined ? props.ariaLabel : undefined}
      disabled={props.disabled}
      data-moved={moved ? '' : undefined}
      onClick={() => {
        setMoved(true)
        props.onChange(!props.checked)
      }}
    >
      <span className={css.toggleTrack}><span className={css.toggleThumb} /></span>
    </button>
  )
}
