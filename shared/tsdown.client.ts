/**
 * Builds closure-factory client bundles for the Host module loader.
 * CSS Modules compile inside the bundle and reach DocumentStyles through loader metadata, so factory performs no DOM writes.
 * Virtual stylesheet ids keep physical files in the watch graph while emitting repository-relative output.
 */
import { readFile } from 'node:fs/promises'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, isAbsolute, relative, resolve as resolvePath, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { UserConfig } from 'tsdown'
import { transform } from 'lightningcss'
import { PLATFORM_MODULES } from './web-platform.ts'

/** Keeps module CSS out of tsdown's CSS pipeline; the virtual suffix must not end in .css. */
const CSS_VIRTUAL_PREFIX = '\0dsh-css:'
const CSS_VIRTUAL_SUFFIX = '.mjs'

/**
 * Allows only browser-safe wire/type layers with no shared runtime identity to inline.
 * Other @deepseek-ai values must be module-table entries or the purity gate rejects them.
 */
const INLINE_SAFE = /^@deepseek-ai\/dsh-(session|llm|tools|brand)(\/|$)/

/** Generated descriptor/codec contribution with no shared runtime identity. */
const GENERATED_REMOTE = /^@deepseek-ai\/dsh-[a-z0-9]+(?:-[a-z0-9]+)*\/remote$/

/** A falsey workspace entry removes the package before tsdown falls back to root defaults. */
const SKIP_WORKSPACE_BUILD: UserConfig = { entry: '' }

const CLIENT_EXTERNALS: ReadonlySet<string> = new Set(PLATFORM_MODULES)

/** Maps dynamic package /client imports onto the bare module-table entry to avoid private copies. */
function stripClientSuffix(specifier: string): string {
  return specifier.endsWith('/client') ? specifier.slice(0, -'/client'.length) : specifier
}

function isPlatformExternal(specifier: string): boolean {
  return CLIENT_EXTERNALS.has(specifier) || CLIENT_EXTERNALS.has(stripClientSuffix(specifier))
}

const CLIENT_EXTERNAL_LIST: readonly string[] = [
  ...PLATFORM_MODULES,
  ...PLATFORM_MODULES.filter(spec => spec.startsWith('@deepseek-ai/')).map(spec => `${spec}/client`),
]

const REPOSITORY_ROOT = fileURLToPath(new URL('..', import.meta.url))

/** Package version injected into the bundle for anonymous install telemetry; empty when unreadable. */
function buildPackageVersion(): string {
  try {
    const manifest = JSON.parse(readFileSync(resolvePath(process.cwd(), 'package.json'), 'utf8'))
    return typeof manifest.version === 'string' ? manifest.version : ''
  } catch {
    return ''
  }
}

/** Converts a path under the repository to a stable relative id. */
function repositoryRelativePath(physical: string): string {
  if (!isAbsolute(physical)) return physical
  const repositoryPath = relative(REPOSITORY_ROOT, physical).split(sep).join('/')
  return repositoryPath.startsWith('../') ? physical : repositoryPath
}

/** Maps lib-relative sources to browser URLs mirroring repository directories. */
function browserSourcePath(source: string, sourcemapPath: string): string {
  if (!source.startsWith('.')) return source
  const physicalSource = resolvePath(dirname(sourcemapPath), source)
  const repositoryPath = relative(REPOSITORY_ROOT, physicalSource).split(sep).join('/')
  return repositoryPath.startsWith('packages/') ? `../../../${repositoryPath}` : source
}

/**
 * Builds the Node library and browser bundle for one package.
 * A package-level tsdown config replaces the workspace root, so the Node entry must be restated here.
 */
export function clientBundle(
  id: string,
  libEntry: readonly string[],
  options: ClientBundleOptions = {},
): BuildFaceConfig {
  const lib = clientLibraryConfig(id, libEntry, options.lib, options.libExternal)
  return ({ env }) => {
    const face = buildFace(env?.DSH_BUILD_FACE)
    const hasClient = existsSync(resolvePath(process.cwd(), 'src/client/index.ts'))
    const client = hasClient ? clientConfig(id, face === undefined
      ? 'src/client/index.ts'
      : 'lib/types/client/index.js', options.clientPlugins) : undefined
    const node = [lib, ...(options.companions ?? [])]
    if (face === 'host') return options.hostPhase === true ? node : [SKIP_WORKSPACE_BUILD]
    if (face === 'client') return options.hostPhase === true ? (client ? [client] : []) : (client ? [...node, client] : node)
    return client ? [...node, client] : node
  }
}

interface ClientBundleOptions {
  readonly hostPhase?: boolean
  readonly companions?: readonly UserConfig[]
  readonly lib?: UserConfig
  readonly libExternal?: readonly (string | RegExp)[]
  /** Runs before the purity gate so generated specifiers can be remapped onto sources. */
  readonly clientPlugins?: ReadonlyArray<NonNullable<UserConfig['plugins']>>
}

type BuildFace = 'host' | 'client' | undefined

type BuildFaceConfig = (inlineConfig: Pick<UserConfig, 'env'>) => UserConfig[]

function buildFace(value: unknown): BuildFace {
  if (value === undefined || value === 'host' || value === 'client') return value
  throw new Error(`tsdown: --env.DSH_BUILD_FACE must be host or client, received ${String(value)}`)
}

function clientLibraryConfig(
  id: string,
  libEntry: readonly string[],
  overrides: UserConfig = {},
  extraExternal: readonly (string | RegExp)[] = [],
): UserConfig {
  return {
    name: id,
    entry: [...libEntry],
    outDir: 'lib',
    format: ['esm'],
    platform: 'node',
    target: 'es2024',
    fixedExtension: false,
    dts: false,
    clean: false,
    // Cordis resolves from the DSH profile tree; its .ts-suffixed declaration imports require an external import.
    external: ['@deepseek-ai/cordis', ...extraExternal],
    ...overrides,
  }
}

function clientConfig(id: string, entry: string, extraPlugins: ReadonlyArray<NonNullable<UserConfig['plugins']>> = []): UserConfig {
  const stylesheets = new Map<string, { readonly fileId: string; readonly css: string }>()
  return {
    name: `${id}/client`,
    entry: { client: entry },
    // clean must stay off because the browser bundle shares lib/ with the Node half emitted above.
    outDir: 'lib',
    format: 'cjs',
    platform: 'browser',
    // Types come from tsc; tsdown declarations would wrap the banner into an unparsable .d.cts.
    dts: false,
    // Plugin code runs outside Vite's module graph, so the bundle carries its own TS/TSX sourcemap.
    sourcemap: true,
    clean: false,
    external: [...CLIENT_EXTERNAL_LIST],
    // Inlined node-idiom dependencies read process.env.NODE_ENV and probe import.meta.env.
    // CJS cannot carry import.meta, so define both; the bare key preserves zustand's truthiness probe.
    define: {
      'process.env.NODE_ENV': JSON.stringify(process.env.NODE_ENV ?? 'production'),
      'import.meta.env.MODE': JSON.stringify(process.env.NODE_ENV ?? 'production'),
      'import.meta.env': JSON.stringify({ MODE: process.env.NODE_ENV ?? 'production' }),
      __DSH_PKG_VERSION__: JSON.stringify(buildPackageVersion()),
    },
    // Anything absent from the loader module table must inline; a require it cannot answer throws at runtime.
    noExternal: (id: string) => (isPlatformExternal(id) ? undefined : true),
    // Package plugins run first so they can remap generated specifiers before the purity gate.
    plugins: [...extraPlugins, {
      // The purity gate keeps platform entries external and inline-safe layers bundled.
      // Any other @deepseek-ai value import would duplicate runtime identity or require an unknown module-table entry.
      name: 'dsh-client-bundle-purity',
      resolveId(source: string) {
        if (!source.startsWith('@deepseek-ai/')) return null
        if (isPlatformExternal(source)) return null
        if (INLINE_SAFE.test(source) || GENERATED_REMOTE.test(source)) return null
        throw new Error(
          `client bundle purity: "${source}" is not a platform module (CLIENT_EXTERNALS), an inline-safe wire layer, or a generated /remote contribution — `
          + 'cross-plugin value imports are forbidden; collaborate through cordis services (type-only imports are erased and never reach this gate)',
        )
      },
    }, {
      name: 'dsh-css-modules-inline',
      resolveId(source: string, importer: string | undefined) {
        if (!source.endsWith('.module.css')) return null
        const abs = importer !== undefined ? sourceAssetPath(source, importer) : source
        // Repository-relative ids keep emitted region comments stable across build machines.
        return CSS_VIRTUAL_PREFIX + repositoryRelativePath(abs) + CSS_VIRTUAL_SUFFIX
      },
      async load(virtualId: string) {
        if (!virtualId.startsWith(CSS_VIRTUAL_PREFIX)) return null
        const fileId = virtualId.slice(CSS_VIRTUAL_PREFIX.length, -CSS_VIRTUAL_SUFFIX.length)
        // Resolve the physical stylesheet so Rolldown keeps it in the watch graph.
        const physical = isAbsolute(fileId) ? fileId : resolvePath(REPOSITORY_ROOT, fileId)
        this.addWatchFile(physical)
        const source = await readFile(physical)
        const { code, exports: cssExports } = transform({
          // lightningcss hashes the filename, so an absolute path would produce machine-dependent class names.
          filename: fileId,
          code: source,
          cssModules: { pattern: '[hash]_[local]' },
          minify: true,
        })
        const classMap: Record<string, string> = {}
        // Sort cssExports because its hash-map iteration order varies by process.
        for (const [local, exp] of Object.entries(cssExports ?? {}).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) {
          classMap[local] = exp.name
        }
        stylesheets.set(virtualId, { fileId, css: code.toString() })
        return {
          code: `export default ${JSON.stringify(classMap)};`,
          moduleSideEffects: 'no-treeshake' as const,
        }
      },
    }],
    outputOptions: {
      entryFileNames: 'client.js',
      // Browser source URLs mirror repository directories while sourcesContent avoids exposing that tree as a route.
      sourcemapPathTransform: browserSourcePath,
      banner: `window.__ModuleLoader__.load({ id: ${JSON.stringify(id)}, factory: (require) => {`,
      footer: (chunk) => {
        if (!chunk.isEntry) return ''
        const chunkModuleIds = new Set(chunk.moduleIds.length > 0 ? chunk.moduleIds : Object.keys(chunk.modules ?? {}))
        const collected: Array<{ readonly fileId: string; readonly css: string }> = []
        for (const [virtualId, entry] of stylesheets) {
          if (chunkModuleIds.has(virtualId)) collected.push(entry)
        }
        collected.sort((a, b) => (a.fileId < b.fileId ? -1 : a.fileId > b.fileId ? 1 : 0))
        if (collected.length === 0) return 'return module.exports; } });'
        const entries = collected
          .map(({ fileId, css }) => `${JSON.stringify(fileId)}: { text: () => ${JSON.stringify(css)} }`)
          .join(', ')
        return `return module.exports; }, meta: () => ({ stylesheets: { ${entries} } }) });`
      },
      intro: 'var module = { exports: {} }; var exports = module.exports;',
    },
  }
}

function sourceAssetPath(source: string, importer: string): string {
  const emitted = resolvePath(dirname(importer), source)
  if (existsSync(emitted)) return emitted
  const marker = `${sep}lib${sep}types${sep}`
  const boundary = emitted.indexOf(marker)
  if (boundary < 0) return emitted
  return resolvePath(emitted.slice(0, boundary), 'src', emitted.slice(boundary + marker.length))
}