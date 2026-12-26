/** Keep transport here; reconnect policy belongs to the service because it knows lease state. */

import { HUB_PROTOCOL_HEADER, HUB_PROTOCOL_VERSION } from '../core/hub-protocol.ts'

export interface SocketLike {
  send(data: string): void
  close(): void
}

export interface SocketHandlers {
  message(data: string): void
  closed(reason?: string): void
}

export type ConnectSocket = (url: string, handlers: SocketHandlers, headers: Record<string, string>) => SocketLike

/** The Host Token stays in the Authorization header and never enters the URL. */
export function teamSocketUrl(hubUrl: string, teamId: string, sinceSeq: number): string {
  const base = hubUrl.trim().replace(/\/+$/, '')
  const socketBase = base.replace(/^http(s?):\/\//i, 'ws$1://')
  const path = '/api/v1/teams/' + encodeURIComponent(teamId) + '/ws'
  const query = '?since_seq=' + String(Math.max(0, Math.floor(sinceSeq)))
    + '&protocol_version=' + encodeURIComponent(HUB_PROTOCOL_VERSION)
  return socketBase + path + query
}

export function teamSocketHeaders(token: string): Record<string, string> {
  return { Authorization: 'Bearer ' + token, [HUB_PROTOCOL_HEADER]: HUB_PROTOCOL_VERSION }
}

/** The Host runtime accepts upgrade headers through the constructor's init argument. */
type HeaderedWebSocket = new (url: string, init: { headers: Record<string, string> }) => WebSocket

export const platformSocket: ConnectSocket = (url, handlers, headers) => {
  const socket = new (WebSocket as unknown as HeaderedWebSocket)(url, { headers })
  let closed = false
  socket.addEventListener('message', event => {
    const data = (event as { data?: unknown }).data
    if (typeof data === 'string') handlers.message(data)
  })
  socket.addEventListener('close', event => {
    if (closed) return
    closed = true
    handlers.closed((event as { reason?: string }).reason)
  })
  socket.addEventListener('error', () => {
    // The platform emits close after error; reporting both would schedule two reconnects.
  })
  return {
    send(data) {
      if (closed) return
      try {
        socket.send(data)
      } catch {
        // Ignore a send that races close; the close path owns the outcome.
      }
    },
    close() {
      if (closed) return
      closed = true
      try {
        socket.close()
      } catch {
      }
    },
  }
}
