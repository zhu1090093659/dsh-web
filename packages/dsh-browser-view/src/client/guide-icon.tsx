import type { IconProps } from '@deepseek-ai/dsh-client-ui-primitives/client'

export function BrowserViewGuideGlyph({ size = 16, className }: IconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      className={className}
      aria-hidden="true"
      focusable="false"
    >
      <rect x="1.75" y="2.25" width="12.5" height="11.5" rx="1.75" fill="none" stroke="currentColor" strokeWidth="1.2" />
      <path d="M1.75 5.75h12.5" fill="none" stroke="currentColor" strokeWidth="1.2" />
      <circle cx="3.9" cy="4" r="0.7" fill="currentColor" />
      <path d="M7.4 8.15l3.85 1.7-1.6.65-.7 1.65z" fill="currentColor" />
    </svg>
  )
}
