// The bridge stays board-agnostic; these names and host payload shapes belong to this plugin.

export const CAP_BOARD = 'board.v1'

export const METHOD_BOARD_SNAPSHOT = 'board.snapshot'
export const METHOD_BOARD_OPTIONS = 'board.options'
export const METHOD_BOARD_APPLY = 'board.apply'

export const TOPIC_BOARD_CHANGED = 'board.changed'

// Spell the bridge capability locally to avoid depending on its package.
export const CAP_DELTA = 'delta.v1'

// Bound retained rows so one connection cannot pin an unbounded ledger copy.
export const BOARD_DELTA_MAX_ROWS = 2000

export const BOARD_DELTA_KEY = 'board.snapshot'

export const CODE_BOARD_UNAVAILABLE = 'board-unavailable'
export const CODE_BOARD_REFUSED = 'board-refused'
export const CODE_INVALID_ARGS = 'invalid-args'

// Protocol v1 drops response frames past this UTF-8 byte cap.
export const MAX_RESPONSE_BYTES = 10 * 1024 * 1024

// Reserve room in the frame cap for the response envelope.
export const FRAME_ENVELOPE_BYTES = 128

// Bound replay memory; an evicted key can apply again if a client reuses it.
export const REPLAY_LIMIT = 128
