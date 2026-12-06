import {
  SSH_INTEGRATION_KEY,
  SSH_LEDGER_VERSION,
  parseSshLedgerPayload,
  trimSshLedgerPayload,
  type SshLedgerPayload,
} from '../core/ledger.ts'
import { isTerminalRunPhase, type SshRunRecord } from '../core/target.ts'

export { SSH_INTEGRATION_KEY }
export type { SshPendingInstruction } from '../core/ledger.ts'

export const HOST_HISTORY_LIMIT = 20

export type HostSshPayload = Omit<SshLedgerPayload, 'version'>

export function readHostPayload(raw: unknown): HostSshPayload | undefined {
  const frozen = parseSshLedgerPayload(raw)
  if (!frozen.ok) return undefined
  const { version: _version, ...payload } = frozen.value
  return { ...payload, history: [...payload.history] }
}

export function writeHostPayload(next: HostSshPayload, now: number): Record<string, unknown> {
  const trimmed = trimSshLedgerPayload({ ...next, version: SSH_LEDGER_VERSION, updatedAt: now }, {
    maxHistory: HOST_HISTORY_LIMIT,
  })
  // The board deletes keys written as undefined, so cleared members must be explicit
  // before JSON serialization drops them.
  return {
    ...trimmed,
    target: trimmed.target,
    activeRun: trimmed.activeRun,
    pending: trimmed.pending,
  }
}

export function withActiveRun(payload: HostSshPayload, run: SshRunRecord): HostSshPayload {
  return { ...payload, activeRun: run, history: [...payload.history] }
}

export function withSettledRun(payload: HostSshPayload, run: SshRunRecord): HostSshPayload {
  const history = [...payload.history.filter(record => record.runId !== run.runId), run]
  const next: HostSshPayload = {
    ...payload,
    history: history.slice(Math.max(0, history.length - HOST_HISTORY_LIMIT)),
  }
  delete next.activeRun
  return next
}

/**
 * Historical runs remain addressable for log replay.
 */
export function findRun(payload: HostSshPayload | undefined, runId: string): SshRunRecord | undefined {
  if (payload === undefined) return undefined
  if (payload.activeRun?.runId === runId) return payload.activeRun
  return payload.history.find(record => record.runId === runId)
}

export function latestSessionId(payload: HostSshPayload): string | undefined {
  const candidates = [...payload.history, ...(payload.activeRun === undefined ? [] : [payload.activeRun])]
  for (let index = candidates.length - 1; index >= 0; index -= 1) {
    const sessionId = candidates[index]?.sessionId
    if (sessionId !== undefined && sessionId !== '') return sessionId
  }
  return undefined
}

export function liveRunOf(payload: HostSshPayload): SshRunRecord | undefined {
  const run = payload.activeRun
  if (run === undefined) return undefined
  return isTerminalRunPhase(run.phase) ? undefined : run
}
