import type { Context } from '@deepseek-ai/cordis'
import { BoardChangeFeed } from './core/changes.ts'
import { createBoardMethods } from './core/methods.ts'
import { BOARD_SERVICE, boardFaceOf, remoteBridgeSeatOf, revisionOf, REMOTE_BRIDGE_SERVICE } from './core/seam.ts'
import { CAP_BOARD, TOPIC_BOARD_CHANGED } from './protocol.ts'

export const name = 'dsh-task-board-remote'

export function apply(ctx: Context): void {
  const log = (message: string): void => { console.log(`[task-board-remote] ${message}`) }
  // Resolve per call so a board mounted or replaced later is used without remounting this row.
  const board = () => boardFaceOf(ctx)
  const methods = createBoardMethods({ board })

  ctx.inject([REMOTE_BRIDGE_SERVICE], (scope: Context) => {
    scope.effect(() => {
      const seat = remoteBridgeSeatOf(scope)
      if (seat === undefined) return () => {}
      const dispose = seat.registerMethods({ capability: CAP_BOARD, methods })
      log('board.v1 is served on the remote bridge')
      return dispose
    }, 'task-board-remote: board.v1 methods')
  })

  ctx.inject([REMOTE_BRIDGE_SERVICE, BOARD_SERVICE], (scope: Context) => {
    scope.effect(() => {
      const seat = remoteBridgeSeatOf(scope)
      const face = boardFaceOf(scope)
      if (seat === undefined || face === undefined) return () => {}
      const feed = new BoardChangeFeed({
        revision: () => revisionOf(face),
        publish: (revision) => { seat.broadcast(TOPIC_BOARD_CHANGED, { revision }, CAP_BOARD) },
      })
      const unsubscribe = face.subscribe(() => { feed.queue() })
      return () => {
        unsubscribe()
        feed.dispose()
      }
    }, 'task-board-remote: board.changed feed')
  })
}
