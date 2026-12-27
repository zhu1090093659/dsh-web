# AGENTS.md — 包级规则（packages/）

本层规则补充根 [AGENTS.md](../AGENTS.md) 的全局约定，适用于 `packages/` 下所有
插件包与皮肤包。新建或修改包前先读本文件；包特有规则写在该包自己的
`AGENTS.md`。

## 包形态

- **独立 cordis bundle 包**：`"type": "module"`，node `^24.22.3 || >=26.13.1`，
  `"dsh": { "bundle": { "patch": "./cordis.patch.yml" } }` 声明 bundle 激活；
  `dsh.client` 声明浏览器半区注入与 `platform: "web"`（形态参照
  `packages/dsh-task-board/`）。
- **聚合包 id 命名空间**：聚合生成器把子插件行 id 统一改为 `web-ui-*`（剥掉子包 `ui-` 前缀），
  与独立包安装共存，不再触发 loader 的 duplicate entry id；生成文件勿手改。host 半区经
  `shared/host/mount-once.ts`（sync-shared 同步副本）防重：同一插件双源加载时只注册一次，
  第二个来源为空操作，浏览器半区由官方 client 模块系统按包名去重。
- **行 id 属于 loader 的全局 id 空间**：同一 id 只挂载一个插件，后来者胜且**不报错**；官方
  bundle（`@deepseek-ai/dsh-base` / `dsh-web-app` 等）已占用其中一批 id，独立包不得复用，
  重叠会让官方行被静默丢弃、其宿主 UI 一并消失
  （[#1794](https://github.com/zhu1090093659/dsh-web/issues/1794)）。行的 `name` 必须恰好等于
  包名：官方 `dsh-client-modules` 只把浏览器半区挂在说明符等于包名的那一行上（聚合家族行的
  子路径 `name` 只挂 host 半区）。独立行改名时聚合行 id 与家族子路径不得跟着动，用聚合清单的
  `familyIds:` 映射解耦（见 [dsh-web-all/AGENTS.md](dsh-web-all/AGENTS.md)）。官方行 id 名册快照
  与该包现状由 `packages/dsh-plugin-manager/tests/bundle-row-id.spec.ts` 固定，升级 SDK cohort
  时比对该文件头刷新。
- **host / client 半区分层**：`src/index.ts` 是 host 半区（运行在 dsh host 进程），
  `src/client/` 是 browser 半区（Web GUI 侧），`src/core/` 是两侧共享的纯逻辑
  （两侧 program 都编译）。新增源码文件必须落在三个区之一。
- **exports 约定**：包内 `exports` 提供 `.`（host）与 `./client`（浏览器半区）；
  `./src/*` 用于测试引用。UI 类包按惯例 `@linxin666/dsh-client-ui-*` 命名。

## SDK 与构建约束

- **只基于官方 NPM SDK**：类型来自 `@deepseek-ai/*` devDependencies（node_modules
  解析）；peerDependencies 声明运行时注入的服务，其中宿主本体固定声明
  `"@deepseek-ai/dsh": ">=<cohort>"`，与 `dsh.engines.dsh` 下限同源、随 cohort 同步
  （门禁 `scripts/family-dsh-engines.test.mjs`）；禁止 tsconfig 指向任何 DSH 源码
  checkout。
- **宿主核包不进 `dependencies`**：`@deepseek-ai/dsh` 与 `@deepseek-ai/dsh-*` 只写
  `devDependencies`（类型与 host 半区的值导入），运行时那一份一律由宿主提供。插件管理器
  会把这个段装进用户 profile，且 profile 副本优先于宿主加载，于是预发布范围就成了用户没
  点过的版本开关：`^0.2.2-rc.1` 等于 `>=0.2.2-rc.1 <0.3.0-0`，下一个 rc 照样满足，
  宿主 0.2.2-rc.1 上装进 rc.2 会让 `sessionProjections` 注册失败、`agent-loop` 无法激活
  并拖垮整套插件（[#1966](https://github.com/zhu1090093659/dsh-web/issues/1966)，门禁
  `scripts/family-host-dependencies.test.mjs`）。`@deepseek-ai/schemastery` /
  `@deepseek-ai/cordis` 是普通库，不受此限。
- **共享构建预设**：所有 tsdown 包 import `shared/tsdown.client.ts`，禁止复制到
  包内；tsconfig 分层（solution + host/client 各自 program，参照
  `dsh-task-board`）。
- **运行时共享模块**：settings 卡三件套、`dsh-home`、`mount-once`、`http`、`loopback`、`pair-access`、`connection-trust`、`body-mutations`、`telemetry`、`main-session`、`tool-surface` 等家族共享模块的事实源在 `shared/`（权威清单是 `scripts/sync-shared.mjs` 的 manifest）。包内同名同步副本与 `lib/` 构建产物均为 git-ignored，在 `pnpm build` / `typecheck` / `test` 前自动增量物化（带 generated 头注释，禁止手改；改 `shared/` 后运行 `pnpm sync-shared`，`test:scripts` 含 drift 门禁）。只被一个包使用的模块归该包所有，不进 `shared/`。
- **浏览器 bundle 纯度门**：`@deepseek-ai/*` 的值导入仅允许
  [平台种子表](../shared/web-platform.ts)成员，其余只能 type-only 导入。
  跨插件协作走 cordis 服务
  （`ctx.slots` / `ctx.sessions` / `ctx.workspaces`）或 slot，不走 value import。
- **样式**：CSS Modules（`*.module.css`）经 `shared/tsdown.client.ts` 由 lightningcss
  以 `[hash]_[local]` 模式编译，并经 `window.__ModuleLoader__.load` 的
  `meta: () => ({ stylesheets })` 契约注册进官方 `DocumentStyles`（不再在 `factory` 内手工
  往 DOM 注入 `<style>`）；不引入 UI 框架样式库。填充主按钮一律用主按钮三件套
  （`--dsw-alias-button-primary-fill` / `--dsw-alias-button-primary-hover` /
  `--dsw-alias-label-primary-foreground`，明暗两组），不得把
  `--dsw-alias-brand-primary` 当填充色（官方主题下它与前景同值，会出现
  黑底黑字/白底白字），契约见
  [primary-action-tokens-v1.md](https://github.com/zhu1090093659/dsh-skins/blob/main/contracts/primary-action-tokens-v1.md)（契约随皮肤中心迁至 dsh-skins 仓）。
- **说明文字收敛**：在常驻说明与 `HelpHint` 之间按阅读场景取舍，不搞一刀切：字段级规则、格式、机制说明放进标签旁共享 `HelpHint`（事实源 [`shared/client/settings/HelpHint.tsx`](../shared/client/settings/HelpHint.tsx)，由 `sync-shared.mjs` 分发到 16 个客户端包，禁止手改副本），行下只保留校验错误，不再新增字段下方常驻 hint 段落；而卡片头/子卡头/分组的短副标题保留一行内联（嵌套子卡单行省略并以原生 `title` 给全文），不在卡头标题旁再缀 `?`，避免折叠态失去内容预览又满屏问号。正在操作时的场景提示（如日历选日提示、配对入口说明）、空面板唯一一句短引导、校验/错误、加载/连接/停用/DNT 等动态状态、控件禁用或不可用原因（如 `hostMissing`、`note.remoteInstall`、`wrapperSettingsHint`）、危险确认/重启说明与当前权限风险告警、数据条目简介（预设简介、商品简介、皮肤 tagline）与导航引导入口描述也保留正文。同一句说明进了 `HelpHint` 就不再在正文重复出现。`HelpHint` 必须与 `<label>` / `<button>` 平级（不得嵌套进 `<label>`、`<button>`、`<summary>` 或折叠卡 `headerAction`），按钮 `aria-label` 用 `"? " + label` 或本地化 help 键，不为此增删改 locale 键（卫星仓私有卡片分叉如 `dsh-pet` 与皮肤中心同样遵守此边界）。

## Agent 公告约定（issue #839）

- 会向 agent 系统提示注入公告（systemPrompt section）的插件必须提供
  `announceToAgent` 开关：schema 默认 `false`（默认不注入，保持系统提示词干净），
  用户在设置界面（或 profile patch）按需开启；开关必须作为 schema 的 `.volatile()`
  字段，经官方 `configForms`（或家族设置卡）暴露到 Web 设置界面并即时生效。
- 公告文本只陈述能力、约束与触发词，不包含与当前任务无关的长段声明。

## 测试纪律

- 每个包必须有 `vitest run` 可通过的测试（`pnpm test` 全仓门禁）。行为变化必须
  带测试；纯 UI 展示层的冒烟测试可放宽为轻量挂载断言。
- `tests/` 放测试，测试文件不得依赖 DSH 源码 checkout 的 fixture。
- **多平台测试兼容**：测试在本机可能是原生 Windows、Linux 或 macOS Node 上运行；本地 shell/子进程夹具、POSIX 脚本执行、权限位与 Unix socket 守卫、并发端口与临时目录隔离遵循 [docs/development.md](../docs/development.md) 的「多平台开发与测试」一节，POSIX shell 片段复用 [shared/testing/posix-shell.ts](../shared/testing/posix-shell.ts)。
- 聚合载具包（`dsh-web-all`）可无单测，但聚合生成脚本必须有 `--check` 一致性门禁（`aggregate.mjs --check`）。
- 已退役移除包速查（均不再位于 `packages/`，不再承载测试与门禁）：

| 已移除包 | 当前承接方 | 聚合 tombstone 兼容 |
| --- | --- | --- |
| `dsh-aionui-panel` | 社区插件 `dsh-better-sidebar`（按需安装）；mermaid 出图归 `dsh-diagrams` | 无 |
| `dsh-live-stats` | 不再提供 | 无 |
| `dsh-desktop-launcher` | 官方 DeepSeek Harness 桌面客户端 | 是（`desktop-launcher`） |
| `dsh-model-capabilities` | 官方 Models 设置页 | 无 |
| `dsh-git-graph` | 官方 `workspace-changes` 插件 | 是（`git-graph` 静默 no-op） |
| `dsh-update` | 官方插件页版本检查与 `dsh-plugin-manager` | 是（`update` 静默 no-op） |
| `dsh-remote-web-ui` | 官方 `@deepseek-ai/dsh-client-remote-connection` 与 `dsh-remote-bridge` | 是（`remote-web-ui` 静默 no-op） |
| `dsh-message-edit` | 不再提供（老 profile 残留行在 import 阶段报错） | 无 |

## 语义属性约定（L2，issue #506）

- 插件根容器与关键部件必须输出语义属性：根容器打 `data-dsh-plugin="<插件短名>"`，
  部件打裸值 `data-dsh-part`（归属交给 plugin 属性，如 `column` 而非
  `task-board-column`）；枚举、owner 与锚定方式见
  [semantic-attrs-v1.md](https://github.com/zhu1090093659/dsh-skins/blob/main/contracts/semantic-attrs-v1.md)（契约随皮肤中心迁至 dsh-skins 仓）。
- 新增/修改枚举值必须与该契约表同 PR 更新；每个值要有 owner、含义与锚定方式，
  不得只堆字符串。
- 不输出语义属性的插件只享受 L1 token 基础换肤覆盖，不承诺完整覆盖。
- 不复用官方 `data-plugin`（它标注 style 标签归属，语义不同）；body/html 级
  属性不属于 surface/part/plugin 枚举。

## 双语纪律

- 主插件包 README 中英配对：`README.md`（英文）+ `README.zh.md`（中文）+
  `README.i18n.yaml`（配对一致性记录）；皮肤包同样双语。规则见
  [docs/AGENTS.md](../docs/AGENTS.md) 与 [docs/i18n.md](../docs/i18n.md)。
- 包内 UI 文案 i18n：`zh` 字典为 key 源，`en` 键集完整对照，经
  `ctx.locale.register` 注册；错误文案与官方 DSH 词汇对照。第三语言 ru 由
  [dsh-i18n](dsh-i18n/AGENTS.md) 集中承载：各包新增/修改 zh 键后必须同步补
  ru 并通过 `pnpm i18n:check`（缺键、占位符不一致即红），包内不自带 ru 字典。

- **插件页展示元数据**：包根 `locale/en.json` 与 `locale/zh.json` 承载官方插件列表的行标题与
  灰色描述（`meta.title` / `meta.description`），两者必须在 `exports` 里各有一条
  `./locale/<lang>.json` 键并进 `files` 白名单：宿主按 `en` 起步解析、再枚举该目录逐个文件
  走 exports，盘上的文件集合与 exports 键必须一一对应，多一个或少一个都会让整条元数据报错。
  中文标题写产品名、中文描述不超过 20 个汉字；包级此通道只随 `zh` + `en`（缺 ru 时宿主回落
  `en`），聚合家族行的 ru 文案由 dsh-web-all 单独维护。`icon.svg` + 顶层 `icon` 是同一页的
  卡片图标，与本组元数据同批落齐。

## 安全语义

- **宿主 HTTP 路由准入默认 `authenticated`（DSH 0.2.3-alpha.2+）**：`WebRoute.auth`
  未显式声明时由宿主默认拦截；自行实现围栏的插件路由（如 loopback / `pair-access` /
  `connection-trust`）必须显式声明 `auth: 'anonymous'`，放行后再由插件自身围栏裁决，
  避免浏览器本机回环或已配对请求被宿主提前 401 拒绝。
- 涉及密钥 / 凭据 / 远程执行 / 令牌撤销的包（如 `dsh-ssh`、`dsh-remote-bridge`）
  修改安全语义时必须同步更新 README 与测试；安全模型说明放包 README 的
  `## 安全模型` 一节。

## 包级 AGENTS.md

- 包有跨目录规则、复杂构建链或安全模型时，在该包写 `AGENTS.md`（参照
  `dsh-ssh/AGENTS.md` 的简洁风格）。
- 包级 AGENTS.md 只写该包特有规则，不重复本文件与根文件内容。
