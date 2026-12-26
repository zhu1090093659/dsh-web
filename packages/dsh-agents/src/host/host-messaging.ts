import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { Agent } from '@deepseek-ai/dsh-agent'

export interface HostMessageAgentsFace {
  get(sessionId: string): Agent | undefined
}

export interface HostMessageGatewayFace {
  prompt(input: { sessionId: string; text: string }): Promise<unknown>
}

export type HostSessionMessenger = (sessionId: string, text: string) => Promise<boolean>

export function createHostSessionMessenger(deps: {
  readonly agents: () => HostMessageAgentsFace | undefined
  readonly gateway?: HostMessageGatewayFace
  readonly warn?: (message: string, detail?: unknown) => void
}): HostSessionMessenger {
  return async (sessionId: string, text: string): Promise<boolean> => {
    try {
      const agent = deps.agents()?.get(sessionId)
      if (agent !== undefined) {
        const message = createUserMessage({
          content: [{ type: 'text', text }],
          source: { kind: 'user' },
        })
        agent.send(message, 'next-turn', false)
        if (agent.status === 'idle') agent.wake()
        return true
      }
    } catch (error) {
      deps.warn?.('live Host message delivery failed; trying session prompt queue', error)
    }
    if (deps.gateway !== undefined) {
      try {
        await deps.gateway.prompt({ sessionId, text })
        return true
      } catch (error) {
        deps.warn?.('session prompt queue delivery failed for Host message', error)
      }
    }
    return false
  }
}
