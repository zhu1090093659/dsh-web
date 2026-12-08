import { Context } from '@deepseek-ai/cordis'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { apply } from '../src/shell.ts'

const FIXTURE_ROW = fileURLToPath(new URL('./fixtures/mount-once-row.ts', import.meta.url))

const ROW_ROUTE = '/fixture-reload-row/state'

function webServerDouble(): { routes: Map<string, unknown>; register(route: { path: string }): () => void } {
  const routes = new Map<string, unknown>()
  return {
    routes,
    register(route: { path: string }) {
      routes.set(route.path, route)
      return () => { routes.delete(route.path) }
    },
  }
}

async function settle(): Promise<void> {
  await Promise.resolve()
  await Promise.resolve()
  await Promise.resolve()
}

describe('aggregate family row reload', () => {
  it('operator reloads the profile and the family row keeps serving its host route', async () => {
    // Given a live family row serving its host route
    const root = new Context()
    const webServer = webServerDouble()
    root.provide('webServer', webServer as never)
    const row = { plugin: FIXTURE_ROW }
    const previous = root.plugin(apply as never, row as never)
    await previous
    await settle()
    expect(webServer.routes.has(ROW_ROUTE)).toBe(true)

    // When the profile reloads and the new entry mounts while the old is alive
    const reloaded = root.plugin(apply as never, row as never)
    await reloaded
    await previous.dispose()
    await settle()

    // Then the row still serves its host route (the dropped-mount regression)
    expect(webServer.routes.has(ROW_ROUTE)).toBe(true)

    await reloaded.dispose()
    await settle()
    expect(webServer.routes.has(ROW_ROUTE)).toBe(false)
  })
})
