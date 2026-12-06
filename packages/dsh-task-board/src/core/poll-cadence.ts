
export const DEFAULT_SESSION_POLL_SECONDS = 5

export const SESSION_POLL_MIN_SECONDS = 1

export const SESSION_POLL_MAX_SECONDS = 300

export function normalizeSessionPollSeconds(seconds: number | undefined): number {
  if (seconds === undefined || !Number.isFinite(seconds)) return DEFAULT_SESSION_POLL_SECONDS
  return Math.min(Math.max(Math.trunc(seconds), SESSION_POLL_MIN_SECONDS), SESSION_POLL_MAX_SECONDS)
}

export function sessionPollMs(seconds: number | undefined): number {
  return normalizeSessionPollSeconds(seconds) * 1_000
}
