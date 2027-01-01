# Agent Note: 发版在主 checkout 直接执行、不另建工作树

Status: implemented

## Problem

`@linxin666/dsh-*` 发版是一条跨五个仓库、严格有序的状态流水线，不是并行功能开发：四个卫星仓先发布同一个 `X.Y.Z` 并在 `registry.npmjs.org` 上可解析，然后本仓对齐卫星精确依赖、锁文件、gitlink、家族包版本与双语发布说明，把 `dev` 合入 `main`、在 `main` 上打 `vX.Y.Z` tag，由 `release.yml` 校验、发布并跑 registry 挂载冒烟。[`dsh-web-release` 技能](../../../skills/dsh-web-release/SKILL.md)已经规定在仓库 checkout 里执行 `dev` 到 `main` 到 tag 的步骤，并用 `/tmp/dsh-verify-*` 下独立的 `DSH_HOME` 目录跑运行时探针。

2026-12-26 发布 `0.4.38` 时，发版执行者看到另一会话刚往 `origin/dev` 推了新提交（`3125ebaeb`、`97dade7cf`），为了避免在共享的主 checkout 里切到 `main`，把 `agent-parallel-dev` 的通用工作树隔离习惯套用过来，在主 checkout 之外另建了 `wt` 工作树（`/home/zcl/code/dsh-web.release-0.4.38`）和分支 `release/0.4.38`。`agent-parallel-dev` 本身写明它服从仓库政策、独立分支不是通用要求、不要为凑本技能再造分支，执行者却把通用建议放在了归属发版流程的政策之上。

这次绕路带来的是摩擦而不是保护。在 linked worktree 里初始化子模块会在 `.git/worktrees/<name>/modules/...` 下生成该 worktree 私有的子模块 gitdir，中断后留下未初始化完的卫星目录；对已清空未初始化的子模块空目录执行 `git -C satellites/<name>` 时，git 沿目录树向上找到外层 worktree 的 `.git`，把外层 `release/0.4.38` 分支和父仓提交误报为子模块 HEAD，并虚报数千个脏文件。清理时不得不跑 `wt remove --force` 并删临时分支，而主 checkout 自己的卫星工作树当时本来就干净地停在四个 `0.4.38` 卫星发版提交上，整个绕路纯属多余开销。

## Decision

- `dsh-web` 发版**直接在本仓主 checkout 执行**（`git worktree list` 中主 worktree 的主工作目录），按 [dsh-web-release](../../../skills/dsh-web-release/SKILL.md) 技能中在 `dev` 提交、快进 `main`、再打 tag 的顺序操作（见第 3 节）。发版步骤不得另建工作树（`wt switch`、`git worktree add`、`enter_worktree` 或任何额外 checkout 目录），不得新建临时 `release/X.Y.Z` 分支，也不得在主 checkout 以外的位置暂存或提交版本 bump 与发版提交。
- 本条属于仓库发版政策，**优先于 `agent-parallel-dev` 的默认工作树隔离建议**。功能开发会话按 `agent-parallel-dev` 各自隔离进自己的工作树，正是为了让主 checkout 保持干净、可供集成与发版使用，而不是让发版本身再搬走。
- 其他会话往 `origin/dev` 并发推送提交，不构成另建发版工作树或分支的理由。集成前先 `git fetch origin`，基于已验证的 `origin/dev` 状态发版，用 `git merge --ff-only` 与 git 默认拒绝非快进推送来捕获远端变动。绝不用 `git reset --hard`、`git checkout .`、`git clean` 或 `git stash -u` 去清空或隐藏共享工作树状态。
- 在主 checkout 里切换 `dev` 与 `main` 之前，先跑 `git status --porcelain` 确认没有属于其他会话的未提交改动。若发现意外未提交文件，停下协调或上报，不切分支、不 stash、不清理。推完 tag 与分支并切回 `dev` 后（bump 提交在 `dev`、`main` 快进时无需把 `main` 合回 `dev`），把主 checkout 留在干净的 `dev` 分支上。
- 卫星子模块命令在主 checkout 的 `satellites/<name>` 目录里执行（其 `.git` 文件指向主 checkout 共享的 `.git/modules/satellites/*`）。对可能是未初始化空目录的路径执行 `git -C satellites/<name>` 前先确认已初始化：先看 `git submodule status` 对应行没有前导 `-`（或 `test -e "satellites/<name>/.git"`），防止 git 向上误入父仓 `.git`。用精确路径暂存 gitlink（`git add satellites/dsh-skins ...`），绝不触碰 `git worktree list` 里属于其他会话的工作树。
- 运行时探针隔离照旧必须执行且不变：安装、升级、回退与冒烟验证仍在 `/tmp/dsh-verify-*` 下的独立 `DSH_HOME` 与临时 `HOME` 目录中运行，使用 OS 分配或不占用线上服务的端口，探针 PID 自行回收、目录用后删除。隔离测试用的 `DSH_HOME` 绝不意味着隔离发版的 git checkout。

## Testing

2026-12-26 撤掉多余工作树后发出的 `0.4.38` 即按本决策完成。版本 bump（`chore(release): bump to 0.4.38`，提交 `896d1a1279ea145da15456ef23c66c79ba8545e0`，共 34 个文件）在主 checkout 提交，`main` 快进到该提交，tag `v0.4.38` 打在同一提交上，`dev`、`main` 与 `v0.4.38` 推送 `origin` 时 origin 与 gitlink pre-push 守卫均通过，随后主 checkout 切回 `dev`。发布管线 run `51954097471` 两个 job 全部成功（npm 发布、`verify-registry.mjs` 校验以及 registry 挂载冒烟加 GitHub Release 创建），该发布提交在 `dev`（run `51954087765`）与 `main`（run `51954094226`）的 CI 也均通过。同次发版中，隔离的 `/tmp/dsh-verify-*` 探针实测了全新安装、真实 `0.4.37` 升 `0.4.38`、账本状态归一、重复执行幂等、`0.3.0-rc.4` 宿主安装拒绝并恢复 profile、以及回退到 `0.4.37`；发布后补测了线上 `0.4.37` 经插件管理器 `check-updates` 到 `update` 网关升到线上 `0.4.38` 以及重复更新 `409` 保护；完成后所有探针进程、临时工作树与 `/tmp` 目录均已清理。

## Alternatives considered

- **为发版单独建 `wt` 或 `git worktree` checkout。** 否决：发版只按固定顺序改一小撮已知发版文件，最多在 `dev` 与 `main` 之间各切一次分支，而新建工作树会重复安装依赖、重建 `node_modules` 与子模块、在 `.git/worktrees/*` 下生成另一套子模块 gitdir，还引入空目录 `git -C` 误指父仓的风险。远端并发变动靠 `fetch`、`merge --ff-only` 和 git 拒绝非快进推送就能挡住，这些都不需要第二个 checkout。
- **在主 checkout 建临时 `release/X.Y.Z` 分支。** 否决：[dsh-web-release](../../../skills/dsh-web-release/SKILL.md) 第 3 节与 [git-and-runtime-ops.md](../../../../docs/git-and-runtime-ops.md) 已定义在 `dev` 集成、快进 `main` 后在 `main` 打 tag 且无需回流 `dev`；多一个一次性分支只增加合并与删分支成本，并不能提供干净树检查和 `--ff-only` 覆盖不了的保护。
- **把他人未提交文件 stash 或移走来强行切分支。** 否决：`git stash -u`、`git checkout .`、`git reset --hard` 与 `git clean` 都会碰其他会话的工作成果，违反共享工作树红线；遇到意外脏树唯一安全的做法是停下协调。
- **只在他人刚推过远端或主 checkout 脏时才允许发版工作树的例外条款。** 否决：条件例外会在每个繁忙发版日重新打开这条习惯路径，把脏树处理变成自由裁量。确定性边界更容易遵守和检查：发版一律不建工作树，主 checkout 出现意外脏文件就暂停切分支直到协调完。

## Consequences

- 发版执行者只有一个明确的执行位置：`SKILL.md` 在入口处写明规则并链接本文提供决策依据，后续 `/dsh-web-release` 不需要再在通用并行工作树建议与发版流程之间重新权衡。
- 卫星先发流水线（五个仓库、npm 传播等待、锁文件与 gitlink 对齐）少了本地活动部件：子模块 `.git` 始终指向主 checkout 的 `.git/modules/satellites/*`，分支状态直接在主 checkout 读取，`main` 与 `dev` 干净对齐，不需要建删临时工作树和分支。
- 并行会话的功能开发仍按 `agent-parallel-dev` 放在各自工作树里；只有发版执行者使用主 checkout，且只用于发版中很短的切分支步骤。若发版开始前主 checkout 里有其他会话未提交的工作，发版开始时间顺延到属主提交或移走之后——这是用一点等待换取不碰共享工作树红线的既定代价。
- 后续若仓库分支模型或发版流程决策变化，维护者在同一次改动中同步更新 `SKILL.md` 与本文的事实描述，而不是绕过本条边界静默操作。
