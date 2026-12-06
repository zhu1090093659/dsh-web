
export function isHttpUrl(value: string): boolean {
  try {
    const url = new URL(value)
    return (url.protocol === 'http:' || url.protocol === 'https:') && url.hostname !== ''
  } catch {
    return false
  }
}

export type TunnelPlan =
  | { mode: 'off' }
  | { mode: 'quick'; targetUrl: string; ignored: Array<'tunnelToken' | 'publicBaseUrl'> }
  | { mode: 'named'; token: string; publicUrl: string }

export function tunnelPlanOf(
  value: { autoTunnel?: boolean; tunnelToken?: string; publicBaseUrl?: string },
  port: number | undefined,
): TunnelPlan {
  if (value.autoTunnel === true) {
    if (port === undefined) return { mode: 'off' }
    const ignored: Array<'tunnelToken' | 'publicBaseUrl'> = []
    if (value.tunnelToken !== undefined && value.tunnelToken !== '') ignored.push('tunnelToken')
    if (value.publicBaseUrl !== undefined && value.publicBaseUrl !== '') ignored.push('publicBaseUrl')
    return { mode: 'quick', targetUrl: `http://127.0.0.1:${String(port)}`, ignored }
  }
  if (value.tunnelToken !== undefined && value.tunnelToken !== '') {
    if (value.publicBaseUrl !== undefined && isHttpUrl(value.publicBaseUrl)) {
      return { mode: 'named', token: value.tunnelToken, publicUrl: value.publicBaseUrl }
    }
    return { mode: 'off' }
  }
  return { mode: 'off' }
}
