import { clientBundle } from '../../shared/tsdown.client.ts'

export default clientBundle('@linxin666/dsh-client-ui-task-board-ssh', ['src/index.ts'], {
  // The host runtime provides the tool SDK at runtime.
  libExternal: ['@deepseek-ai/dsh-tools'],
})
