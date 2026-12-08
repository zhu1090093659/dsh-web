/**
 * Format timestamps locally because provider seats cannot import the board formatter.
 */

const FORMATS = new Map<string, Intl.DateTimeFormat>()

function formatFor(timeZone: string | undefined): Intl.DateTimeFormat {
  const key = timeZone ?? ''
  const cached = FORMATS.get(key)
  if (cached !== undefined) return cached
  const format = new Intl.DateTimeFormat(undefined, {
    dateStyle: 'medium',
    timeStyle: 'medium',
    ...(timeZone === undefined ? {} : { timeZone }),
  })
  FORMATS.set(key, format)
  return format
}

export function formatHostTimestamp(ms: number, timeZone?: string): string {
  try {
    return formatFor(timeZone).format(new Date(ms))
  } catch {
    return new Date(ms).toISOString()
  }
}
