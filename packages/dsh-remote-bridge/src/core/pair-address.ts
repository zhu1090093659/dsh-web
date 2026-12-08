// Treat only recognized private hosts as LAN; unknown values stay public so no unvouched hostname is printed.

export type PairOriginSource = 'realtime' | 'env' | 'lan'

const LAN_HOST_RE = /^(?:localhost|0\.0\.0\.0|(?:(?:10|127)(?:\.\d{1,3}){3}|192\.168(?:\.\d{1,3}){2}|172\.(?:1[6-9]|2\d|3[01])(?:\.\d{1,3}){2}|169\.254(?:\.\d{1,3}){2})|\[(?:::1|f[cd][0-9a-f]{2}:|fe[89ab][0-9a-f]:)[0-9a-f:]*\])$/i

function hostnameOf(origin: string): string | null {
  try {
    return new URL(origin).hostname
  } catch {
    return null
  }
}

export function isLanOrigin(origin: string | null, source: PairOriginSource | null): boolean {
  if (source === 'lan') return true
  if (origin === null) return false
  const host = hostnameOf(origin)
  return host !== null && LAN_HOST_RE.test(host)
}
