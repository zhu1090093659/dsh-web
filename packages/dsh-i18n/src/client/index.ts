/**
 * Registers family-owned ru namespaces; DSH owns the language and shell dictionaries.
 * A duplicate namespace keeps its existing owner, and teardown releases only successful registrations.
 */
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import { ruDictionaries } from './ru/index.ts'

export const RU_LOCALE = 'ru' as const

export const inject = ['locale']

export function apply(ctx: ClientContext): void {
  ctx.effect(() => {
    const disposers: Array<() => void> = []
    for (const [ns, dict] of Object.entries(ruDictionaries)) {
      try {
        disposers.push(ctx.locale.register(ns, RU_LOCALE, dict))
      } catch {
        // Another owner already registered this (ns, locale).
      }
    }
    return () => {
      for (const dispose of disposers) dispose()
    }
  }, 'dsh-i18n: family ru dictionaries')
}
