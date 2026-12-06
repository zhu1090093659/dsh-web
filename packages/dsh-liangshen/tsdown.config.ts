import { clientBundle } from '../../shared/tsdown.client.ts'

export default clientBundle('@linxin666/dsh-liangshen', ['src/index.ts'], {
  libExternal: ['@deepseek-ai/dsh-system-prompt'],
})
