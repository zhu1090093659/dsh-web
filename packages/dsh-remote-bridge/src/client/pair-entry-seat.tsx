import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import { PairEntry } from './PairEntry.tsx'
import type { PairTokenOutcome } from './pair-token.ts'

export const PAIR_ENTRY_SLOT = 'sidebar.footer.action'
export const PAIR_ENTRY_ID = 'remote-bridge'
export const PAIR_ENTRY_ORDER = 20
const NS = 'remote-bridge'

export interface PairEntrySeatDeps {
  read: () => Promise<PairTokenOutcome>
  copy: (text: string) => Promise<boolean>
}

export function registerPairEntrySeat(ctx: ClientContext, deps: PairEntrySeatDeps): void {
  ctx.slots.inject(PAIR_ENTRY_SLOT, () => {
    try {
      return ctx.slots.register({
        name: PAIR_ENTRY_SLOT,
        id: PAIR_ENTRY_ID,
        order: PAIR_ENTRY_ORDER,
        locale: NS,
        inject: () => ({ read: deps.read, copy: deps.copy }),
      }, PairEntry)
    } catch {
      return () => {}
    }
  })
}
