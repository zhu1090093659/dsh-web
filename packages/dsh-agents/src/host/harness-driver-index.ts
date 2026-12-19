import type { HarnessDriver, HarnessDriverContext } from './harness-driver.ts'
import { AcpHarnessDriver } from './harness-driver-acp.ts'
import { ClaudeStreamJsonHarnessDriver } from './harness-driver-claude.ts'
import { CodexAppServerHarnessDriver } from './harness-driver-codex.ts'

/** Builds the persistent protocol driver named by the adapter's protocol descriptor. */
export function createHarnessDriver(ctx: HarnessDriverContext): HarnessDriver {
  const protocol = ctx.adapter.protocol
  if (protocol === undefined) throw new Error('the adapter declares no persistent streaming protocol')
  switch (protocol.kind) {
    case 'acp': return new AcpHarnessDriver(ctx)
    case 'claude-stream-json': return new ClaudeStreamJsonHarnessDriver(ctx)
    case 'codex-app-server': return new CodexAppServerHarnessDriver(ctx)
    default: throw new Error('the adapter declares no persistent streaming protocol')
  }
}