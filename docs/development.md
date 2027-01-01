# 开发流程（development）

dsh-web 是 DeepSeek Harness Web 的插件 monorepo；皮肤中心、宠物、社区插件索引与预设中心在独立卫星仓维护，本仓以已发布 npm 包作为外部行消费（见 [packages/dsh-web-all/AGENTS.md](../packages/dsh-web-all/AGENTS.md) 与 [market-and-satellites.md](market-and-satellites.md)）。本文定义
贡献者日常流程；仓库规则见根 [AGENTS.md](../AGENTS.md)，包级规则见
[packages/AGENTS.md](../packages/AGENTS.md)，文档标准见 [AGENTS.md](AGENTS.md)。

## 环境准备

- Node.js ^24.22.3 || >= 26.13.1 与 pnpm 11；
- 依赖解析官方 NPM SDK（registry.npmjs.org）。仍使用私有 scope 认证时需
  `NPM_TOKEN` 环境变量（真实令牌只放环境变量，勿提交）；token 配置放
  用户级 `~/.npmrc`，项目 `.npmrc` 只留 scope 映射（见
[plugins.md](plugins.md)）。

## 分支模型

- `dev`：开发分支（集成分支），本地开发与远程 PR 的统一目标；提交 /
  提 PR 前先 `git fetch origin && git rebase origin/dev` 同步上游最新代码。
- `main`：稳定分支，只接收从 `dev` 合入且测试通过的代码；`dev` 上
  验证通过后由维护者合入 `main`（发布 tag 仍从 `main` 打）。

## 日常循环

```sh
pnpm run deps:install    # 安装依赖并把 node_modules/@deepseek-ai 对齐到本机 DSH 宿主树
pnpm run host-sdk:check  # 校验 node_modules/@deepseek-ai 与宿主树（或干净 registry 队列）一致
pnpm sync-shared         # 增量物化 146 份 git-ignored 的 shared 消费副本
pnpm sync-shared:check   # 本地预检已物化副本是否被手改（在 pnpm sync-shared / build / typecheck 前执行）
pnpm build               # 同步 shared 并全仓构建（tsgo + tsdown）
pnpm dev:watch           # 监听重编浏览器产物（dsh web 宿主自动刷新 GUI）
pnpm typecheck           # 全仓类型检查（原生编译器 tsgo）
pnpm lint                # 语法级 lint（Oxlint，--deny-warnings）
pnpm test                # 全仓单测（支持 pnpm -r --workspace-concurrency=4 test）
pnpm test:scripts        # scripts/*.test.mjs（含 sync-shared、aggregate、market worker）
pnpm test:standards      # 测试纪律门禁（BDD 结构 / 确定性时间 / 断言质量）
pnpm test:mount          # 在隔离 DSH_HOME 下执行真实 dsh web + Playwright 挂载冒烟
pnpm docs:check          # 文档一致性（README 三件套 / SKILL frontmatter / 链接与锚点）
pnpm i18n:check          # 双语与第三语言俄语键集一致性及 CJK 泄漏审计
pnpm emoji:check         # 手写源码无表情符号审计
pnpm runtime-deps:check  # 扫描磁盘上全部已构建包的 lib/，禁止导入 devDependencies（需先 build）
pnpm aggregate:check     # 校验 dsh-web-all 聚合 patch 与依赖未漂移
node scripts/coverage-gate.mjs --check-inventory  # 校验覆盖率基线包集合与测试包一致（不运行测试）
pnpm coverage:check      # 覆盖率棘轮（Tier 2，各包按核数有界并发跑，上限二）
node scripts/dsh-plugin-new <name>  # 生成新插件包骨架
node scripts/link-profile.mjs       # 把仓内与本地卫星包链接进本机 DSH profile
```

市场相关命令（`market:fetch`、`market:build`、`market:check`、`market:verify`、`deploy:market`）见 [market-and-satellites.md](market-and-satellites.md)；Host SDK pin 与运行中服务保护见 [git-and-runtime-ops.md](git-and-runtime-ops.md)。

改动提交/合并前至少运行根 [AGENTS.md](../AGENTS.md)「Common Commands」下方的合并门禁基线，并按下方 diff 专项矩阵补跑对应检查。CI 必需上下文（`CI checks`、`plugin-mount`、`Validate PR contribution evidence`、`guard-agent-notes`）与本地命令的对应关系见本节下文与 [PR_TRIAGE.md](../PR_TRIAGE.md)；皮肤、宠物、社区索引与预设自身内容的门禁在各自卫星仓运行。

## 测试与门禁

**Diff 专项矩阵**（在根基线之外按实际改动范围叠加）：

| 改动范围 | 追加检查与顺序 |
| --- | --- |
| 已存在本地 `sync-shared` 副本且怀疑被手改 | 先跑 `pnpm sync-shared:check`（须在 `build`/`typecheck`/`test` 自动同步覆盖副本之前跑），再改 `shared/` 事实源并同步 |
| 聚合成员、外部行、`aggregate.yml`、包 `dependencies` | 改 `aggregate.yml` 或外部行依赖后运行 `node scripts/aggregate.mjs`，再跑 `pnpm aggregate:check` |
| 包 `exports`、运行时依赖、client/host 入口或 bundle 构建配置 | 先 `pnpm build` 物化全部 `lib/`，再跑 `pnpm runtime-deps:check`（对陈旧/缺失 `lib/` 跑不能证明当前改动） |
| `market/src`、市场资产、`market-inputs.lock.json`、`satellites/` gitlink | `pnpm market:fetch && pnpm market:build && pnpm market:check`（外加根基线里的 `test:scripts`）；`market/dist` 为 git-ignored 本地/部署产物，不提交；`--local` 缓存只用于预览，不能拿去过 pin 一致性 `market:check` |
| `market/worker`、`market/shell`、市场布局 | 跑 `pnpm test:scripts`（含 worker/layout 测试）；`market/shell` 依赖改动须另更新并提交 `market/shell/package-lock.json` 并用 `npm ci --prefix market/shell --legacy-peer-deps --no-audit --no-fund && npm run build --prefix market/shell` 验证 |
| `team-hub/go` Go 代码 | `cd team-hub/go && go vet ./... && go test ./...` |
| 浏览器客户端 UI / GUI 集成 / 视觉样式 | 按 [dsh-web-web-qa](../.agents/skills/dsh-web-web-qa/SKILL.md) 在真实 DSH Web GUI 验证并保留截图/交互证据；视觉回归需同场景/视口/主题的 Before/After 截图并读图 |
| Windows 相关路径、子进程、权限或平台分支 | 按下方「多平台开发与测试」写跨平台测试；非必需的 `.github/workflows/windows.yml` 只跑 `dsh-remote-bridge` 与 `dsh-client-ui-browser-view` 两个测试套件，不代表全仓 Windows 覆盖 |

业务测试纪律是仓库契约，由 `scripts/test-standards.mjs` 机械执行，规则与理由写在脚本头部：`no-arbitrary-sleep`（确定性时间用 `vi.useFakeTimers()` 配 `advanceTimersByTime()` 或带超时的 `waitFor`，不写 `setTimeout` / `sleep` 等待）、`no-ad-hoc-mock`（不用 `vi.mock` / `vi.spyOn` 打补丁，注入假实现或用真实后端）、`bdd-title`（`it` / `test` 标题以被测角色开头，如 `user ...`）、`given-when-then`（测试体写明前置条件、动作与可观察结果）、`call-count-only-assertion`（只断言调用次数不构成验证）、`tautological-assertion`（`toBeDefined()` 之类只重申值存在）、`no-hardcoded-sh-spawn`（不在测试里直接 `spawn`/`execFileSync` 拉起 `'sh'`、`'/bin/sh'` 等本地 shell，改用跨平台夹具或共享 POSIX shell 辅助，POSIX 专属用例显式按平台守卫并加 `test-standards-allow` 理由；规则细则以 `scripts/test-standards.mjs` 头部为准）。

历史测试按「文件 → 规则 → 计数」记入 `scripts/test-standards-baseline.json`：新测试文件从零基线开始，全部规则即刻生效；已有文件的计数只允许下降，修正后运行 `pnpm test:standards:write` 收紧基线。`--write-baseline`（`pnpm test:standards:write`）只接受无路径过滤参数的全量写入，默认拒绝任何文件/规则计数上升（确需放宽须显式加 `--allow-increase`），防止局部写入覆盖或放宽全量基线。确需例外时写 `test-standards-allow: <原因>`（与 `i18n-allow:` 同一注释约定）：写在物理行上豁免该行全部规则命中，写在文件头部注释块豁免整个文件，不按单条规则细分豁免。

`scripts/` 与 `shared/tests/` 下的仓库工具测试适用 5 条机械规则（`no-arbitrary-sleep`、`no-ad-hoc-mock`、`call-count-only-assertion`、`tautological-assertion`、`no-hardcoded-sh-spawn`），业务行为测试（`packages/`、`tests/`）适用全部 7 条规则（另含 `bdd-title`、`given-when-then`）；纯算法单测放在前者，用户可见行为放在后者。

覆盖率棘轮由 `scripts/coverage-gate.mjs` 执行：覆盖 `pnpm-workspace.yaml` 展开出的全部 26 个 `scripts.test` 含 vitest 的工作区包（`packages/*` 25 个与 `shared`，`shared` 的基线键为 `shared`），逐包跑 `vitest --coverage`，把 lines / statements / functions / branches 记入 `scripts/coverage-baseline.json`，任一指标低于基线超过 0.5 个百分点即失败（插桩本身有约 0.04 个百分点的抖动，故留容差），提升后可用 `pnpm coverage:write`（`--write-baseline`）收紧。基线键集合必须与当前发现的测试包集合完全相等：缺键或多余（stale）键都会使普通门禁判失败；`node scripts/coverage-gate.mjs --check-inventory` 不启动 vitest 只做静态包集合对账，在 PR `static-checks`、`pr-review.mjs` 与 `test:scripts` 的单测中运行，防止新增包漏录基线到 Nightly 才暴露。`--write-baseline` 拒绝位置过滤参数（防子集结果覆盖全量基线），默认拒绝超过 0.5pp 的回退或丢包（须显式加 `--allow-regression` 才允许写入）。

全部 26 个包都在 `package.json` 声明 vitest（4.1.x，当前锁定解析均为 `4.1.12`）；其中 5 个包（`dsh-liangshen`、`dsh-skill-explorer`、`dsh-ssh`、`dsh-task-board`、`dsh-task-board-github`）与根 `package.json` 声明 `@vitest/coverage-v8`（同为 4.1.x，解析为 `4.1.12`），其余包经 Node 解析使用根 devDependency 的 provider。升级某包 vitest 主版本必须同步升级其 provider，否则门禁直接报错而不是静默跳过。门禁包间并发上限为 2（`MAX_CONCURRENCY = 2`），单包受 wall 超时默认 300s（`DSH_COVERAGE_PACKAGE_TIMEOUT_MS` 可覆盖）与无输出 stall 超时默认 120s（`DSH_COVERAGE_STALL_TIMEOUT_MS` 可覆盖）约束，超时或输出超限时对子进程组先 SIGTERM、宽限期后 SIGKILL，并销毁 stdio 做兜底结算，避免孙进程占住管道导致门禁挂死。

门禁传 `--coverage.excludeAfterRemap`：内联了第三方依赖的构建产物（如聚合包的 shell bundle 内联 `@deepseek-ai/schemastery` 与 cosmokit）否则会把依赖自身的未映射文件算进该包，把 dsh-web-all 从约 92% 压到约 51%。生成副本不计入消费包的覆盖率：`scripts/sync-shared.mjs` 的 MANIFEST 把共享模块逐字节复制进消费包，门禁经其 `copyEntries()` 派生 `--coverage.exclude`，把 `packages/<包>/` 下的每个副本从该消费包分母剔除（统一规则，不按文件挑选，MANIFEST 新增副本自动生效）；`shared` 自身源码在 `shared` 桶中计量（`sharedCopyExcludes("shared")` 返回空数组，只测 `shared/` 自身源码而不混入消费包副本），其共享模块的行为证据在 `shared/tests`（`settings-form`、`mount-once`、`plugin-settings-card`、`range-bubble` 等），由 shared 包自己的 vitest 随 `pnpm test` 运行，取舍见 [覆盖率只计本包代码](../.agents/notes/implemented/testing/2026-10-27-coverage-covers-own-code.md)。基线必须在 CI 侧也成立：包内有条件运行的测试（如 `dsh` 不在 PATH 时跳过的 benchmark 用例、解析不到已安装宿主时跳过的真实启动用例）会让本机覆盖率高于 Linux runner。CI 侧重录方法：在 Linux 完整 `pnpm build` 后，用不含 `dsh` 的 `PATH` 并设 `CI=1`（让 `it.runIf(dsh in PATH)` 用例与 GitHub runner 一样跳过）运行 `node scripts/coverage-gate.mjs --write-baseline --allow-regression`，审阅 `git diff` 并对本地仍高于 CI 观测值的指标取两侧较低值后，在相同环境下运行 `node scripts/coverage-gate.mjs` 确认通过。

门禁分两层：`ci.yml` 承担 PR 及 `main`/`dev` push 门禁，把检查拆成四条并行通道——`Static checks`（actionlint 钉版镜像、emoji、test:standards、覆盖率基线静态清单检查、i18n、Oxlint 阻断 lint、typecheck）、`Unit tests`（4 个分片，`node scripts/test-shard.mjs <分片> 4 --concurrency 2 --timeout 300`，CI 下各包 vitest `maxWorkers=2`，单分片 2 个套件并发 × 2 worker = 4 个 fork worker 对应 4 vCPU；分片前定向构建测试直接读取产物的 `dsh-web-all` 与 `dsh-client-ui-market`）、`Consistency gates`（先 `pnpm build` 物化 `lib/` 与同步副本，再跑 `aggregate:check`、`docs:check`、`runtime-deps:check`、`test:scripts`）、`Team hub (Go)`（`team-hub/` Go `go vet` / `go test`，`actions/setup-go@v6`）——再由沿用旧名的 `CI checks` 汇聚 job 汇总（`if: always()` 且要求四个 `needs` 严格为 `success`，skipped/cancelled 不放行）。必需上下文 `plugin-mount`（job id 即上下文名）独立于 fan-in `needs` 之外运行，与 fan-in 并行决定必需检查墙钟：后台并行安装 pin 的 `dsh` CLI（写入 `.rc` 退出码文件，最多轮询 150s，超时或非零打印日志并 exit 1，保留精确 `dsh --version` 匹配）与 install/build/Chromium 重叠，family 包经 `xargs -0 -P 4` 并行 `pnpm pack --config.ignore-scripts=true` 省掉重复 `prepare` 构建（pnpm 11 在工作区内对 `pack` 子命令拒绝裸 `--ignore-scripts`，必须用 `--config.` 形式），`e2e-mount.sh` 合并为一次安装 `dsh-base` 与 `dsh-web-app` cohort 包，Playwright 缓存按解析出的 playwright 版本作 key 并带前缀 `restore-keys`，冒烟步骤 `timeout-minutes: 10`。必需上下文 `Validate PR contribution evidence` 在 push 到 `main`/`dev` 由独立的 `push-contribution-evidence.yml` 提供，在 PR 由 `pr-contribution-rules.yml`（`pull_request_target`，`timeout-minutes: 10`）提供（`ci.yml` 不含同名 job，避免在 PR 上发出 `skipped` 同名检查造成必需检查假放行；仓库 Actions 事件策略须允许 `pull_request_target`）。`guard-agent-notes` 由独立的 `agent-notes-guard.yml` 提供。本地复现单个分片用 `node scripts/test-shard.mjs <分片> 4 --concurrency 2 --timeout 300`，分片划分与面向 4-vCPU CI 标定的 26 包权重表在 `scripts/test-shard.mjs`（含套件默认 300s 超时与进程组强杀、2 MiB 尾部日志缓冲上限、套件开始日志行）；取舍依据见 [CI 优化清单](../.agents/notes/implemented/process/2026-10-14-ci-parallel-lanes-and-optimization-checklist.md)。`nightly.yml` 是 Tier 2，补充 PR 单趟看不到的证据——覆盖率棘轮（步骤超时 25 分钟）与 flake 检测（3 轮 × 4 个有界分片，用 `set +e` / `if` 保证全部 12 次分片调用都被尝试，再由 `if: always()` 分类步骤判定：3/3 通过 exit 0；部分通过部分失败判 flaky exit 1；0/3 通过判确定性失败 exit 1；取消或输出缺失 fail-closed exit 1）。

测试环境里的 storage 由 `shared/vitest.setup.ts` 统一修好（Node 25/26 在全局定义了 `localStorage`，那个残桩会存活到 DOM 测试里，机理见该文件头部）：全部 26 个测试包的 vitest 配置均已接入它——在 `setupFiles` 直接配置 `../../shared/vitest.setup.ts`、使用 `scripts/sync-shared.mjs` 物化的 `./vitest.setup.ts` 副本、在包内 `./vitest.setup.ts` 里 `import` 共享 setup，或复用 `shared/vitest.config.ts`（`dsh-web-settings` 直接 re-export 共享 config）；新增测试包必须同样接入，否则在 Node 25/26 上跑的是降级路径，覆盖率随之偏低。

失败路径审计是业务特性的交付要求，以下分支必须各有测试，或在交付说明中写明其不可达：并发与幂等（重复提交、竞态、锁过期）、资源耗尽（余额不足、缺货、限流）、基础设施故障（死锁重试、事务回滚、连接中断）、第三方故障（假实现返回 500、网关超时、熔断降级）、校验与安全（越权租户、签名篡改、非法状态流转）。涉及纯函数不变量、解析器、协议帧与安全边界时，复用零外部依赖的确定性属性测试引擎 `shared/testing/pbt.ts`（带固定 seed 与自动 shrinking）编写 `*-pbt.spec.ts` / `*-pbt.test.mjs`。`forAll` 的谓词必须同步返回 `void | boolean`：若误传返回 Promise/thenable 的 async 函数会同步抛错（已挂空 catch 防止 unhandledRejection），异步属性一律改用固定 seed 的 `createPrng` 显式 `for` 循环内 `await` 驱动。内置 `arb.map` 先收缩源值再经映射器转换（跳过让映射器抛错的候选），`arb.oneOf` 只在其来源分支内收缩保持分支有效，二者在 `shrink` 过程中持续登记来源映射以支持多轮链式收缩到最小反例。

用于 bug 回归的新 PBT 建议配独立参考预言机并在同一 `it` 内写 2 条具体错误变异输出的负断言（例如先定义 `oracleMatches(got, expected)`，正属性断言为 `true` 后再断言两个变异体 `toBe(false)`），使 CI 每次运行都机器检查预言机非空泛，不必在 CI 里回放历史 commit。智能体家族的性能与删减口径见 `benchmarks/agents/README.md`，用 `pnpm bench:agents` 复现。SSH 相关基准用 `pnpm bench:ssh`（23 个场景）复现；高价值纯 CSS 视口几何场景用 `pnpm bench:ssh:css-geometry`（脚本 `benchmarks/ssh/css-geometry-properties.mjs`，自起隔离 headless Chrome 随机调试端口，不触碰 8099 服务）在独立浏览器中测量。

跨语言共享测试向量统一放 `shared/testing/fixtures/`（仅测试相对导入，不进 `sync-shared` 运行时清单），命名固定为 `<kebab-domain>-<kebab-topic>.cases.json`（状态对账真值表等表格式向量同样用该后缀）。文件信封固定为 `{ "minCases": N, "cases": [{ "id": "...", ... }] }`：`minCases` 是 `>= 2` 的整数，`cases` 非空且长度 `>= minCases`，每项 `id` 为非空不重复字符串。TS 测试用 `loadFixtureCases`（`shared/testing/fixtures.ts`）并显式传入字面量下限，Go 测试用 `runtime.Caller` 定位仓根后读取同一 JSON（参照 `team-hub/go/internal/hub/helpers_test.go` 的 `migrationsDir`）；两侧测试体都必须各自断言 `cases` 非空且条数 `>= 字面量 N`，不能只信文件内的 `minCases` 自证。`team-hub` REST/WS 接口样本继续以 `team-hub/contract/*.json` 为唯一事实源（TS `dsh-task-board-team` 与 Go `team-hub/go` 共读）；协议错误信封与 server 帧跨语言向量放 `shared/testing/fixtures/`。`scripts/golden-discipline.mjs`（经 `scripts/golden-discipline.test.mjs` 随 `pnpm test:scripts` 运行）机械拦截空表、低于下限、非 `.cases.json` 命名以及只有单侧语言读取的 fixture（共读核验基于 `scanSource` 抹除注释后的代码视图，只在注释里提到 fixture 名不算读取）。

golden 仅作差分补充，不替代独立 oracle 与 PBT。提交入库的 golden（非 `tmpdir` 临时 golden；临时性按每个 `.golden.` 引用所属的 `assertGolden` 调用区间或语句窗口判定，文件别处的 `tmpdir(` 不豁免）所在测试文件必须同时使用独立参考预言机（`oracle` 命名函数）与 `shared/testing/pbt.ts` 的 PBT（`forAll` 或 `createPrng`），并对具体错误变异输出做负断言。所有 golden 断言走 `assertGolden`（`shared/testing/golden.ts`）：默认逐字节比对，不一致时报带 `-`/`+` 行的 diff；只有显式环境变量（默认 `DSH_UPDATE_GOLDEN`，可用 `updateEnv` 指定套件专属变量）值严格为 `'1'` 或 `'true'` 时才写盘并打印 diff，其它非空值（如 `0`、`yes`）一律视为不更新；`CI` 为真值时拒绝更新。本地更新后必须审阅 `git diff` 再提交。禁止在测试里使用 `toMatchSnapshot` / `toMatchInlineSnapshot`（vitest `-u` 会静默批量重写、绕过显式环境变量审阅）或直接 `writeFileSync` 写 `.golden.` 路径（由 `scripts/golden-discipline.mjs` 在 `pnpm test:scripts` 中统一门禁）。

## 多平台开发与测试

宿主可执行测试的平台（Linux、macOS、Windows）与被测远端平台是两件事：插件远端脚本的目标多是 POSIX/Linux，但跑测试的本机可能是原生 Windows Node。跨平台测试按「被测语义」选择运行方式或守卫，不用注释断言、扩大跳过范围来消红，保持 Linux CI 用例覆盖范围不变。

- **本地子进程夹具跨平台可执行**：验证本机宿主行为的测试（本地 stdio、本地 CLI 调用、cwd/env 传递）优先用 `process.execPath` 启动 `.mjs` 或 `-e` 夹具，不依赖 `#!/bin/sh` shebang、`chmod +x` 或 PATH 上的 `sh`/`bash`——Windows 原生 `CreateProcess` 不解析 shebang，也不把 `/bin/sh` 映射到 MSYS 根目录（native Node 会找 `<当前盘>:\bin\sh` 报 `ENOENT`）。
- **POSIX shell 片段统一走共享辅助**：验证引号、参数展开、命令拼接或远端脚本逻辑需要在测试本机执行 POSIX `sh` 时，复用 [`shared/testing/posix-shell.ts`](../shared/testing/posix-shell.ts) 的 `runPosixSh`、`spawnPosixSh`、`posixShellEnv`、`posixShellPath`、`posixPathForShell`（相对导入路径按测试文件深度计算），不在测试文件里直接 `spawn`/`execFileSync` `'/bin/sh'` 或裸 `'sh'`（由 `no-hardcoded-sh-spawn` 拦截）。
- **不用 `-c` argv 传复杂脚本给 MSYS `sh`**：MSYS/Git Bash 的 `sh.exe` 接收 `['-c', script]` 时会经 Windows 命令行解析，脚本内紧邻引号的反斜杠被改写导致引号失配，长脚本还受 Windows 32K 命令行上限约束。`runPosixSh` 在 Windows 走 stdin（`sh -s`）或临时 `.sh` 文件执行（有 `args`/`input` 时写临时脚本文件，使脚本参数 `$1` 与子进程 stdin 互不污染），并在临时文件生命周期内自清理；旧 `execFileSync` 非零抛错的调用改用 `runPosixSh` 后必须显式断言 `res.status`（如 `expect(res.status).toBe(0)`），不能丢掉退出码约束。
- **子进程 PATH 与本地路径形态**：本机精简 MSYS 运行时或 Windows `System32` 里的同名工具（如 `find.exe`、`ps`）参数语义不同。`posixShellEnv` 在 Windows 把 Git `usr/bin`/`bin` 放到 PATH 前部并保留 node 目录；测试显式传入 `env.PATH` 注入假工具目录（如假 `ps`、假 `dsh`）时，显式 PATH 仍排在 Git 工具目录之前。把 `mkdtempSync` 得到的本机路径嵌入单引号 POSIX shell 字符串前用 `posixPathForShell` 把 `\` 转为 `/`，保证 MSYS 工具和原生 `node` 读到同一路径。
- **能力探测后真跑，不在失败后改跳过**：环境确实没有 POSIX shell 时（例如未装 Git Bash 的 Windows 机器）用 `describe.skipIf(!posixShellAvailable)` 显式跳过依赖它的用例；`posixShellAvailable` 为 `true` 后脚本执行失败一律判测试失败，绝不吞掉报错改记跳过，否则会把真实回归测成假绿。
- **权限位、Unix socket 与平台专属宿主能力按最小范围守卫**：`stat.mode & 0o777` 的 `0o600`/`0o700` 断言只在 `process.platform !== 'win32'` 下断言（沿用 `dsh-ssh` 等包既有写法），文件内容、原子写入与行为断言在 Windows 上照常全量验证。源码明确按平台关闭的能力（如 Unix socket 宿主桥在 `win32` 返回 `undefined`）只给真正依赖它的 `it`/`describe` 加 `process.platform !== 'win32'` 守卫，同文件里回退路径与离线逻辑的用例保持全平台可跑；被跳过的平台专属分支可补一条 `it.runIf(process.platform === 'win32')` 用例验证其关闭/回退契约。
- **不用 MSYS 模拟 Linux 进程与系统语义**：Git Bash/MSYS 能忠实提供 POSIX 引号、重定向和 GNU `find`（含 `-H`/`-cnewer`），但 Git 的 `ps` 不支持 `-o` 输出格式，也不具备 Linux `/proc/<pid>/stat` starttime、负 PGID 进程组信号、`setsid` 等价语义。依赖这些远端 Linux 能力的不变量测试按 `process.platform !== 'win32'`（或精确的 `linux` 能力判断）守卫，并在邻近注释写明所需 OS 能力；覆盖率基线以 CI Linux 为准，平台条件跳过不会在 Linux 减少覆盖率。
- **路径拼接与测试参考预言机分平台**：被测对象（SUT）里的远端 POSIX 路径用 `node:path/posix` 拼接，本机文件路径用原生 `path`；测试参考预言机（reference oracle）必须同样处理平台分隔符与盘符根，禁止写死 `startsWith('/')` 或 `split('/')` 去切 `process.cwd()` 拼出的路径，也不要在 Windows 上用 `path.join('/remote/...')` 生成混入反斜杠的键再拿去当 POSIX 键比对。修改 `process.env` 的测试在 Windows 注意键名大小写不敏感，按原键名保存并完整恢复。
- **严禁对未核验来源的 PID 调原生 `process.kill`（宿主安全红线）**：MSYS shell 的 `$!`/`$$`、pid 文件或命令 stdout 解析出的数字 PID 可能是 MSYS 伪 PID，也可能是子进程退出后已被系统复用的整数 PID；在 Windows 上直接 `process.kill(pid, 'SIGKILL')` 会按 Win32 PID 终止恰好同号的任意进程（包括 `explorer.exe` 等桌面/宿主进程，且硬终止不会产生崩溃事件日志）。清理子进程优先调用测试自己持有的 `ChildProcess.kill()` 句柄；确需按 PID 清理时复用 `shared/testing/posix-shell.ts` 的 `killVerifiedTestProcess(pid, uniqueMarker)`——它先核验目标进程命令行包含本测试唯一标记（runId / 临时目录 / 夹具路径）才 `taskkill /T /F`，不符不杀、绝不自杀。
- **跨 MSYS 会话的脱离子进程不可靠，必须防泄漏**：在 Windows 测试里用 MSYS shell 起脱离当前 shell 的后台长驻进程（`&`/`nohup` 后记录 `$!`）后，另起一个 MSYS shell 无法按旧伪 PID 可靠回收，容易留下 `Atomics.wait` / `--hang` 夹具孤儿进程。依赖跨 shell 进程存活（`kill -0`）、进程组信号或 PID 复用语义的测试用 `process.platform !== 'win32'` 显式守卫（Linux CI 照常全跑）；只验证协议/解析逻辑时用内存假面返回协议响应，不拉真实后台进程。收尾断言不能靠杀旧 PID 数字兜底。
- **Windows 测试子进程无窗口后台运行**：测试里本地 `spawn`/`spawnSync` 子进程显式传 `windowsHide: true`（POSIX 平台忽略该选项）；经 MSYS shell 执行时 `posixShellEnv` 默认设置 `MSYS=disable_pcon`（调用方显式指定 `MSYS` 时尊重调用方）关闭 ConPTY 伪控制台窗口分配。MSYS 弹出与关闭控制台窗口不仅干扰用户桌面，窗口关闭发出的控制事件还会使子进程以 `0xC000013A`（`STATUS_CONTROL_C_EXIT`）提前退出造成偶发失败。在脚本宿主或后台任务里跑 `pnpm test` 时，也应使用隐藏控制台宿主运行整棵进程树，而不是让无控制台父进程下的每个子进程各自新建可见窗口。
- **NTFS 惰性 mtime 与脚本内 CR 字节**：测试模拟外部写盘验证 mtime 缓存失效时，写后必须显式 `utimesSync` 推进 mtime（Windows NTFS 惰性目录项时间戳在快速连续写入时可能不前进，导致 store 误判缓存未失效）；不要在测试脚本源文本里嵌字面 `` 字节让 shell 按文本模式读取（MSYS 读脚本文件会吞行尾 ``），需要回车数据字节时用 `cr=$(printf '\r')` 在运行时生成。
- **多包并发的 worker 总并发要有上界**：`pnpm -r test` 的包并发与每个包 vitest 默认按 CPU 核数派生的 `forks` 会相乘（16 核机器可达 60+ 个 worker 进程，外加每个 worker 同时拉起的 shell/node 子进程），把单次 shell 调用拖到秒级超时并造成跨用例假红。全部测试包在包内 `vitest.config.ts`（或共享 `shared/vitest.config.ts`）显式设置有界 `maxWorkers`（`CI` 下 `2`、本地 `4`）与显式 `testTimeout`（`30_000`，`dsh-task-board-team` 保留 `20_000`），CI 分片另以 `--concurrency 2` 与 `--timeout 300` 约束单分片并发套件数和单套件墙钟（超时强杀整个进程组），让总 worker 数不超过物理并发能力，而不是靠放宽断言或扩大跳过消红。
- **并发与端口/临时资源隔离**：`pnpm -r test` 并发跑多个包，CI 经 `node scripts/test-shard.mjs` 并发跑多个分片。测试里的本地 HTTP/TCP server 监听 `127.0.0.1` 端口 `0`（或注入随机空闲端口），临时目录与 socket 文件名按测试用例隔离，禁止硬编码固定端口、固定 socket 路径或跨包共享临时目录；关闭 server、结束子进程并等句柄 `close` 后再清理目录，避免 Windows 句柄占用引发 `EBUSY` 或跨用例串扰。异步可见状态用有界 `waitFor` 条件轮询（并受 `no-arbitrary-sleep` 约束），不用固定 sleep 赌时序。

## 常见任务
### 审核远程 PR

维护者可用 `node scripts/pr-review.mjs` 本地批量审核外部 PR（一次多个，
如 `--open` 审核全部 open PR）：先做静态硬性检查（规模上限新增/删除各
1 万行直接拒绝、禁止提交依赖缓存与密钥、emoji 扫描、PR 模板必填项、
密钥扫描、CI 文件保护），再在工作区 worktree 上运行 Node 门禁集合（与 `.github/workflows/ci.yml` 的 Node 门禁对齐：install --ignore-scripts → emoji:check → test:standards → coverage --check-inventory → i18n:check → lint → typecheck → build → 4 路 test-shard --concurrency 2 --timeout 300 → test:scripts → runtime-deps:check → aggregate:check → docs:check；本地单工作树不跑 actionlint docker、Go team-hub vet/test 与 plugin-mount 浏览器冒烟，脚本注释已如实列出差异）。worktree 建在 `~/remote-e2e/pr-<N>`
（同 head 复用，跑完保留便于排查），定期用 `pnpm pr:review --cleanup` 或手动
`rm -rf ~/remote-e2e` 清理。

外部 PR 的模板硬检查含「测试证据与上游同步」与「视觉修复要求」：贡献者
必须提供自己本地测试的证据，并附上同步上游最新 `dev` 分支后重新测试
通过的证据；文本类改动可不附截图，视觉修复 / 用户可见变更必须附截图，
且视觉修复必须使用支持图像输入的多模态模型完成（纯文本模型如
deepseek-chat / deepseek-reasoner / gpt-3.5 直接拒绝）。缺失即 REJECT；
`.github/workflows/pr-contribution-rules.yml` 在 CI 侧同步拦截（评论 + 挂红）。

皮肤、宠物与社区插件索引的 PR 投到各自的独立仓（
`.github/workflows/reject-non-content-pr.yml` 会关闭投错仓库的 PR），
相应检查由那些仓库自己的 CI 跑；本仓的硬检查与视觉修复要求只针对本仓接收的改动。
用法与 verdict 语义见脚本头部注释；`pnpm pr:review --help` 查看全部选项。

### 修改 shared 运行时模块

`shared/` 是 settings 卡片、轮询护栏、`DSH_HOME` 解析等跨包模块的唯一事实源；各包内的同名文件是 `scripts/sync-shared.mjs` 增量物化的 git-ignored 同步副本（不提交入库）。修改 `shared/` 源后运行 `pnpm sync-shared` 刷新本地副本（`pnpm build` / `typecheck` / `test` 也会自动同步）；`pnpm sync-shared:check` 与 `pnpm test:scripts` 防止副本漂移。新增或删除 manifest 目标时，同步更新 `.gitignore` 与 `scripts/sync-shared.test.mjs` 的副本计数。

### 新增插件包

```sh
node scripts/dsh-plugin-new <name>   # 生成 packages/<name>/ 骨架
```

然后按 [plugins.md](plugins.md) 把包注册进聚合包（aggregate.yml 的
`patchFrom` 与 `deps`），跑 `node scripts/aggregate.mjs` 重新生成聚合包。
新包必须自带 README 三件套（`README.md` + `README.zh.md` +
`README.i18n.yaml`）与测试。

### 新增皮肤

皮肤与宠物的骨架、契约校验在各自的独立仓（dsh-skins / dsh-pet）内运行；本仓库消费
它们发布的 npm 包，市场内容取自 dsh-skins 子模块（钉版见
[market-inputs.lock.json](../market-inputs.lock.json)）。预览图由 `scripts/capture-previews`
直接写进该子模块的工作树：

```sh
node scripts/capture-previews <id>   # 重拍 satellites/dsh-skins/skins/<id>/preview/{light,dark}.jpg
pnpm market:fetch                    # 子模块 gitlink 指向新提交后，缓存输入过期并重新物化
pnpm market:build                    # 刷新市场产物（market/dist）
node scripts/skins-montage.mjs       # 重排根 README 皮肤一览图（docs/images/skins-montage.png）
```

预览图随皮肤源码提交并推送到 `dsh-skins` 仓，本仓随后仅提交该子模块的新 gitlink（`market/dist` 为 git-ignored 确定性构建产物，不提交入库），`pnpm market:check` 校验本地构建结果与 pinned 输入一致。要在提交进 `dsh-skins` 之前先看市场效果，用 `pnpm market:fetch --local --force` 读子模块工作树。
皮肤启用互斥由 dsh-skins 仓的 `dsh-skin use` 管理（客户端原子切换，不改
cordis.patch.yml）；skin-center npm 包只随附 `blue-fantasy`，其余皮肤由用户经
Workshop 按需安装到 `$DSH_HOME/skins/<id>/`。

### 本地验证（挂载进 dsh web）

本地把仓内包挂进宿主有两种方式，按目标 home 区分，不能混用：

- **挂进默认 `~/.dsh` 的 profile（包括正在运行的本机 GUI）**：先 `node scripts/link-profile.mjs --dry-run` 预览，确认后运行 `node scripts/link-profile.mjs`。它把全家桶链接到 `$HOME/.dsh/profiles/node_modules/@linxin666`，并在本地卫星检出可运行（已在卫星内 `pnpm install` 与 `pnpm build`）时把聚合包 `node_modules` 中的外部卫星依赖改指到本地检出。该脚本只读 `HOME`、**不读 `DSH_HOME`**，所以只设 `DSH_HOME` 去跑它会改到默认的 `~/.dsh`。
- **隔离 scratch `DSH_HOME` 探针**：指定 `DSH_HOME=/tmp/dsh-verify-<topic>` 后用官方 CLI 把本地包安装/链接进该 scratch home 内的 profile（如 `DSH_HOME=/tmp/dsh-verify-<topic> dsh plugin --profile web add link:<仓库内包绝对路径>`），或直接跑 `pnpm test:mount`（`scripts/e2e-mount.sh` 自带 scratch `DSH_HOME` 与 tarball 安装）。只注册聚合包 `link:` 而未链接子包时，profile 里子包的 `workspace:*` 会回退到 npm 已发布副本，原因见 [plugins.md](plugins.md)「本地验证」。

链接或 bundle 行/`cordis.patch.yml`/host 入口变化需要重启对应宿主才生效。正在运行的用户 `dsh web` 只能由用户本人重启；交付时标注「需要用户重启 DSH 服务后生效」。完整 GUI 验证流程见 [dsh-web-web-qa](../.agents/skills/dsh-web-web-qa/SKILL.md)。

## 发布

发布流程见 [publish-prep.md](publish-prep.md) 与 .github/workflows/
release.yml：推送 vX.Y.Z tag 触发发布，tag 是版本唯一来源，
`scripts/verify-version.mjs` 在发布前校验每个包版本与 tag 一致。

### 多代理并行开发资源纪律

多子代理并发工作流（如 wave 批量实施、并行 worktree 开发）与本机 DSH Web GUI 共享同一台机器的 CPU 与内存。具体并发硬上限、worktree 管理与防卡顿规则见 [multi-agent-resources.md](multi-agent-resources.md)。

## 架构与跨包指引

- 架构总览与全景图见 [architecture.md](architecture.md)；
- 市场站、Workshop 与卫星仓工作流见 [market-and-satellites.md](market-and-satellites.md)；
- Host SDK pin、运行中服务保护、Git 守卫与注释细则见 [git-and-runtime-ops.md](git-and-runtime-ops.md)；
- 新插件脚手架与入桶流程见 [plugins.md](plugins.md)；
- 匿名安装遥测机制见 [telemetry.md](telemetry.md)；
- 双语文档配对契约见 [i18n.md](i18n.md)。

## 文档纪律

- 任何改动触及 README / AGENTS.md / docs/ 描述的行为时，同 PR 更新文档；
- 改包 README 任一侧后，同步另一侧并 `pnpm docs:write-pair <包名>`；
- 一次性记录（任务交接、验证快照）放 `docs/archive/`，不进长期文档目录。
