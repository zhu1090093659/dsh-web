/**
 * Frame each command in a quoted heredoc so a syntax error cannot swallow the status and end markers.
 * Per-call nonce markers prevent command output from forging its own frame boundary.
 */

export const MARKER_PREFIX = '__DSH_WIN_BASH_'

export const MARKER_SUFFIX = '__'

export interface FrameMarker {
  readonly begin: string
  readonly end: string
}

/** Strip the nonce to characters valid in a heredoc delimiter and shell word. */
export function markerFor(nonce: string): FrameMarker {
  const safe = nonce.replace(/[^A-Za-z0-9]/g, '')
  const base = MARKER_PREFIX + safe + MARKER_SUFFIX
  return { begin: base + 'BEGIN', end: base + 'END' }
}

export function buildFrame(command: string, marker: FrameMarker): string {
  return [
    "printf '\\n%s\\n' '" + marker.begin + "'",
    ". /dev/stdin <<'" + marker.end + "'",
    command,
    marker.end,
    '__dsh_win_bash_status=$?',
    "printf '\\n%s%d\\n' '" + marker.end + '\' "$__dsh_win_bash_status"',
    '',
  ].join('\n')
}

export interface FrameOutcome {
  readonly stdout: string
  readonly exitCode: number
  readonly lostPrefix: boolean
}

export function parseFrame(text: string, marker: FrameMarker, sawBegin: boolean): FrameOutcome | undefined {
  const beginIndex = text.indexOf(marker.begin)
  const endIndex = text.indexOf(marker.end, beginIndex < 0 ? 0 : beginIndex + marker.begin.length)
  if (endIndex < 0) return undefined
  const status = /^(\d+)\r?\n/.exec(text.slice(endIndex + marker.end.length))
  if (status === null) return undefined
  if (beginIndex < 0 && !sawBegin) return undefined
  let bodyStart = beginIndex < 0 ? 0 : beginIndex + marker.begin.length
  // Drop the newline emitted after the begin marker.
  if (text[bodyStart] === '\n') bodyStart += 1
  let stdout = text.slice(bodyStart, endIndex)
  // Drop only the newline emitted before the end marker; preserve command output.
  if (stdout.endsWith('\n')) stdout = stdout.slice(0, -1)
  return { stdout, exitCode: Number(status[1]), lostPrefix: beginIndex < 0 }
}

export function hasEndMarker(text: string, marker: FrameMarker): boolean {
  return text.includes(marker.end)
}
