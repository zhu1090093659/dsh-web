# Git、宿主 SDK 与运行期操作细则（git-and-runtime-ops）

本文承接 Host SDK 单例 pin、运行中 DSH 服务隔离探测、Git 远端/分支守卫与代码注释规范细则；核心红线摘要见根 [AGENTS.md](../AGENTS.md)。

## Host SDK 单例 pin（`node_modules/@deepseek-ai`）

当本机存在完整的宿主 DSH 安装树时，`node_modules/@deepseek-ai` 通过符号链接指向该宿主安装目录，而非独立 registry 副本。本仓包经 profile 链接加载进运行中的宿主；若宿主旁出现第二套 SDK 实例，Cordis 服务注册会静默错位。

- **安装依赖统一用 `pnpm run deps:install`**（[scripts/install-deps.mjs](../scripts/install-deps.mjs)）：先解除 symlink pin，执行 `pnpm install --ignore-scripts`，再重新 pin 回宿主树，避免 pnpm 穿透符号链接改写宿主目录。
- **漂移检测用 `pnpm run host-sdk:check`**（机制归属 [scripts/host-sdk-link.mjs](../scripts/host-sdk-link.mjs)）。
- 不完整或过期的宿主树会被自动拒绝，回落到干净的 npm registry SDK 副本（CI 与无宿主环境的标准路径）。完整发现规则与验证记录见 [host SDK pin 说明](../.agents/notes/implemented/process/2026-11-01-host-sdk-pin-and-install-entry.md)。

## 运行中的 DSH 服务与探针隔离

- 会话期间禁止中断、杀死或重启用户正在运行的 `dsh web` 及其宿主进程（禁止 `kill` / `pkill` / `SIGTERM`，禁止抢占其端口启动替代实例）。
- 改动需要重启服务才生效时（例如 bundle 行、`cordis.patch.yml` 或 host 入口变化），在交付说明中明确标注「需要用户重启 DSH 服务后生效」；页面刷新与只读探测不受限制。
- 需要另起宿主进程做探针或 QA（包括 `pnpm test:mount`）时，必须指定独立的 `DSH_HOME`（约定 `/tmp/dsh-verify-<topic>`），并在本会话结束前停掉由该探测启动的全部进程。任务看板账本仅允许单写入者，残留实例会抢占用户看板；若共享服务报告外来占用者，先归因 PID，仅终止本次探测创建的进程。设计依据见 [共享 DSH_HOME 探针隔离](../.agents/notes/implemented/process/2026-10-02-shared-dsh-home-probe-isolation.md)。

## 远程仓库、推送守卫与分支流程

- 唯一规范远程是 `https://github.com/zhu1090093659/dsh-web`（`origin`）；`JAVA-LW/dsh-web-ui` 不是本项目远程，禁止向其推送、开 PR 或修改元数据。
- 禁止将 `origin` 的 `url` 或 `pushurl` 改指向 fork 或第三方仓库。向贡献者 fork 推送只用一次性命名 remote（`git remote add <name> <fork-url>`）或直接 URL；推送前核对 `git remote -v` 的 fetch 与 push 均指向规范仓库。
- 首次在新检出开发时安装推送保护钩子：
  - 推荐同时安装 origin 守卫与 gitlink 守卫：按 [scripts/git-pre-push-gitlinks.sh](../scripts/git-pre-push-gitlinks.sh) 头部的链式安装块，将两者分别复制为 `.git/hooks/pre-push-origin` 与 `.git/hooks/pre-push-gitlinks`，并用该脚本头部给出的 `.git/hooks/pre-push` 包装脚本串联调用。不要在已串联的 checkout 里单独 `ln -sf` 覆盖 `pre-push`（单装 origin 守卫才用 `ln -sf ../../scripts/git-pre-push-guard.sh .git/hooks/pre-push`）。
- `dev` 是唯一集成分支。同步远程只执行 `git fetch origin dev`，并将本地 `dev` rebase 或 merge 到 `origin/dev`；禁止以 `main` / `origin/main` 作为本地 `dev` 的同步源或重基目标（`main` 仅通过维护者集成接收已测的 `dev`）。
- 提交信息使用 Conventional Commits：`type(scope): subject`（`feat`、`fix`、`docs`、`test`、`refactor`、`perf`、`chore`），禁止 emoji。
- 改动默认直接提交到 `dev`（PR 非强制）；确需开 PR 时 target 必须为 `dev`，并按 [pull_request_template.md](../.github/pull_request_template.md) 填写 scope、变更类型、上游同步、AI 披露、本地测试证据与用户可见证据。
- 修改包 README 必须同步更新三件套并运行 `pnpm docs:write-pair <package-directory>`；变更聚合成员或依赖须先改 `aggregate.yml`（外部行同时改 `packages/dsh-web-all/package.json` 精确依赖）再运行 `node scripts/aggregate.mjs` 与 `pnpm aggregate:check`。发布家族集合由 `scripts/lib/family-packages.mjs` 自动发现，无需手抄版本表；版本 bump 走发布流程。

## 代码注释规范

- **默认不写注释**。仅当代码与类型无法表达非显而易见的原因、不变量、兼容性/安全边界或工具必需指令时才保留注释。
- 删除复述命名或控制流、划分代码区段、叙述变更历史、重复文档、保留注释掉的代码或向 agent 下达流程指令的注释；保留的注释使用现在时描述当前行为，并紧贴所约束的代码。
- 保留 shebang、license 声明、生成文件头，以及 TypeScript / lint / coverage / i18n / test 指令（`scripts/test-standards.mjs` 要求的 Given/When/Then 标记属于测试指令，不可删除）。禁止手改生成或 vendored 注释，应改事实源并重新生成。
- 公开 API 的 JSDoc 为可选项：仅保留无法从签名、类型或相邻测试恢复的契约信息；TODO 必须标明具体 owner 或触发条件，解决后立即删除。
- 历史背景写进对应的 Agent Note（`.agents/notes/`），用户与维护者契约写进 `docs/` 或包 README，不把源码注释当交接单或变更日志。
