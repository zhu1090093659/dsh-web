import type { TaskRecord } from './tasks.ts'

export interface CardDefaults {
  mode?: string
  permission?: string
  model?: string
  reasoningEffort?: string
}

export interface CardTargetSource {
  kind: 'duplicate' | 'parent'
  task: Pick<TaskRecord, 'mode' | 'permission' | 'model' | 'reasoningEffort'>
}

export interface CardTargetSeed {
  mode: string
  permission: string
  model: string
  reasoningEffort: string
}

function textOf(value: string | undefined): string {
  return value?.trim() ?? ''
}

export function resolveCardTargets(
  defaults: CardDefaults | undefined,
  source: CardTargetSource | undefined,
  picked?: Partial<CardTargetSeed>,
): CardTargetSeed {
  const defaultMode = textOf(defaults?.mode)
  const defaultPermission = textOf(defaults?.permission)
  const defaultModel = textOf(defaults?.model)
  const defaultEffort = defaultModel === '' ? '' : textOf(defaults?.reasoningEffort)
  const chosen = {
    mode: textOf(picked?.mode),
    permission: textOf(picked?.permission),
    model: textOf(picked?.model),
    reasoningEffort: textOf(picked?.reasoningEffort),
  }
  const copied = source === undefined ? undefined : {
    mode: textOf(source.task.mode),
    permission: textOf(source.task.permission),
    model: textOf(source.task.model),
    reasoningEffort: textOf(source.task.reasoningEffort),
  }

  const inherited = (key: 'mode' | 'permission' | 'model'): string => {
    const fallback = key === 'mode' ? defaultMode : key === 'model' ? defaultModel : defaultPermission
    // A parent's binding never travels; a duplicate's does (it is not a link).
    if (copied === undefined || (key === 'permission' && source?.kind === 'parent')) return fallback
    return copied[key] === '' ? fallback : copied[key]
  }

  const mode = chosen.mode === '' ? inherited('mode') : chosen.mode
  const permission = chosen.permission === '' ? inherited('permission') : chosen.permission
  const model = chosen.model === '' ? inherited('model') : chosen.model

  let reasoningEffort = chosen.reasoningEffort
  if (reasoningEffort === '' && chosen.model === '') {
    const sourced = copied === undefined ? '' : copied.reasoningEffort
    reasoningEffort = sourced !== '' ? sourced : (model !== '' && model === defaultModel ? defaultEffort : '')
  }

  return { mode, permission, model, reasoningEffort }
}
