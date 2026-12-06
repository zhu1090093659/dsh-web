const PARSE_MODEL_KEY = 'dsh-task-board.parse-model'

function defaultStorage(): Storage | undefined {
  try {
    return globalThis.localStorage
  } catch {
    return undefined
  }
}

export function readParseModelPreference(storage: Pick<Storage, 'getItem'> | undefined = defaultStorage()): string {
  try {
    return storage?.getItem(PARSE_MODEL_KEY) ?? ''
  } catch {
    return ''
  }
}

export function writeParseModelPreference(model: string, storage: Pick<Storage, 'setItem'> | undefined = defaultStorage()): void {
  try {
    storage?.setItem(PARSE_MODEL_KEY, model)
  } catch {
  }
}
