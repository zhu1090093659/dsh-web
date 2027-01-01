# dsh-web 发布准备 (Release Preparation)

## 范围

本仓统一发布 `packages/` 下由 [family-packages.mjs](../scripts/lib/family-packages.mjs) 的 `walkFamilyPackages` 发现的全部非 private 家族包；根 `package.json`（`private`）与 `shared` 不发布，但根的 `version` 与全部家族包同步 bump（git 安装仓库根别名 bundle 时，插件管理器显示的就是它）。所有家族包使用同一个 `X.Y.Z` 版本号，具体包目录、包名、当前版本与数量以实时遍历和 `package.json` 为准，不在本文手抄维护版本表。皮肤中心 npm 包只随附 `blue-fantasy`，其余皮肤由 Workshop 按需安装。

皮肤中心、宠物、社区插件索引与预设中心归四个独立卫星仓维护：`@linxin666/dsh-client-ui-skin-center`（[dsh-skins](https://github.com/zhu1090093659/dsh-skins)）、`@linxin666/dsh-pet`（[dsh-pet](https://github.com/zhu1090093659/dsh-pet)）、`@linxin666/dsh-client-ui-community-plugins`（[dsh-community-plugins](https://github.com/zhu1090093659/dsh-community-plugins)）、`@linxin666/dsh-client-ui-preset-center`（[dsh-presets](https://github.com/zhu1090093659/dsh-presets)）。聚合包以与自身版本相等的精确 semver 依赖这四个已发布 npm 包（`rows:` 外部行，契约与测试见 [packages/dsh-web-all/AGENTS.md](../packages/dsh-web-all/AGENTS.md) 与 [satellite-rows.spec.ts](../packages/dsh-web-all/tests/satellite-rows.spec.ts)），市场内容按 `satellites/` 下 submodule 的 gitlink 钉版拉取。发版顺序为卫星同版本先发、本仓后对齐精确依赖/锁文件/gitlink 后发。完整分步执行、提交/tag/恢复命令见 [dsh-web-release 技能](../.agents/skills/dsh-web-release/SKILL.md)。

实时列出全部家族包清单路径（与 `verify-version.mjs` 同一遍历源）：

```sh
node --input-type=module -e "import { walkFamilyPackages } from './scripts/lib/family-packages.mjs'; for (const { pkgPath } of walkFamilyPackages(process.cwd())) console.log(pkgPath)"
```

## 外部依赖与迁移说明

- 无外部第三方聚合依赖：聚合包 `dsh-web-all` 不在 `aggregate.yml` 中内置任何外部第三方 npm 插件；社区插件（如 `dsh-better-sidebar` 等）通过创意工坊插件目录、官方 `Plugins -> Discover`（仅限带精确 `npm` + `version` 的条目）或 `dsh plugin add` 按需安装（登记与入口边界见 [plugins.md](plugins.md)「社区插件索引登记」）。
- 旧聚合包身份与冻结状态：只发布 `@linxin666/dsh-web-all`。`@linxin666/dsh-web-ui-all` 已冻结在已弃用的 `0.3.6`（`scripts/publish-legacy-aggregate.mjs` 的 `LEGACY_DUAL_PUBLISH_WINDOW_OPEN = false` 硬关闭双发窗口，常规发布不双发旧包也不改其弃用状态）；旧 profile 的迁移映射归 [legacy-migration.ts](../packages/dsh-plugin-manager/src/host/legacy-migration.ts) 与插件管理器更新路径，挂载冒烟里的 legacy 验证见下文。
- 自更新组件移除：`dsh-update`（`@linxin666/dsh-update`）已整包删除（2026-11-06），不再随本仓发布；注册表上保留的最后版本 `0.4.15` 仍可解析且未标记弃用；需要弃用时由包所有者执行 `npm deprecate @linxin666/dsh-update`。插件更新的能力由 DSH 0.2.2-rc.1 起的官方插件页版本检查承担，聚合侧只留 `update` tombstone 子路径与 `retiredPlugins` 登记。
- 远程访问组件移除：`dsh-remote-web-ui`（`@linxin666/dsh-remote-web-ui`）已整包删除，不再随本仓发布；浏览器远程登录与配对审批由 DSH 0.2.3-alpha.2 官方 `@deepseek-ai/dsh-client-remote-connection` 承接，公网与局域网接入栈（中继与隧道）由 `@linxin666/dsh-remote-bridge` 承接，聚合侧仅保留 `remote-web-ui` tombstone 子路径与 `retiredPlugins` 静默 no-op 登记。
- 消息编辑组件移除：`dsh-message-edit`（`@linxin666/dsh-client-ui-message-edit`）已整包删除（2026-11-14），不再随本仓发布；消息编辑与分支重发能力不再提供。该包没有设置项、持久化格式或线协议字段，删除不涉及用户迁移。

## 兼容性边界

所有 `web-ui-*` bundle id、`dsh-web-ui-market`、`/api/dsh-web-ui-settings` 与 `dsh-web-ui-settings-proxy-token` 请求头保持冻结。旧聚合包迁移由插件管理器的更新路径经共享映射执行。皮肤中心对当前工坊安装保持来源验证路径，仅当已安装 manifest 与钩子字节匹配审查通过的生成标识时才恢复预置钩子效果；该门禁已随皮肤中心迁至 dsh-skins 仓。创意工坊目录包含声明式 `whalechan-harness` 皮肤（本地 CC BY-NC-SA 4.0 资产，无执行钩子），其细粒度生成类选择器作为明确记录的前端重新构建兼容性边界保留。

本版本具有全新安装、单元迁移与 Linux CI 挂载证据。

## 发布检查门禁

打 tag 前在主 checkout 工作树已提交发版 bump 后执行以下门禁（`TARGET_VERSION` 改为目标纯三段 `X.Y.Z`）。若本地已有物化的 `sync-shared` 副本，先在最前面单独跑一次 `pnpm sync-shared:check` 确认无手改（干净克隆尚未物化副本时跳过此预检，由下面的 `pnpm build` 物化）：

```sh
TARGET_VERSION=X.Y.Z   # 替换为目标纯三段版本 X.Y.Z
pnpm build
pnpm typecheck
pnpm lint
pnpm test
pnpm test:scripts
pnpm test:standards
pnpm docs:check
pnpm i18n:check
pnpm emoji:check
pnpm aggregate:check
pnpm runtime-deps:check
node scripts/coverage-gate.mjs --check-inventory
pnpm market:fetch
pnpm market:build
pnpm market:check
test -s "docs/release-notes/v$TARGET_VERSION.md"
node scripts/verify-version.mjs "$TARGET_VERSION"
```

本地门禁与 CI 的差异必须知情补齐：[.github/workflows/release.yml](../.github/workflows/release.yml) 的 `publish` job 跑 `typecheck`、`build`、`test`、`test:scripts`、`aggregate:check`、`runtime-deps:check`、`emoji:check`、`test:standards`、`i18n:check` 与 `verify-version.mjs`，**不在发布 job 内重复跑 `lint`、`docs:check` 和 `market:check`**，所以本地缺了它们就没有别处替查。`market:check` 要求先按 pinned gitlink 跑 `market:fetch` 物化 `.market-inputs` 再 `market:build`（`--local` 缓存会被 `market:check` 拒绝）；`lib/` 与 `market/dist/` 均为 git-ignored 产物，不入库。

发布说明本地硬门禁：主仓 `release.yml` 优先采用已提交的 `docs/release-notes/<tag>.md`，**缺失时回退执行 `scripts/release-notes.mjs` 继续发布而不报错**；该脚本输出只是带 scope 标签的提交标题清单，不符合 [AGENTS.md](AGENTS.md) 的发布说明格式，因此本地用 `test -s` 强制要求策展说明已写好，并在打 tag 前按「发布说明」规范核对。四个卫星仓的 `release.yml` 对缺失 `docs/release-notes/$TAG.md` 直接失败，卫星发版门禁见各仓 `release.yml` 与 `AGENTS.md`。

CI 与发布挂载冒烟的宿主 CLI 版本由 [ci.yml](../.github/workflows/ci.yml) 与 [release.yml](../.github/workflows/release.yml) 的 `DSH_CLI_VERSION` 共同 pin（两处必须一致），且必须与所有家族包 `dsh.engines.dsh` 声明的最低宿主版本一致（由 `scripts/family-dsh-engines.test.mjs` 校验）。

### Registry 发布后核对与挂载验证

`scripts/verify-registry.mjs <version>` 在重试预算内对每个非 private 家族包同时校验四项：packument `dist-tags.latest` 是合法 semver 且不早于目标版本（并发更新的新版本允许存在，旧版本占据 feed 判为失败）；版本文档 `<registry>/<name>/<version>` 返回 200 且 `name`/`version` 匹配；带 `Cache-Control: no-cache` 下载的 `dist.tarball` 字节匹配 SRI `dist.integrity`（校验算法与摘要字节长度）及存在的 `dist.shasum`，响应体字节数匹配 `Content-Length`；tar 普通文件字节总和等于 `dist.unpackedSize`、条目数与 `dist.fileCount` 口径一致、内嵌 `package.json` 的 `name`/`version` 匹配且声明的 `dsh.bundle.patch` 文件在包内。冻结的 legacy 聚合包 `@linxin666/dsh-web-ui-all` 按其自身 `dist-tags.latest` 做同样的 tarball 与 manifest 校验，并断言 `dsh.migrate.to` 指向 `@linxin666/dsh-web-all`；完整决策与兼容边界见 [release-registry-integrity-and-legacy-verify](../.agents/notes/implemented/process/2026-12-26-release-registry-integrity-and-legacy-verify.md)。

`scripts/e2e-mount.sh` 按 `FAMILY_TGZS_DIR` 区分两个明确意图，线上包缺失时不自动回退。`FAMILY_TGZS_DIR` 为空为 registry intent：`release.yml` 的 `verify-release` 在 `NPM_PUBLISH_ENABLED == 'true'` 时执行 `Mount + headless-render smoke (registry)` 步骤（`if: env.NPM_PUBLISH_ENABLED == 'true'`，传 `RELEASE_VERSION` 为 tag 版本、不设 `FAMILY_TGZS_DIR`，且不运行 `Build` 或 `Pack family tarballs` 步骤），本地脚本缺省取线上 `dist-tags.latest`；脚本在两个互相隔离的 scratch home 里从 registry 真装 `@linxin666/dsh-web-all@<version>` 验证全新安装，并处理线上 `@linxin666/dsh-web-ui-all` 与迁移到线上目标版本的路径，两个 profile 都跑 `--dump-config`、启动真实 `dsh web`、Playwright 无头渲染与宿主日志检查，期间不打包 checkout 聚合包也不改写依赖。

非空 `FAMILY_TGZS_DIR` 为 checkout intent：`release.yml` 的 `verify-release` 在 `NPM_PUBLISH_ENABLED != 'true'`（GitHub-Release-only）时执行 checkout lane（运行同样按 `if: env.NPM_PUBLISH_ENABLED != 'true'` 门控的 `Build checkout packages (npm publish disabled)` 与 `Pack family tarballs from this checkout` 步骤，先 `pnpm build` 再把 `packages/dsh-*` tarball 打进 `$RUNNER_TEMP/family-tgzs`），CI `plugin-mount` 也以相同顺序构建、打包家族 tarball 并设置 `FAMILY_TGZS_DIR`；脚本在该 lane 下只打包 checkout 聚合包，经 `scripts/e2e-mount-rewrite --family-dir` 把 workspace 家族依赖改写为这些本地 tarball（卫星等外部 `@linxin666` 依赖仍走 registry），缺 workspace tarball 直接失败。registry smoke 与 checkout smoke 两条路径通过后都会执行 `Create GitHub Release`（该步骤不按 `NPM_PUBLISH_ENABLED` 跳过）。

legacy lane 先硬校验线上 legacy tarball 的 integrity/coverage/`dsh.migrate.to`，再尝试官方 CLI `dsh plugin add`：成功时按官方 remove/add 与 bundle 位置替换完成迁移；被拒绝时按判据分类（日志含 `dsh: installation rejected:` 判为 `compatibility-gate`，否则含 `ERR_PNPM_EXECUTOR_LIFECYCLE_SCRIPT_FAILED` 或 `InvalidArgumentError: invalid onError method` 判为 `native-lifecycle-failed`，其余非零退出判为 `cli-exit-nonzero`），同时打印最多 20 行去重根因匹配行与日志尾部 60 行，不改版本、不剥离代理环境、不使用 `--ignore-scripts` 或 `allow-version` 绕过，随后丢弃一次性 scratch 子 profile 并在干净子 profile 中安装线上目标版本完成迁移后验证。冻结的 legacy `0.3.6` 在钉版 `dsh 0.3.0-rc.4` 与本机 `dsh 0.4.0-alpha.1` 上即使 `node-pty` 原生构建成功也会被运行时兼容门拒绝；`node-pty@1.1.0` 报 `invalid onError method` 只是 Node 26、代理环境变量与冷 node-gyp headers 缓存叠加时的下载层条件失败，完整调用链、实测矩阵与判据见 [release-registry-integrity-and-legacy-verify](../.agents/notes/implemented/process/2026-12-26-release-registry-integrity-and-legacy-verify.md#measured-environment-evidence)。
