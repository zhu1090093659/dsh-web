
import { chmod, mkdir, open, readFile, rename } from 'node:fs/promises'
import { dirname } from 'node:path'

export const EFFORT_TABLE_VERSION = 1

export interface EffortPreference {
  readonly provider: string
  readonly model: string
  readonly effort: string
}

export interface ModelEffortPreferencesOptions {
  readonly file: string
  readonly log?: (message: string) => void
}

function keyOf(provider: string, model: string): string {
  return `${provider}\u0000${model}`
}


function isPreference(value: unknown): value is EffortPreference {
  if (typeof value !== 'object' || value === null) return false
  const row = value as Record<string, unknown>
  return typeof row.provider === 'string' && row.provider !== ''
    && typeof row.model === 'string' && row.model !== ''
    && typeof row.effort === 'string' && row.effort !== ''
}









export class ModelEffortPreferences {
  readonly #file: string
  readonly #log: (message: string) => void
  readonly #rows = new Map<string, EffortPreference>()
  #loaded: Promise<void> | undefined
  #writeQueue: Promise<void> = Promise.resolve()

  constructor(options: ModelEffortPreferencesOptions) {
    this.#file = options.file
    this.#log = options.log ?? (() => undefined)
  }






  load(): Promise<void> {
    this.#loaded ??= this.#read()
    return this.#loaded
  }






  effortOf(provider: string, model: string): string | undefined {
    return this.#rows.get(keyOf(provider, model))?.effort
  }











  async save(provider: string, model: string, effort: string): Promise<void> {
    const key = keyOf(provider, model)
    const previous = this.#rows.get(key)
    const written: EffortPreference = { provider, model, effort }
    this.#rows.set(key, written)
    try {
      await this.#persist()
    } catch (error) {
      // Keep the newer in-memory level instead of restoring an older persisted value.


      if (this.#rows.get(key) === written) {
        if (previous === undefined) this.#rows.delete(key)
        else this.#rows.set(key, previous)
      }
      throw error
    }
  }



















  async forget(provider: string, model: string, staleEffort: string, reason: string): Promise<void> {
    const key = keyOf(provider, model)
    const previous = this.#rows.get(key)
    if (previous === undefined || previous.effort !== staleEffort) return
    this.#rows.delete(key)
    try {
      await this.#persist()
    } catch (error) {


      if (this.#rows.get(key) === undefined) this.#rows.set(key, previous)
      throw error
    }
    this.#log(`model effort table: dropped ${provider}/${model} = ${previous.effort} (${reason})`)
  }

  async #read(): Promise<void> {
    let text: string
    try {
      text = await readFile(this.#file, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
      this.#log(`model effort table ${this.#file} is unreadable (${String(error)}); continuing with an empty table`)
      return
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch {
      this.#log(`model effort table ${this.#file} is not JSON; continuing with an empty table`)
      return
    }
    const rows = (parsed as { efforts?: unknown } | null)?.efforts
    if (!Array.isArray(rows)) {
      this.#log(`model effort table ${this.#file} has no effort table; continuing with an empty table`)
      return
    }




    let dropped = 0
    for (const row of rows) {
      if (!isPreference(row)) {
        dropped += 1
        continue
      }
      this.#rows.set(keyOf(row.provider, row.model), { provider: row.provider, model: row.model, effort: row.effort })
    }
    if (dropped > 0) this.#log(`model effort table ${this.#file}: dropped ${dropped} unreadable row(s)`)
    this.#log(`model effort table ${this.#file}: ${rows.length - dropped} remembered model(s)`)
  }







  async #persist(): Promise<void> {
    const pending = this.#writeQueue.then(() => this.#write())
    this.#writeQueue = pending.catch(() => undefined)
    return pending
  }

  async #write(): Promise<void> {
    const directory = dirname(this.#file)
    await mkdir(directory, { recursive: true, mode: 0o700 })
    const payload = JSON.stringify({ version: EFFORT_TABLE_VERSION, efforts: [...this.#rows.values()] }, null, 2)
    const temporary = `${this.#file}.${process.pid}.${Math.random().toString(36).slice(2, 10)}.tmp`
    const handle = await open(temporary, 'w', 0o600)
    try {
      await handle.writeFile(payload, 'utf8')
      await handle.sync()
    } finally {
      await handle.close()
    }
    await rename(temporary, this.#file)
    await chmod(this.#file, 0o600)
  }
}
