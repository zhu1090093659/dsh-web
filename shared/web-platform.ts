/**
 * Shared browser platform modules. Seeding, bundling externals, and Vite
 * aliases consume this list so their module identities cannot drift.
 * Mirrors the shell's module table (verified against the 0.2.3-alpha.4 cohort
 * `packages/client/web/src/platform.ts`: shell-seeded cordis, zod, and static
 * dsh-client-store; immediately dynamic `dsh-client-ui-react` providing react,
 * react/jsx-runtime, react-dom, react-dom/client, and @tanstack/react-virtual;
 * plus immediately dynamic plugin rows dsh-client-ui-slots,
 * dsh-client-ui-primitives, dsh-client-ui-dockkit).
 * @module dsh-web/shared/web-platform
 */

/** The module specifiers the shell shares into the frozen module table. */
export const PLATFORM_MODULES = [
  'react', 'react/jsx-runtime', 'react-dom', 'react-dom/client', '@deepseek-ai/cordis',
  'zod',
  '@tanstack/react-virtual',
  '@deepseek-ai/dsh-client-store',
  '@deepseek-ai/dsh-client-ui-slots',
  '@deepseek-ai/dsh-client-ui-primitives',
  '@deepseek-ai/dsh-client-ui-dockkit',
] as const
