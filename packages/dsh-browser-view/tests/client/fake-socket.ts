import type { BrowserActionTrace, BrowserPanelState, BrowserViewCommand } from '../../src/core/protocol.ts'
import type {
  BrowserViewFrame,
  BrowserViewSocket,
  BrowserViewSocketHandlers,
  BrowserViewSocketStatus,
} from '../../src/client/socket.ts'

export interface FakeSocket {
  readonly handlers: BrowserViewSocketHandlers
  readonly sent: BrowserViewCommand[]
  readonly closed: () => boolean
  send(command: BrowserViewCommand): void
  close(): void
  pushState(state: BrowserPanelState): void
  pushFrame(frame: BrowserViewFrame): void
  pushAction(trace: BrowserActionTrace): void
  pushError(code: string, message: string): void
  pushStatus(status: BrowserViewSocketStatus): void
}

export interface FakeSocketFixture {
  readonly factory: (handlers: BrowserViewSocketHandlers) => BrowserViewSocket
  readonly sockets: FakeSocket[]
  latest(): FakeSocket
}

export function createFakeSockets(): FakeSocketFixture {
  const sockets: FakeSocket[] = []
  const factory = (handlers: BrowserViewSocketHandlers): BrowserViewSocket => {
    let open = true
    const socket: FakeSocket = {
      handlers,
      sent: [],
      closed: () => !open,
      send(command: BrowserViewCommand): void {
        socket.sent.push(command)
      },
      close(): void {
        open = false
      },
      pushState(state: BrowserPanelState): void {
        handlers.onState(state)
      },
      pushFrame(frame: BrowserViewFrame): void {
        handlers.onFrame(frame)
      },
      pushAction(trace: BrowserActionTrace): void {
        handlers.onAction(trace)
      },
      pushError(code: string, message: string): void {
        handlers.onError(code, message)
      },
      pushStatus(status: BrowserViewSocketStatus): void {
        handlers.onStatus?.(status)
      },
    }
    sockets.push(socket)
    return {
      send: socket.send,
      close: socket.close,
      status: () => (open ? 'open' : 'closed'),
    }
  }
  return {
    factory,
    sockets,
    latest(): FakeSocket {
      const socket = sockets[sockets.length - 1]
      if (socket === undefined) throw new Error('the panel opened no socket')
      return socket
    },
  }
}
