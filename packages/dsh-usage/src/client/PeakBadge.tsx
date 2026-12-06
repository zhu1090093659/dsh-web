

import type { ReactNode } from 'react'
import { t } from './locales.ts'
import styles from './usage.module.css'


export interface PeakBadgeProps {

  peak: boolean

  boundaryMs: number

  variant: 'compact' | 'full'
}


export function formatClock(ms: number): string {
  try {
    return new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
  } catch {
    return ''
  }
}


export function PeakBadge(props: PeakBadgeProps): ReactNode {
  const { peak, boundaryMs, variant } = props
  const sentence = t(peak ? 'usage.peak.on' : 'usage.peak.off', { time: formatClock(boundaryMs) })
  return (
    <span
      className={variant === 'full' ? styles.peakLine : styles.peakBadge}
      data-peak={peak ? 'on' : 'off'}
      data-dsh-part="peak-status"
      title={sentence}
    >
      <span className={styles.peakDot} aria-hidden="true" />
      {variant === 'full' ? sentence : t(peak ? 'usage.peak.tag.on' : 'usage.peak.tag.off')}
    </span>
  )
}
