# dsh-web 发布准备 (Release Preparation)

## 范围

本版本统一发布 `packages/` 下由 `scripts/lib/family-packages.mjs` 发现的 25 个公开家族包；根 package.json 与 shared 私有包不发布，根的 `version` 与家族包同步 bump（git 安装仓库根别名 bundle 时，插件管理器显示的就是它）。所有家族包采用统一版本号（当前为 0.4.32），皮肤中心只随包分发 `blue-fantasy`，其余皮肤由 Workshop 按需安装。

皮肤中心、宠物、社区插件索引与预设中心已拆分为独立仓库并各自发版：`@linxin666/dsh-client-ui-skin-center`（[dsh-skins](https://github.com/zhu1090093659/dsh-skins)）、`@linxin666/dsh-pet`（[dsh-pet](https://github.com/zhu1090093659/dsh-pet)）、`@linxin666/dsh-client-ui-community-plugins`（[dsh-community-plugins](https://github.com/zhu1090093659/dsh-community-plugins)）、`@linxin666/dsh-client-ui-preset-center`（[dsh-presets](https://github.com/zhu1090093659/dsh-presets)）。本仓的聚合包按与自身版本一致的精确版本依赖它们，`satellites/` 下各 submodule 的 gitlink 固定市场站要拉取的内容。四个卫星仓与本仓发布同一个版本号：卫星先发、本仓后发，聚合包的精确依赖、锁定条目与 gitlink 随对齐一起更新；不用 caret 范围，避免旧聚合包解析到提高 DSH 下限的后续卫星版本（issue #2117）。逐步流程见 [dsh-web-release 技能](../.agents/skills/dsh-web-release/SKILL.md)。

| 目录 | npm 包 | 版本 | 发布状态 |
| --- | --- | --- | --- |
| packages/dsh-agents | @linxin666/dsh-agents | 0.4.32 | public |
| packages/dsh-agents-antigravity | @linxin666/dsh-agents-antigravity | 0.4.32 | public |
| packages/dsh-agents-claude-code | @linxin666/dsh-agents-claude-code | 0.4.32 | public |
| packages/dsh-agents-codex | @linxin666/dsh-agents-codex | 0.4.32 | public |
| packages/dsh-agents-kimi-code | @linxin666/dsh-agents-kimi-code | 0.4.32 | public |
| packages/dsh-browser-view | @linxin666/dsh-client-ui-browser-view | 0.4.32 | public |
| packages/dsh-diagrams | @linxin666/dsh-client-ui-diagrams | 0.4.32 | public |
| packages/dsh-i18n | @linxin666/dsh-i18n | 0.4.32 | public |
| packages/dsh-liangshen | @linxin666/dsh-liangshen | 0.4.32 | public |
| packages/dsh-market | @linxin666/dsh-client-ui-market | 0.4.32 | public |
| packages/dsh-plugin-manager | @linxin666/dsh-client-ui-plugin-manager | 0.4.32 | public |
| packages/dsh-remote-bridge | @linxin666/dsh-remote-bridge | 0.4.32 | public |
| packages/dsh-session-archive | @linxin666/dsh-session-archive | 0.4.32 | public |
| packages/dsh-session-id | @linxin666/dsh-client-ui-session-id | 0.4.32 | public |
| packages/dsh-skill-explorer | @linxin666/dsh-client-ui-skill-explorer | 0.4.32 | public |
| packages/dsh-ssh | @linxin666/dsh-ssh | 0.4.32 | public |
| packages/dsh-task-board | @linxin666/dsh-client-ui-task-board | 0.4.32 | public |
| packages/dsh-task-board-github | @linxin666/dsh-client-ui-task-board-github | 0.4.32 | public |
| packages/dsh-task-board-remote | @linxin666/dsh-task-board-remote | 0.4.32 | public |
| packages/dsh-task-board-ssh | @linxin666/dsh-client-ui-task-board-ssh | 0.4.32 | public |
| packages/dsh-task-board-team | @linxin666/dsh-client-ui-task-board-team | 0.4.32 | public |
| packages/dsh-usage | @linxin666/dsh-usage | 0.4.32 | public |
| packages/dsh-web-all | @linxin666/dsh-web-all | 0.4.32 | public |
| packages/dsh-win-bash | @linxin666/dsh-win-bash | 0.4.32 | public |
| packages/dsh-web-settings | @linxin666/dsh-client-ui-web-ui-settings | 0.4.32 | public |

## 外部依赖与迁移说明

- 无外部第三方聚合依赖：聚合包 `dsh-web-all` 不在 `aggregate.yml` 中内置任何外部第三方 npm 插件；社区插件（如 `dsh-better-sidebar` 等）均通过「设置 → 社区插件」或 `dsh plugin add` 按需安装。
- 历史聚合包命名迁移：从 `@linxin666/dsh-web-ui-all` 向 `@linxin666/dsh-web-all` 的迁移已在 0.3.3 完成并弃用旧包名，当前统一发布 `@linxin666/dsh-web-all`。
- 自更新组件移除：`dsh-update`（`@linxin666/dsh-update`）已整包删除（2026-11-06），不再随本仓发布；注册表上保留的最后版本 `0.4.15` 仍可解析且未标记弃用；需要弃用时由包所有者执行 `npm deprecate @linxin666/dsh-update`。插件更新的能力由 DSH 0.2.2-rc.1 起的官方插件页版本检查承担，聚合侧只留 `update` tombstone 子路径与 `retiredPlugins` 登记。
- 远程访问组件移除：`dsh-remote-web-ui`（`@linxin666/dsh-remote-web-ui`）已整包删除，不再随本仓发布；浏览器远程登录与配对审批由 DSH 0.2.3-alpha.2 官方 `@deepseek-ai/dsh-client-remote-connection` 承接，公网与局域网接入栈（中继与隧道）由 `@linxin666/dsh-remote-bridge` 承接，聚合侧仅保留 `remote-web-ui` tombstone 子路径与 `retiredPlugins` 静默 no-op 登记。
- 消息编辑组件移除：`dsh-message-edit`（`@linxin666/dsh-client-ui-message-edit`）已整包删除（2026-11-14），不再随本仓发布；消息编辑与分支重发能力不再提供。该包没有设置项、持久化格式或线协议字段，删除不涉及用户迁移。

## 兼容性边界

所有 `web-ui-*` bundle id、`dsh-web-ui-market`、`/api/dsh-web-ui-settings` 与 `dsh-web-ui-settings-proxy-token` 请求头保持冻结。旧聚合包迁移由插件管理器的更新路径经共享映射执行。皮肤中心对当前工坊安装保持来源验证路径，仅当已安装 manifest 与钩子字节匹配审查通过的生成标识时才恢复预置钩子效果；该门禁已随皮肤中心迁至 dsh-skins 仓。创意工坊目录包含声明式 `whalechan-harness` 皮肤（本地 CC BY-NC-SA 4.0 资产，无执行钩子），其细粒度生成类选择器作为明确记录的前端重新构建兼容性边界保留。

本版本具有全新安装、单元迁移与 Linux CI 挂载证据。

## 发布检查门禁

```sh
pnpm build
pnpm sync-shared:check
pnpm typecheck
pnpm lint
pnpm test
pnpm test:standards
pnpm test:scripts
pnpm aggregate:check
pnpm runtime-deps:check
pnpm docs:check
pnpm i18n:check
pnpm emoji:check
pnpm market:fetch
pnpm market:build
pnpm market:check
pnpm libs:check
node scripts/verify-version.mjs 0.4.32
```

CI 与发布挂载冒烟测试挂载目标为 `@deepseek-ai/dsh@0.3.0-rc.4`，与家族包通过 `dsh.engines.dsh >=0.3.0-rc.4` 声明的最低宿主版本一致。
