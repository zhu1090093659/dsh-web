import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-slots/client'
import { en, WIN_BASH_LOCALE_NAMESPACE, zh } from './locales.ts'
import { registerWinBashToolview } from './toolview-slot.ts'

export const inject = ['slots', 'locale']

export function apply(ctx: ClientContext): void {
  ctx.effect(() => {
    try {
      return ctx.locale.register(WIN_BASH_LOCALE_NAMESPACE, { zh, en })
    } catch {
      return () => {}
    }
  }, 'dsh-win-bash: dictionaries')
  registerWinBashToolview(ctx, WIN_BASH_LOCALE_NAMESPACE)
}

export type { WinBashKey } from './locales.ts'
