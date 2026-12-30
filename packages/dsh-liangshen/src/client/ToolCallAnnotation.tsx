import type { ReactElement } from 'react'
import type { LiangShenKey } from './locales.ts'

export interface ToolCallAnnotationProps {
  readonly callId: string
  readonly toolName: string
  readonly isLiangShen?: () => boolean
  readonly t: (key: LiangShenKey) => string
}

export function LiangShenToolAnnotation({ toolName, isLiangShen, t }: ToolCallAnnotationProps): ReactElement | null {
  if (toolName === 'tool_activate') {
    return <span data-liangshen-annotation="tool-activate">{t('annotation.pagedActivate')}</span>
  }
  if ((toolName === 'run_code' || toolName === 'cua_run_code') && isLiangShen?.() === true) {
    return <span data-liangshen-annotation="ptc">{t('annotation.ptcRun')}</span>
  }
  return null
}
