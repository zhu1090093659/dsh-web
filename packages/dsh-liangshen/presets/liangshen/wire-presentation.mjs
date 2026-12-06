
const presentationByAgent = new WeakMap()
const presentationBySession = new WeakMap()

export function publishWirePresentation(agent, presentation) {
  if (agent === undefined || agent === null || (typeof agent !== 'object' && typeof agent !== 'function')) return
  const session = agent.session
  const sessionKey = session !== null && (typeof session === 'object' || typeof session === 'function') ? session : undefined
  if (presentation === undefined) {
    presentationByAgent.delete(agent)
    if (sessionKey !== undefined) presentationBySession.delete(sessionKey)
    return
  }
  presentationByAgent.set(agent, presentation)
  if (sessionKey !== undefined) presentationBySession.set(sessionKey, presentation)
}

export function wirePresentationFor(agent) {
  if (agent === undefined || agent === null || (typeof agent !== 'object' && typeof agent !== 'function')) return undefined
  const direct = presentationByAgent.get(agent)
  if (direct !== undefined) return direct
  const session = agent.session
  if (session === null || (typeof session !== 'object' && typeof session !== 'function')) return undefined
  return presentationBySession.get(session)
}
