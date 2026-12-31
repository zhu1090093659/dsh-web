# Agent Note: 对齐 ruleset 文档、卫星 Skill 与全局 Skill 的真实事实

Status: implemented

## Problem

在 [上一轮仓库 Skill 收敛](2026-12-31-repository-skills-consolidation.md) 后，余下未越界改动的清单暴露出几处会误导评审、发版或 SDK 升级的矛盾。第一，[PR_TRIAGE.md](../../../../PR_TRIAGE.md) 和 [CONTRIBUTING.md](../../../../CONTRIBUTING.md) 写着必需人工审批为 0、拥有 write 权限的协作者可免审合并 PR 或直推卫星 `main`；但用只读 `gh api` 查 ruleset 发现，对非豁免账号这些说法不成立。全局 `pr-maintenance` 一边保留了 1 个审批的说法，一边混写了按角色豁免直推、虚构的 `auto-assign-pr-reviewers` renderer 自动关闭路由、「主仓只接受预设类内容 PR」，以及「提交 `market/dist`、`deploy-market.yml` 不重建产物」的旧指令。`dsh-skins` 与 `dsh-pet` 的开发者 Skill 和 `dsh-skins`、`dsh-pet`、`dsh-presets` 的 `CONTRIBUTING.md` 发布/构建段也残留提交 `market/dist`、提交 `lib/`、卫星独立版本线、按角色直推等旧说法，宠物文档还把 `assets/` 归属说错。最后，全局 `dsh-sdk-upgrade` 把 `dsh-web` 不存在的路径和命令（`desktop/runtime/host/package.json`、`skin-center:check`、`community:check`、`test:desktop`）与 `main` 基线混进 dsh-web 指引，用途焦点也需要按用户明确口径收拢。

## Decision

仓内指令、卫星贡献指引与本机全局 Skill 统一以线上 API 和脚本实测为事实源，一个事实一个家：

- 主仓 [PR_TRIAGE.md](../../../../PR_TRIAGE.md) 与 [CONTRIBUTING.md](../../../../CONTRIBUTING.md) 写明线上 `integration-branch-policy` ruleset 对 `dev`/`main` 的真实规则：4 个必需检查（`CI checks`、`plugin-mount`、`Validate PR contribution evidence`、`guard-agent-notes`）、`strict_required_status_checks_policy: false`、`pull_request` 要求 `required_approving_review_count: 1`、禁非快进与删除，以及具名 User `bypass_actors`（`zhu1090093659`、`Aa728848`）而非全体 write 协作者豁免。同时写明 `auto-assign-pr-reviewers.yml` 真实的 `defaultRoute` 兜底和「`opened` 且命中路由才发说明评论」行为，以及卫星 `main` 的具名 bypass 名单。
- 卫星贡献 Skill/文档先在各自仓修改并推送，再移主仓 gitlink：`dsh-skins`（`dsh-skin-developer`、`AGENTS.md`、`CONTRIBUTING.md`）、`dsh-pet`（`dsh-pet-developer`、`CONTRIBUTING.md`）与 `dsh-presets`（`CONTRIBUTING.md`）明确 `lib/` git-ignored（入库生成物是 `src/reviewed-hooks.generated.ts`，用 `pnpm skin-hooks:write` 生成、`skin-hooks:check` 校验）、`market/dist/` git-ignored 且由 `deploy-market.yml` 重建部署、干净检出本地跑 `market:check` 需先构建 `market/shell` 且拒绝 `--local` off-pin 缓存、卫星家族发布先按同 `X.Y.Z` 发 `X.Y.Z` 精确版本到本仓之前且强制要求 `docs/release-notes/vX.Y.Z.md`，以及直推权限按 ruleset 具名 `bypass_actors` 判定。更正宠物 `assets/<id>/` 口径：所有 Workshop 宠物资产都在该目录（市场构建输入），`package.json` `files` 只挑随 npm 附带的默认宠物。保留仍由 `market-build` 产出的 `preview.html` 引用。每个卫星改动按各自 `.agents/notes/README.md` 补单文件 `.md` Agent Note。
- 主仓 `satellites/dsh-skins`、`satellites/dsh-pet` 和 `satellites/dsh-presets` 的 gitlink 指向上述已推送远端提交；`satellites/dsh-community-plugins` 保持已推送的 `f63163a...` pin。
- 本机 `~/.agents/skills/pr-maintenance`（`SKILL.md`、`pr-review-common.md`）去掉提交 `market/dist` 指令，改为只提交 gitlink 配合本地 `deps:install` / 构建 `market/shell` / `market:fetch` / `market:build` / `market:check` 验证；区分 `auto-assign-pr-reviewers.yml` 与 `reject-non-content-pr.yml` / `reject-docs-pr.yml` 以及当前 `ACCEPT_EXTERNAL_PRS: 'true'` 行为；直推豁免改读实时 `bypass_actors` 而非把 `write` 等同豁免；不再把 `dsh-presets` 当成没有 `.agents/notes` 的仓或要求卫星写三件套。`pr-maintenance` 既有的内容闸门与用户定义的 PR 范围策略保持不变。
- 本机 `~/.agents/skills/dsh-sdk-upgrade`（`SKILL.md` 与 `scripts/profile-cohort-check.sh`）按用户明确口径限定服务我们自己的两个 DSH 项目 `dsh-web` 与 `dsh-trading`，三个目标并列：升版本、适配新特性/优化/修复/破坏性变更、充分利用 DSH 原生能力替代本地复刻或绕行。写明各仓真实分支（`origin/dev` 与 `origin/main`）、安装助手（仅 dsh-web 有 `install-deps.mjs`）、版本锚文件、脚本键（dsh-trading 无 `typecheck` script、有 `gates:all`）、`dsh-trading` 独立 `~/.dsh-trading` home 与经 `scripts/refresh-profile.sh` 刷新 `trading-web` profile 契约、`ui-component-check.mjs` / `ui:check` headless Chrome 通道、既有 `upstream-upgrade-checklist.md` 和 `dsh-seam-inventory.md` 资产，以及交易安全不变量（insert-only patch、`base` 审批闸门、默认 dry-run）。停止/安装/重启 profile 步骤加硬性用户授权门禁。`profile-cohort-check.sh` 保持只读检测逻辑不变，修正帮助中的脚本名、`DSH_HOME` 说明，并增加可覆盖的认证栅栏探测路径 `DSH_CHECK_PATH`。

## Testing

以下检查均在 2026-12-31 提交前实跑通过且退出码为 0。

```sh
# dsh-skins (before commit, plus verified remote CI after push)
pnpm install --frozen-lockfile --ignore-scripts
pnpm skin-hooks:write
git diff --exit-code -- src/reviewed-hooks.generated.ts
pnpm build && pnpm skin-hooks:check && pnpm skin-center:check
node --test scripts/*.test.mjs
pnpm typecheck && pnpm test

# dsh-pet
node --test scripts/dsh-pet-migrate-v2.test.mjs scripts/dsh-pet.test.mjs
pnpm typecheck && pnpm test && pnpm build

# dsh-presets
pnpm preset:check
node --test scripts/preset-catalog.test.mjs
pnpm typecheck && pnpm test && pnpm build

# dsh-web (with new gitlinks staged)
pnpm docs:check
pnpm emoji:check
pnpm test:scripts
pnpm market:fetch && pnpm market:build && pnpm market:check
```

`dsh-skins` 脚本测试 51 项通过、vitest 79 个文件 877 个测试通过，`skin-hooks:write` 后跟踪注册文件零 diff；`dsh-pet` 脚本测试 22 项通过、vitest 69 个文件 812 个测试通过；`dsh-presets` `preset:check`（33 个预设）、脚本测试 9 项通过、vitest 66 个测试通过。9 个卫星改动 Markdown 的 frontmatter、相对链接、emoji 与单文件 Note 头/小节检查问题数为 0；随后对全局 Skill 文件跑同类检查（SKILL.md 同样用 `checkSkillMetadata`）也通过。

已推送卫星提交经 `git rev-parse HEAD`、`origin/main` 跟踪引用与 `git ls-remote` 三方一致核对：`dsh-skins` `f81fd2ed77ea3b8a057029501c79184a94e103d2`（远端 CI success，run `52885139931`）、`dsh-pet` `8d0e22f0791a2af51a5ed34f1dace46454a82a99`（远端 CI success，run `52885149039`）、`dsh-presets` `9064815ca68eb21d70e8fb1e1b08b4f52521f484`（远端 CI success，run `52885157280`）。主仓 gitlink 暂存后，`pnpm docs:check`、`pnpm emoji:check`、`git diff --check`、`pnpm test:scripts`（647 项：646 过、1 skip、0 失败）、`market:fetch`（拉取新 pin `f81fd2ed7`、`8d0e22f07`、`9064815ca`）、`market:build` 与 `market:check` 全部通过（`dist up to date`，6333 文件；`git ls-files market/dist` 为 0；`git submodule status` 无 `+` 或 `-` 前缀）。

在 `~/.agents`（未配置 git remote）执行 `bash -n` 语法检查与不传 `DSH_CHECK_PORT` 的纯只读运行均通过：默认 `~/.dsh` 下 `web` profile 退出码 0（`OK: 无 FAIL`，有 2 条既有同版本实体拷贝 WARN——`cosmokit` 和 `dsh-typert-protocol`，未改动）；`DSH_HOME=$HOME/.dsh-trading` 下 `trading-web` 退出码 0（`OK: 无 FAIL`，对照包均为指向宿主的 symlink）。静态 frontmatter/链接/emoji 与旧短语残留扫描通过；提交 `0c2519c4e69dc472fd098b39b86d6dd6a4cd37d5` 精确包含 4 个全局文件。ruleset 参数与 bypass 登录名经 `gh api` 实时读取（`strict_required_status_checks_policy: false`；id `46916148` = `zhu1090093659`，id `62409520` = `Aa728848`）。

## Alternatives considered

**保留 `PR_TRIAGE.md` / `CONTRIBUTING.md` 的「审批为 0」说法并称仓内文档优先于 API。** 否决：GitHub 实际执行合并拦截的是平台 ruleset，不是 Markdown 文案。非豁免 PR 实际面对 `required_approving_review_count: 1`、豁免仅限具名账号；让 Agent 信旧文档去合并只会撞拒绝或意外动用管理员绕过。文档必须对齐平台实时事实并附上复查命令。

**把全局 `pr-maintenance` 的审批数也改成 0 去迎合旧 `PR_TRIAGE.md`。** 否决：同一 API 证据表明 `pr-review-common.md` 的 1 个审批方向本来就对，是主仓两份文档过时。只需修正它的按角色豁免措辞和对 `pr-review-routes.json` 的假设。

**把 `dsh-sdk-upgrade` 扩成面向卫星仓和任意插件仓的通用多仓运行器。** 按用户明确口径否决：本技能专门为我们两个 DSH 项目（`dsh-web` 与 `dsh-trading`）升级 SDK、适配新特性/优化/修复并利用 DSH 原生能力。卫星兼容只作为 dsh-web 外部行的审计边界，卫星源码适配属于显式扩围的卫星任务。

**顺手改写卫星仓历史 intake 轮次笔记里「提交 `market/dist`」等当时下一步表述。** 否决：那些笔记记录特定历史轮次（含当时的后续待办），当前工作流由 `AGENTS.md`、`CONTRIBUTING.md`、开发者 Skill 与本次新增 Owning Note 拥有。改写它们只会增加多仓提交噪音而不澄清任何现行契约。

## Consequences

Agent 做评审、推 `dev` 或更新 gitlink 时，在 `PR_TRIAGE.md`、`CONTRIBUTING.md`、[卫星分支推送策略](2026-10-04-satellite-main-branch-push-policy.md)、`pr-maintenance` 与 `dsh-web-release` 之间看到一致规则：具名 bypass 账号不等于 write 角色；主仓非豁免 PR 要 1 批准 + 4 检查；卫星非豁免 PR 要各仓必需检查且 0 必需审批。

卫星贡献文档不再引导提交 `lib/` 或 `market/dist`，不再互相冲突宠物 `assets/` 归属与发布版本线，且与各自 CI 和 ruleset 一致。三个新 gitlink 对应的卫星改动只涉及文档、Skill 和 notes（不在 `skins/`、`assets/`、`presets/` 输入目录内），主仓市场产物字节保持一致（`6333 files` up to date；68 skins、12 pets、314 plugins、33 presets 不变）。

本机 `~/.agents` 是没有配置远端的本地 git 仓库，跨机同步按 `~/.agents/harness/devices.md` 手动执行；因此提交 `0c2519c` 只落在本机（`local1`），Mac 的 `~/.agents` 未被修改（只同步三个元 Skill 的脚本也不覆盖 `pr-maintenance` 和 `dsh-sdk-upgrade`）。只读检查中看到的 `web` profile WARN 项只上报未擅自修复（未获 profile 修改请求）。主仓 `dsh-web` 中本次改动在本地 `dev` 提交，未经明确推送授权不推送到 `origin/dev`。
