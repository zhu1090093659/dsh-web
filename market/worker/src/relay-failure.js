/**
 * Frozen failure contract of the relay data plane: code table, default messages,
 * and the JSON answer with x-relay-retryable on retryable codes. It sits outside
 * both relay halves because they import each other. connector-closed is the one
 * code a stream answers: the socket went away, so it is a retryable 502.
 */

export const RELAY_FAILURE_STATUS = {
  'instance-offline': 503,
  'relay-storage-unavailable': 503,
  'connector-replaced': 503,
  'connector-closed': 502,
  'stream-stalled': 504,
  'invalid-registration': 502,
  'rate-limited': 429,
}

/**
 * The codes a client may retry unchanged: every transient condition, plus
 * rate-limited, whose window is a wait rather than a wrong request.
 * invalid-registration is not one of them, because asking again cannot repair
 * a row that does not describe a usable target.
 */
export const RELAY_FAILURE_RETRYABLE = new Set([
  'instance-offline',
  'relay-storage-unavailable',
  'connector-replaced',
  'connector-closed',
  'stream-stalled',
  'rate-limited',
])

export const RELAY_FAILURE_MESSAGE = {
  'instance-offline': 'this instance is offline: its tunnel is not running',
  'relay-storage-unavailable': 'the relay registry is unavailable',
  'connector-replaced': 'the connector was replaced by a newer connection',
  'connector-closed': 'the connector closed the connection',
  'stream-stalled': 'the stream made no progress and was terminated',
  'invalid-registration': 'the registered target cannot be used',
  'rate-limited': 'too many registrations in this window',
}

/** The header that marks an answer a client may retry as-is. */
export const RELAY_RETRYABLE_HEADER = 'x-relay-retryable'

export function isRelayFailureCode(code) {
  return typeof code === 'string' && Object.hasOwn(RELAY_FAILURE_STATUS, code)
}

// One failure answer in the frozen shape. legacy stamps the pre-contract error
// field the plugin's registration client still reads; a string names that field,
// a boolean mirrors the code. Undefined means the code is not in the table and
// the caller keeps its older answer.
export function relayFailure(code, { message, legacy = false } = {}) {
  if (!isRelayFailureCode(code)) return undefined
  const body = { ok: false, code, message: message || RELAY_FAILURE_MESSAGE[code] }
  if (legacy) body.error = typeof legacy === 'string' ? legacy : code
  const headers = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }
  if (RELAY_FAILURE_RETRYABLE.has(code)) headers[RELAY_RETRYABLE_HEADER] = '1'
  return new Response(JSON.stringify(body), { status: RELAY_FAILURE_STATUS[code], headers })
}
