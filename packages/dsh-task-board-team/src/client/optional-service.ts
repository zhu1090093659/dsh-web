/** Probe optional browser services with ctx.get so an undeclared service cannot fail the shell boot. */
import type { Context as ClientContext } from '@deepseek-ai/cordis'

export function optionalService(ctx: ClientContext, name: string): unknown {
  try {
    const get = (ctx as unknown as { get?: (name: string) => unknown }).get
    return get === undefined ? undefined : get.call(ctx, name)
  } catch {
    return undefined
  }
}
