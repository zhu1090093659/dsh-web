
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { CODE_SQUADS_UNAVAILABLE } from '../core/protocol.ts'
import { SquadRefusal } from '../core/squads.ts'

export const SQUAD_LEDGER_FILE = 'ledger.json'

export const SQUAD_LEDGER_LOCK_FILE = 'ledger.json.lock'

export const SQUAD_LEDGER_SCHEMA_VERSION = 1

export interface SquadLedgerDocument {
  teams: readonly unknown[]
  runs: readonly unknown[]
  host: { ownerPid?: number }
}

const CODE_LEDGER_CORRUPT = 'ledger-corrupt'

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function corrupt(reason: string): SquadRefusal {
  return new SquadRefusal(CODE_LEDGER_CORRUPT, 'the dsh-agents ledger ' + reason)
}

async function ownerOf(directory: string): Promise<{ ownerPid?: number }> {
  try {
    const parsed = record(JSON.parse(await readFile(join(directory, SQUAD_LEDGER_LOCK_FILE), 'utf8')))
    const pid = parsed?.pid
    return typeof pid === 'number' && Number.isInteger(pid) && pid > 0 ? { ownerPid: pid } : {}
  } catch {
    return {}
  }
}

export async function readSquadLedger(directory: string): Promise<SquadLedgerDocument> {
  const file = join(directory, SQUAD_LEDGER_FILE)
  let text: string
  try {
    text = await readFile(file, 'utf8')
  } catch (error) {
    throw new SquadRefusal(CODE_SQUADS_UNAVAILABLE, 'this host serves no dsh-agents squad domain over loopback and holds no ledger at ' + file + ': ' + messageOf(error))
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    throw corrupt('at ' + file + ' is not valid JSON: ' + messageOf(error))
  }
  const document = record(parsed)
  if (document === undefined) throw corrupt('is not a JSON object')
  if (document.schemaVersion !== SQUAD_LEDGER_SCHEMA_VERSION) {
    throw corrupt('declares generation ' + String(document.schemaVersion) + ', and this build reads ' + String(SQUAD_LEDGER_SCHEMA_VERSION))
  }
  if (typeof document.revision !== 'number' || !Number.isInteger(document.revision) || document.revision < 0) {
    throw corrupt('carries no usable revision')
  }
  if (!Array.isArray(document.teams) || !Array.isArray(document.runs)) throw corrupt('holds no team/run arrays')
  return { teams: document.teams, runs: document.runs, host: await ownerOf(directory) }
}
