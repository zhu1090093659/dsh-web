# Agent Note: 本地 Git post-merge 合并后自动清理分支与工作树

Status: implemented

## Problem

共享 checkout 下的并行开发会创建短生命周期分支与工作树，在把提交集成到仓库集成分支（dsh-web 为 `dev`，其他仓库为 `main` 或 `dev`）后删分支、删工作树属于常设授权内的收尾动作。实际执行中，`git merge` 后的临时清理经常被遗漏或删不干净：`wt remove <branch>` 默认对照仓库默认分支（此处为 `main`）而非 `dev` 判断合并状态，当 `dev` 领先 `main` 时会保留分支（`retained_unmerged`）。由此提出的问题需要明确：DSH 是否支持 hook，以及能否用 hook 在每次合并后自动删除被合并的分支与工作树，同时不伤害并发会话、未提交改动或正在运行的 `dsh web` 服务。Git 钩子归属与推送守卫背景见 [git-and-runtime-ops.md](../../../../docs/git-and-runtime-ops.md) 和 [gitlink push guard](2026-10-20-gitlink-push-guard.md)。

## Decision

维护者 local1 机器上的 dsh-web checkout 通过用户级 Git `post-merge` hook 做合并后清理，不使用 DSH 运行时 hook 桥接：

- 机制与落点：由 `~/.agents` 仓库管理的用户级 POSIX `sh` 脚本 `~/.agents/scripts/git-post-merge-cleanup.sh` 通过符号链接挂到共享 Git 公共目录下的 `/home/zcl/code/dsh-web/.git/hooks/post-merge`，该 checkout 的所有 linked worktree 共用。它属于本机接线：不是本仓库跟踪的脚本，不改 `core.hooksPath`，也不是 DSH profile 插件，启停都不需要重启 `dsh web`。
- 清扫语义：任何工作树里成功的非 squash `git merge`（或产生合并的 `git pull`）结束后，删除分支 tip 为当前 `HEAD` 祖先（`git merge-base --is-ancestor`）的 linked worktree，并用 `git branch -d` 删除对应分支。由于 `post-merge` 只收到 squash 标志（`$1`）而不收到源分支名，脚本刻意对所有符合条件的已合并工作树做幂等清扫，不去猜命令行上传了哪个分支名。
- 保护目标：`main`、`master`、`dev`、`develop`、`trunk` 以及远端默认分支永不删除；主工作树、执行合并所在的当前工作树、detached HEAD 工作树、locked 工作树，以及作为任何存活进程当前工作目录的工作树（Linux 下扫 `/proc` 的 cwd，其他平台回退 `lsof`）一律跳过。
- 不强删且不阻塞：移除工作树调用不带 `--force` 的 `git worktree remove`（遇到跟踪文件改动或未忽略的未跟踪文件会拒绝），删分支调用不带 `-D` 的 `git branch -d`（遵循 Git 对已合入 upstream/HEAD 的校验），脚本永远以退出码 0 结束，并通过 `<git-common-dir>/post-merge-cleanup.lock` 的 `mkdir` 锁（含死 PID 过期锁回收）串行化并发合并。
- 排除的合并路径：squash 调用（`$1 = 1`，Git 在生成 squash commit、推进 `HEAD` 之前触发 `post-merge`）立即退出；由于 squash 后原分支 commit 不在 `HEAD` 祖先链里，后续清扫也不会误删。`git rebase`、`cherry-pick` 和网页远端合并不在 `post-merge` 覆盖内；`wt merge` 不触发 Git 的 `post-merge`，它本身默认就会删除被合并源工作树和分支。
- 与既有工具共存：`.git/hooks/pre-push`（串联 `pre-push-origin` 与 `pre-push-gitlinks`）完全不动。已有的手动辅助脚本 `~/.agents/scripts/git-clean-branches.sh` 不复用也不修改。

## Testing

- `git-post-merge-cleanup.sh` 通过 `sh -n` 语法校验。在 `/tmp` 下的隔离临时仓中，对符号链接的 `.git/hooks/post-merge` 执行了真实 `git merge`（`--ff-only`、`--no-ff`、在 linked worktree 内执行 `--no-ff`、以及 `--squash`），验证了全部删留分支/工作树结果与锁行为。
- 隔离测试确认：本次新合入与此前已合入的干净分支及工作树（含路径带空格的目录）被一并删除；跟踪文件脏改动、未忽略的未跟踪文件、锁定工作树、有存活进程 cwd 占用、未合并分支、`main` 以及当前执行合并的工作树全部保留；结束占用进程后下一次合并能正常回收；squash 合并保留分支与工作树；活跃锁挡住并发执行，死 PID 过期锁能回收并在跑完后释放。
- 在 `/home/zcl/code/dsh-web` 手动空跑一次退出码为 0，`git worktree list`、`dev` 的 HEAD 与 `git status` 均不变，不残留锁目录。该三件套的文档门禁 `pnpm docs:check` 与 `pnpm emoji:check` 均通过。

## Alternatives considered

**通过 `@deepseek-ai/dsh-hooks-claude-code` 挂 DSH `PostToolUse` hook（或在 `tools/post-execute` 上写原生 Cordis 插件）。** 未采纳：桥接包未安装也未挂载到当前 `web` profile，用它需要安装 profile 依赖（`dsh-hooks-claude-code` 与 peer `dsh-hook-protocol`）、在 `cordis.patch.yml` 插入进程级全局 `configPath` 配置行，并由用户重启 `dsh web`（仓库红线禁止 agent 主动重启）。它的 matcher 看到的是 DSH 小写 `bash` 工具名而非 Claude Code 的 `Bash`，`tool_response` 被拍平为纯文本而没有结构化退出码，阻塞型输出会把工具调用标为失败（`HOOK_BLOCKED`），且只能观察到 DSH agent 的工具调用，看不到用户在独立终端手敲的合并。

**使用 Worktrunk `post-merge` hook，或完全依赖 `wt merge` / `wt remove`。** `wt` 钩子（配在 `~/.config/worktrunk/config.toml` 或 `.config/wt.toml`）虽然提供精确的 `{{ branch }}` 和 `{{ target }}` 模板变量，但只在 `wt merge` 时触发，对 `git merge` 无效，而 `git merge` 正是 `agent-parallel-dev` 的首选集成方式（合入 `dev` 的 `git merge --ff-only` 或普通合并）。`wt merge dev --no-squash` 本身已经会清理源工作树和分支，仍是可行的手动替代方案；但单独跑 `wt remove <branch>` 会拿默认分支 `main` 比对，漏删只合进了 `dev` 的分支。

**写一个只删触发命令里那一个源分支的 Git `post-merge`。** 因不可靠而否决：`post-merge` 只收到 `$1`（squash 标志），快进合并的提交图里也不记录分支名，反推精确源分支只能靠脆弱的 reflog 或命令历史解析。在所有已合并的干净工作树上按严格护栏做幂等清扫更确定、更可重入。

**在 hook 里复用 `~/.agents/scripts/git-clean-branches.sh --yes`。** 否决：该手动脚本把基线定为 `origin/HEAD` 或 `main` 而不是当前合并目标，并且在 `git worktree remove` 因脏改动或未跟踪文件失败时回退到 `git worktree remove --force`，会把未提交或未忽略的未跟踪工作静默删掉。

## Consequences

- 在 local1 的 dsh-web checkout 上，无论是人在终端手敲还是 DSH agent 调工具发起的每次成功的非 squash 本地 `git merge`，都会立即触发合格已合并工作树与分支的清理；不需要重启 DSH，也不改变仓库跟踪代码的运行时行为。
- 因为清扫是对所有已合并分支做幂等处理、不限于单次命令的参数，其他分支已经成为 `HEAD` 祖先的干净工作树也会被一起清理。若某个空闲 agent 会话正停在一棵这样的干净已合并工作树里，由于两次工具调用之间没有存活进程的 cwd 停在该目录，它可能失去这个 checkout 目录（已合并的提交仍保留在 `HEAD` 中）；用 `git worktree lock <path>` 可以显式豁免某棵工作树。
- 被删工作树内的 gitignored 文件（尤其是 `.npmrc` 与 `node_modules/`）会随目录一起删除而不会阻止移除。`.npmrc` 可以从主 checkout 重新拷贝，但不可再生的 gitignored 文件（如本地 `.env` 密钥）不应只存在于临时工作树里。脏改动和未忽略的未跟踪文件仍然会拦住删除。
- Squash 合并产生的分支、只合进远端 upstream 的分支以及脏/未合并工作树在合并后都会保留，需要时须人工显式处理。远端分支绝不被触碰。
- 脚本本体通过 `~/.agents` 自动同步机制在 local1 与 Mac 之间分发，但目前只有 local1 的 dsh-web checkout 带有 `.git/hooks/post-merge` 符号链接。删除该符号链接即可干净停用，不影响任何跟踪文件；`~/.agents/scripts/git-clean-branches.sh` 保持独立不变。
