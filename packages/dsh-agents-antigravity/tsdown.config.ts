import { clientBundle } from '../../shared/tsdown.client.ts'

export default clientBundle('@linxin666/dsh-agents-antigravity', ['src/index.ts'], {
  libExternal: ['@deepseek-ai/cordis'],
})
