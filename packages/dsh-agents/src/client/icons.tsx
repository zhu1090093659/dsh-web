import type { ReactNode } from 'react'
import type { StatusTone } from './runs.ts'

const TONES: Record<StatusTone, ReactNode> = {
  pending: (
    <>
      <circle cx="8" cy="8" r="5.6" />
      <path d="M8 4.9v3.4l2.2 1.5" />
    </>
  ),
  active: <path d="M6.3 4.9 11.1 8l-4.8 3.1z" />,
  success: <path d="M4.2 8.3 6.7 10.8 11.8 5.4" />,
  error: <path d="M5.2 5.2l5.6 5.6M10.8 5.2l-5.6 5.6" />,
}

export function StatusGlyph({ tone }: { tone: StatusTone }): ReactNode {
  return (
    <svg
      viewBox="0 0 16 16"
      width={12}
      height={12}
      fill="none"
      stroke="currentColor"
      strokeWidth="1.3"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      {TONES[tone]}
    </svg>
  )
}
