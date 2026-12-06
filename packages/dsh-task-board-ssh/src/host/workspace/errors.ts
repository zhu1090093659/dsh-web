/**
 * Every strategy failure uses this type so the engine records it without matching
 * message text; messages must remain actionable without host shell access.
 */

/**
 * Maximum quoted failure detail in characters.
 */
const DETAIL_LIMIT = 400

export class SshWorkspaceError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'SshWorkspaceError'
  }
}

/**
 * Tools print progress before the diagnosis, so quote the last non-empty line and
 * bound it instead of burying the actionable sentence.
 */
export function boundedLine(text: string | undefined): string | undefined {
  if (text === undefined) return undefined
  const lines = text.split('\n').map(line => line.trim()).filter(line => line !== '')
  const last = lines.at(-1)
  if (last === undefined) return undefined
  return last.length <= DETAIL_LIMIT ? last : `${last.slice(0, DETAIL_LIMIT)}...`
}
