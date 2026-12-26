/**
 * Both the status route and socket upgrade are loopback-only. The first panel
 * frame must match the wire version; later malformed frames report an error
 * without costing the established stream.
 */

import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Duplex } from 'node:stream'
import { WebSocket, WebSocketServer } from 'ws'
import type { WebRoute, WebUpgradeRoute } from '@deepseek-ai/dsh-host-webserver'
import {
  BROWSER_VIEW_API_VERSION,
  BROWSER_VIEW_SOCKET_PATH,
  isBrowserViewCommand,
  type BrowserViewCommand,
  type BrowserViewEvent,
} from '../core/protocol.ts'
import { isLoopbackRequest } from './loopback.ts'
import type { BrowserViewBackend, BrowserViewSink } from './service.ts'

export const BROWSER_VIEW_STATE_PATH = '/api/dsh-browser-view/state'

export const PROTOCOL_MISMATCH_CLOSE_CODE = 1002

const BROWSER_VIEW_MAX_PAYLOAD_BYTES = 16 * 1024 * 1024

const browserViewWss = new WebSocketServer({ noServer: true, maxPayload: BROWSER_VIEW_MAX_PAYLOAD_BYTES })

export function sendError(sink: BrowserViewSink, code: string, message: string): void {
  const event: BrowserViewEvent = { v: 1, kind: 'error', code, message }
  sink.send(event)
}

export function decodeFrame(raw: string): unknown {
  try {
    return JSON.parse(raw) as unknown
  } catch {
    return undefined
  }
}

/**
 * Exported so socket and pure-gate tests exercise the same version and shape
 * checks.
 */
export async function handleClientFrame(
  backend: BrowserViewBackend,
  sink: BrowserViewSink,
  raw: string,
  first: boolean,
): Promise<'accept' | 'close'> {
  const value = decodeFrame(raw)
  if (value === null || typeof value !== 'object') {
    sendError(sink, 'invalid-payload', 'expected a JSON object')
    return first ? 'close' : 'accept'
  }
  const version = (value as { v?: unknown }).v
  if (first && version !== BROWSER_VIEW_API_VERSION) {
    sendError(
      sink,
      'protocol-mismatch',
      `unsupported protocol version ${String(version)}; this host speaks version ${BROWSER_VIEW_API_VERSION}`,
    )
    return 'close'
  }
  if (version !== BROWSER_VIEW_API_VERSION) {
    sendError(
      sink,
      'protocol-mismatch',
      `unsupported protocol version ${String(version)}; this host speaks version ${BROWSER_VIEW_API_VERSION}`,
    )
    return 'accept'
  }
  if (!isBrowserViewCommand(value)) {
    sendError(sink, 'invalid-command', `unsupported command ${String((value as { kind?: unknown }).kind)}`)
    return 'accept'
  }
  await backend.handleCommand(sink, value as BrowserViewCommand)
  return 'accept'
}

export function socketSink(socket: WebSocket): BrowserViewSink {
  return {
    get bufferedAmount(): number {
      return socket.bufferedAmount
    },
    send(event: BrowserViewEvent): void {
      // A closed socket is not an error: the panel simply navigated away.
      if (socket.readyState !== WebSocket.OPEN) return
      socket.send(JSON.stringify(event))
    },
    close(): void {
      try {
        socket.close(1000)
      } catch {
        // Already closing; nothing left to release.
      }
    },
  }
}

export interface BrowserViewRoutesDeps {
  backend: BrowserViewBackend
}

export function makeRoutes(deps: BrowserViewRoutesDeps): { routes: WebRoute[]; upgrade: WebUpgradeRoute } {
  // Add admission policy for enforcing Hosts while retaining the SDK route shape.
  const { backend } = deps

  const routes: WebRoute[] = [
    {
      kind: 'exact',
      path: BROWSER_VIEW_STATE_PATH,
      // Loopback fencing is local; anonymous admission prevents the Host from rejecting it first.
      auth: 'anonymous',
      handler: (req: IncomingMessage, res: ServerResponse) => {
        if (!isLoopbackRequest(req)) {
          writeJson(res, 403, { error: 'forbidden: loopback-only' })
          return
        }
        if (req.method !== 'GET') {
          writeJson(res, 405, { error: `method not allowed: ${req.method}` })
          return
        }
        writeJson(res, 200, { state: backend.state() })
      },
    },
  ]

  const upgrade: WebUpgradeRoute = {
    path: BROWSER_VIEW_SOCKET_PATH,
    auth: 'anonymous',
    handler: (req: IncomingMessage, socket: Duplex, head: Buffer) => {
      if (!isLoopbackRequest(req)) {
        socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n')
        socket.destroy()
        return
      }
      browserViewWss.handleUpgrade(req, socket, head, (accepted) => {
        const sink = socketSink(accepted)
        let first = true
        const detach = backend.attach(sink)
        accepted.on('message', (data: WebSocket.RawData) => {
          const isFirst = first
          first = false
          const raw = data.toString()
          void handleClientFrame(backend, sink, raw, isFirst).then((next) => {
            if (next === 'close') {
              try {
                accepted.close(PROTOCOL_MISMATCH_CLOSE_CODE)
              } catch {
                // The peer may have dropped already.
              }
            }
          }).catch(() => {
            sendError(sink, 'command-failed', 'the host could not run that command')
          })
        })
        accepted.on('close', () => { detach() })
        accepted.on('error', () => { detach() })
      })
    },
  }

  return { routes, upgrade }
}

function writeJson(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'referrer-policy': 'no-referrer',
    'content-length': Buffer.byteLength(text),
  })
  res.end(text)
}
