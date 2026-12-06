/** Optional services must use ctx.get; an un-injected property read throws. */
import type { Context } from '@deepseek-ai/cordis'

/** Default to inactive providers so optional faces do not depend on load order. */
export function readService<T>(ctx: Context, name: string, requireActive = true): T | undefined {
  try {
    const get = (ctx as { get?: (service: string, strict?: boolean) => unknown }).get
    return typeof get === 'function' ? get.call(ctx, name, requireActive) as T | undefined : undefined
  } catch {
    return undefined
  }
}
