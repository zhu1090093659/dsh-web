# Agent Note: 按归属收敛仓库 Skill

Status: implemented

## Problem

`.agents/skills/` 下的仓内 Skill 逐渐变成对根 `AGENTS.md`、`packages/AGENTS.md`、`docs/`、脚本和 GitHub workflow 已有规则的转述副本。7 个 Skill 之间积累了重叠与互相矛盾的说法：`dsh-web-documentation` 复述 [docs/AGENTS.md](../../../../docs/AGENTS.md)；`dsh-web-pre-push-checks` 列出的门禁基线比 [AGENTS.md](../../../../AGENTS.md) 少，漏了 `lint`、`test:standards`、`i18n:check` 和 `emoji:check`；`dsh-web-code-review` 写了 `.github/pr-review-routes.json` 里并不存在的 Aa728848 自动审批人/渲染器路由、要求在被评审 checkout 里执行 `git rebase origin/dev`，却漏了 `scripts/pr-review.mjs`；`dsh-web-release` 则含有写死的 `/Users/zcl` 路径、BSD `sed -i ''`、会扫中 `shells/package.json` marker 的递归 `find` bump、暂存 git-ignored 的 `lib/` 和 `market/dist/`、早已硬关闭的 legacy 双发窗口、与 `5c0d071cf` 等已发布提交不符的分支/回流顺序，以及被 `release.yml` 实际行为推翻的说法（缺 notes 中止、publish job 跑 `market:check` 和 `lint`）。

归属与发现机制也和官方 Skill 加载器脱节。`dsh-web-community-plugin-developer` 放在 dsh-web，但命令和契约都在 `dsh-community-plugins`；它还写着设置页社区插件卡，且漏了 `pnpm community:check` 要求的入库 `index.json` 重建步骤。相比之下皮肤和宠物开发者 Skill 早已放在各自卫星仓内部（commit `4c9d58741` 中历史笔记 `2026-10-06-satellite-developer-skills` 的决策，该笔记后从活跃树清理），带 `disable-model-invocation: true` 且名称不带 `dsh-web-` 前缀。官方 `@deepseek-ai/dsh-skill-filesystem` 只扫描项目根顶层 `<projectRoot>/.agents/skills/<name>/SKILL.md`，把 `disable-model-invocation: true` 的 Skill 排除在模型目录与 `skill` 加载器之外，并监视 Skill 根目录使修改和删除无需重启 DSH 即可传播。同时 `scripts/verify-docs.mjs` 完全不扫 `.agents/skills/`，坏掉的 Skill 链接和非法 frontmatter 能通过 `pnpm docs:check`。

## Decision

dsh-web 在 `.agents/skills/` 只保留 4 个仓库 Skill，全部显式保持模型与用户名均可调用（`user-invocable: true`、`disable-model-invocation: false`），并只链接归属边界而不复述：

- [dsh-web-agent-coding](../../../skills/dsh-web-agent-coding/SKILL.md) 负责实现工作循环、工作流路由、上下文/委派/失败恢复与验证交付顺序（吸收 `dsh-web-pre-push-checks`）；合并门禁基线命令归根 `AGENTS.md`，diff 专项门禁矩阵归 [docs/development.md](../../../../docs/development.md)。
- [dsh-web-code-review](../../../skills/dsh-web-code-review/SKILL.md) 负责本地 diff、分支和 PR 的语义审查；禁止在被评审 checkout 里用 rebase/checkout/reset 改写现场，机械 PR 门禁指向 `scripts/pr-review.mjs` 与 [docs/development.md](../../../../docs/development.md)，PR 路由以 `PR_TRIAGE.md` 和 `.github/pr-review-routes.json` 为锚，任何 GitHub 写操作都须显式授权。
- [dsh-web-web-qa](../../../skills/dsh-web-web-qa/SKILL.md) 负责真实 Web GUI 验证：探针隔离规则链接 `docs/git-and-runtime-ops.md`，区分 `scripts/link-profile.mjs`（写入 `HOME/.dsh`、不读 `DSH_HOME`）与 scratch `DSH_HOME` profile 安装，写明分页 browser 工具的 `tool_activate({ namespace: 'browser' })` 激活方式，并要求多模态读图核对截图与本会话内回收启动的进程。
- [dsh-web-release](../../../skills/dsh-web-release/SKILL.md) 保留授权边界与只在主 checkout 执行政策，负责跨仓执行顺序与失败恢复，门禁块链接 [docs/publish-prep.md](../../../../docs/publish-prep.md)、发布说明格式链接 `docs/AGENTS.md`，不复述流水线内部命令清单。
- 从 `.agents/skills/` 删除 `dsh-web-documentation` 与 `dsh-web-pre-push-checks`；文档规则唯一归属 [docs/AGENTS.md](../../../../docs/AGENTS.md) 与 `docs/i18n.md`，根 `AGENTS.md` 索引直接链接它们。
- 社区插件开发者 Skill 迁入 `dsh-community-plugins`，路径为 [dsh-community-plugin-developer](https://github.com/zhu1090093659/dsh-community-plugins/blob/main/.agents/skills/dsh-community-plugin-developer/SKILL.md)，按去掉 `dsh-web-` 前缀命名并像卫星皮肤/宠物 Skill 一样设 `disable-model-invocation: true`。卫星仓 `AGENTS.md` 与 `CONTRIBUTING.md` 要求在 `pnpm community:check` 前先跑 `pnpm market-index:build`，并写明与本仓家族版本对齐的卫星精确版本发布规则。dsh-web 改经 [docs/market-and-satellites.md](../../../../docs/market-and-satellites.md) 与 [docs/plugins.md](../../../../docs/plugins.md) 路由卫星内容工作，不保留本地契约副本。
- `scripts/verify-docs.mjs` 对每个顶层 `.agents/skills/<name>/SKILL.md` bundle 校验非空发现集、官方 frontmatter 键、与目录一致的 `name`、非空 `description`、布尔调用开关及代码块外的 H1，并把每个 `SKILL.md` 纳入相对 Markdown 链接与锚点检查；该层边界写入 [docs/AGENTS.md](../../../../docs/AGENTS.md)。

发布执行事实以已发布代码和测试为准：家族包来自非递归 `walkFamilyPackages`；bump 用 Node 写 JSON 而不用 `sed -i ''`；tag 只用纯数字 `vX.Y.Z`，因为 `verify-version.mjs` 和 `release-notes.mjs` 拒绝 prerelease 后缀；bump 提交在主 checkout 落在 `dev` 上、`main` 快进到同一提交（无需回流 merge）；本地 tag 尚未创建时的 notes 草稿用 `collectNotes(process.cwd(), 'HEAD')` 生成，因为 `release-notes.mjs` 要求 git ref 已存在；策展说明文件在本地由 `test -s` 强制要求，即使主仓 `release.yml` 在缺失时会回退用原始草稿继续跑；`@linxin666/dsh-web-ui-all` 保持冻结在已弃用的 `0.3.6` 且 `LEGACY_DUAL_PUBLISH_WINDOW_OPEN = false`。`docs/publish-prep.md` 用动态遍历列出包集合，不维护手抄的 25 行版本表。非平凡改动的理由记录遵循 [Agent Notes 规则](../../README.md)。

## Testing

2026-12-31 在主 checkout（本地 `dev` 位于 `origin/dev` `43bd8efa0` 之上的 `e803831b2`）串行执行了上述合并门禁基线与本次 diff 的全部专项检查，退出码全部为 0。`verify-docs` 单测报告 12 项全部通过（含 `checkSkillMetadata` 正向与负向用例），`pnpm test:scripts` 报告 647 项测试（646 通过、1 项跳过、0 失败）。

```sh
pnpm typecheck
pnpm lint
pnpm test
pnpm test:scripts
pnpm test:standards
pnpm docs:check
pnpm i18n:check
pnpm emoji:check
pnpm build
pnpm runtime-deps:check
pnpm aggregate:check
node scripts/coverage-gate.mjs --check-inventory
pnpm market:fetch
pnpm market:build
pnpm market:check
```

`runtime-deps:check` 验证了全部 25 个已构建家族包，`aggregate:check` 通过（24 行、23 依赖），覆盖率清单与 26 个包一致；移动 `dsh-community-plugins` gitlink 后 `market:fetch`/`market:build`/`market:check` 通过，`market/dist` 报告 up to date（6333 个文件），同时 `git ls-files market/dist` 返回 0 个跟踪文件。真实门禁负向控制探针临时放入 `.agents/skills/zz-verify-docs-negative-probe/SKILL.md`（frontmatter 名与目录不符且带死链）：`node scripts/verify-docs.mjs` 以退出码 1 失败并准确报出这两条错误；删除探针后门禁恢复退出码 0 且无任何探针残留。

在 `dsh-community-plugins` 本地提交 `f63163a591c6c83e9417096af92b046838200f6f` 上，`pnpm community:check`（314 条目、281 个版本化插件）、两份脚本测试（21 项）、`pnpm typecheck`、`pnpm test`（9 项）与 `pnpm build` 全部通过，新增 `SKILL.md` 与卫星 `AGENTS.md`/`CONTRIBUTING.md` 也通过 frontmatter、相对链接与 emoji 检查。该提交经用户明确授权推送到 `zhu1090093659/dsh-community-plugins` 的 `origin/main` 并用 `git ls-remote` 核对 SHA 一致；主 checkout 在本地生成 gitlink 提交 `e803831b2f1c48607cefedca60e0e438b0a27025`，`git submodule status` 显示无 `+` 或 `-` 偏差。GitHub Actions 远端 CI 在 `dsh-community-plugins` 的 `f63163a591c6c83e9417096af92b046838200f6f` 上也以 `conclusion: success` 完成（run `52883177272`）。会话期间宿主 `<available_skills>` 实时移除了三个被删 Skill 名称并刷新了改写后的描述，全程未重启 DSH，与官方 watcher 契约一致；通过 `skill` 工具分别加载 `dsh-web-code-review`、`dsh-web-web-qa` 和 `dsh-web-release` 也全部成功，确认模型加载器可见。

## Alternatives considered

**保留全部 7 个 Skill 只修过时行。** 否决：最大缺陷类别是重复维护，`dsh-web-documentation` 转述 `docs/AGENTS.md`、pre-push 另写一份与根 `AGENTS.md`/`ci.yml` 分离的门禁清单，下次规则或门禁变化还会再次漂移。链接归属文档直接消除第二写者，而不是手工把两份副本重新对齐。

**把剩余 Skill 合成一个大 Skill 或全部塞进根 `AGENTS.md`。** 否决：评审、真机浏览器 QA 和发布触发场景、证据要求与授权等级完全不同（尤其是发布发版与外部 PR 写操作）。把运行手册放进根 `AGENTS.md` 违反 `docs/AGENTS.md` 的根文件密度规则，全部合并又破坏渐进披露。4 个模型可调入口分别对应通用开发、代码审查、GUI 验证和显式授权的发布，职责清晰。

**在主仓保留 `dsh-web-community-plugin-developer` 薄指针版，或顺手新增预设开发者 Skill。** 对前者否决：没有契约归属权的薄包装仍会产生路由漂移，并让直接在 `dsh-community-plugins` 打开的会话依旧看不到 Skill；迁入卫星仓既延续皮肤/宠物先例也符合用户明确拍板，让契约、门禁和开发者 Skill 在同一个卫星 PR 中一起版本化。不新增预设 Skill 是因为用户未要求，且 `dsh-presets` 的 `AGENTS.md` 与 `CONTRIBUTING.md` 已完整拥有该流程。

**把 `verify-docs` 链接检查扩到 `.agents/notes/` 下所有 Markdown 文件。** 作为无关范围扩张否决：大量前格式时代的旧笔记从未被机械查过链接，全量开启会把清理历史死链混进本次改动。改为检查全部 `.agents/skills/*/SKILL.md`，并对本次触碰的每个笔记三件套单独验证链接与配对哈希，在 Skill 被编辑或删除的真实风险面上给出确定性覆盖。

## Consequences

在 dsh-web 根会话中，斜杠命令 `/dsh-web-documentation`、`/dsh-web-pre-push-checks` 和 `/dsh-web-community-plugin-developer` 不再存在。文档工作直接读 `docs/AGENTS.md`（`/dsh-web-agent-coding` 也会按路由覆盖）；推送/PR/验证就绪走 `/dsh-web-agent-coding`；社区插件登记在 `dsh-community-plugins` 根会话用 `/dsh-community-plugin-developer`，或在 dsh-web 会话里由 Agent 初始化子模块后读取 `satellites/dsh-community-plugins/.agents/skills/dsh-community-plugin-developer/SKILL.md`。卫星 Skill 保持用户斜杠调用而非模型自动加载（`disable-model-invocation: true`），与 `dsh-skin-developer`、`dsh-pet-developer` 一致。

三个卫星内容开发者 Skill 由此共享同一放置与命名约定（各在所属卫星仓 `.agents/skills/`，按卫星领域命名而非 `dsh-web-`），取代 2026-10-06 决策中把社区插件 Skill 留在 dsh-web 的部分选择，同时保留其皮肤/宠物归卫星仓的决策。主仓 `AGENTS.md` 不再在宽泛的市场/Workshop 行挂某个卫星内容契约 Skill，而是指向 [docs/market-and-satellites.md](../../../../docs/market-and-satellites.md)，由后者提供完整路由表及「`market/dist/` git-ignored、由 `deploy-market.yml` 重建」的规则。

相关决策继续各自归属：[主 checkout 发版政策](2026-12-26-release-runs-in-main-checkout.md) 保留主 checkout 与干净树决策，本次同步更新了其中引用 Skill 节号与回流 merge 的事实描述；[探针隔离](2026-10-02-shared-dsh-home-probe-isolation.md) 仍是 scratch `DSH_HOME` 与临时 cwd 助手规则的事故依据；[发布 registry 完整性](2026-12-26-release-registry-integrity-and-legacy-verify.md) 仍是 registry/checkout 挂载车道与 legacy 禁绕判据的权威。本次在主仓产生的提交只提交在本地 `dev`，未经另行推送授权不会推送到 `origin/dev`。
