import type { SidebarRightTabDefinition } from '@deepseek-ai/dsh-client-ui-sidebar-right/client'

export interface FakeTabRegistry {
  readonly service: Record<string, unknown>
  readonly definitions: ReadonlyArray<SidebarRightTabDefinition>
  readonly disposed: () => number
}

export function createFakeTabRegistry(options: { refusesRegistration?: boolean } = {}): FakeTabRegistry {
  const definitions: SidebarRightTabDefinition[] = []
  let disposed = 0
  const service = {
    register(definition: SidebarRightTabDefinition): () => void {
      if (options.refusesRegistration === true) throw new Error('the kind is already registered')
      definitions.push(definition)
      return () => {
        disposed += 1
      }
    },
  }
  return { service, definitions, disposed: () => disposed }
}
