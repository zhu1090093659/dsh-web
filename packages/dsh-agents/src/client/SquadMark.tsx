
import type { ReactElement } from 'react'

export function SquadMark(): ReactElement {
  return (
    <svg width="18" height="18" viewBox="0 0 18 18" fill="none" aria-hidden="true">
      <path
        d="M 7.55 5.85 L 5.05 12.15 M 10.45 5.85 L 12.95 12.15 M 6.1 13.8 L 11.9 13.8"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
      />
      <circle cx="9" cy="4.3" r="2.15" fill="currentColor" />
      <circle cx="4" cy="13.8" r="2.15" fill="currentColor" />
      <circle cx="14" cy="13.8" r="2.15" fill="currentColor" />
    </svg>
  )
}
