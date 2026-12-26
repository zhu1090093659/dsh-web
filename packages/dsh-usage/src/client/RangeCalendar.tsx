import { useEffect, useRef, useState, type ReactNode, type RefObject } from 'react'
import { t } from './locales.ts'
import { monthCalendarCells, quickRange, shiftMonthKey, weekdayNarrowLabels } from './overview-format.ts'
import styles from './usage.module.css'

export interface RangeCalendarProps {
  todayKey: string
  range: { from: string; to: string }
  triggerRef: RefObject<HTMLButtonElement | null>
  onSelectRange: (range: { from: string; to: string }) => void
  onClose: () => void
}

const WEEKDAYS = weekdayNarrowLabels

export function RangeCalendar(props: RangeCalendarProps): ReactNode {
  const { todayKey, range, triggerRef, onSelectRange, onClose } = props
  const [monthKey, setMonthKey] = useState(() => todayKey.slice(0, 7))
  const [draftStart, setDraftStart] = useState<string | undefined>(undefined)
  const dialogRef = useRef<HTMLDivElement | null>(null)

  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose

  useEffect(() => {
    const node = dialogRef.current
    if (node !== null) {
      const preferred = node.querySelector<HTMLButtonElement>(`[data-date="${range.from}"]:not(:disabled)`)
      const fallback = node.querySelector<HTMLButtonElement>('button:not(:disabled)')
      ;(preferred ?? fallback)?.focus()
    }
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      event.stopPropagation()
      triggerRef.current?.focus()
      onCloseRef.current()
    }
    const onPointerDown = (event: PointerEvent): void => {
      const target = event.target
      if (!(target instanceof Node)) return
      if (dialogRef.current?.contains(target) || triggerRef.current?.contains(target)) return
      onCloseRef.current()
    }
    document.addEventListener('keydown', onKeyDown, true)
    document.addEventListener('pointerdown', onPointerDown)
    return () => {
      document.removeEventListener('keydown', onKeyDown, true)
      document.removeEventListener('pointerdown', onPointerDown)
    }
  }, [range.from, triggerRef])

  const commit = (next: { from: string; to: string }): void => {
    onSelectRange(next)
    triggerRef.current?.focus()
    onClose()
  }

  const pickDay = (date: string): void => {
    if (date > todayKey) return
    if (draftStart === undefined) {
      setDraftStart(date)
      return
    }
    const from = date < draftStart ? date : draftStart
    const to = date < draftStart ? draftStart : date
    commit({ from, to })
  }

  const { leading, days } = monthCalendarCells(monthKey)
  const currentMonth = todayKey.slice(0, 7)
  const weekdays = WEEKDAYS()
  const anchorStart = draftStart ?? range.from
  const anchorEnd = draftStart ?? range.to

  return (
    <div ref={dialogRef} className={styles.calendarPopover} role="dialog" aria-label={t('usage.period.pickDays')}>
      <div className={styles.calQuickRow}>
        <button type="button" className={styles.calQuickBtn} onClick={() => commit(quickRange('yesterday', todayKey))}>{t('usage.period.yesterday')}</button>
        <button type="button" className={styles.calQuickBtn} onClick={() => commit(quickRange('month', todayKey))}>{t('usage.period.month')}</button>
        <button type="button" className={styles.calQuickBtn} onClick={() => commit(quickRange('lastMonth', todayKey))}>{t('usage.period.lastMonth')}</button>
        <button type="button" className={styles.calCloseBtn} aria-label={t('usage.period.close')} title={t('usage.period.close')} onClick={() => { triggerRef.current?.focus(); onClose() }}>
          <svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden="true">
            <path d="m4 4 8 8M12 4l-8 8" />
          </svg>
        </button>
      </div>
      <div className={styles.calMonthBar}>
        <button type="button" className={styles.calNavBtn} aria-label={t('usage.period.prevMonth')} title={t('usage.period.prevMonth')} onClick={() => setMonthKey((key) => shiftMonthKey(key, -1))}>
          <svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="m10 3.5-4.5 4.5L10 12.5" />
          </svg>
        </button>
        <span className={styles.calMonthTitle} aria-live="polite">{monthKey}</span>
        <button type="button" className={styles.calNavBtn} aria-label={t('usage.period.nextMonth')} title={t('usage.period.nextMonth')} disabled={monthKey >= currentMonth} onClick={() => setMonthKey((key) => shiftMonthKey(key, 1))}>
          <svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="m6 3.5 4.5 4.5L6 12.5" />
          </svg>
        </button>
      </div>
      <div className={styles.calGrid}>
        {weekdays.map((label, index) => (
          <span key={index} className={styles.calWeekday} aria-hidden="true">{label}</span>
        ))}
        {Array.from({ length: leading }, (_, index) => (
          <span key={`blank-${index}`} className={styles.calBlank} aria-hidden="true" />
        ))}
        {days.map((date) => {
          const future = date > todayKey
          const inRange = !future && date >= anchorStart && date <= anchorEnd
          const isEdge = !future && (date === anchorStart || date === anchorEnd)
          const className = [
            styles.calDay,
            inRange ? styles.calDayInRange : '',
            isEdge ? styles.calDayEdge : '',
            date === todayKey ? styles.calDayToday : '',
          ].filter(Boolean).join(' ')
          return (
            <button
              key={date}
              type="button"
              className={className}
              data-date={date}
              title={date}
              aria-label={date}
              aria-pressed={inRange}
              disabled={future}
              aria-disabled={future}
              onClick={() => pickDay(date)}
            >
              {Number(date.slice(8, 10))}
            </button>
          )
        })}
      </div>
      <div className={styles.calHint}>{draftStart !== undefined ? t('usage.period.daysPicked', { range: draftStart }) + ' · ' : ''}{t('usage.period.hint')}</div>
    </div>
  )
}