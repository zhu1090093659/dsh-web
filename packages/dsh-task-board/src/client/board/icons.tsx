import type { ReactNode, ReactElement } from 'react'

const GLYPH = {
  viewBox: '0 0 16 16',
  fill: 'none',
  stroke: 'currentColor',
  strokeWidth: 1.3,
  strokeLinecap: 'round',
  strokeLinejoin: 'round',
  'aria-hidden': true,
} as const

export interface BoardIconProps {
  size?: number
}

function Glyph({ size = 14, children }: BoardIconProps & { children: ReactNode }): ReactElement {
  return (
    <svg {...GLYPH} width={size} height={size}>
      {children}
    </svg>
  )
}

export function IconChevronLeft(props: BoardIconProps): ReactElement {
  return <Glyph {...props}><path d="M10 3.5 5.5 8 10 12.5" /></Glyph>
}

export function IconClose(props: BoardIconProps): ReactElement {
  return <Glyph {...props}><path d="M4.5 4.5l7 7M11.5 4.5l-7 7" /></Glyph>
}

export function IconPlus(props: BoardIconProps): ReactElement {
  return <Glyph {...props}><path d="M8 3.5v9M3.5 8h9" /></Glyph>
}

export function IconSession(props: BoardIconProps): ReactElement {
  return (
    <Glyph {...props}>
      <rect x="2.2" y="3.2" width="11.6" height="9.6" rx="1.6" />
      <path d="M5.3 6.6l1.9 1.7-1.9 1.7M8.8 10h2.4" />
    </Glyph>
  )
}

export function IconCompactRows(props: BoardIconProps): ReactElement {
  return <Glyph {...props}><path d="M3 4.5h10M3 8h10M3 11.5h10" /></Glyph>
}

export function IconExpandRows(props: BoardIconProps): ReactElement {
  return (
    <Glyph {...props}>
      <rect x="2.6" y="2.6" width="10.8" height="4.4" rx="1.2" />
      <rect x="2.6" y="9" width="10.8" height="4.4" rx="1.2" />
    </Glyph>
  )
}

export function IconClock(props: BoardIconProps): ReactElement {
  return (
    <Glyph {...props}>
      <circle cx="8" cy="8" r="5.4" />
      <path d="M8 5.2V8l2 1.4" />
    </Glyph>
  )
}
