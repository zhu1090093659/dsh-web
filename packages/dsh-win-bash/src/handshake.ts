/**
 * The startup frame reports the bash version and the MSYS process's Windows PID without forking.
 * The host places bash in a nested Job before any model command is written to stdin.
 */

export const HANDSHAKE_TIMEOUT_MS = 15_000

export const HANDSHAKE_POLL_MS = 15

export const HANDSHAKE_COMMAND = [
  'read -r __dsh_win_bash_winpid < /proc/$$/winpid',
  'printf \'%s %s\\n\' "$BASH_VERSION" "$__dsh_win_bash_winpid"',
].join('\n')

export interface HandshakeFacts {
  readonly version: string
  readonly winpid: number
}

/** Reject a version-only answer: without a Windows PID the shell cannot be contained. */
export function parseHandshakeOutput(stdout: string): HandshakeFacts | undefined {
  const match = /^(\S+)\s+(\d+)$/.exec(stdout.trim())
  if (match === null) return undefined
  if (!/^\d+(?:\.\d+)?/.test(match[1] as string)) return undefined
  const winpid = Number(match[2])
  if (!Number.isSafeInteger(winpid) || winpid <= 0) return undefined
  return { version: match[1] as string, winpid }
}
