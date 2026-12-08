import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'

const root = new URL('../', import.meta.url)

const storeConsumers = ['packages/dsh-market']
const patchLayerOnly = 'packages/dsh-web-all'

for (const dir of storeConsumers) {
  const file = `${dir}/lib/client.js`
  test(`${file} resolves the snapshot store through the supported platform`, (t) => {
    // Given a built client artifact, when mounted, then use one supported store identity.
    const abs = fileURLToPath(new URL(file, root))
    if (!existsSync(abs)) return t.skip('lib/client.js not built; run pnpm build first')
    const source = readFileSync(abs, 'utf8')
    assert.equal(/\brequire\s*\(\s*["']@deepseek-ai\/dsh-client-store["']\s*\)/.test(source), true, 'store must resolve through the supported platform')
    assert.equal(/dsh-store-engine|@deepseek-ai\/dsh-client-runtime/.test(source), false, 'legacy store resolution must not ship')
  })
}

test(`${patchLayerOnly}/lib/client.js carries the compat patch layer and no family client`, (t) => {
  // Given the aggregate's built browser bundle, when it is served to a page,
  // then it must be the patch layer alone (issue #1901).
  const abs = fileURLToPath(new URL(`${patchLayerOnly}/lib/client.js`, root))
  if (!existsSync(abs)) return t.skip('lib/client.js not built; run pnpm build first')
  const source = readFileSync(abs, 'utf8')
  assert.equal(/\brequire\s*\(\s*["']@deepseek-ai\/dsh-client-store["']\s*\)/.test(source), false, 'the compat layer must consume no store')
  assert.equal(/dsh-store-engine|@deepseek-ai\/dsh-client-runtime/.test(source), false, 'legacy store resolution must not ship')
  // The family client packages, by their own names: importing one here is the
  for (const pkg of ['dsh-client-ui-task-board', 'dsh-usage', 'dsh-ssh', 'dsh-session-archive']) {
    assert.equal(source.includes(`@linxin666/${pkg}/client`), false, `the compat layer must not inline ${pkg}`)
  }
})
