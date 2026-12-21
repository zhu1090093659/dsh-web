# Agent Note: 构建期 ES2018 转译实现远端会话解析器单一事实源

Status: implemented

## Problem

会话解析与投影原先手工维护两份：本地 `session-parser.ts`（`parseSessionJsonl` + `sliceSessionPage`）和 `remote-scripts.ts` 的 `String.raw` 模板 `SESSION_READ_BODY` 内一个约 667 行的封闭岛（17 个私有函数/常量加 `projectJsonl`），外加远端 `run()` 里约 30 行重复的窗口切片。手工双写反复产生漂移反例（空串 `senderName` 不回退 `label`、空 `form`/`action`、`model: null` 对比省略 `model`、图片文件版本匹配规则不一致）。直接 `.toString()` 内嵌函数源码不安全：宿主构建 target 是 ES2024，老版本远端 Node 遇到残留 `??`/`?.` 会语法报错；仓内 tsdown/rolldown 管线不支持 `?raw`；运行时 `require('typescript')` 又会违反 `runtime-deps:check`（`typescript` 属 devDependency）。

## Decision

`session-parser.ts` 成为解析、投影、分页切片与增量投影的唯一事实源（唯一值导入是 `node:zlib`，协议类型全部 `import type` 在转译时擦除）。构建与测试期由 `session-parser-source-plugin.mjs`（导出 `sessionParserSourcePlugin`）拦截 `src/remote-projects/session-parser-source.ts` 的 `load`，替换为返回预计算 `ts.transpileModule(source, { compilerOptions: { target: ES2018, module: CommonJS, removeComments: true } })` 字符串字面量的 `getSessionParserSource()`。插件挂在 `packages/dsh-ssh/tsdown.config.ts` 的 `lib.plugins` 与 `packages/dsh-ssh/vitest.config.ts` 的根 `plugins` 上。

为让不开 Vite/tsdown 的纯 Node 直接引用方（如 `benchmarks/ssh/scenarios.mjs` 直接 import `remote-scripts.ts`）不加 loader 也能运行，`session-parser-source.ts` 是真实存在于磁盘的微型 `.ts` 模块，其回退函数体通过 `createRequire(import.meta.url)('typescript')` 首次调用时转译同目录 `session-parser.ts` 并缓存字符串。由于构建/测试插件拦截该文件 `load` 并替换内容，`lib/index.js` 与 vitest 里只使用内联字符串字面量；已实测构建后 `lib/index.js` 不含回退 `readFileSync(new URL(...))` 代码且 `runtime-deps:check` 全过（25 个包）。

`SESSION_READ_BODY`（一次性 `buildSessionReadStdin` 与常驻 worker 脚本共用）中的封闭投影岛和重复窗口切片替换为一个 CommonJS 包装器：在远端用原生 `require`（`node:zlib` 原生可解析）执行转译字符串得到 `__SP`，调用 `__SP.parseSessionJsonl(text, { maxToolChars, maxTextChars })` 并用 `__SP.sliceSessionPage(parsed, ...)` 做窗口切片。远端专属外壳原样保留在 `remote-scripts.ts`：`tryDecompress`（原生 `zstdDecompressSync` -> 外部 `zstd -dc` -> `raw-zstd` 原字节回传 Host 解压）与 `realpath` 约束定位、raw 镜像分支（`raw: true` + `afterSeq`）、`parsedCache`（上限 16 项）、`readProjCacheMeta`（`pcMeta`）字段与统计合并以及原有远端结果信封（`mode: 'remote-projected'`）全部不动。远端 `parsedCache` 项还保存 `projector`（`__SP.createSessionJsonlProjector`）并在 `fileVersion` 变化且截断参数一致时复用做 `projector.parse(text)`（内部判纯追加或全量回退且返回不可变快照，不会原地改写旧缓存 `parsed`）。

## Testing

三条执行链路均已实测通过：（1）vitest 插件：`dsh-ssh` 全量测试通过（74 文件 668 用例），包括 `remote-scripts-hardening-pbt.spec.ts` 的远端脚本与本地 `parseSessionJsonl` 差分对比（现在远端跑的正是同一份源码）、`remote-session-parser.spec.ts`、`remote-probe-cache.spec.ts`、镜像与 worker 测试；（2）tsdown 插件：`dsh-ssh` 构建通过，`lib/index.js` 内联转译后解析器字符串且不含回退读盘代码，`lib/client.js` 体积不变（客户端不 import `remote-scripts.ts`），`runtime-deps:check` 通过；（3）纯 Node 无插件回退：直接用 `node` import `remote-scripts.ts` 生成 `buildSessionReadStdin` 在真实子进程 `node` 里跑临时 JSONL 夹具，输出 items 与本地 `parseSessionJsonl` 一致。对 `ts.transpileModule` 产物的 token 扫描确认 ES2018 下 `?.`/`??`/`??=` token 为 0，唯一 `require` 为 `node:zlib`。

## Alternatives considered

直接 `.toString()` 内嵌函数被否决：宿主构建目标 ES2024 可能保留 `??`/`?.`，远端旧 Node 解析失败。

使用不带磁盘回退文件的 `virtual:` 虚拟模块被否决：核查发现 `benchmarks/ssh/scenarios.mjs` 用纯 Node 直接 import `remote-scripts.ts`（无 Vite），`virtual:` 说明符会让纯 Node 脚本无法解析。

保留远端重复切片循环被替换为：传入远端 `limit` 归一结果调用共享 `sliceSessionPage`，但把 `pcMeta` 合并和线协议信封组装留在远端 `run()` 不动，保证协议键集合不变。

## Consequences

会话字段、context 投影或分页逻辑以后只改 `session-parser.ts` 一处，宿主与远端不再发生字段存在性或回退规则漂移。对 `session-parser.ts` 的修改会被 vitest 插件自动反映到测试，并在下次 `tsdown` 构建进入产物（同时改变 `buildRemoteWorkerScript()` 的内容哈希，触发 worker 脚本缓存自动安装新哈希版本）。worker 脚本包含内嵌转译解析器载荷（未压缩脚本约 119 KB，远端按 0600 缓存）；纯追加场景在远端和 Host 两侧都走增量投影器。改动在宿主与远端脚本中，需重启 DSH 服务使宿主 bundle 更新生效。增量投影细节见 [SSH incremental session projector](2026-12-21-ssh-incremental-session-projector.zh.md)，worker 脚本缓存见 [ssh-persistent-remote-worker](2026-12-18-ssh-persistent-remote-worker.zh.md)。
