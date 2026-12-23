import { errorCodeOf, failureText, isDefinitionWithdrawn, isInvocationUnavailable } from './gateway-errors.ts'
import { CODE_HOST_SESSION_NOT_FOUND, wireArgs, type BridgeGateway, type GatewayPeer } from './wire.ts'
import { CODE_INTERNAL, CODE_INVALID_ARGS, CODE_SNAPSHOT_UNAVAILABLE } from './protocol.ts'

export const CODE_RESUME_QUEUE_UNSUPPORTED = 'resume-queue-unsupported'

export interface QueueResumeEndpointCache {
  endpointAbsent: boolean
}

export type QueueResumeReply =
  | { readonly ok: true; readonly r: { readonly accepted: true; readonly resumed: boolean; readonly reason?: 'running' | 'queue-empty' } }
  | { readonly ok: false; readonly code: string; readonly msg: string; readonly stage: 'precheck' | 'resume' }

function isMethodUnavailable(error: unknown): boolean {
  const code = (error as { code?: unknown } | null | undefined)?.code
  return code === 'method-unavailable' || code === 'gateway/method-unavailable'
}

function pendingInboxCount(inbox: unknown): number | undefined {
  if (typeof inbox !== 'object' || inbox === null) return undefined
  const direct = inbox as { 'next-turn'?: unknown; 'next-step'?: unknown; queues?: unknown }
  const source = direct['next-turn'] !== undefined || direct['next-step'] !== undefined
    ? direct
    : (typeof direct.queues === 'object' && direct.queues !== null ? direct.queues : undefined)
  if (typeof source !== 'object' || source === null) return undefined
  const nextTurn = (source as { 'next-turn'?: unknown })['next-turn']
  const nextStep = (source as { 'next-step'?: unknown })['next-step']
  if (!Array.isArray(nextTurn) || !Array.isArray(nextStep)) return undefined
  return nextTurn.length + nextStep.length
}

function failure(code: string, msg: string, stage: 'precheck' | 'resume' = 'precheck'): QueueResumeReply {
  return { ok: false, code, msg, stage }
}

function unavailable(error: unknown, fallback: string, stage: 'precheck' | 'resume' = 'precheck'): QueueResumeReply {
  return failure(errorCodeOf(error, fallback), failureText(error), stage)
}

/**
 * Resume an already-pending inbox on an idle executor without inserting a new
 * prompt. Running sessions and drained queues converge idempotently without an
 * RPC wake. Only `session/resumeQueue` wakes the queue: an empty-content
 * `session/prompt` is a failed-turn retry continuation refused with
 * `session/agent-busy` on a pending user queue, so endpoint absence answers
 * `resume-queue-unsupported` (stage `precheck`) without calling `session/prompt`,
 * records `cache.endpointAbsent` when a shared cache is given, and short-circuits
 * subsequent calls on a cached absence before any gateway RPC. Business refusals
 * from `session/resumeQueue` keep their host error code.
 */
export async function resumeSessionQueue(
  options: { readonly gateway: BridgeGateway; readonly peer: GatewayPeer; readonly cache?: QueueResumeEndpointCache },
  sessionId: string,
): Promise<QueueResumeReply> {
  if (typeof sessionId !== 'string' || sessionId === '') {
    return failure(CODE_INVALID_ARGS, 'resumeQueue requires sessionId')
  }
  if (options.cache?.endpointAbsent === true) {
    return failure(CODE_RESUME_QUEUE_UNSUPPORTED, 'session/resumeQueue is not available on this host', 'precheck')
  }
  const { gateway, peer } = options
  try {
    const list = await gateway.invoke({
      namespace: 'session',
      method: 'list',
      args: wireArgs('session', 'list', {}),
      peer,
    })
    const items = typeof list === 'object' && list !== null ? (list as { items?: unknown }).items : undefined
    if (!Array.isArray(items)) return failure(CODE_SNAPSHOT_UNAVAILABLE, 'session/list answered no items')
    const summary = items.find(item => typeof item === 'object' && item !== null && (item as { sessionId?: unknown }).sessionId === sessionId) as { running?: unknown } | undefined
    if (summary?.running === true) return { ok: true, r: { accepted: true, resumed: false, reason: 'running' } }
  } catch (error) {
    return unavailable(error, CODE_INTERNAL)
  }

  try {
    const projections = await gateway.invoke({
      namespace: 'session',
      method: 'projections',
      args: wireArgs('session', 'projections', { sessionId }),
      peer,
    })
    if (projections === null || projections === undefined) {
      return failure(CODE_HOST_SESSION_NOT_FOUND, `session ${sessionId} does not exist on this host`)
    }
    const inbox = (projections as { values?: { inbox?: unknown } }).values?.inbox
    const pending = pendingInboxCount(inbox)
    if (pending === undefined) return failure(CODE_SNAPSHOT_UNAVAILABLE, 'session inbox projection is unavailable')
    if (pending === 0) return { ok: true, r: { accepted: true, resumed: false, reason: 'queue-empty' } }
  } catch (error) {
    return unavailable(error, CODE_INTERNAL)
  }

  try {
    await gateway.invoke({
      namespace: 'session',
      method: 'resumeQueue',
      args: wireArgs('session', 'resumeQueue', { sessionId }),
      peer,
    })
    return { ok: true, r: { accepted: true, resumed: true } }
  } catch (error) {
    if (!isInvocationUnavailable(error) && !isDefinitionWithdrawn(error) && !isMethodUnavailable(error)) {
      return unavailable(error, CODE_INTERNAL, 'resume')
    }
  }

  if (options.cache !== undefined) options.cache.endpointAbsent = true
  return failure(CODE_RESUME_QUEUE_UNSUPPORTED, 'session/resumeQueue is not available on this host', 'precheck')
}
