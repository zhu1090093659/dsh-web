// Keep the runtime out of the client bundle; the host serves it only when a diagram renders.
import { clientBundle } from '../../shared/tsdown.client.ts'

export default clientBundle('@linxin666/dsh-client-ui-diagrams', ['src/index.ts'], {
  lib: {
    copy: [{ from: 'node_modules/mermaid/dist/mermaid.min.js', to: 'lib/assets' }],
  },
})
