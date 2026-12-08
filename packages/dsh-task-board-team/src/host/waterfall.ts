/** Subscribe only to user questions; approval requests must never reach remote reviewers. */
import type { QuestionAnswer, QuestionRequestShape } from '../core/question-report.ts'
import type { QuestionRouter } from './questions.ts'

export const CLAIMED_EVENTS = ['user-questions/request'] as const

export const NEVER_CLAIMED_EVENTS = ['approval/request'] as const

export interface WaterfallSeat {
  on(
    event: 'user-questions/request',
    listener: (request: QuestionRequestShape, next: () => Promise<QuestionAnswer>) => Promise<QuestionAnswer>,
    options?: { prepend?: boolean },
  ): () => void
}

/** Prepend the listener so team sessions route first, while every other session delegates unchanged. */
export function installTeamWaterfall(seat: WaterfallSeat, router: () => QuestionRouter | undefined): () => void {
  return seat.on('user-questions/request', (request, next) => {
    const live = router()
    if (live === undefined) return next()
    return live.request(request, next)
  }, { prepend: true })
}
