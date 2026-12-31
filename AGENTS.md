# dsh-web Repository Instructions

DeepSeek Harness Web GUI 插件 monorepo；每个插件是独立的 Cordis bundle，仅通过 `cordis.patch.yml` 与 profile 挂载，**严禁修改任何 DSH 源码 checkout**。本文件仅保留每个会话必需的定位、按需索引、高频命令与不可违背红线；专题细则留在对应归属文档中按需读取。

## Repository Map

| 路径 | 职责 |
| --- | --- |
| `packages/` | 仓内功能插件与 `dsh-web-all` 聚合包（皮肤/宠物/社区索引/预设中心作为已发布 npm 包消费） |
| `satellites/` | 4 个卫星仓 git submodule（`dsh-skins`、`dsh-pet`、`dsh-community-plugins`、`dsh-presets`），gitlink 钉扎市场输入 |
| `shared/` | 跨包事实源：`tsdown.client.ts`（唯一客户端构建预设）、`web-platform.ts`（平台种子表）、`host/`、`client/`、`testing/`（`pbt.ts`、跨平台 `posix-shell.ts`） |
| `scripts/` | 维护、校验与构建脚本（`sync-shared`、`aggregate`、`market-build`、`verify-docs`、`test-standards` 等） |
| `market/` | `dsh-market.com` 静态站源码（`src/`）、试穿壳（`shell/`）、遥测看板（`telemetry-view/`）、Worker API（`worker/`）与 git-ignored `dist/` |
| `docs/` | 长期文档与 `release-notes/`；一次性交接/验证快照归 `docs/archive/` |

## On-Demand Docs Index

按当前任务只读对应文档与 skill，不要全量预载：

| 任务场景 | 归属文档 | 对应 Skill |
| --- | --- | --- |
| 实现 / 维护通用流程 | [docs/development.md](docs/development.md) | [dsh-web-agent-coding](.agents/skills/dsh-web-agent-coding/SKILL.md) |
| 修改 `packages/` 插件包 | [packages/AGENTS.md](packages/AGENTS.md) | — |
| 新增插件 / 入桶聚合 | [docs/plugins.md](docs/plugins.md) | — |
| 架构全景 / 槽位 / 数据目录 | [docs/architecture.md](docs/architecture.md) | — |
| 市场站 / Workshop / 卫星仓 | [docs/market-and-satellites.md](docs/market-and-satellites.md) | — |
| 日常命令 / 测试纪律 / 多平台测试 / 覆盖率 / PBT | [docs/development.md](docs/development.md) | — |
| 性能 / 安全 / 并发 / 资源上限 / PBT 工程规范 | [docs/engineering-invariants.md](docs/engineering-invariants.md) | — |
| Host SDK pin / 运行中服务 / Git 钩子 / 注释细则 | [docs/git-and-runtime-ops.md](docs/git-and-runtime-ops.md) | — |
| 编写文档 / README 双语三件套 | [docs/AGENTS.md](docs/AGENTS.md)、[docs/i18n.md](docs/i18n.md) | — |
| 代码审查 | [docs/development.md](docs/development.md) | [dsh-web-code-review](.agents/skills/dsh-web-code-review/SKILL.md) |
| 推送前门禁核查 / 验证交付 | [CONTRIBUTING.md](CONTRIBUTING.md)、[docs/development.md](docs/development.md) | [dsh-web-agent-coding](.agents/skills/dsh-web-agent-coding/SKILL.md) |
| Web GUI 真机 / 浏览器验证 | [docs/git-and-runtime-ops.md](docs/git-and-runtime-ops.md) | [dsh-web-web-qa](.agents/skills/dsh-web-web-qa/SKILL.md) |
| 发布 / 版本对齐（需显式授权） | [docs/publish-prep.md](docs/publish-prep.md) | [dsh-web-release](.agents/skills/dsh-web-release/SKILL.md) |
| CI 改动 | [CI 优化清单](.agents/notes/implemented/process/2026-10-14-ci-parallel-lanes-and-optimization-checklist.md) | — |
| 匿名安装遥测与徽章 | [docs/telemetry.md](docs/telemetry.md) | — |
| 多子代理并发资源上限 | [docs/multi-agent-resources.md](docs/multi-agent-resources.md) | — |
| 架构/决策记录（改子系统前先查 Owning Note） | [.agents/notes/README.md](.agents/notes/README.md) | — |

### Package `AGENTS.md` Index

修改以下目录前，先读对应包级指令（其余包无独立 `AGENTS.md`，仅需读 [packages/AGENTS.md](packages/AGENTS.md) 与包 README）：

| 目录 | 指令文件 | 目录 | 指令文件 |
| --- | --- | --- | --- |
| `dsh-browser-view` | [AGENTS.md](packages/dsh-browser-view/AGENTS.md) | `dsh-ssh` | [AGENTS.md](packages/dsh-ssh/AGENTS.md) |
| `dsh-diagrams` | [AGENTS.md](packages/dsh-diagrams/AGENTS.md) | `dsh-task-board` | [AGENTS.md](packages/dsh-task-board/AGENTS.md) |
| `dsh-i18n` | [AGENTS.md](packages/dsh-i18n/AGENTS.md) | `dsh-task-board-github` | [AGENTS.md](packages/dsh-task-board-github/AGENTS.md) |
| `dsh-plugin-manager` | [AGENTS.md](packages/dsh-plugin-manager/AGENTS.md) | `dsh-task-board-ssh` | [AGENTS.md](packages/dsh-task-board-ssh/AGENTS.md) |
| `dsh-session-archive` | [AGENTS.md](packages/dsh-session-archive/AGENTS.md) | `dsh-task-board-team` | [AGENTS.md](packages/dsh-task-board-team/AGENTS.md) |
| `dsh-session-id` | [AGENTS.md](packages/dsh-session-id/AGENTS.md) | `dsh-web-all` | [AGENTS.md](packages/dsh-web-all/AGENTS.md) |
| `dsh-skill-explorer` | [AGENTS.md](packages/dsh-skill-explorer/AGENTS.md) | `dsh-win-bash` | [AGENTS.md](packages/dsh-win-bash/AGENTS.md) |
| `marketing` | [AGENTS.md](marketing/AGENTS.md) | — | — |

## Common Commands

```sh
pnpm run deps:install   # 安装依赖并把 node_modules/@deepseek-ai 对齐到本机宿主 DSH 树
pnpm build              # 增量同步 shared 副本并全仓构建（tsgo + tsdown）
pnpm dev:watch          # 监听重编浏览器 bundle；dsh web 宿主自动刷新 GUI
pnpm typecheck          # 全仓类型检查（tsgo）
pnpm lint               # Oxlint 语法级检查（--deny-warnings）
pnpm test               # 全仓单测（先执行 host-sdk:check 与 sync-shared）
pnpm test:scripts       # scripts/*.test.mjs（含 sync-shared drift、aggregate、worker）
pnpm test:standards     # 业务测试纪律门禁（BDD / 确定性时间 / 断言质量）
pnpm docs:check         # README 三件套、SKILL frontmatter 与链接/锚点校验
pnpm i18n:check         # zh/en/ru 键集一致 + client 侧无漏网 CJK
pnpm emoji:check        # 手写源码零 emoji 审计
pnpm runtime-deps:check # 扫描已构建 lib/ 确认不导入 devDependencies（需先 pnpm build）
pnpm aggregate:check    # 聚合包 cordis.patch.yml 与依赖一致性
```

完整命令表（含 `coverage:check`、`sync-shared:check`、`dsh-plugin-new`、`link-profile`、`test:mount`）见 [docs/development.md](docs/development.md)；市场命令（`market:fetch` / `market:build` / `market:check` / `market:verify` / `deploy:market`）见 [docs/market-and-satellites.md](docs/market-and-satellites.md)。

合并前至少运行：`pnpm typecheck && pnpm lint && pnpm test && pnpm test:scripts && pnpm test:standards && pnpm docs:check && pnpm i18n:check && pnpm emoji:check`（涉及聚合/市场/依赖或构建产物时补跑 `pnpm build` 与对应 check，diff 专项矩阵见 [docs/development.md](docs/development.md)）。

## Non-Negotiable Rules

- **SDK 与包边界**：仅基于 `node_modules` 中的官方 `@deepseek-ai/*` NPM SDK；新包用 `dsh-` 前缀与 `@linxin666/dsh-*` scope；复用 [shared/tsdown.client.ts](shared/tsdown.client.ts)；`NPM_TOKEN` 只放环境变量与用户级 `~/.npmrc`。
- **生成产物不入库**：`packages/*/lib/`（及卫星仓 `lib/`）、`market/dist/` 与 146 份 `sync-shared.mjs` 消费副本均 git-ignored，在 `pnpm build` / `typecheck` / `test` 时确定性物化；禁止手改同步副本。
- **运行中的 DSH 服务**：禁止中断、kill 或重启正在运行的 `dsh web` 或抢占其端口；需重启生效时在交付中标注「需要用户重启 DSH 服务后生效」；另起探测实例必须使用独立 `DSH_HOME`（`/tmp/dsh-verify-<topic>`）并在本会话内回收（细则见 [docs/git-and-runtime-ops.md](docs/git-and-runtime-ops.md)）。
- **远端、分支与 gitlink**：唯一规范远程为 `https://github.com/zhu1090093659/dsh-web`（`origin`），禁止改写其 `url`/`pushurl`，禁止触碰 `JAVA-LW/dsh-web-ui`；仅与 `origin/dev` 同步，禁止用 `main` 重写 `dev`；推送 `satellites/` gitlink 前**必须先推送对应卫星仓提交到远程**；使用 Conventional Commits，默认直提 `dev`（PR 非强制，详见 [docs/git-and-runtime-ops.md](docs/git-and-runtime-ops.md)）。
- **冻结 CI Check Context**：`dev` / `main` 必需检查 `CI checks`、`plugin-mount`、`Validate PR contribution evidence`、`guard-agent-notes` 绝不可重命名；CI 改动须说明推进了 [CI 优化清单](.agents/notes/implemented/process/2026-10-14-ci-parallel-lanes-and-optimization-checklist.md) 中的哪些条目。
- **零 emoji**：代码、注释、文档、UI 文案、脚本与 commit message 全仓禁止 emoji。
- **市场 API 信任边界**：客户端自报头不是信任边界；匿名点赞保持 Turnstile 门控与单次 D1 batch 写入。
- **注释与文档**：默认不写注释（仅保留非显而易见原因/不变量/边界/工具指令，细则见 [docs/git-and-runtime-ops.md](docs/git-and-runtime-ops.md)）；一个事实只有一个家；插件 README 必须保持中英 + `README.i18n.yaml` 三件套同步。
- **复发缺陷家族与补丁行身份**：复发缺陷家族只更新单篇 Owning Note（不建编号复盘库）；loader 行身份与 profile 补丁层稳定规则见 [docs/engineering-invariants.md](docs/engineering-invariants.md)。
- **更新日志面向读者**：发布说明按固定分组写用户能感知的变化，一句一条；提交前缀、包名标签、文件路径、内部产物和实现过程不进入正文，升级与回退单独说明，中英同结构（细则见 [docs/AGENTS.md](docs/AGENTS.md)）。
- **协作者域边界**：改动涉及 Wallpaper Engine / 渲染器域（位于 `dsh-skins` 的 `src/client/wallpaper.ts`、`src/we-player-source.ts` 及其测试）时，通知协作者 Aa728848（EDDYCRAZY-CC）。
- **发布授权**：仅当用户当前明确要求发版时才允许发布；CI 修复、凭据就绪与加载技能均不构成授权。
