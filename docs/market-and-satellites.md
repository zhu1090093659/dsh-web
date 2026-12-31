# 创意工坊、市场站与卫星仓工作流（market-and-satellites）

本文归属 `satellites/` 四个卫星子模块、创意工坊（`dsh-market`）以及 `dsh-market.com` 市场站的构建、校验与部署细则；全局红线见根 [AGENTS.md](../AGENTS.md)，架构全景见 [architecture.md](architecture.md)。

## 卫星仓与 Workshop 职责划分

四个独立仓库通过 `satellites/` 下的 git submodule 挂载，同时作为已发布 npm 包被 `packages/dsh-web-all` 按精确版本消费（发版顺序见 [publish-prep.md](publish-prep.md)）：

| 仓库 / 包 | 职责与数据目录 | 市场输入路径 |
| --- | --- | --- |
| `dsh-market`（仓内包） | 创意工坊商店卡：挂载于 `webUiExtensions`（`Web 扩展 -> 创意工坊`，独立安装时回落为 `settings.section` id `dsh-workshop`），浏览 `dsh-market.com` 清单并一键安装资产；声明 `dsh-workshop.panel` 子槽 | — |
| `satellites/dsh-skins` | 皮肤中心：仅随 npm 包分发 `skins/blue-fantasy`，其余皮肤按需安装到 `$DSH_HOME/skins/<id>/`；独立注册已安装页 | `skins/` |
| `satellites/dsh-pet` | 桌面宠物：独立注册已安装页，资产与语音配置落盘 `$DSH_HOME/pets/` | `assets/` |
| `satellites/dsh-presets` | 社区预设中心：管理惰性库 `$DSH_HOME/agent-presets/<id>/`、启停到 `$DSH_HOME/.agent-presets/<id>/`，并向 `dsh-workshop.panel` 注册 Presets 面板 | `presets/` |
| `satellites/dsh-community-plugins` | 社区插件索引数据源（`community.json`），派生 `manifest/plugins.json` 与 Format 1 官方插件市场索引 `manifest/plugin-market-index.json`；保留惰性 cordis 行 | `.` |

## 内容贡献与卫星 Skill 路由

四类内容贡献的实现与契约都归各自卫星仓，PR 开在卫星仓而不是本仓；本仓只消费它们发布的 npm 包和 gitlink 固定的市场输入内容。

| 内容类别 | 卫星仓与契约归属 | 卫星仓开发者 Skill / 入口 |
| --- | --- | --- |
| 皮肤（`skins/<id>/`） | [dsh-skins](https://github.com/zhu1090093659/dsh-skins)（[AGENTS.md](https://github.com/zhu1090093659/dsh-skins/blob/main/AGENTS.md)、[CONTRIBUTING.md](https://github.com/zhu1090093659/dsh-skins/blob/main/CONTRIBUTING.md)） | [dsh-skin-developer](https://github.com/zhu1090093659/dsh-skins/blob/main/.agents/skills/dsh-skin-developer/SKILL.md)（本地 `satellites/dsh-skins/.agents/skills/dsh-skin-developer/SKILL.md`） |
| 宠物（`assets/<id>/`） | [dsh-pet](https://github.com/zhu1090093659/dsh-pet)（[AGENTS.md](https://github.com/zhu1090093659/dsh-pet/blob/main/AGENTS.md)、[CONTRIBUTING.md](https://github.com/zhu1090093659/dsh-pet/blob/main/CONTRIBUTING.md)） | [dsh-pet-developer](https://github.com/zhu1090093659/dsh-pet/blob/main/.agents/skills/dsh-pet-developer/SKILL.md)（本地 `satellites/dsh-pet/.agents/skills/dsh-pet-developer/SKILL.md`） |
| 社区插件索引（`community.json`） | [dsh-community-plugins](https://github.com/zhu1090093659/dsh-community-plugins)（[AGENTS.md](https://github.com/zhu1090093659/dsh-community-plugins/blob/main/AGENTS.md)、[CONTRIBUTING.md](https://github.com/zhu1090093659/dsh-community-plugins/blob/main/CONTRIBUTING.md)） | [dsh-community-plugin-developer](https://github.com/zhu1090093659/dsh-community-plugins/blob/main/.agents/skills/dsh-community-plugin-developer/SKILL.md)（本地 `satellites/dsh-community-plugins/.agents/skills/dsh-community-plugin-developer/SKILL.md`）；本仓侧消费规则见 [plugins.md](plugins.md)「社区插件索引登记」 |
| 预设（`presets/<id>/`） | [dsh-presets](https://github.com/zhu1090093659/dsh-presets)（[AGENTS.md](https://github.com/zhu1090093659/dsh-presets/blob/main/AGENTS.md)、[CONTRIBUTING.md](https://github.com/zhu1090093659/dsh-presets/blob/main/CONTRIBUTING.md)） | 该仓未设开发者 Skill，直接读 `AGENTS.md`、`CONTRIBUTING.md` 与 `presets/README.md` |

**卫星 Skill 的发现与加载**：依据官方 `@deepseek-ai/dsh-skill-filesystem` 契约，DSH 只扫描项目根 `.agents/skills` 的顶层 `<name>/SKILL.md`，**不会从 dsh-web 根会话自动发现 `satellites/*/.agents/skills/` 下的嵌套 Skill**；上述三个卫星开发者 Skill 还都设置了 `disable-model-invocation: true`，即使在卫星仓被发现，也只在用户命令菜单暴露 `/dsh-skin-developer`、`/dsh-pet-developer`、`/dsh-community-plugin-developer`，不进入模型 `skill` 工具目录。因此：在卫星仓根会话里由用户斜杠调用或 Agent 按 `AGENTS.md` 指引处理；在 dsh-web 根会话里做卫星内容工作时，先 `git submodule update --init satellites/<repo>`，再用 `read` 按上表本地路径读取该 `SKILL.md` 和卫星仓 `AGENTS.md`/`CONTRIBUTING.md`。主仓 `.agents/skills/` 只保留主仓工作流与通用方法，不复制卫星内容契约。

**本仓 `market/dist` 与部署规则**：以本文件、[docs/engineering-invariants.md](engineering-invariants.md) 第 5 节和 [.github/workflows/deploy-market.yml](../.github/workflows/deploy-market.yml) 为准。`market/dist/` git-ignored 不入库，部署车道在 runner 上构建 `market/shell`、拉取 pinned 输入、生成 `market/dist`、跑 `pnpm market:check && pnpm test:scripts` 后部署。执行本仓市场任务时不把 `market/dist` 加入提交，也不要求本地 `market/dist` 与远端线上字节逐字节相同（线上产物由部署车道的 runner 构建）。

## Submodule 钉版与 gitlink 推送顺序

- 本仓只记录四个 submodule 的 gitlink 提交 SHA，[market-inputs.lock.json](../market-inputs.lock.json) 将每份市场输入映射到对应 submodule 及其内容目录。
- 未初始化 submodule 的克隆可直接通过 `pnpm market:fetch` 按 gitlink SHA 下载 tarball 构建市场；需要就地修改内容时执行 `git submodule update --init satellites/<repo>`，并在该目录切到 `main` 与运行 `pnpm install`（完整贡献流程见 [CONTRIBUTING.md](../CONTRIBUTING.md)）。
- 使用 `node scripts/link-profile.mjs` 可将本仓包与已构建且版本匹配的本地卫星包一并链接进本地 DSH profile。
- **推送顺序铁律**：推送 `satellites/` gitlink 前，该 SHA 必须已存在于对应卫星仓的远程分支——先执行 `git -C satellites/<repo> push origin main`，再在本仓提交并推送 gitlink。否则本地因直接复制工作树掩盖问题，全新克隆与 CI 按 SHA 拉取 tarball 会返回 `HTTP 404`。
- 安装推送守卫 [scripts/git-pre-push-gitlinks.sh](../scripts/git-pre-push-gitlinks.sh) 可在 push 前自动拦截未推送的 gitlink；与 origin 守卫的串联写法见脚本头部，设计取舍见 [gitlink 推送守卫](../.agents/notes/implemented/process/2026-10-20-gitlink-push-guard.md)。

## 市场目录结构与构建顺序

`market/` 组成：`src/`（手写静态站源码）、`shell/`（vendored 浏览器端 WebDsh 试穿壳，其 `dist/` git-ignored）、`dist/`（由 `scripts/market-build` 确定性生成且 **git-ignored**，含 `tryon/`、`tryon-assets/` 与 `manifest/plugin-market-index.json`）、`telemetry-view/`（静态遥测仪表盘）、`worker/`（Cloudflare Workers 边缘 API 与 D1 迁移）。

```sh
# 1. 构建试穿壳（可选；market/shell/dist git-ignored）
npm install --prefix market/shell --legacy-peer-deps --no-audit --no-fund
npm run build --prefix market/shell

# 2. 物化钉扎输入（.market-inputs/）
pnpm market:fetch          # 按 gitlink SHA 物化（就地复制或拉 tarball）
pnpm market:fetch --local  # 仅本地预览：读取离开 gitlink 的子模块工作树

# 3. 生成与校验 market/dist（git-ignored，不提交入库）
pnpm market:build          # 复制 tryon/，用 Skin Center transformSkinCss 派生 tryon-assets/ 与 manifests
pnpm market:check          # 零拷贝对比 pinned 输入；缺 market/shell/dist 时按 hash 清单核对 tryon/

# 4. 部署与部署后资产核验
pnpm deploy:market         # 等价 node scripts/deploy-market（校验 dist、应用 D1 迁移、部署 Worker）
pnpm market:verify         # 按 manifest 逐条核对线上 ASSETS 字节（需 MARKET_ATTEST_SECRET）
```

`.github/workflows/deploy-market.yml` 在每次部署时执行 `pnpm sync-shared`、构建 `market/shell`、拉取 pinned 输入、生成并校验 `market/dist`，再部署 Worker。

## 使用统计赞助配置

`market/src/usage-partner.json` 是使用统计赞助横幅的投放事实源，构建后由 `https://dsh-market.com/usage-partner.json` 以 `Cache-Control: no-store` 提供。`version` 为数字 `1`，`enabled` 为布尔投放开关，`startsAt` 与 `endsAt` 使用 `YYYY-MM-DDTHH:MM:SS` 加 `Z` 或 `±HH:MM` 的格式，可附 1 至 3 位毫秒；`T`/`Z` 必须大写，偏移不得超过 14 小时。窗口采用 `[startsAt, endsAt)` 半开区间，格式错误或起止倒置均按不展示处理。

修改后运行 `pnpm market:build` 与 `node --test scripts/market-layout.test.mjs` 检查产物及其解析契约，再通过 `pnpm deploy:market` 部署。发布读取该配置的插件版本前，必须先部署并验证 JSON；受支持版本的存续期内不得删除该 URL，否则插件会按失败隐藏处理。插件的展示、失败隐藏与旧版本限制见 [使用统计包用户契约](../packages/dsh-usage/README.zh.md)。

推送 `dev` 且改动命中市场部署工作流的路径过滤时，`Deploy Market` 会自动部署生产环境。手动部署必须基于同一条 `dev` 的同一提交，不能用旧 checkout 覆盖较新的线上配置。部署后运行 `curl --fail --silent --show-error -D - https://dsh-market.com/usage-partner.json`，核对 HTTP 200、预期 JSON 与 `Cache-Control: no-store`；`pnpm market:verify` 只核验皮肤和宠物资产，不覆盖此 JSON 或响应头。

## 市场 API 信任边界

- 客户端自报请求头（例如 `x-dsh-market-client`）**不是**信任边界，服务端不得据此放行写操作或豁免限流。
- 匿名点赞与安装写入必须保持 Turnstile 门控，并通过单次 D1 batch 写入。
- 写接口必须按真实 UTF-8 字节上限读取并拒绝非 plain-object JSON（如 `null` / 数组）；资产路由逐段解码并拒绝路径穿越。
