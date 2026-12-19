import { clientBundle } from '../../shared/tsdown.client.ts'

export default clientBundle('@linxin666/dsh-agents-claude-code', ['src/index.ts'], {
  libExternal: ['@deepseek-ai/cordis'],
})
