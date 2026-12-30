import type { ReactElement } from 'react'
import type { UseProjection } from '@deepseek-ai/dsh-api-session-controller/client'
import type {} from '@deepseek-ai/dsh-agent-preset-registry/types'
import { LIANGSHEN_PRESET_ID } from '../core/lever.ts'
import type { LiangShenKey } from './locales.ts'

export interface ToolCallAnnotationProps {
  readonly callId: string
  readonly toolName: string
  readonly useProjection: UseProjection
  readonly t: (key: LiangShenKey) => string
}

export function LiangShenToolAnnotation({ toolName, useProjection, t }: ToolCallAnnotationProps): ReactElement | null {
  const isLiangShenSession = useProjection('agentPreset', preset => preset === LIANGSHEN_PRESET_ID)
  if (!isLiangShenSession) return null
  if (toolName === 'tool_activate') {
    return <span data-liangshen-annotation="tool-activate">{t('annotation.pagedActivate')}</span>
  }
  if (toolName === 'run_code' || toolName === 'cua_run_code') {
    return <span data-liangshen-annotation="ptc">{t('annotation.ptcRun')}</span>
  }
  return null
}
