import { clientBundle } from '../../shared/tsdown.client.ts'

export default clientBundle('@linxin666/dsh-win-bash', ['src/index.ts'], {
  libExternal: [
    '@deepseek-ai/dsh-agent',
    '@deepseek-ai/dsh-sandbox',
    '@deepseek-ai/dsh-subprocess',
    '@deepseek-ai/dsh-tools',
    'koffi',
  ],
})
