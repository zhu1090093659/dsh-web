import { clientBundle } from '../../shared/tsdown.client.ts'
import { sessionParserSourcePlugin } from './session-parser-source-plugin.mjs'

export default clientBundle('@linxin666/dsh-ssh', ['src/index.ts',], {
  libExternal: [
    '@deepseek-ai/dsh-client-locale',
    '@deepseek-ai/dsh-client-ui-slots',
    '@deepseek-ai/dsh-host-webserver',
    '@deepseek-ai/dsh-llm',
    '@deepseek-ai/dsh-settings',
    '@deepseek-ai/dsh-system-prompt',
    '@deepseek-ai/dsh-tools',
  ],
  lib: { plugins: [sessionParserSourcePlugin()] },
})
