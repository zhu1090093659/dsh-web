import type { ReactElement } from 'react'
import type { LiangShenKey } from './locales.ts'

export interface ToolCallAnnotationProps {
  readonly callId: string
  readonly toolName: string
  readonly t: (key: LiangShenKey) => string
}

export function LiangShenToolAnnotation({ toolName, t }: ToolCallAnnotationProps): ReactElement | null {
  if (toolName === 'tool_activate') {
    return <span data-liangshen-annotation="tool-activate">{t('annotation.pagedActivate')}</span>
  }
  if (toolName === 'run_code' || toolName === 'cua_run_code') {
    return <span data-liangshen-annotation="ptc">{t('annotation.ptcRun')}</span>
  }
  return null
}
