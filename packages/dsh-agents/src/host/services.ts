/** Optional services must use ctx.get; an un-injected property read throws. */
import type { Context } from '@deepseek-ai/cordis'

/** Optional faces resolve through Cordis's single-argument ctx.get visibility. */
export function readService<T>(ctx: Context, name: string): T | undefined {
  try {
    const get = (ctx as { get?: (service: string) => unknown }).get
    return typeof get === 'function' ? get.call(ctx, name) as T | undefined : undefined
  } catch {
    return undefined
  }
}
