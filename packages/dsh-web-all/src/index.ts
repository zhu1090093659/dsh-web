import type { Context } from '@deepseek-ai/cordis'
import { apply as shellApply } from './shell.ts'
import type { ShellConfigInput } from './shell.ts'

export const inject = [] as const

export function apply(ctx: Context, config: ShellConfigInput): Promise<void> {
  return shellApply(ctx, config)
}
