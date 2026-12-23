# dsh-agents 五包生产 src 删减与去重只读审计台账

- brief_id: b-agents-prune / run_id: r-agents-prune-1（审计 run：第 2 次实际工作尝试，本次会话完整执行）
- 基线提交：`424eae48ef76e39de3c4c9d5283f00ea1ddbf6d4`（实测 `git rev-parse HEAD` 输出等于该值，分支 `dev`，五包 `git diff` 为空）
- 边界与纪律执行：仓库编辑 **0**；未安装依赖；未访问凭据/网络服务；未触碰 DSH 源码；未启动/停止 DSH；测试、构建、类型检查、lint 等测试/构建/门禁运行 **0 次**。
- 唯一写入文件：`/tmp/dsh-agents-prune.md`（Lead steer 明确授权的唯一 /tmp 台账）。审计过程中 TypeScript AST 解析均在 node 内存中以 `ts.createSourceFile` 纯语法模式完成（不创建 Program、不做类型检查、不写任何产物文件）。
- shell 使用：bash 工具调用约 60 次（含少量 git 只读子进程调用，均非 shell 写操作），低于 100 次累计上限；所有命令均为只读检查或内存字符串计算。
- 最终回复遵循 Lead steer：只给 status、summary、台账路径、计数和关键证据，全部详细台账落在本文件。

---

## 1. 结论速览（先看这里）

1. **基线采用严格 git-tracked 口径：五包合计 28,198 行**（`dsh-agents` 26,823 + `dsh-agents-antigravity` 356 + `dsh-agents-claude-code` 352 + `dsh-agents-codex` 355 + `dsh-agents-kimi-code` 312）。原 30,766 是把 10 份 git-ignored `sync-shared.mjs` 生成副本（2,568 行）一起算入的结果，**本报告后续全部按 28,198 计算**，50% 目标即**净减 ≥14,099 行（剩余 ≤14,099 行）**。
2. **明确结论：在不损失任何用户可观察行为、不降低稳定性的前提下，净减 50% 不可达，且差距很大。**
   - **严格安全组（零测试改动、零跨目录搬迁、所有 helper/导入新增已扣除，全部经内存 AST/文本改写后实测行数）**：净减 **646 行**（占 28,198 的 **2.29%**），剩余 tracked src **27,552 行**。该口径下五包 tracked src 净减 = 全仓生产代码真实净减（无搬迁成分）。
   - **推荐安全组（严格安全组 + 测试在边界内平移后删除 5 个生产死函数的 24 行 + 合规四适配器 sync-shared 去重的五包 tracked 净减 788 行）**：
     - 五包 tracked src 口径净减 **1,458 行（5.17%）**，剩余 **26,740 行**；若再把测试专用 oracle 常量 `DSH_AGENTS_ROUTE_PATHS` 归位到 `tests/`（src -34，但全仓 src+tests 净变化约 -1，属搬迁），五包 tracked src 净减 **1,492 行（5.29%）**，剩余 **26,706 行**。
     - **全仓真实生产 TS 净减**（扣除搬入 `shared/` 的源与薄入口新增、不把测试 oracle 搬迁当消除、不计 manifest/.gitignore 少量配置行）：**1,261 行（相当于五包基线的 4.47%）**。
   - **乐观内部重构上限（再叠中风险内部折叠估算，仍不删功能）**：五包 tracked src 净减约 **1,650–1,720 行（约 5.9%–6.1%，估算/待验证）**；即使再清理纯复述性注释（不含代码），总净减也不到 2,000 行（<7.1%）。纯空行合并/语句拼行属于格式凑数，本报告明确排除、不予计入。
   - **距 50%（净减 14,099 行）的缺口**：
     - 按五包 tracked src 推荐保守口径（含 oracle 归位 -34）：缺口 **12,607 行**（14,099 − 1,492）；不含 oracle 归位则缺口 **12,641 行**（14,099 − 1,458）。
     - 按全仓真实生产 TS 消除口径（1,261）：缺口 **12,838 行**（14,099 − 1,261）。
3. **达到 50% 必须删除大量核心产品能力**（详见第 8 节 A–H 包，全部为用户可观察功能，绝不混入安全净减）：
   - 只删最重的两块——**A（原生模型选择器目标启动 + Harness 原生镜像会话）**与 **B（持久流式 CLI 会话引擎 + 全链路实时流 UI）**：精确已测不重叠硬行已有 **8,061 行**，含共享连带估算区间合计 **8,911–9,461 行**，距 14,099 仍缺 **4,638–5,188 行**。
   - 再删 **C（SSH 远程 Harness 执行）+ D（小队实时侧栏舞台与宠物头像）+ E（模型面向小队/委派工具与 harness subagent provider）**，即 ABCDE 五包全删、保留 4 个官方适配器包本身：精确硬行 **11,697 行**，含共享估算区间 **13,017–13,747 行**——**即便区间上限也仍差 352 行才到 14,099**。
   - 必须再删 **F（4 个官方 CLI 适配器子插件包整体移除，tracked src 精确 1,375 行）**（组合 ABCDEF）：精确硬行 **13,072 行**，含共享连带估算区间合计 **14,392–15,122 行**（区间下限超出 14,099 约 293 行；该测算未叠加任何安全重构收益，无重复计数）。如需更大确定性余量，可再叠加 **G（Codex `cliProfile` TOML 配置加载）**或 **H（LLM 小队描述生成）**。

---

## 2. 逐包可复核行数与 30,766 → 28,198 对账

### 2.1 复核命令与实际输出

复核命令（只读，Lead 指定口径，本审计独立执行）：

```sh
for p in dsh-agents dsh-agents-antigravity dsh-agents-claude-code dsh-agents-codex dsh-agents-kimi-code; do
  n=$(git ls-files -z packages/$p/src | grep -zE '\.(ts|tsx|css)$' | xargs -0 cat | wc -l)
  echo "$p $n"
done
git ls-files -z packages/dsh-agents/src packages/dsh-agents-antigravity/src packages/dsh-agents-claude-code/src packages/dsh-agents-codex/src packages/dsh-agents-kimi-code/src \
  | grep -zE '\.(ts|tsx|css)$' | xargs -0 cat | wc -l
```

实测输出：

```text
dsh-agents 26823
dsh-agents-antigravity 356
dsh-agents-claude-code 352
dsh-agents-codex 355
dsh-agents-kimi-code 312
28198
```

基线 blob 侧独立复核：用 `git ls-tree -r 424eae4...` + `git cat-file --batch` 直接读提交内 blob 统计 `\n` 数（绕过工作树），结果与上面逐包完全相同（26,823 / 356 / 352 / 355 / 312 = 28,198），证明工作树 tracked 文件与固定基线提交一致。

### 2.2 逐包与分区行数表（全部为 git-tracked `src` 下 `.ts/.tsx/.css`，wc -l 口径）

| 包 | 文件数 | TS (`.ts`) | TSX (`.tsx`) | CSS (`.css`) | tracked src 合计 (wc -l) |
| --- | ---: | ---: | ---: | ---: | ---: |
| `dsh-agents` | 90 | 17,939（含 `css-modules.d.ts` 4 行） | 6,401 | 2,483 | **26,823** |
| `dsh-agents-antigravity` | 3 | 356 | 0 | 0 | **356** |
| `dsh-agents-claude-code` | 3 | 352 | 0 | 0 | **352** |
| `dsh-agents-codex` | 3 | 355 | 0 | 0 | **355** |
| `dsh-agents-kimi-code` | 3 | 312 | 0 | 0 | **312** |
| **五包合计** | **102** | **19,314** | **6,401** | **2,483** | **28,198** |

验算：TS 19,314 + TSX 6,401 + CSS 2,483 = 28,198。所有 102 个 tracked src 文件中无 `.test.`/`.spec.`/测试目录文件。

`dsh-agents` 按区域拆分（互斥且覆盖全部 26,823 行）：

| 区域 | tracked wc -l 行数 | 说明 |
| --- | ---: | --- |
| `src/protocol.ts` | 1,349 | 线协议常量、类型、手写字段校验 `gate*`/`parse*` |
| `src/core/`（4 文件） | 259 | `definition.ts` 94、`errors.ts` 59、`harness-presets.ts` 88、`model-pin.ts` 18 |
| `src/host/`（不含 tool-surface/connection-trust 同步副本） | 12,026 | 全部为 git-tracked 宿主源码 |
| `src/index.ts`（宿主入口） | 452 | Cordis host 半区插件入口 |
| `src/client/` TS+TSX | 10,250 | 浏览器半区逻辑与组件 |
| `src/client/` CSS Modules | 2,483 | 6 个 `.module.css` |
| `src/client/css-modules.d.ts` | 4 | CSS module 环境类型声明（tsc 必需） |
| **合计** | **26,823** | |

4 个适配器各 3 个文件行数：

| 包 | `src/adapter.ts` | `src/contract.ts` | `src/index.ts` | 合计 |
| --- | ---: | ---: | ---: | ---: |
| `dsh-agents-antigravity` | 148 | 95 | 113 | 356 |
| `dsh-agents-claude-code` | 144 | 95 | 113 | 352 |
| `dsh-agents-codex` | 147 | 95 | 113 | 355 |
| `dsh-agents-kimi-code` | 104 | 95 | 113 | 312 |

补充结构数据（命令输出）：
- 逻辑行口径（`splitlines()`）全五包 28,204 行（与 wc -l 差 6 行，因为 6 个文件末尾无换行符），其中空白行 **2,088**、纯注释行 **378**、含代码/内联内容行 **25,738**。纯注释与空白压缩不作为结构性去重计入。
- 顶层 `interface` 与 `type` 声明总行跨度合计 **1,947 行**（AST 实测，占非 CSS tracked 行约 7.6%），类型声明不是体量主因。
- 入口可达性：以 4 个适配器 `src/index.ts`、`dsh-agents/src/index.ts`、`dsh-agents/src/client/index.ts` 为运行时入口做 AST import/export/`import()` 图遍历（含 type import），磁盘 src 下 105 个 TS/TSX 文件中 **104 个可达**；唯一不可达的是 `packages/dsh-agents/src/client/css-modules.d.ts`（4 行，由编译器读取的 ambient 声明，不可删）。**结论：不存在整文件级死源码模块。**

### 2.3 30,766 的误含来源（2,568 行生成副本逐文件清单）

磁盘 `src/` 下全部 `.ts/.tsx/.css` 的 `wc -l` 合计恰为 **30,766** = 28,198（tracked）+ **2,568**（git-ignored 的 `sync-shared.mjs` 消费副本，共 10 份，全部在 `dsh-agents` 内）：

| git-ignored 生成副本（均在 `packages/dsh-agents/src/` 下） | wc -l 行数 | 事实源 |
| --- | ---: | --- |
| `client/PluginSettingsCard.tsx` | 681 | `shared/client/settings/PluginSettingsCard.tsx` |
| `client/RangeBubble.tsx` | 132 | `shared/client/settings/RangeBubble.tsx` |
| `client/SegmentGroup.tsx` | 64 | `shared/client/settings/SegmentGroup.tsx` |
| `client/method-interceptors.ts` | 214 | `shared/client/method-interceptors.ts` |
| `client/plugin-card-seat.ts` | 118 | `shared/client/settings/plugin-card-seat.ts`（sync-shared MANIFEST） |
| `client/settings-card.module.css` | 768 | `shared/client/settings/settings-card.module.css` |
| `client/settings-entry-form.ts` | 92 | `shared/client/settings/settings-entry-form.ts` |
| `client/settings-form.ts` | 383 | `shared/client/settings/settings-form.ts` |
| `host/connection-trust.ts` | 55 | `shared/host/connection-trust.ts` |
| `tool-surface.ts` | 61 | `shared/host/tool-surface.ts` |
| **合计** | **2,568** | 根 `.gitignore` 逐路径列出这些文件，`git ls-files` 不含它们 |

注：这些同步副本虽不计入 tracked 行数，但在真实编译/测试中作为消费者存在；本审计做引用搜索时已把它们作为“消费方语料（gen）”纳入，避免把“只被同步副本引用的生产符号”误判成死代码。事实源行数（`shared/` 下）在根 `.gitignore` 注释段与 `scripts/sync-shared.mjs:32-244` MANIFEST 中可核。

---

## 3. 架构事实与折叠/去重硬约束（证据 file:line）

以下文件路径均相对仓库根目录；引用行号均对应基线提交 `424eae48`（未跟踪生成副本引用另注）。

1. **适配器家族与解耦设计**：
   - `dsh-agents` 通过 `HarnessAdapterRegistry`（`packages/dsh-agents/src/host/harness-adapter.ts:92-134`）提供 Cordis 服务 `agentsHarness`（常量定义于 `:55`），注册表初始为空，由外部子插件调用 `registerAdapter` 填充（`:96-110`）。服务面接口 `AgentsHarnessServiceFace` 在 `:57-62`（`apiVersion: 1`、`registerAdapter`、`adapterIds`）。
   - 4 个适配器 `src/contract.ts:1` 首行注释：`Structural restatement of the dsh-agents host contract; this package never imports dsh-agents.`。Owning note `.agents/notes/implemented/architecture/2026-12-19-agents-cli-harness-subplugins.md:11-13` 明确：安装适配器是 opt-in；四适配器通过 `protocol: { kind, launch }` 声明持久协议，具体驱动（ACP / Claude stream-json / Codex app-server）在 `dsh-agents/src/host/harness-driver-*.ts`；**旧一次性 invocation 与 runner 仅保留给声明无 `protocol` 的自定义适配器或 `dshSsh` 缺 `openChannel` 的 `ssh` 部署回退**（note `:13`）。因此一次性 runner（`host/harness-local.ts` 223 行、`host/harness-runner.ts` 128 行等）是活的回退能力，不能当死代码删。
2. **挂载队列不是 `mount-once` 的同义重复**：
   - 4 个适配器 `src/index.ts` 各 113 行，两两 diff 仅 3 行内容（11 行 unified diff 含头）：`:10` `name`、`:12` `PACKAGE_NAME`、`:104` effect label。其余 110 行逐字节相同。
   - 队列键 `QUEUE_KEY = Symbol.for('dsh-agents-adapter-mount-queue:' + adapter.id)`（`:48`）挂在 service 对象上，`mountQueueFor`（`:51-65`）用全局 symbol 属性加 `localQueues` WeakMap 双兜底跨 npm/聚合双副本协调；`pumpQueue`（`:67-74`）在前一个同 `adapter.id` 挂载释放后立即同步递补（无 microtask 延迟），且按 `adapter.id` 隔离（不同 adapter 互不阻塞）。
   - 对比 `shared/host/mount-once.ts:46-98`：按 `packageName` 在 `globalThis` Set 去重，并在释放时用 `queueMicrotask` 延迟交接。两者重载时序与键粒度不同，**不能把适配器直接改成 `mountOnce`（会改变并发重载交接与跨副本队列行为）**；去重必须保留原队列算法。
3. **构建与 `rootDir: src` 约束（为什么不能直接跨包 `import type` 引 `dsh-agents/src`）**：
   - 各包 `package.json` `build` 为 `tsgo -p tsconfig.build.json && tsdown`；`tsconfig.build.json` 设 `"rootDir": "src"`、`"emitDeclarationOnly": true`、`"outDir": "lib/types"`、`include: ["src/**/*.ts", ...]`。
   - 全仓 `packages/*/src` 中跨包 `from '@.../.../src/...'` 导入 **0 处**、相对 `../../` 跨包 src 导入 **0 处**（git grep 实测均为 0）；`./src/*` exports 与 `src` 入 `files` 主要服务测试引用（`packages/AGENTS.md:29-30` 明确“`./src/*` 用于测试引用”）。
   - 在 `rootDir: "src"` + `emitDeclarationOnly` 下导入另一包 symlink 外的 `.ts` 源文件有 TS6059（文件不在 rootDir 下）风险（**待验证**，因禁止跑构建/类型检查未实跑 tsc，但全仓 0 先例 + 包自包含发布契约已构成强约束）。因此跨包共享代码采用仓库既有 `sync-shared.mjs` 物化进 `src/` 的方案，而不推荐跨包 `src` 直引。
4. **sync-shared 机制与合规边界**：
   - `scripts/sync-shared.mjs:246-299`：`renderCopy` 在源文本前加 1 行 `// Generated by scripts/sync-shared.mjs ...` 头（`:256-263`），`applySync` 写入目标并在 `--check` 校验漂移（`:302-335`）。
   - 根 `.gitignore` 逐路径列出所有同步副本；包内 `.gitignore`（如 `packages/dsh-agents-antigravity/.gitignore`）只有 `node_modules/` 与 `lib/`，git 同样支持包级 `.gitignore` 追加规则。脚本目录下 `gitignore` 关键词命中 **0**（无脚本测试断言根 `.gitignore` 列表）。
   - **关键规则**：`packages/AGENTS.md:50` 规定“**只被一个包使用的模块归该包所有，不进 `shared/`**”。因此把 `dsh-agents` 私有文件（例如 `native-mirror.ts` 1,266 行）搬到 `shared/` 再同步回 `dsh-agents` 以刷低 `git ls-files` 行数，属于**违规且纯属口径搬迁**，本报告坚决排除、不计入任何候选。只有确实被多个包共享的代码（如 4 个适配器共用的 contract 与挂载逻辑）走 `shared/` 才合规，且必须同时报告全仓净变化。
5. **浏览器纯度与外部依赖约束**：
   - `packages/AGENTS.md:39-45`：`@deepseek-ai/dsh*` 只放 devDependencies，运行时由宿主提供；`:51-54`：浏览器半区 `@deepseek-ai/*` 值导入仅限平台种子表（`shared/web-platform.ts`）。
   - `shared/tsdown.client.ts:22`（`INLINE_SAFE`）、`:114-133`（host lib 构建 external 仅 `@deepseek-ai/cordis` 与 `libExternal`，其余相对依赖打包内联）：任何新增 helper 若跨文件放包内即可被打包，但不能让浏览器半区引入新的非平台表 `@deepseek-ai/*` 值导入。
6. **lint、测试纪律与 i18n 门禁事实**：
   - `.oxlintrc.json` 开 `correctness`/`suspicious`/`perf` 且 `pnpm lint` 用 `--deny-warnings`（`no-unused-vars` 生效，解释了局部未导出死变量几乎为 0）；规则显式关闭列表中无 `max-len`，默认类别里也无 `max-len`。
   - tsconfig 未开 `noUnusedLocals`，但 oxlint 约束未用局部绑定；导出的符号不受 `no-unused-vars` 约束，因此死导出才是残留主要形态。
   - `scripts/i18n-audit.mjs:52` 审 `dsh-agents` 的 `src/client/locales.ts`（`zh-en`），ru 字典来自外部包 `packages/dsh-i18n/src/client/ru`（`:15`）。ru 多出的 key 仅计入 `warnings`（`:472` `ru carries ... keys absent from zh (dead keys)`），只有 `audit.errors.length > 0` 才退出 1（`:564-567`）。因此**仅删 `locales.ts` 中 zh/en 死 key 不会让 `i18n:check` 失败**（会打印 WARN，后续可通知 ru 属主清理边界外文件，非本任务必须）。
7. **已排除的“看似可大砍”对象（防误报）**：
   - `service.ts:521-574` 的 11 个 harness 方法**不是纯转发**：它们检查可选 `HarnessHostFace` 方法是否存在，缺失时抛特定文案的 `harness-adapter-unavailable`（如 `:537` discovery 专属文案、`:542` options 专属文案、`:547` configure 专属文案），而 `harnessLive`（`:551-554`）在 `live` 缺失时返回 `[]`。删掉会改变宿主缺能力时的错误码/文案或静默回退行为，**判定不可安全删**。
   - `protocol.ts` 同时存在 `gateX`（返回 `{ value } | { reason }`）和 `parseX`（返回 `T | undefined`）。`routes.ts` 中 2 条路由用 `gateX` 把 `gated.reason` 返回给客户端，24 条用 `parseX` 配固定 invalid 文案；若把 `parseX` 强改 `gateX` 会改变 HTTP 400 错误文案（用户在 UI 通过 `detail` 看到）——不当无行为变化处理。
   - `host/codex-profile.ts:46-345` 有 300 行手写 `TomlCursor` 解析器，用于把 `<CODEX_HOME>/<cliProfile>.config.toml` 解析为 `thread/start.config` 覆盖（`loadCodexProfileOverrides` `:353-364`）。实测本机 Node v26.13.1 **不存在 `node:toml` 内置模块**（`import('node:toml')` 抛 `ERR_UNKNOWN_BUILTIN_MODULE`），无法用内置模块零依赖替换；换 npm TOML 库需新增依赖、改 lockfile 并承担 TOML 边界语义漂移，属于依赖/契约决策且风险不符稳定性目标。


---

## 4. 引用搜索方法与死导出 / 死声明 / 死 CSS / 死 locale 明细

### 4.1 方法说明（可复核）

用 TypeScript 5.7.3 AST 解析全部 2,591 个基线 tracked 代码/配置文件（.ts/.tsx/.js/.mjs/.cjs）以及磁盘上 10 份生成副本（标记为 gen 消费者）：
- 解析命名导入（含别名）、命名空间导入（含 ns.foo 与 ns['foo'] 成员引用追踪）、默认导入、具名再导出与 export * 再导出链并做不动点传播；相对路径与 workspace 包名（含 /src/*、/client）均解析到具体源文件。
- 同文件引用计数遍历 AST Identifier，排除属性访问 .name、非计算属性键、接口属性签名名、解构 { name: local } 的属性键与 export { ... } 列表项，避免把属性名或导出名当自引用。
- 跨文件再做词边界正则搜索（区分 prod / tests / docs 词命中），捕捉字符串键、动态访问与 benchmark 脚本引用。外部非测试代码引用已核查：只有 benchmarks/ssh/agents-scenarios.mjs:5-7 与 benchmarks/ssh/perf-agents-log.mjs:10-11 引用 harness-ssh.ts / harness-shell.ts / harness-runner.ts 的活符号（harnessShellWriteFile 未被引用）；packages/dsh-ssh/tests/remote-harness-contract.spec.ts:3-6 以测试身份引用 remote-harness.ts / harness-service.ts / native-mirror.ts / protocol.ts 的导出（已按 test 类消费者记录，不误判为生产消费）。
- **重要防误报结论**：AST 引用分析共找到 **239 个“无文件外生产代码导入/词命中”的导出符号**（很多是组件 *Props、内部 controller、被同文件其他导出函数调用的函数，以及仅测试导入的符号）。其中绝大多数 selfRefs > 0（本文件内部仍在使用），**只删 export 关键字净行变化为 0**；本报告绝不把这 239 个符号的行数冒充“可净删行数”。真正可整段删除的声明是下面列出的少数项。

### 4.2 A 类：绝对安全删除（生产、测试代码均零调用；不需改测试）

以下相对路径均在 packages/dsh-agents/src/ 下，行号为基线提交行号。净删行数为实际文本删行模拟后 wc -l 变化（含相邻单个空行合并，已验证删除后不产生连续双空行）：

| # | 符号与位置 (file:line) | 类型与声明行跨度 | 引用搜索证据 | 净删 src 行数 | 风险分类与说明 | 验证命令（实施时运行，本次 0 次执行） |
| --- | --- | --- | --- | ---: | --- | --- |
| A1-1 | protocol.ts:240-244 HarnessProbeResult | interface，5 行；删区间 240-245（6 行含空行） | 全仓 git grep -w 仅 1 命中（声明行本身）；0 自引用 | 6 | 安全删除（type-only，零运行时） | pnpm --filter @linxin666/dsh-agents typecheck；pnpm --filter @linxin666/dsh-agents test |
| A1-2 | protocol.ts:424-426 TeamResponseBody | interface，3 行；删 424-427 | 全仓仅 1 命中（声明行） | 4 | 安全删除 | 同上 |
| A1-3 | protocol.ts:437-439 MemberResponseBody | interface，3 行；删 437-440 | 全仓仅 1 命中 | 4 | 安全删除 | 同上 |
| A1-4 | protocol.ts:458-460 RunResponseBody | interface，3 行；删 458-461 | 全仓仅 1 命中 | 4 | 安全删除 | 同上 |
| A1-5 | protocol.ts:564-566 HarnessResponseBody | interface，3 行；删 564-567 | 全仓仅 1 命中 | 4 | 安全删除 | 同上 |
| A1-6 | protocol.ts:592-594 HarnessOptionsResponseBody | interface，3 行；删 592-595 | 全仓仅 1 命中 | 4 | 安全删除 | 同上 |
| A1-7 | protocol.ts:603-605 HarnessConfigureResponseBody | interface，3 行；删 603-606 | 全仓仅 1 命中 | 4 | 安全删除 | 同上 |
| A1-8 | protocol.ts:618-620 OkResponseBody | interface，3 行；删 618-621 | 全仓仅 1 命中 | 4 | 安全删除 | 同上 |
| A1-9 | protocol.ts:1065 NativeMirrorCloseBody | export type ... = NativeMirrorCancelBody，1 行；删 1065（前后行非空） | 全仓仅 1 命中；活的请求解析用其他 parser | 1 | 安全删除 | 同上 |
| **A1 小计** | protocol.ts 上述 9 项 | 27 行声明 + 8 行相邻空行（合并区间互不重叠） | — | **35** | 全仓生产代码净减同为 35（无新增行） | pnpm typecheck；pnpm --filter @linxin666/dsh-agents test |
| A1-10 | host/run-gateway.ts:207-211 listOfferedPresets | 4 行函数 + :207 JSDoc；删区间 206-211（6 行含空行） | 生产代码与测试代码 0 调用；仅 .agents/notes/implemented/bug-fix/2026-12-20-agents-discovery-snapshot-cache.md:7 与 .zh.md:7 散文提及函数名；活代码用 :195-205 loadOfferedPresets | **6** | 安全删除（函数体只是解包 loadOfferedPresets 结果）；可在边界内 .agents/notes/** 顺手把两处散文函数名同步为 loadOfferedPresets（notes 不计 src 行） | pnpm --filter @linxin666/dsh-agents typecheck、test |
| A1-11 | client/harness-tool-views.ts:88-98 registerHarnessToolViews | 11 行函数；删区间 88-99（12 行含空行） | 生产 0 导入（client/index.ts 只导入 createHarnessStateMirror, createHarnessToolViewRegistry）；全仓测试唯一同名命中是 tests/client-harness-live.spec.tsx:449 的 describe('registerHarnessToolViews', ...) **标题字符串**，块内 :454 直接调 createHarnessToolViewRegistry，**没有任何函数调用** | **12** | 绝对安全删除；连测试都不用改（describe 标题字符串不影响运行与断言） | pnpm --filter @linxin666/dsh-agents test；typecheck |

A 类声明/函数合计净删：**35 + 6 + 12 = 53 行**（全仓生产代码净减同为 53，无搬迁、无新增行）。

### 4.3 B 类：生产 0 调用的测试联动死代码与测试 oracle（测试文件在 packages/dsh-agents/tests/，位于原 brief packages/dsh-agents/** 边界内）

| # | 符号与位置 | 净删生产 src 行数（实测删区间） | 生产与测试引用事实 | 测试侧最小同步（不降低有效覆盖） | 风险分类 | 验证命令（实施时运行） |
| --- | --- | ---: | --- | --- | --- | --- |
| B1 | client/subagent-history.ts:175-178 subagentTimelineOf | **5**（删 175-179） | 生产 0 调用（team-live.tsx 用 subagentAddressFor, subagentCurrentAction, useSubagentSession；session-faces.ts 用 SubagentSessionRetainer）；仅 tests/subagent-history.spec.ts:2,5,56,85 引用 | 测试改用底层 buildSubagentStageTrace(entries, sessionRunning).items（:176 内调用的同一函数），保留切片长度断言 | 需测试同步（生产行为 0 变化） | pnpm --filter @linxin666/dsh-agents test -- subagent-history；typecheck |
| B2 | client/team-source.ts:310-312 createTeamSource | **4**（删 310-313） | 生产 0 调用（session-faces.ts 直接导入 catalogTeamSource, unavailableTeamSource）；测试仅 tests/client-squad-team.spec.tsx:206 调 createTeamSource(undefined) 一次 | :310-312 函数体就是 list === undefined ? unavailableTeamSource() : catalogTeamSource(...)，测试把 createTeamSource(undefined) 换成 unavailableTeamSource()，断言完全不变 | 需测试同步（等价替换，零覆盖损失） | pnpm --filter @linxin666/dsh-agents test -- client-squad-team；typecheck |
| B3 | host/harness-shell.ts:12-14 harnessShellWriteFile | **4**（删 12-15） | 生产 0 调用；benchmarks 只 import harnessShellQuote / harnessShellJoin；仅 tests/pbt-agents-guards-wave.spec.ts:150-190 测它 | 测试用真实 shell 对拍 printf 写文件引号安全；测试可内联该 printf 命令表达式（基于 harnessShellQuote）或直接保留对 harnessShellQuote 的同组 oracle 断言，底层引号安全覆盖不降 | 需测试契约确认（shell 安全 PBT 写法调整） | pnpm --filter @linxin666/dsh-agents test -- pbt-agents-guards-wave；typecheck |
| B4 | host/model-catalog.ts:101-105 listOfferedModelCatalog | **6**（删 100-105，含 :101 JSDoc 与空行） | 生产 0 调用，活代码调 :91-99 loadOfferedModelCatalog；仅 tests/model-catalog.spec.ts:61,67,73 测它 | 测试直接断言 loadOfferedModelCatalog 的 { ok, value } 结果（底层逻辑完全同源） | 需测试同步（生产行为 0 变化） | pnpm --filter @linxin666/dsh-agents test -- model-catalog；typecheck |
| B5 | protocol.ts:1201-1204 parseTeamDraft | **5**（删 1201-1205） | 生产 0 调用，活路由走 gateTeamRequestBody -> gateTeamDraft（protocol.ts:1206-1213）；仅 tests/protocol.spec.ts:23,77-105 与 tests/squad.spec.ts:13,276-278 测它（约 20 个断言） | 测试改为直接断言 gateTeamDraft（成功 { value } / 失败 { reason }），原输入样例全部保留，校验分支覆盖不降 | 需测试同步（生产行为 0 变化） | pnpm --filter @linxin666/dsh-agents test -- protocol；squad；typecheck |
| **B1–B5 小计** | 5 个生产死包装/入口 | **24** | 生产调用方均为 0 | 测试全部位于 packages/dsh-agents/tests/（边界内）；删除/精简对应测试用例后测试行数还会净减（估算约 80–150 行，待验证；不计入 src 数字） | — | 上述测试 + 整包 pnpm --filter @linxin666/dsh-agents test |
| B6（搬迁单列） | protocol.ts:1317-1349 DSH_AGENTS_ROUTE_PATHS（含 :1317 JSDoc 与前空行，删区间 1316-1349） | **src 净减 34**（protocol.ts 1,349 -> 1,315） | 生产 selfRefs=0、生产其他文件 0 词命中；只被测试用于断言路由契约：tests/apply-inject.spec.ts:124,219,366（注册路由顺序等于它）、tests/protocol.spec.ts:31（等于硬编码期望数组）、tests/squad.spec.ts:279-283（含特定路径且 toHaveLength(30)）；note 2026-12-19-agents-cli-harness-subplugins.md:19 与 native-model-selector note :22 提及名字 | 移到 tests/agents-fixtures.ts 或新 tests/route-paths.ts，3 个测试文件改 import 路径；**测试断言与路由冻结保护 100% 保留** | **安全归位（测试 oracle 移出生产 src），但属搬迁而非代码消除** | 五包 src 净减 **34**；全仓 src+tests 净变化 **约 -1 行**（生产删 34 行，测试增约 33 行数组），故不计入全仓真实代码消除 |

B1–B5 归入“推荐安全组”时，全仓生产代码真实净减 = 24（无搬迁）；B6 只计入“五包 tracked src 口径”单列，并从全仓真实消除口径剔除。补充事实：DSH_AGENTS_ROUTE_PATHS 持有 **30 条**路径（protocol.ts:1319-1348，其中 native 相关 9 条为 :1340-1348），与 squad.spec.ts:283 的 toHaveLength(30) 一致（早期 note 写的“29 条”是历史旧数字，以代码 30 条为准）。

### 4.4 死 CSS 审计明细（6 个 tracked .module.css 共 2,483 行）

方法：解析每个 CSS 文件的类选择器名，在该包全部 TS/TSX（含测试与 10 份同步副本）中同时匹配原名与 kebab→camel 变体的标识符/字符串边界；6 个文件均无 styles[...] 或 Object.values(styles) 动态访问（实测 dyn_styles_refs=[]）。CSS Modules 经 lightningcss 以 [hash]_[local] 编译（packages/AGENTS.md:56），外部皮肤无法按未挂载局部类名命中样式，因此未在 TS/TSX 引用的局部类规则删除后**当前渲染不变**。

结果：共检查类选择器 350 个（agents.module.css 148、harness-live.module.css 52、mirror-permission.module.css 6、model-menu.module.css 29、pet-portraits.module.css 3、team-live.module.css 112），**仅 3 个类未使用**，无未使用 @keyframes、无未使用本地 CSS 自定义属性定义。

| # | 位置 | 删除方式（含语法修复） | 净删行数 | 行为风险 | 验证命令 |
| --- | --- | --- | ---: | --- | --- |
| C1 | client/harness-live.module.css:105-107 .userEntry | 删 105-108（规则 3 行 + 后空行 1 行） | **4** | 安全（类名未在任何 TSX 挂载；文本删除模拟实测 wc -l 466→462） | pnpm --filter @linxin666/dsh-agents build、test |
| C2 | client/model-menu.module.css:233-238 .switchTitle | 删 233-239（规则 6 行 + 后空行 1 行） | **7** | 安全（类名 0 引用；花括号成对删除） | 同上 |
| C3 | client/model-menu.module.css:115 选择器组中的 .optionActive | 113–117 行为 .option:hover:not(:disabled), .option:focus-visible, .optionActive { background: ... }；删第 115 行并去掉 114 行末尾逗号（避免残留尾逗号非法选择器） | **1** | 安全（剩余选择器不变；与 C2 合计 model-menu.module.css 286→278，实测净 -8；删除区间花括号数 { 与 } 各减 1，与原规则配对一致） | 同上 |
| **死 CSS 合计** | — | — | **12** | 零视觉变化（删的是当前未挂载样式；建议实施时顺手 GUI 冒烟） | build + pnpm lint + GUI 冒烟 |

注：C2/C3 位于 model-menu.module.css（属第 8 节能力 A 删除范围），C1 位于 harness-live.module.css（属能力 B 删除范围）；因此在第 8 节“删功能组合”里**不重复叠加**这 12 行。

### 4.5 死 locale key 审计明细（client/locales.ts 1,012 行）

事实：locales.ts 含 zh（:4-482，AST 实测 **477 键**）与 en: Record<AgentsKey, string>（:486-964），AgentsKey = keyof typeof zh（:484），t() 走 runtimeT 或 dictionary()[key]（:978-985），并通过 registerAgentLocales（:993-1011）注册到 ctx.locale。包根 locale/{en,zh,ru}.json 只承载官方插件列表 meta，与 locales.ts 字典无关。

检索方法：在全量非 locales.ts 的 src TS/TSX（测试单独统计）中查找 'key' / "key" 字符串字面量（比单查 t('key') 更宽，可覆盖 props.titleKey、MODE_KEY 等映射表里的值字面量）；另逐一检查全部 **7 处非字面量 t() 调用**（t(MODE_KEY[row.mode])、t(PERMISSION_KEYS[permission])、t(props.titleKey)、t(props.descriptionKey)、t(props.descriptionTitleKey)、t(open ? 'settings.collapse' : 'settings.expand')、t(FAILURE_KEYS[failure])），不存在模板拼接生成 key 的动态调用。结果共 **8 个键**在全部非 locale src 与全部测试中均无字符串出现：

| key | zh 行 (locales.ts) | en 行 (locales.ts) | 背景证据 | 净删行数 |
| --- | ---: | ---: | --- | ---: |
| teamLive.detail.current | 164 | 646 | 全仓 src/测试字符串 0 引用 | 2 |
| form.teamTitle | 209 | 691 | 同上 | 2 |
| harness.form.modelPlaceholder | 338 | 820 | 同上 | 2 |
| harness.live.title | 368 | 850 | 已退役旧 HarnessWakeOverlay 遗留：owning note 2026-12-20-agents-native-model-selector.zh.md:7 记载旧浮框被原生路径取代；全仓 HarnessWakeOverlay / shell.overlay grep 0 命中 | 2 |
| harness.live.status | 374 | 856 | 同上（与下一键行号相邻） | 2 |
| harness.live.error | 375 | 857 | 同上 | 2 |
| modelMenu.switchTargetTitle | 480 | 962 | 早期镜像切换标题残留（与下一键相邻） | 2 |
| modelMenu.switchBusy | 481 | 963 | 同上 | 2 |
| **合计** | 8 行 | 8 行 | 模拟整行删除后 locales.ts wc -l **1,012 → 996**（实测） | **16** |

- 分类：**安全删除（净 -16 行）**。删后 AgentsKey 类型自动缩窄，typecheck 保证无遗漏调用。
- 验证命令：pnpm --filter @linxin666/dsh-agents typecheck、pnpm i18n:check（ru 多余 key 仅 WARN，脚本 scripts/i18n-audit.mjs:472,564-567 不会因此退出 1）、pnpm --filter @linxin666/dsh-agents test。
- 注意：modelMenu.* 其余活键与 harness.live.* 其余活键在能力 A/B 删除时会连带清理，组合删功能时不重复叠加这 16 行。

---

## 5. 四适配器重复与去重候选（全部计入新增 helper / 源行数）

### 5.1 D1：adapter.ts 纯本地内联（无跨包共享、无新文件、测试零改动）

- 位置：4 个包的 packages/dsh-agents-<id>/src/adapter.ts。
- 事实：
  1. 文件顶部把 id、label、description、defaultCommand、docsUrl、versionArgs 各写成单独 export const（如 antigravity adapter.ts:11-21），底部再组装成 export const adapter: HarnessAdapter = { id, label, ... }（:138-148）。全仓引用搜索 adapter.ts 导入共 12 处（4 个 index.ts + 8 个测试文件），**全部只导入 { adapter }**，没有任何文件导入这些单独的 const。
  2. modelOf、reasoningEffortOf、agentOf、appDataDirOf（antigravity 特有）、cliProfileOf（codex 特有）都是同构的 4 行本地函数（如 adapter.ts:44-47）：trim 后判 undefined 或空串。替换为调用点 profile.<field>?.trim() || undefined 在语义上严格等价（undefined → undefined、空串/全空白 trim 后空串 → undefined、非空串 → trim 结果），调用点行数不变，函数体整段删除且**不需要新增共享 helper**。
  3. 保留 1 行非导出 const defaultCommand = '...' 供 commandOf（adapter.ts:39-42）与底部 adapter 字面量共同引用（避免任何 TDZ / no-use-before-define 顾虑）。
- **精确实测结果**（在内存做 AST 节点删除与字面量替换后，4 文件 ts.createSourceFile parseDiagnostics.length 全为 **0**）：

| 文件 | 原 wc -l | 改后 wc -l | 净变化 | 新增 helper 行数 |
| --- | ---: | ---: | ---: | ---: |
| packages/dsh-agents-antigravity/src/adapter.ts | 148 | 118 | **-30** | 0 |
| packages/dsh-agents-claude-code/src/adapter.ts | 144 | 119 | **-25** | 0 |
| packages/dsh-agents-codex/src/adapter.ts | 147 | 122 | **-25** | 0 |
| packages/dsh-agents-kimi-code/src/adapter.ts | 104 | 89 | **-15** | 0 |
| **D1 合计** | **543** | **448** | **-95** | **0** |

- 行为风险：**极低（安全去重）**。外部只暴露同一个 adapter 对象，字段值与函数引用完全不变；所有改动文件在边界 packages/dsh-agents-*/** 内；测试无需修改。
- 验证命令：4 个适配器包各自 pnpm --filter <pkg> typecheck 与 test；pnpm build && pnpm runtime-deps:check；pnpm lint。

### 5.2 D2：contract.ts（4 份逐字节相同）与 index.ts 挂载队列（4 份仅 3 行不同）经 sync-shared 去重

- 事实数据：
  - contract.ts 4 份两两 diff **0 行**（逐字节相同），各 95 行（共 380 行 tracked）。与核心的重复来自刻意结构化重述（各 contract.ts:1；与 host/harness-adapter.ts:3-52 有 38 行相同接口块，与 protocol.ts:157-185 有 22 行 HarnessProfile 字段相同块）。
  - index.ts 4 份各 113 行（共 452 行 tracked），除 :10、:12、:104 三处字符串外完全相同。挂载队列算法不能换成 mount-once.ts（时序差异见第 3.2 节）。
- 方案（完全保留运行时语义与全部模块导出）：
  1. 新建共享事实源 shared/host/agents-harness-adapter-contract.ts：内容 = 现 contract.ts 原样（**95 行**）。
  2. 新建共享事实源 shared/host/agents-adapter-mount.ts（本审计已在内存构造完整源码并做 AST 解析：parseDiagnostics.length = 0，**精确 102 行**）：
     - 导出 resolve（函数体与原 index.ts:15-24 逻辑逐行一致）和 mountAdapter(ctx: AgentsHarnessContext, adapter: HarnessAdapter): void。
     - optionalInject、MountEntry / MountQueue、模块级 localQueues、mountQueueFor、pumpQueue、releaseMount、registerInto 保留原控制流；把原模块级 QUEUE_KEY 改为取 Symbol.for('dsh-agents-adapter-mount-queue:' + adapter.id)（Symbol.for 全局注册表对同字符串返回同一 symbol，恒等），effect label 用 'dsh-agents-' + adapter.id + ': adapter registration'（对 antigravity/claude-code/codex/kimi-code 四值逐一比对与原字符串完全相等）。
  3. scripts/sync-shared.mjs MANIFEST 增加 2 个 entry（source 为上面两个文件，targets 各为 4 个适配器包的 src/contract.ts 与 src/adapter-mount.ts）。已有 tracked 的 4 份 src/contract.ts 需从 git 索引移除（转为 git-ignored 物化副本，内容变为源 + 1 行 generated 头）。
  4. 各包薄 index.ts（**精确 11 行**，AST 解析 0 错误）：
     - 3 行 import（adapter；mountAdapter, resolve；type AgentsHarnessContext）+ 空行；
     - export const name = '...'、export const PACKAGE_NAME = '...'（逐包字符串不变）；
     - export { resolve } + 空行；
     - export function apply(ctx: AgentsHarnessContext): void 包一行 mountAdapter(ctx, adapter)。
     - 模块导出集合与原 index.ts **完全一致**：{ name, PACKAGE_NAME, resolve, apply }。原 apply 不 return（返回 undefined），新 apply 同样不 return（void）。现有 registration.spec.ts:10 导入 { apply, name, PACKAGE_NAME } 及两个 spec 从 ../src/contract.ts 导入的 AGENTS_HARNESS_SERVICE、ADAPTER_ID_RE 和各 type **全部不用改测试**。
- 边界与配套事实（实施者必须知道）：
  - **超出原 brief boundary 的写入面**：新建 shared/host/*.ts 两个事实源位于 shared/（**不在**原 boundary ["packages/dsh-agents/**", "packages/dsh-agents-*/**", "scripts/sync-shared.mjs", ".agents/notes/**"] 内）；若按根 .gitignore 统一登记 8 个新副本路径，根 .gitignore 也在原 boundary 外。**实施前 Lead 需扩边界加入 shared/host/** 与根 .gitignore**；若坚持不碰根 .gitignore，可在 4 个包各自的 .gitignore（在 packages/dsh-agents-*/** 内）各加 2 行忽略规则（git 原生支持，scripts 目录下已核实无根 .gitignore 列表门禁）。
  - 磁盘上会物化 ignored 生成副本（不计 tracked 口径，如实披露）：4 份 contract 副本各 96 行（含 1 行 generated 头）+ 4 份 mount 副本各 103 行 = **796 行** ignored 内容；git ls-files 只统计 tracked 的 shared/ 源 2 份（95 + 102 = 197 行）与各包薄 index.ts。
  - MANIFEST 在 scripts/sync-shared.mjs 中新增约 **24 行**（估算/待验证），非 src 行。
- **精确净变化测算**（薄入口 11 行 ×4 = 44；原 tracked 删除 380 + 452 = 832）：

| 口径 | 计算 | 净变化（行） | 说明 |
| --- | --- | ---: | --- |
| **五包 tracked src 口径**（git ls-files 口径） | 44 − 832 | **-788** | contract.ts 4 份不再 tracked；共享源在 shared/、不计入这 5 个 src 目录 |
| **全仓 tracked 生产 TS 净变化**（计入 shared/ 源 197 行与薄入口 44 行） | 44 + 197 − 832 | **-591** | 消除 3 份 contract 重复与 3 份挂载逻辑重复的真实 TS 收益（新增源全部计入） |
| **全仓所有 tracked 文本净变化（含脚本与忽略规则）** | -591 − MANIFEST 约 24 − .gitignore 8 | **约 -559**（其中 -32 为估算） | MANIFEST 与 .gitignore 行数以实际 diff 为准 |

- 风险与行为评估：
  - 分类：**需契约/边界决策（跨包共享机制变更；行为风险低-中）**。不改变运行时 import 方向（适配器仍只通过 cordis inject / scope.get('agentsHarness') 找服务，不 import dsh-agents），符合多包共享进 shared/ 的规则（packages/AGENTS.md:50）。发布与构建沿用现有 137 份副本机制：根 package.json 的 build/typecheck/test 脚本都先执行 node scripts/sync-shared.mjs，npm files 含 src，因此发包 tarball 中的 src 副本与现有一致。挂载队列涉及跨副本重载敏感时序，必须跑全量挂载与聚合测试。
  - 与 D1 的关系：**文件级完全不相交**（D1 只改 adapter.ts，D2 只改 contract.ts / index.ts / 新增 adapter-mount.ts），可同时落地。
- 验证命令：node scripts/sync-shared.mjs --check；pnpm test:scripts（含 sync-shared drift）；4 个适配器包各自 typecheck 与 test；pnpm build && pnpm runtime-deps:check && pnpm lint；pnpm aggregate:check；pnpm test:mount（验证独立包与聚合包双源挂载队列在真实 bundle 下行为不变）。

---

## 6. core / host / client 可折叠抽象与内部去重候选

以下除特别标“估算/待验证”外，净行数都在内存中完成完整文本替换、用 TS AST 验证 parseDiagnostics.length = 0 后按 wc -l 实测得出，**所有新增 helper、导入与空行已扣除**。

### 6.1 R1：host/routes.ts 路由表样板折叠（安全去重，五包内零搬迁）

- 位置：packages/dsh-agents/src/host/routes.ts:145-620（makeAgentsRoutes；文件原 wc -l = 620）。路由对象数组在 :159-619，30 个元素。
- 现状证据：30 个 handler 中 24 个 POST 使用同一模板（method 405 检查 -> guard -> try { parseX(await post(req,res))；undefined 则 400 refuse；部分有 native undefined 503 refuse；writeJson(res, 200, ...) } catch (error) { replyFailure(res, error) }），3 个简单 GET（/state、/harness/discover、/native-mirror/ids）也是同模板；另有 3 个较特殊项（/team :173-187 与 /member 用 gateX 并返回 gated.reason、/harness/live :400-416 解析 query 字符串）。
- 折叠方案（已实测生成完整新函数）：
  - 保留 guard 与 post 原实现不动（post 仍在 try 内调用，415 / AlreadyRespondedError 与 64 KiB 上限 readJson 行为不变）。
  - 新增 2 个函数内局部工厂：get(path, run)（供 3 个普通 GET）与 routePost(path, parse, invalid, run, needsNative = false)（供 24 个标准 parseX POST），routePost 内顺序严格为：method POST 405 -> guard -> try 内 parse(await post(req, res)) -> undefined 400（传原固定 invalid 文案）-> needsNative && native === undefined 503（传原文案 'harness-adapter-unavailable' 与 'native agent sessions are unavailable on this host'）-> writeJson(res, 200, await run(body)) -> catch replyFailure。
  - 2 个 gate POST 与 /harness/live GET **保留原显式 route 对象写法**（避免为 3 条不规则路由过度泛化）；原数组末尾 satisfies WebRoute[] 与 .map(route => ({ ...route, auth: 'anonymous' }))（:619）原样保留。
- 实测验证结果：
  - 替换后全文件 AST parseDiagnostics.length = 0；
  - 新数组 30 项与原 30 项按 AST 提取 path 表达式比较：数量 30 对 30，顺序逐项相等（实测 order identical: true）；
  - 原顶部 import 的所有 parse* / gate* 函数在新代码中仍全部被引用（无未用 import）；
  - 文件 wc -l **620 → 288**，**精确净 -332 行**（所有新增工厂函数与按 ≤118 字符折行全部计入）。
- 行为差异核查：普通同步返回 payload 会多经一次 await 微任务（await run(body) 对非 Promise 值排一个微任务后再 writeJson），HTTP 状态码、响应头、JSON body、错误码与错误文案、检查先后顺序完全一致。若评审希望连这个微任务差异也消除，可让 routePost 对非 thenable 值同步 writeJson（多 1–2 行，净减仍约 -330）；本报告保守总量只采用已实测的 -332（若实施选同步分支则为 -330 左右，以实际 wc -l 为准）。
- 分类：**安全去重/折叠（不修改外部 HTTP 契约、用户可观察行为不变）**，风险低。测试覆盖证据：tests/routes.spec.ts（343 行）、tests/harness-routes.spec.ts（121 行）、tests/harness-routes-live.spec.ts（288 行）、tests/apply-inject.spec.ts:124,219,366 的 30 路由顺序断言。
- 验证命令：pnpm --filter @linxin666/dsh-agents typecheck；pnpm --filter @linxin666/dsh-agents test（重点 routes / harness-routes / harness-routes-live / apply-inject）；pnpm lint。

### 6.2 R2：client/host-api.ts AgentsFailure 类型派生与 transport 薄方法折叠（安全去重，公开签名不变）

- 位置：packages/dsh-agents/src/client/host-api.ts。
- 折叠点：
  1. AgentsFailure 手写字面量联合（:58-74）与 FAILURE_KEYS 映射（:82-98）键集合重复：删 17 行联合与后空行，将 const FAILURE_KEYS = { ... } satisfies Record<string, AgentsKey>（:82 与 :98 同行内改注，行数不变），在 FAILURE_KEYS 之后加 1 行 export type AgentsFailure = keyof typeof FAILURE_KEYS（放在其后避免循环类型引用），净 **-15 行**。satisfies 在 JS 输出中完全擦除，运行时无变化。
  2. createAgentsTransport（:232-344）29 个方法的 readJson(await send(...)) 样板：函数内新增 getJson、postJson 两个局部 async helper（保留全部原 timeout 常量 STATE_TIMEOUT_MS / DESCRIBE_TIMEOUT_MS / PROBE_TIMEOUT_MS / HARNESS_SESSION_TIMEOUT_MS、原 signal 透传与 postInit body），29 个方法改为简洁箭头/短方法（run 保留原 6 行 payload 条件展开对象写法，不挤行）。
- 实测结果：全文件替换后 AST parseDiagnostics.length = 0，wc -l **350 → 267**，**精确净 -83 行**（含 AgentsFailure 的 -15 与 transport 折叠）。
- 行为与类型风险：**低风险**。AgentsTransport 接口（:200-230）一行未改，所有路径字符串、POST body 形状（含 deleteHarness 的 confirm: true 与 harnessRun 的条件 parentSessionId）、GET JSON_HEADERS、超时毫秒数、readJson 解析逻辑与 failureOf 均未改。
  - 实施验证点（**待验证**，因禁跑 tsc 未实测类型检查）：未写显式泛型实参的 postJson('harness/message', ...) 等依赖 TypeScript 从 AgentsTransport 属性上下文返回类型推断泛型 T；若个别方法推断不出，只需在单行内补 postJson<{ session: HarnessLiveSessionView }>(...) 类型实参（**不增加行数**，-83 仍成立）。浏览器纯度不受影响（零新 import）。
- 验证命令：pnpm --filter @linxin666/dsh-agents typecheck；pnpm --filter @linxin666/dsh-agents test；pnpm lint。

### 6.3 R3：3 个持久协议驱动的逐字节相同纯函数抽到 harness-driver.ts（安全去重）

- 事实：3 个驱动文件顶部有逐字节相同（AST getText 比较 all identical: true）的纯辅助函数：
  - clip（3 行 ×3）：harness-driver-acp.ts:28-30、harness-driver-claude.ts:27-29、harness-driver-codex.ts:36-38；默认参数引用常量 TEXT_MAX，三文件实测均为 2_000。
  - nonEmptyString（3 行 ×3）：acp:32-34、claude:31-33、codex:40-42。
  - stringifyClipped（10 行 ×3）：acp:36-45、claude:35-44、codex:44-53。
  - describeExit（10 行 ×3）：acp:88-97、claude:67-76、codex:55-64；内部引用 STDERR_TAIL_MAX，三文件实测均为 1_024。
  - unsupportedRequestError（5 行 ×2）：acp:99-103、codex:66-70（claude 走自身 control request 错误路径，无此函数）。
- 做法：5 个函数搬到已被 3 个驱动共同 import 的 host/harness-driver.ts 并加 export（该文件原本已导出 JsonRpcPeer / errorMessage / isRecord 等值工具，属既有共享位置）；共享常量 TEXT_MAX = 2_000 与 STDERR_TAIL_MAX = 1_024 在 harness-driver.ts 定义，若某驱动文件中已无剩余引用则删本地 const（实测脚本按剩余词引用判定）。导入并入各文件已有的多行 import { ... } from './harness-driver.ts' 块（结构见 harness-driver-acp.ts:10-20）。
- **精确实测结果**（4 文件修改后 AST 解析错误全为 0）：

| 文件（均在 packages/dsh-agents/src/host/） | 原 wc -l | 新 wc -l | 净变化 |
| --- | ---: | ---: | ---: |
| harness-driver-acp.ts | 406 | 373 | -33 |
| harness-driver-claude.ts | 643 | 615 | -28 |
| harness-driver-codex.ts | 655 | 622 | -33 |
| harness-driver.ts（新增 helper/const/空行） | 291 | 330 | **+39** |
| **R3 合计** | **1,995** | **1,940** | **-55** |

- 分类：**安全去重（纯函数移动，常量值已核实一致）**，行为风险极低。
- 验证命令：pnpm --filter @linxin666/dsh-agents typecheck；pnpm --filter @linxin666/dsh-agents test -- harness-driver 及整包 test（覆盖 harness-driver-acp.spec.ts 356 行、harness-driver-claude.spec.ts 321 行、harness-driver-codex.spec.ts 297 行）。

### 6.4 需契约/中风险内部重构估算项（不计入严格安全组，仅用于乐观上限参考）

| # | 位置与抽象点 | 证据与规模 | 预计净减行数（**估算/待验证**） | 行为/稳定性风险与约束 | 建议验证命令 |
| --- | --- | --- | ---: | --- | --- |
| M1 | 3 个驱动类的生命周期/状态骨架：harness-driver-acp.ts:136-407、harness-driver-claude.ts:98-644、harness-driver-codex.ts:156-656 | AST 方法轮廓：close 4L×3、closeOnce 12/18/13L、abortedOutcome 3L×3、currentExitInfo 5L×3、exitError 3L×3、appendStderr 4L×3（共用 STDERR_BUFFER_MAX = 8_192 已核实一致）、reportStatus 3L×3、settleTurn 8L×2、cancelPending* 6L×3、cancel 7/19/7L | **约 -120 行**（区间 -80 ~ -160，扣除新基类/辅助函数与调用行后） | **中风险 / 需内部结构决策**：私有字段名与回合/权限结构体类型各异（AcpTurn 4L、ClaudeTurn 8L、CodexTurn 12L），抽基类需改字段可见性与继承；不得改 300 条转录上限、30min 空闲回收等 owning note 2026-12-19-agents-cli-harness-subplugins.md:17 的不变量 | 3 个 driver spec + harness-session 相关测试 + typecheck |
| M2 | client try/catch failureOf 异步操作样板 | AST 实测 catch 含 failureOf 的 TryStatement 共 **15 处、行跨度合计 212 行**：AgentsPage.tsx:76,124,140,166,223；HarnessForm.tsx:145,305；HarnessPanel.tsx:117,223,237；model-menu.tsx:240,262,298,333；team-live.tsx:724 | **约 -35 行**（区间 -25 ~ -45，已扣约 10 行新 helper） | **中风险（稳定性敏感）**：各点 busy/running 状态复位时机不同；若 helper 改变 finally 复位时序可能引入重入窗口，实施须逐处保持原复位顺序 | client 组件相关 spec、typecheck、必要 UI 手测 |
| M3 | 两份 JSON 账本生命周期外壳：host/ledger.ts（434 行）与 host/harness-ledger.ts（279 行） | 跨文件 token shingle：readDocument 11L 相似度 1.00（harness-ledger.ts:190-200 vs ledger.ts:385-395）、dispose 11L 1.00（harness-ledger.ts:264-274 vs ledger.ts:337-347）、open 18/20L 0.83（harness-ledger.ts:223-240 vs ledger.ts:273-292）；锁与原子提交函数已从 ledger.ts 共享 | **约 -20 行**（区间 -15 ~ -25，已扣 helper） | 低风险-中风险：读取失败/空文件 ledger-corrupt 报错文案两文件不同（如 harness-ledger.ts:196），helper 必须把文案/标签参数化，不可统一文案 | pnpm --filter @linxin666/dsh-agents test -- ledger；typecheck（ledger.spec.ts 206 行、harness-ledger.spec.ts 89 行） |
| M4 | host/harness-service.ts 对 HarnessSessionManager 的纯转发薄方法 | HarnessHostService（harness-service.ts:88-390）中 live / message / cancelSession / respondPermission / closeSession / sessionSnapshot / onSessionChange 等 3 行转发方法 | **约 -15 行**（估算） | 需调用方（service.ts 等）改调底层方法（如 message 对应 sessions.send）；收益小，不建议单独为凑行做 | typecheck + 整包 test |

- M1–M4 估算合计约 **-190 行**（区间约 -140 ~ -235）。与 R1/R2/R3 可叠加（M1 作用在 R3 保留的 class 方法上，R3 已删的是顶层重复函数，二者行段不同）。

### 6.5 明确排除的“伪去重 / 凑数 / 高损稳定”项

- **纯空白行压缩、删正常空行、把多行语句拼成一行**：不减维护复杂度，纯属针对 wc -l 凑数；本报告全部排除。
- **把 dsh-agents 单包私有模块搬进 shared/ 再 sync 回来**：违反 packages/AGENTS.md:50 “只被一个包使用的模块归该包所有，不进 shared/”，全仓代码量不减少，纯属 git ls-files 口径游戏，排除。
- **删掉适配器 index.ts 挂载队列改成直接 registerAdapter**：队列负责 standalone npm 副本与聚合包副本同时加载同一 adapter.id 时的互斥与释放递补（各适配器 index.ts:48-105）；删掉会在双源共存/重载时触发 host/harness-adapter.ts:98 的 already registered 抛错或丢注册，降低稳定性，排除。
- **用 mount-once.ts 替换适配器队列**：交接 microtask 延迟与键粒度不同（第 3.2 节），非等价替换。
- **routes.ts 的 parseX 路由强改 gateX.reason 文案**：改变 24 条路由 400 错误返回文案（用户可见 detail），非无行为变化。
- **用外部 npm TOML 包替换 TomlCursor（codex-profile.ts:46-345）**：Node 无 node:toml（已实测 ERR_UNKNOWN_BUILTIN_MODULE），新增依赖改 lockfile 且 TOML 边界语义需全量重验；不属于本次安全范围（若未来单独做依赖决策，理论上限约省 250–280 行，仅作记录不计入任何总量）。


---

## 7. 候选汇总表、保守可达总量与 50% 缺口结论

说明：下表“五包 src 净减”均指基线 28,198 上的净行数减少（已扣除所有新增 helper、import、薄入口行）；“全仓真实生产 TS 净减”指剔除搬到 tests 或搬成 git-ignored 副本造成的账面转移后，真正减少的人工维护生产 TS 代码行数（已扣除在 shared/ 新增的共享源行；不含 .agents/notes 文档与 scripts/.gitignore 少量行，后两者单独说明）。同一文件内不相交区间已逐区间实测，跨项组合均为文件级或不相交区间级零重叠。

### 7.1 按风险类型分组的总表

**甲、安全删除（无用户可观察行为变化、不降低稳定性）**

| 分组 | 明细位置（均相对 packages/dsh-agents/src/，除另注外） | 五包 src 净减 | 全仓真实生产 TS/代码净减 | 测试改动 | 风险 |
| --- | --- | ---: | ---: | --- | --- |
| 零引用死声明（A1-1～A1-9） | protocol.ts:240-244, 424-426, 437-439, 458-460, 564-566, 592-594, 603-605, 618-620, 1065 | -35 | -35 | 无 | 极低 |
| 死包装函数 listOfferedPresets（A1-10） | host/run-gateway.ts:207-211（删 206-211） | -6 | -6 | 无（2 篇 .agents/notes 散文同名提及可顺手同步，在 boundary 内） | 极低 |
| 连测试都没调的死函数 registerHarnessToolViews（A1-11） | client/harness-tool-views.ts:88-98（删 88-99） | -12 | -12 | 无（仅一个 describe 标题字符串同名） | 极低 |
| 死 CSS（C1–C3） | client/harness-live.module.css:105-108；client/model-menu.module.css:115 与 233-239 | -12 | -12（CSS） | 无 | 极低 |
| 死 locale 键 8 个 | client/locales.ts zh:164,209,338,368,374,375,480,481 与 en:646,691,820,850,856,857,962,963 | -16 | -16 | 无（i18n:check 对 ru 多余键仅 WARN） | 极低 |

**乙、安全去重 / 内部折叠（外部接口不变、无用户可观察行为变化、helper 全计入）**

| 候选 | 位置 | 五包 src 净减 | 全仓真实生产代码净减 | 风险与待验证点 | 验证命令（实施时运行） |
| --- | --- | ---: | ---: | --- | --- |
| R1 routes.ts 路由表工厂折叠 | packages/dsh-agents/src/host/routes.ts:145-620 | **-332**（620→288 实测） | **-332** | 低；30 路由顺序与全部状态码/文案不变；普通 payload 多一次微任务（可选 +2 行同步分支消除，剩约 -330） | pnpm --filter @linxin666/dsh-agents typecheck；整包 test（routes/harness-routes/apply-inject）；lint |
| R2 host-api.ts AgentsFailure 派生与 transport 方法折叠 | packages/dsh-agents/src/client/host-api.ts:58-98, 232-344 | **-83**（350→267 实测） | **-83** | 低；泛型上下文返回推断待 typecheck 确认（必要时单行内补泛型实参，不增行数） | 同上 typecheck + test + lint |
| R3 3 驱动 5 个逐字节相同纯函数抽到 harness-driver.ts | host/harness-driver.ts 及 acp/claude/codex 3 驱动顶部（行号见 6.3） | **-55**（3 驱动 -94、共享目标 +39 实测） | **-55** | 极低；TEXT_MAX / STDERR_TAIL_MAX 三处值已核实一致 | typecheck + 3 个 driver spec + 整包 test |
| D1 4 适配器 adapter.ts 纯本地内联 | 4 个 packages/dsh-agents-*/src/adapter.ts（行号见 5.1） | **-95**（543→448 实测） | **-95** | 极低；外部只 import { adapter }，测试零改动 | 4 适配器 typecheck + test + build/runtime-deps:check + lint |

- 甲、乙合计即**严格安全组 S**：35+6+12+12+16 + 332+83+55+95 = **净减 646 行**（五包 src 净减 = 全仓真实生产代码净减，零搬迁、零测试改动）。

**丙、需契约 / 测试同步 / 边界决策（运行时行为不变，但有测试联动、oracle 归位、跨目录共享或中风险重构）**

| 候选 | 位置 | 五包 src 净减 | 全仓真实生产 TS 净减 | 决策/边界事项 | 验证命令 |
| --- | --- | ---: | ---: | --- | --- |
| B1–B5 五个生产 0 调用包装删除（测试平移底层） | client/subagent-history.ts:175-178 (-5)、client/team-source.ts:310-312 (-4)、host/harness-shell.ts:12-14 (-4)、host/model-catalog.ts:101-105 (-6)、protocol.ts:1201-1204 (-5)（均在 packages/dsh-agents/src/） | **-24** | **-24**（测试本身还会净减 80–150 行，估算/待验证，不计此列） | 测试全部在 packages/dsh-agents/tests/（boundary 内）；测试改调等价底层函数，断言/校验覆盖保留；B3 涉 shell PBT 写法需维护者认可 | 对应单测 + 整包 test + typecheck |
| B6 DSH_AGENTS_ROUTE_PATHS 移出生产 src 到 tests/ | packages/dsh-agents/src/protocol.ts:1317-1349（删区间 1316-1349） | **-34**（src 口径） | **约 -1（≈0）**（纯搬迁到 tests，不是代码消除） | 保留 30 条路径冻结断言；测试文件在 boundary 内 | apply-inject / protocol / squad spec + typecheck |
| D2 四适配器 contract.ts 与挂载队列 sync-shared 去重 | 4 适配器 contract.ts/index.ts + shared/host/ 2 源 + scripts/sync-shared.mjs + .gitignore | **-788**（src 口径） | **-591**（已扣 shared/ 源 197 行与薄入口 44 行） | **实施需扩边界到 shared/host/**（与根 .gitignore，或用包级 .gitignore 免改根文件）；不改运行时依赖方向；重载队列时序敏感 | sync-shared --check、test:scripts、4 包 typecheck+test、aggregate:check、test:mount、build+lint |
| M1 驱动生命周期基类/状态机折叠（估算） | 3 个 host/harness-driver-*.ts class | 约 -120（-80~-160，**估算/待验证**） | 同左（包内） | 中风险；保持 note 资源上限与清理不变量 | driver/session specs + typecheck |
| M2 client failureOf try/catch 包装（估算） | 15 处位置见 6.4 | 约 -35（-25~-45，**估算/待验证**） | 同左 | 中风险；busy 复位时序不得引入重入 | client specs + typecheck |
| M3 两账本 readDocument/dispose/open 外壳共享（估算） | host/ledger.ts 与 host/harness-ledger.ts（行号见 6.4） | 约 -20（-15~-25，**估算/待验证**） | 同左 | 低-中；ledger-corrupt 文案参数化保留 | ledger specs + typecheck |
| M4 harness-service 薄转发内联（估算） | packages/dsh-agents/src/host/harness-service.ts:88-390 | 约 -15（**估算/待验证**） | 同左 | 低；调用方同步改方法名 | typecheck + 整包 test |

**丁、会删功能（损失用户可观察能力，绝不计入上面的安全/去重总量）**

详见第 8 节能力包 A–H：A 原生模型选择器目标启动与原生镜像、B 持久流式会话引擎与实时流 UI、C SSH 远程 Harness、D 小队实时侧栏舞台与宠物头像、E 模型面向小队/委派工具与 harness subagent provider、F 4 个官方 CLI 适配器子插件、G Codex cliProfile TOML 配置加载、H LLM 小队描述生成。

### 7.2 保守可达总量（下界）与距 50% 的精确缺口

基线：五包 git-tracked src = **28,198 行**；50% 目标 = 净减 **≥14,099 行**（剩余 **≤14,099 行**）。

| 汇总层级 | 包含候选（全部文件/区间零重叠，已验算） | 五包 tracked src 净减 | 剩余五包 tracked src | 占 28,198 比例 | 全仓真实生产 TS 净减（剔搬迁） | 距 14,099 缺口 |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| **严格安全组 S（零测试改动、零搬迁）** | 上述甲乙合计（A1 53 + 死 CSS 12 + 死 locale 16 + R1 332 + R2 83 + R3 55 + D1 95） | **净减 646** | **27,552** | **2.29%** | **净减 646** | **净减缺口 13,453** |
| **S+T（含测试内平移后删 5 个生产死包装，无跨目录搬迁）** | S 646 + B1–B5 生产死包装 24 | **净减 670** | **27,528** | **2.38%** | **净减 670** | **净减缺口 13,429** |
| **推荐五包 tracked 去重包（含合规 D2，不做 oracle 搬迁）** | S+T 670 + D2 五包 src 净减 788（D2 全仓 TS 净减为 591） | **净减 1,458** | **26,740** | **5.17%** | **净减 1,261**（670 + 591） | src 口径缺口 **12,641**；全仓真实 TS 口径缺口 **12,838** |
| **推荐五包 tracked 去重包（含 D2 与 B6 oracle 归位）** | 上一行 + B6 测试 oracle 移出 src 34 | **净减 1,492** | **26,706** | **5.29%** | **净减 1,261**（不含 B6 搬迁与 notes/scripts 行） | src 口径缺口 **12,607**；全仓真实 TS 口径缺口 **12,838** |
| **乐观内部重构上限参考（再加 M1–M4 估算，不删功能）** | 上一行 + M1(120)+M2(35)+M3(20)+M4(15) 估算 | **约净减 1,682**（区间约 1,632 ~ 1,727，**估算/待验证**） | **约 26,471–26,566** | **约 5.8%–6.1%** | 包内部分同（D2 部分仍按全仓 591） | **仍约 12,372 行缺口（按区间中值估算）** |

验算说明：
- S 各项之和：35+6+12+12+16 = 81；R1/R2/R3/D1 = 332+83+55+95 = 565；81 + 565 = **646**（精确）。
- S+T：646+24 = **670**。
- S+T+D2 五包 src：670+788 = **1,458**；加 B6 oracle 搬迁 34 = **1,492**。
- 全仓真实生产 TS 净减：670（S+T）+ D2 全仓 TS 净减 591 = **1,261**（1,261 / 28,198 ≈ 4.47%）。
- 若再清理纯复述性 JSDoc 注释（全五包纯注释行共 378 行逻辑行；按根 AGENTS.md“默认不写注释”可去一部分但应保留不变量与安全边界原因说明），额外估计最多再减 **约 200–250 行（估算）**，不改变“50% 不可达”结论。
- **最终明确结论**：在不损失任何用户可观察行为、不降低稳定性、不玩单包私有模块迁 shared/ 或纯拼行凑数口径的前提下，**净减 50%（14,099 行）不可达**。可负责任承诺的纯包内零搬迁生产代码净减为 **646–670 行**；叠加合规跨包去重后五包 tracked src 净减保守可达 **1,458–1,492 行（5.17%–5.29%）**，对应全仓真实生产 TS 净减 **1,261 行（约 4.47%）**；即便叠加中风险内部折叠估算，五包 src 净减也仅约 **6%** 量级。

---

## 8. 达到 50% 必须删除的具体产品能力（会删功能清单与组合测算）

本节全部属于**删除或停用用户可观察产品能力**的代价测算，用于回答“50% 要达到到底必须砍掉什么”，**不进入第 7 节任何安全/去重数字**。行号均指基线提交。防凑数规则：
1. 每个能力包把“整文件/连续行区间且已精确测量”的**零估算硬行数**与“共享文件中其他连带改动”的**估算区间（待验证）**分开列。
2. 各能力包文件清单互不重叠；共享精确区间也已核对行号不交叉（例如 routes.ts live 区间 400-477 与 native 区间 478-618 首尾相接、无一行重叠；protocol.ts 的 Native* 与 HarnessLive* 声明及 parseNative* 与 parseHarnessLive* 等函数前缀互不相交；host-api.ts native 行 220-227/312-332/340-342 与 live 行 215-219/229/297-311/337-339 完全分离；locales.ts modelMenu.* 与 harness.live.* 前缀不相交）。
3. 删除功能后 TS/TSX 编译门禁强制要求清理残留 import 与调用引用，但本测算**不拿安全重构（routes 折叠 -332 等）往删功能上叠加**，因为删功能本身会删掉那些样板（两者重叠）。下列组合数字全部是**纯功能删除测算**。

### 8.1 各产品能力包清单（file:line、精确行数、共享估算、失去的能力）

#### A. 原生模型选择器目标启动 + Harness 原生会话镜像（含镜像内实时切换与审批桥）

- **用户失去什么**：输入框模型菜单里的「小队与 Harness」分区与搜索面板、模型按钮目标标签、用原生 DSH 会话驾驶小队/成员/外部 CLI（mirror: true 本地会话外壳承载 CLI 流式帧、持久恢复、官方工具卡与停止按钮）、镜像内原地换 profile/model/effort/sessionMode（/native-mirror/switch、/native-mirror/configure）、镜像权限审批与标签桥。耦合影响：owning note .agents/notes/implemented/feature/2026-12-20-agents-native-model-selector.zh.md:18 明确 **Harness 的 @ 直接唤醒也走同一镜像启动路径**，删 A 必须同时把 agent-mention.ts 的 Harness 唤醒改回非镜像路径或禁用 @ 唤醒 Harness（属额外行为收缩）。依据：同 note :11-18、:22-36。
- **专属整文件（零估算硬行，wc -l 合计 3,508 行）**：

| 文件（均在 packages/dsh-agents/src/） | 行区间 | wc -l 行数 | 生产 importer 核查结果 |
| --- | --- | ---: | --- |
| host/native-mirror.ts | 1-1266 | 1,266 | index.ts、host/native-launch.ts、host/remote-harness.ts（含 face/type 接缝，见共享清理） |
| host/native-launch.ts | 1-288 | 288 | index.ts、host/routes.ts |
| client/native-mirror.ts | 1-457 | 457 | model-menu/mirror-permission/mirror-trigger-label、agent-mention.ts、client/index.ts |
| client/model-menu.tsx | 1-556 | 556 | mirror-permission/mirror-trigger-label、client/index.ts |
| client/model-menu.module.css | 1-286 | 286 | model-menu.tsx、mirror-trigger-label.tsx |
| client/mirror-permission.tsx | 1-370 | 370 | client/index.ts |
| client/mirror-permission.module.css | 1-53 | 53 | mirror-permission.tsx |
| client/mirror-trigger-label.tsx | 1-232 | 232 | mirror-permission.tsx |
| **A 专属小计** | — | **3,508** | — |

- **已精确测量的共享删除行（零估算，合计 338 行）**：
  - host/routes.ts:478-618：全部 9 条 native 路由（/native/launch 加 8 条 /native-mirror/*）连续区间 **141 行**（[21] 478-493 16 行、[22] 494-506 13 行、[23..29] 507-618 112 行 = 141）。
  - protocol.ts 顶层 NativeLaunch* / NativeMirror* 类型与别名声明 11 个名（NativeLaunchTarget、NativeLaunchRequestBody、NativeLaunchResponseBody、NativeMirrorPromptBody、NativeMirrorCancelBody、NativeMirrorPermissionBody、NativeMirrorConfigureBody、NativeMirrorSwitchBody、NativeMirrorStatusBody、NativeMirrorStatusView、NativeMirrorCloseBody）声明行跨度合计 **61 行**（AST 实测）。
  - protocol.ts 6 个具名 export function parseNative* 声明（parseNativeLaunchBody 21、parseNativeMirrorPromptBody 16、parseNativeMirrorStatusBody 7、parseNativeMirrorPermissionBody 9、parseNativeMirrorConfigureBody 8、parseNativeMirrorSwitchBody 17）声明行跨度合计 **78 行**（实测）。
  - client/locales.ts 的 modelMenu.* 键（13 个 zh 键 + 13 个 en 键）**26 行**（实测）。
  - client/host-api.ts 的 8 个 native 方法签名（:220-227 共 8 行）与实现（:312-332 共 21 行加 :340-342 共 3 行 = 24 行）合计 **32 行**（逐行核对）。
- **A 精确硬行合计**：3,508 + 338 = **3,846 行**（零估算）。
- **A 其余共享连带估算（估算/待验证，150–300 行）**：client/index.ts 与 src/index.ts 中 mirror 构造/restore/dispose/拦截器/bridge 同步安装代码、agent-mention.ts 的 mirror 分支改写、routes.ts 顶部 native parser import 行、protocol.ts 中未计入上面 78 行的 native 别名 parser 与错误码映射引用、host/remote-harness.ts 中 NativeAgentMirror face 接缝（:211-271 局部）、locales.ts 的 mirror.* 前缀键（zh+en 共 14 行）等。
- **A 包总净消除估算区间**：**3,996–4,146 行**。

#### B. 持久流式 CLI 会话引擎与全链路实时流 UI（多轮持续会话、流式工具卡、实时追问/取消/权限）

- **用户失去什么**：四外部 CLI 的持久多轮流式会话（Claude stream-json、Codex app-server、ACP）与逐 token 思考/文本流；会话内追问、取消、手动权限选择按钮；tool.call.toolview 实时流式工具卡、Session 活动面板实时 transcript、运行历史/小队视图/Agents 页内嵌的实时流展示。直接后果：只能退回旧一次性 invocation/runner（owning note 2026-12-19-agents-cli-harness-subplugins.md:13,15 指出一次性回退对 manual 权限模式 profile 直接拒绝启动），因此 **manual 权限模式的 Harness 将彻底不可用**。另注意因果耦合：harness-session.ts 的 importer 实测含 host/native-mirror.ts，故 **B 单独执行会让 A 的原生镜像失去底层会话源（需重写或连带失效）**；本报告组合按 A、B 同删处理。
- **专属整文件（零估算硬行，wc -l 合计 3,986 行）**：

| 分组 | 文件（均在 packages/dsh-agents/src/）与行区间 | 行数 |
| --- | --- | ---: |
| 持久驱动（4 文件） | host/harness-driver-acp.ts:1-406 (406)、host/harness-driver-claude.ts:1-643 (643)、host/harness-driver-codex.ts:1-655 (655)、host/harness-driver-index.ts:1-15 (15) | 1,719 |
| 持久会话管理（1 文件） | host/harness-session.ts:1-799 | 799 |
| **引擎专属小计** | — | **2,518** |
| Live UI（6 文件） | client/HarnessLiveTranscript.tsx:1-280 (280)、client/HarnessToolView.tsx:1-167 (167)、client/HarnessActivityContent.tsx:1-184 (184)、client/harness-tool-views.ts:1-123 (123)、client/harness-live.ts:1-248 (248)、client/harness-live.module.css:1-466 (466) | 1,468 |
| **B 专属合计** | — | **3,986** |

注：host/harness-driver.ts（291 行）未计入专属硬行，因为其中的 JsonRpcPeer / NdjsonLineReader 等被 host/harness-options.ts:86-95 createProbePeer 等 probe 路径复用；host/harness-session-transport.ts（253 行）与 host/harness-stdio-local.ts（115 行）也与 stdio/probe 路径交叉，均放入下方共享估算保守处理。B 的 11 个专属文件与 A 的 8 个专属文件**零交集**。
- **已精确测量的共享删除行（零估算，合计 229 行）**：
  - protocol.ts HarnessTranscriptEntry / HarnessLiveSessionView / HarnessLiveQuery 三个类型声明 **42 行** + 4 个 live parser（parseHarnessLiveQuery、parseHarnessMessageBody、parseHarnessSessionActionBody、parseHarnessPermissionBody）**47 行** = **89 行**（AST 实测）。
  - client/locales.ts 的 harness.live.* 键 **38 行**（19 zh + 19 en，实测；不另加死 locale 的 16 行）。
  - client/host-api.ts 的 5 个 live 方法加 harnessConfigure 签名（:215-219 共 5 行加 :229 1 行 = 6 行）与实现（:297-311 共 15 行加 :337-339 共 3 行 = 18 行）= **24 行**。
  - host/routes.ts:400-477 的 5 条持久 live 会话路由（/harness/live、/harness/message、/harness/cancel、/harness/permission、/harness/close，数组元素 [16]..[20]）连续区间 **78 行**（[16] 为 400-416 17 行，[20] /harness/close 为 462-477，连续覆盖 400–477 共 78 行）。保留一次性 /harness/run（不在这 5 条内）。
- **B 精确硬行合计**：3,986 + 229 = **4,215 行**（零估算）。
- **B 其余共享连带估算（估算/待验证，700–1,100 行）**：host/harness-driver.ts 非 probe 共享的驱动接口与工具（291 行中的非复用部分）、harness-session-transport.ts 与 harness-stdio-local.ts 非 probe 持久传输部分、host/harness-service.ts 中会话生命周期方法、protocol.ts 中 live 权限/状态相关常量与辅助类型、client/RunHistory.tsx、team-live.tsx、AgentsPage.tsx 中引用已删 HarnessLiveTranscript / harness-live 的条件区块与 import、routes.ts 与 host-api.ts 顶部对应未用 import 行。已明确不把 client/session-activity.tsx 的 427 行整文件计入（保留该文件非持久会话行，局部调整计入上述估算区间，避免重复）。
- **B 包总净消除估算区间**：**4,915–5,315 行**。

#### C. SSH 远程主机执行 CLI Harness（transport: 'ssh'）

- **用户失去什么**：Harness 配置选择 ssh transport、指定 sshHost 与远程 cwd/远端命令，经 dshSsh 桥在远程机器拉起 CLI 进程并取回输出/会话流的能力。
- **专属整文件（零估算硬行，保守只算 100% 专属文件）**：packages/dsh-agents/src/host/harness-ssh.ts:1-580（**580 行**；importer 为 index.ts、harness-session-transport.ts、harness-service.ts，均属本链，前两者相关部分见共享估算）。
  - 同目录 host/harness-shell.ts（24 行，含 harnessShellQuote / harnessShellJoin / assertSshLaunchCommand）含通用 shell 引号函数，保守**不计入 C 的专属硬行**，其去留并入下面共享估算（避免把共享 helper 当专属凑数）。
- **C 共享连带估算（估算/待验证，230–290 行）**：host/remote-harness.ts 中 SSH 校验与 buildRemoteHarnessProfile（:73-91 19 行、:111-116 6 行、:118-209 92 行等，估 ~130–150 行）、host/harness-service.ts 的 sshHosts 与 SSH 分支（估 ~30 行）、client/HarnessForm.tsx 的 transport/sshHost 表单字段（估 ~60–80 行）、protocol.ts 的 transport/sshHost 字段校验与类型（估 ~30 行）、相关 locale 键（估 ~20 行）；harness-shell.ts 中 SSH 专属部分或整文件（若确认无其他活引用）最多 24 行也仅由上述估算弹性覆盖，不另加硬数。
- **C 包总净消除估算区间**：**810–870 行**（其中专属精确硬行 **580 行**）。

#### D. 小队实时右侧栏舞台与宠物头像展示（保留面板 CRUD 与持久化）

- **用户失去什么**：右侧栏 sidebar.right.pane.tab 的 Live 小队成员舞台与阶段状态、成员宠物头像选择器（在 Forms.tsx 中使用）与宠物肖像动画面板、team-live 的阶段/活动视图模型。用户仍可在 Agents 主面板做小队/成员 CRUD。
- **专属整文件（零估算硬行，wc -l 合计 1,823 行）**：

| 文件（均在 packages/dsh-agents/src/client/） | 行区间 | wc -l 行数 | importer 核查 |
| --- | --- | ---: | --- |
| team-live.tsx | 1-855 | 855 | panel.tsx、client/index.ts |
| team-live.module.css | 1-230 | 230 | team-live.tsx |
| team-live-model.ts | 1-312 | 312 | team-live.tsx、pet-portraits.tsx |
| pet-portraits.tsx | 1-404 | 404 | team-live.tsx、Forms.tsx（头像选择，连带删） |
| pet-portraits.module.css | 1-22 | 22 | pet-portraits.tsx |
| **D 专属小计** | — | **1,823** | — |

（team-source.ts 321 行因被 AgentsPage、SquadDetail、SquadTeam、session-faces 等共用而不计入专属。）
- **D 共享连带估算（估算/待验证，150–230 行）**：client/panel.tsx 中小队 tab 接线（约 15 行）、client/index.ts 挂载接线（约 20 行）、client/Forms.tsx 中头像 picker 区块（估 50–70 行）、locales.ts 中 teamLive.* 相关文案（teamLive.* 前缀共 112 zh + 112 en = 224 行，只估其中属于被删舞台的部分约 60–100 行，明确不含已属 A 的 modelMenu.* 与 B 的 harness.live.*）。D 不含 session-activity.tsx 整文件，避免与保留的活动面板冲突。
- **D 包总净消除估算区间**：**1,973–2,053 行**（其中专属精确硬行 **1,823 行**）。

#### E. 模型面向的 Squads/Agents 工具、委派编排与 harness subagent provider

- **用户失去什么**：模型侧 agents_* / squads_* / subagent_<id> 等工具面（建队、改队、增删成员、运行成员/小队、委派工具）及模型系统提示词中的小队名册/简报上下文与持久 harness subagent provider（agents-harness:<id>）。
- **前提说明**：host/harness-subagent.ts（317 行）的生产 importer 只有 index.ts 与 delegation.ts（已实测）。在 A、B 删除持久会话且本包 E 删除 delegation.ts 后，harness-subagent.ts 失去底层会话来源与调用方，可整文件移除（计入 E 精确行并明确此前提；若单独做 E 而不删 B，这 317 行不能整删，E 需减去 317 行）。
- **专属整文件（在 A+B 已删前提下，零估算硬行，合计 1,233 行）**：
  - packages/dsh-agents/src/host/agent-tools.ts:1-579（**579 行**，importer 仅 index.ts）
  - packages/dsh-agents/src/host/delegation.ts:1-218（**218 行**，importers index.ts）
  - packages/dsh-agents/src/host/team-delegate.ts:1-119（**119 行**，importers delegation.ts、squad.ts、agent-tools.ts，均在删改链上）
  - packages/dsh-agents/src/host/harness-subagent.ts:1-317（**317 行**，前提如上述 A+B+E 同删）
- **E 共享连带估算（估算/待验证，90–130 行）**：src/index.ts 工具注册与 systemPrompt section 注册代码（约 60 行）、host/service.ts 中 squadContext / teamContext 等名册上下文方法局部（估 30–70 行）。host/squad.ts（196 行）与 host/member-prompt.ts（71 行）因还被 service/native-launch 或运行简报复用，保守只按局部估算、不整算文件。
- **E 包总净消除估算区间**：**1,323–1,363 行**（其中专属精确硬行 **1,233 行**）。

#### F. 移除 4 个官方 CLI 适配器子插件包（dsh-agents-antigravity / claude-code / codex / kimi-code）

- **用户失去什么**：官方 Claude Code、Codex、Kimi Code、Antigravity 四款 CLI 的即装即用适配器（标签、默认命令、启动参数、模型/effort/settings 参数映射、ACP 持久协议声明与一次性 JSON/stream-json 结果解析）。删完后核心 HarnessAdapterRegistry（host/harness-adapter.ts:93 初始为空 Map）没有任何官方适配器，普通用户即使保留 dsh-agents 外壳也无法接入这四款官方 CLI（只剩自定义第三方适配器扩展缝）。
- **专属整文件（零估算硬行，全部 git-tracked src，合计 1,375 行）**：

| 包 | src/adapter.ts | src/contract.ts | src/index.ts | 合计 |
| --- | ---: | ---: | ---: | ---: |
| dsh-agents-antigravity | 148 (1-148) | 95 (1-95) | 113 (1-113) | 356 |
| dsh-agents-claude-code | 144 (1-144) | 95 (1-95) | 113 (1-113) | 352 |
| dsh-agents-codex | 147 (1-147) | 95 (1-95) | 113 (1-113) | 355 |
| dsh-agents-kimi-code | 104 (1-104) | 95 (1-95) | 113 (1-113) | 312 |
| **F 合计（五包 src 口径与全仓 TS 口径一致）** | 543 | 380 | 452 | **1,375** |

- **F 在五包 src 之外还需删的内容（不计入五包 src 指标）**：4 个包的 package.json、cordis.patch.yml、locale/*.json、README 三件套、tests/，以及 packages/dsh-web-all 的聚合依赖与 patch 行（git grep 实测 packages/dsh-web-all/package.json 与 packages/dsh-web-all/cordis.patch.yml 均含 dsh-agents 家族引用）。因此 **F 对五包 src 的贡献精确为 1,375 行**；对全仓还有等量净减及大量非 src 净减（未计入本表，绝不拿来凑 14,099）。
- **F 共享连带估算**：五包 src 内 **0–0 行**（dsh-agents 核心代码通过 Cordis service 与适配器协作，无静态 import 这 4 个子包源码——已由入口可达性与 import 图证实）。

#### G. 补充兜底能力：Codex cliProfile TOML 配置层加载

- **用户失去什么**：Harness 配置中 cliProfile 字段从 CODEX_HOME/<cliProfile>.config.toml 读取 Codex CLI profile 配置并合并进 Codex thread/start.config 覆盖的能力（owning note 2026-12-19-agents-cli-harness-subplugins.md:17 明确记载该行为）。
- **专属精确行（零估算）**：packages/dsh-agents/src/host/codex-profile.ts:1-364（**364 行**；import 实测全仓生产 importer **只有** host/harness-driver-codex.ts）。已核对 B 的专属清单与共享估算未计入 codex-profile.ts 这 364 行，因此当 ABCDEF 组合后把它作为额外包 G 加上时，364 行是**零重叠净增量**。
- **G 关联估算（估算/待验证，20–40 行）**：protocol.ts 与 client/HarnessForm.tsx 中 cliProfile 字段与文案局部。G 独立总消除估算为 **384–404 行**（硬行 364 + 关联估算 20–40）。

#### H. 补充兜底能力：LLM 小队描述生成（squad describe）

- **用户失去什么**：根据用户输入意图调用宿主 LLM 自动生成小队名称/描述建议（/describe 路由与客户端 describe 动作）。
- **精确行（零估算，合计 151 行）**：
  - packages/dsh-agents/src/host/describe.ts:1-130（**130 行**，importer 为 host/service.ts 与 index.ts，已核）；
  - host/routes.ts /describe 路由 :280-295（**16 行精确区间**；与 B 的 routes.ts 区间 400-477 及 A 的 478-618 均不重叠）；
  - client/host-api.ts 的 describe 接口签名 1 行（:209）与实现 4 行（:270-273）共 **5 行精确**（与 A、B 的 host-api 精确行不重叠）。
- **H 关联估算（估算/待验证，约 80–160 行）**：Forms.tsx / AgentsPage.tsx 中 describe 表单状态与按钮块（估 40–80 行）、protocol.ts 的 parseDescribeRequestBody 与相关类型及 locales.ts 相关 describe 键（估 40–80 行）。
- **H 独立总消除估算区间**：**约 231–311 行**（精确 151 + 估算 80–160，取整写 **231–311**）。

### 8.2 组合测算（回答“删到什么程度才够 50%”）

统一规则：下表所有组合**只加各能力包自身的净消除区间，不再叠加第 7 节任何安全重构收益**（杜绝 routes/host-api/driver/CSS/locale 重叠）。各组合内部文件与共享精确行区间均互不重叠（已逐区间核对）。

| 组合（会删功能） | 零估算精确硬行合计（五包 src 口径） | 含共享连带估算的总净消除区间（五包 src 口径；区间含估算，待验证） | 相当于 28,198 的比例 | 与 50% 目标净减 14,099 的差距 |
| --- | ---: | ---: | ---: | --- |
| **仅 A + B**（砍原生模型选择器/原生镜像 + 持久流式会话与实时流 UI） | **8,061** | **8,911 – 9,461** | 31.6% – 33.5% | 仍差 **4,638 – 5,188 行**（即使按区间上限算） |
| **ABCDE**（再砍 C SSH 远程执行 + D 小队实时侧栏/宠物头像 + E 模型小队/委派工具；**仍保留 4 个官方适配器包**） | **11,697**（E 含 317 行 harness-subagent 前提已满足） | **13,017 – 13,747** | 46.2% – 48.8% | **即使按估算区间上限 13,747，仍差 352 行达不到 50%** |
| **ABCDEF**（上述五包全删，且**连 4 个官方 CLI 适配器子插件包也全部移除**） | **13,072**（11,697 + 1,375） | **14,392 – 15,122** | 51.0% – 53.6% | 区间下限 14,392 **超出 14,099 目标 293 行**（对应剩余约 13,076–13,806 行） |
| **ABCDEF + G**（额外保险垫：再删 Codex cliProfile TOML 加载，专属硬行 364） | **13,436**（13,072 + 364） | **14,776 – 15,526**（14,392+384 至 15,122+404；含估算，待验证） | 52.4% – 55.0% | 纯精确硬行与 14,099 的差距收窄至 **663 行**，区间下限超出目标 **677 行** |
| **ABCDEF + G + H**（再叠加 LLM 小队描述生成 H） | **13,587**（13,436 + H 精确 151） | **15,007 – 15,837**（14,776+231 至 15,526+311；含估算，待验证） | 53.2% – 56.1% | 纯精确硬行距 14,099 只差 **512 行**，而共享文件残留 import/接线编译必删项保守估算在 1,320 行以上，覆盖该差额有充足依据 |

算术复核（用命令输出复核过的数字）：
- AB 区间下限 3,996 + 4,915 = **8,911**，上限 4,146 + 5,315 = **9,461**；14,099 − 9,461 = **4,638**，14,099 − 8,911 = **5,188**。精确硬行 A 3,846 + B 4,215 = **8,061**。
- ABCDE 精确硬行 3,846 + 4,215 + 580 + 1,823 + 1,233 = **11,697**；区间下限 3,996 + 4,915 + 810 + 1,973 + 1,323 = **13,017**，上限 4,146 + 5,315 + 870 + 2,053 + 1,363 = **13,747**；14,099 − 13,747 = **352**。
- ABCDEF 精确硬行 11,697 + 1,375 = **13,072**；区间 13,017+1,375 = **14,392** 至 13,747+1,375 = **15,122**；14,392 − 14,099 = **293**。
- ABCDEF+G 精确硬行 13,072 + 364 = **13,436**（硬缺口 14,099−13,436 = **663**）；区间 14,392+384 = **14,776** 至 15,122+404 = **15,526**（下限余量 14,776−14,099 = **677**）。
- ABCDEF+G+H 精确硬行 13,436 + 151 = **13,587**（硬缺口 14,099−13,587 = **512**）；区间 14,776+231 = **15,007** 至 15,526+311 = **15,837**。

关键结论：
1. **50% 不是靠删“边角料”或“冗余抽象”能碰到的数字。** 砍掉两个最具产品辨识度的主能力（A 原生模型选择器/原生镜像、B 持久流式会话/实时流 UI）后，消除量约 8.9k–9.5k 行，还差 4,638–5,188 行。
2. 再砍掉 SSH 远程执行（C）、小队实时侧栏与宠物头像（D）、模型面向小队/委派工具（E）这另外三大块能力，**仍凑不到 50%（区间上限 13,747 < 14,099，差 352 行）**。
3. **要跨过 14,099，必须至少删到 ABCDEF 这一档**：即原生镜像/原生模型选择器启动、持久流式多轮会话与实时流 UI、SSH 远程执行、小队实时侧栏与宠物头像、模型面向小队工具/委派、以及 4 个官方 CLI 适配器子插件本身，全部移除（组合区间 **14,392–15,122 行**）。若要求不靠区间下限 293 行的窄余量，再删 **G（Codex cliProfile TOML 加载，专属 364 行硬数）**可把组合区间抬到 **14,776–15,526 行**（区间下限超目标 677 行）；再要更宽余量加 **H**。
4. **删完后剩下的约 1.3–1.4 万行是什么**：主要是小队/成员/运行账本与 CRUD 核心（ledger、service 非 harness 部分、protocol 基础部分）、Agents 管理页基础 CRUD 表单（去掉头像 picker/describe 后）、一次性 CLI 运行骨架（但官方适配器已随 F 删除，只剩自定义第三方适配器框架）、宿主插件挂载/安全围栏与基础字典。这已经**不再是同一个产品**，而是砍掉了原生模型选择器集成、CLI 实时交互、远程执行、模型自动小队工具和官方 CLI 适配器家族后的另一款产品。

### 8.3 会删功能组合的实施验证要求（仅当产品负责人明确决定裁剪时才执行）

- 按整包/整文件删除同步更新相关 package.json、cordis.patch.yml、locale/*.json、README.md / README.zh.md / README.i18n.yaml 三件套、dsh-web-all 聚合清单，以及 .agents/notes owning notes（遵守 .agents/notes/implemented/AGENTS.md 的更新与移除记录规则，不得只删代码不改 note）。
- 重跑下方第 9 节全部相关门禁，并在真实 Web GUI 做裁剪后剩余路径回归。
- 用第 2.1 节完全相同的 git ls-files 命令重新测量 wc -l 核验实际净减，不以估算代替实测。

---

## 9. 验证命令汇总（供实施者运行；本次审计运行 0 次）

以下均为未来实施候选后应运行的验证命令（摘自根 package.json scripts 与 AGENTS.md，本次审计一次也未执行）：

    # 1. 同步副本物化与漂移检查（修改 D2 或 scripts/sync-shared.mjs 后必跑）
    node scripts/sync-shared.mjs
    node scripts/sync-shared.mjs --check
    pnpm test:scripts

    # 2. 静态门禁（本次审计 0 次运行）
    pnpm typecheck
    pnpm lint
    pnpm i18n:check
    pnpm emoji:check
    pnpm docs:check
    pnpm test:standards

    # 3. 包级与全量单测（本次审计 0 次运行）
    pnpm --filter @linxin666/dsh-agents test
    pnpm --filter @linxin666/dsh-agents-antigravity test
    pnpm --filter @linxin666/dsh-agents-claude-code test
    pnpm --filter @linxin666/dsh-agents-codex test
    pnpm --filter @linxin666/dsh-agents-kimi-code test
    pnpm test

    # 4. 覆盖率、构建、运行时依赖、聚合与挂载门禁（本次审计 0 次运行）
    pnpm coverage:check
    pnpm build
    pnpm runtime-deps:check
    pnpm aggregate:check
    pnpm test:mount

补充说明：
- 根 package.json 的 typecheck、test、build 脚本本身已先串行执行 node scripts/host-sdk-link.mjs --check 与 node scripts/sync-shared.mjs（脚本内容已读取核实），因此 D2 的 generated 副本在常规门禁前会自动物化。
- B1–B5 若改动测试文件，须遵守仓库测试纪律（BDD 描述与断言质量门禁 pnpm test:standards）；保留底层函数断言可降低 pnpm coverage:check 波动风险。coverage-gate.mjs 的具体基线形式（百分比或逐文件指标）本次未读取完也未运行，标**待验证**。
- 若 D2 新增 ignored 副本路径写入包级 .gitignore 而非根 .gitignore，实施后用 git status --ignored 确认 8 个目标副本均被忽略且 git ls-files 不再列出 4 份旧 contract.ts。

---

## 10. 审计注意到的风险与去向（Noticed but not handled）

本任务为只读审计，下列风险全部记录并路由给 Lead 决策，不在仓库内做任何修改（除本台账文件外）：

1. **基线口径风险（已澄清解决）**：最初 30,766 混入了 2,568 行 git-ignored 同步副本；已独立复核并按 Lead steer 统一为 git-tracked **28,198**（第 2 节给出对账与逐文件清单）。前提不构成损坏，无需 hand_back。
2. **账面口径 vs 真实代码消除风险（已双重披露并路由）**：D2（sync-shared）和 B6（测试 oracle 移出 src）能降低五包 git ls-files 行数，但含位置转移成分（B6 全仓 src+tests 净变化约 -1；D2 有五包 src 净减 -788 与全仓 TS 净减 -591 的差值）。本报告在每个汇总层级同时给出「五包 src 净减」与「全仓真实生产 TS 净减」，并把 D2 放在“需契约/边界决策”而非纯本地安全组，交 Lead 决定是否采用。
3. **实施边界风险（已显式路由）**：D2 需要写 shared/host/** 与（可选）根 .gitignore，超出当前 brief 写入 boundary。在 Lead 扩边界之前，后续实施子代理遇到 D2 应先报告边界需求，不应私自越界写 shared/。
4. **删除测试联动生产死代码可能触碰测试纪律/覆盖率基线（已路由）**：B1–B5（尤其 B3 的 shell PBT、B5 的约 20 个 parseTeamDraft 断言）虽生产无人调用，但测试文件断言多；若只删生产函数不改测试会挂测试与 typecheck。故从严格安全组 S（646）剔出，放在 S+T（+24）单列，并要求测试改调等价底层函数保住覆盖。
5. **稳定性敏感机制不得盲删（已排除并给证据）**：适配器挂载队列与 mount-once 时序不同；service.ts:521-574 含可选能力缺失 guard 与专属错误文案及 harnessLive 空数组回退；harness 一次性 runner 是 note 明确保留的 fallback；持久协议驱动内部协议处理高度特异（跨文件相似函数块多为 10–19 行）。这些都已在第 3、6 节给出 file:line 证据并排除出安全净减。
6. **注释/空行与单包迁 shared/ 不作为凑数手段（已排除）**：纯注释清理最多再贡献约 200–250 行估算，且安全不变量注释有防回归价值；单包私有模块迁 shared/ 违反 packages/AGENTS.md:50；空行/拼行压缩无工程价值。三者均未计入保守可达总量。

### 10.1 共享工作树状态核验（防止误读并发改动）

交付前复核 git diff：全仓未暂存 tracked diff 共 6 个文件，全部属于并发会话的 dsh-ssh 任务：
- .agents/notes/implemented/architecture/2026-12-19-remote-session-native-mirror.md / .zh.md / .i18n.yaml
- packages/dsh-ssh/AGENTS.md
- packages/dsh-ssh/src/remote-projects/remote-scripts.ts
- packages/dsh-ssh/tests/remote-scripts-hardening-pbt.spec.ts

上述文件均非本审计修改（本审计所有源文件读取均只读，且基线行数与 file:line 均以 424eae48 提交 blob 复核，工作树中五包与 scripts/sync-shared.mjs 的 git diff 为空——上方 Python assert out == '' 已通过）。本台账引用的 note（2026-12-19-agents-cli-harness-subplugins.md、2026-12-20-agents-native-model-selector.zh.md 等）不在上述改动列表中。
