
export type DegradedStage = 'import' | 'shape' | 'start'

export interface DegradedRow {
  plugin: string
  stage: DegradedStage
  reason: string
}

export function degradedRowOf(body: unknown, plugin: string): DegradedRow | undefined {
  if (typeof body !== 'object' || body === null) return undefined
  const ledger = (body as { ok?: unknown; degraded?: unknown })
  if (ledger.ok !== true || !Array.isArray(ledger.degraded)) return undefined
  for (const entry of ledger.degraded) {
    if (typeof entry !== 'object' || entry === null) continue
    const record = entry as { plugin?: unknown; stage?: unknown; reason?: unknown }
    if (record.plugin !== plugin) continue
    const stage = record.stage === 'import' || record.stage === 'shape' || record.stage === 'start' ? record.stage : undefined
    if (stage === undefined) continue
    return { plugin, stage, reason: typeof record.reason === 'string' ? record.reason : '' }
  }
  return undefined
}

const OWNED_BY_PROCESS_RE = /already owned by process\s+(\d+)/

const UNCONFIRMED_OWNER_MARKER = 'reused after a crash'

export function ledgerOwnerPid(reason: string): number | undefined {
  if (reason.includes(UNCONFIRMED_OWNER_MARKER)) return undefined
  const match = OWNED_BY_PROCESS_RE.exec(reason)
  if (match === null) return undefined
  const pid = Number(match[1])
  return Number.isSafeInteger(pid) && pid > 0 ? pid : undefined
}
