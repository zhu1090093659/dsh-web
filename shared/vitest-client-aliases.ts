/**
 * Aliases dynamic client package roots and /client imports to source entries because published Node roots are stubs and client exports are loader-only closures.
 */

export const DSH_DYNAMIC_CLIENT_ALIASES = [
  {
    find: /^@deepseek-ai\/dsh-client-ui-(slots|primitives|dockkit)(?:\/client)?$/,
    replacement: '@deepseek-ai/dsh-client-ui-$1/src/client/index.ts',
  },
]