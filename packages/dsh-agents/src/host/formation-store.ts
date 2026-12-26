import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { AgentsError } from '../core/errors.ts'
import { MAX_FORMATION_OPERATIONS } from '../core/formation.ts'
import {
  FORMATION_STORE_SCHEMA_VERSION,
  readStoredOperation,
  type FormationOperation,
} from '../core/formation-record.ts'
import { commitLedgerFile } from './ledger.ts'
import { agentsHomeDirectory } from './home.ts'

export const FORMATION_STORE_FILE = 'formation-operations.json'

export interface FormationStoreDocument {
  readonly schemaVersion: typeof FORMATION_STORE_SCHEMA_VERSION
  readonly operations: FormationOperation[]
}

function orderOperations(list: readonly FormationOperation[]): FormationOperation[] {
  return [...list].sort((left, right) => {
    if (left.createdAt !== right.createdAt) return right.createdAt - left.createdAt
    return left.id < right.id ? 1 : left.id > right.id ? -1 : 0
  })
}

export class FormationOperationStore {
  readonly file: string
  private readonly ownerPid: number
  private operations: FormationOperation[]
  private disposed = false

  private constructor(file: string, ownerPid: number, operations: FormationOperation[]) {
    this.file = file
    this.ownerPid = ownerPid
    this.operations = operations
  }

  static open(options: { dir?: string; pid?: number; ownerPid?: number } = {}): FormationOperationStore {
    const directory = options.dir ?? agentsHomeDirectory()
    const ownerPid = options.ownerPid ?? options.pid ?? process.pid
    mkdirSync(directory, { recursive: true })
    const file = join(directory, FORMATION_STORE_FILE)
    let operations: FormationOperation[] = []
    let existed = false
    if (existsSync(file)) {
      existed = true
      let parsed: unknown
      try {
        parsed = JSON.parse(readFileSync(file, 'utf8'))
      } catch (error) {
        throw new AgentsError('ledger-corrupt', 'formation operations ledger is not valid JSON: ' + (error instanceof Error ? error.message : String(error)))
      }
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        throw new AgentsError('ledger-corrupt', 'formation operations ledger root must be an object')
      }
      const doc = parsed as Record<string, unknown>
      if (doc.schemaVersion !== FORMATION_STORE_SCHEMA_VERSION || !Array.isArray(doc.operations)) {
        throw new AgentsError('ledger-corrupt', 'formation operations ledger has an unsupported schema version or missing operations array')
      }
      const seen = new Set<string>()
      for (const row of doc.operations) {
        const op = readStoredOperation(row)
        if (op === undefined || seen.has(op.id)) {
          throw new AgentsError('ledger-corrupt', 'formation operations ledger carries a malformed or duplicate operation row')
        }
        seen.add(op.id)
        operations.push(op)
      }
    }

    let dirty = !existed
    operations = operations.map((op) => {
      if (op.phase !== 'briefing' && op.phase !== 'battle') return op
      if (op.briefingAskId === undefined && op.budgetAskId === undefined) return op
      dirty = true
      const copy: Record<string, unknown> = { ...op }
      delete copy.briefingAskId
      delete copy.budgetAskId
      return copy as unknown as FormationOperation
    })
    operations = orderOperations(operations).slice(0, MAX_FORMATION_OPERATIONS)

    const store = new FormationOperationStore(file, ownerPid, operations)
    if (dirty) store.commit(operations)
    return store
  }

  snapshot(): FormationOperation[] {
    return structuredClone(this.operations)
  }

  get(id: string): FormationOperation | undefined {
    const found = this.operations.find(op => op.id === id)
    return found === undefined ? undefined : structuredClone(found)
  }

  upsert(next: FormationOperation): FormationOperation {
    if (this.disposed) throw new AgentsError('ledger-owned', 'the formation operations store is disposed')
    const draft = [next, ...this.operations.filter(op => op.id !== next.id)]
    const ordered = orderOperations(draft).slice(0, MAX_FORMATION_OPERATIONS)
    this.commit(ordered)
    this.operations = ordered
    return structuredClone(next)
  }

  dispose(): void {
    this.disposed = true
  }

  private commit(operations: readonly FormationOperation[]): void {
    const document: FormationStoreDocument = {
      schemaVersion: FORMATION_STORE_SCHEMA_VERSION,
      operations: operations.map(op => structuredClone(op)),
    }
    commitLedgerFile(this.file, document, this.ownerPid)
  }
}
