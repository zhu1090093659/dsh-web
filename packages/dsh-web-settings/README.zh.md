# dsh-web-settings · DeepSeek Harness (DSH) Web GUI 偏好设置增强与外观管理插件

[English](README.md) | 中文

<p align="center">
  <img src="https://img.shields.io/npm/v/@linxin666/dsh-client-ui-web-ui-settings?style=flat-square" alt="Version">
  &nbsp;
  <img src="https://img.shields.io/badge/DSH-%3E%3D0.4.1--alpha.2-4c6ef5?style=flat-square&amp;labelColor=454a54" alt="DSH">
  &nbsp;
  <img src="https://img.shields.io/badge/license-Apache--2.0-blue?style=flat-square" alt="License">
</p>

<p align="center">
  <strong>DeepSeek Harness（DSH）官方 Web GUI 与桌面客户端统一偏好设置与插件配置中心</strong><br>
  <em>全家桶设置分区 · 原生 ConfigForms 绑定 · Web 扩展页签 · 界面外观与交互偏好</em>
</p>

面向 DSH 设置页的 dsh web UI 设置插件组：在 DSH 设置页注册「Web 扩展」一级菜单项，归组扩展管理页、全家桶插件的启用开关与配置表单。

## 是什么

- **统一 Web 扩展分区**：稳定的一级 `web-ui-plugins` 入口以二级 TAB 承载 Web 插件、皮肤、宠物、创意工坊和使用统计。Web 插件 TAB 归组其余 dsh web UI 家族卡片（task-board、liangshen、agents、browser-view 等），各卡独立展开后显示启用开关与配置表单。
- **独立安装回退**：父级包缺席时，皮肤中心、桌面宠物、创意工坊与使用统计保留各自原一级设置入口；官方「插件」分区内置安装器，插件管理 Tab 由 `dsh-plugin-manager` 提供。
- **家族插件不依赖本分组**：本包声明家族卡片注册的 list 槽 `web-ui.plugin.item`。本包已加载时家族插件注册进该槽；本包缺席时改注册官方插件管理页的 keyed 槽 `plugins.bundle.config`（以自身 bundle 包名为 key），因此只装家族插件、未装本分组的 profile 同样能触达每张卡片。
- **原生设置绑定**：`webUiSettings` 服务提供由宿主共享 `ctx.configForms` 服务支撑的 `bind({ namespace, decode? })`。绑定从原生 `configForms.describe()` 镜像解析拥有该命名空间的 profile 条目，并委托给 `configForms.get(entryId)`，也支持 Config 将命名空间嵌套为子节的行；失效通知与重连刷新统一由共享镜像与原生表单处理。

## 安装

### 从 npm 安装（推荐）

```sh
dsh plugin --profile web add @linxin666/dsh-client-ui-web-ui-settings@latest
```

### 从仓库安装（开发调试）

```sh
git clone https://github.com/zhu1090093659/dsh-web.git
cd dsh-web
pnpm run deps:install && pnpm build
dsh plugin --profile web add link:$(pwd)/packages/dsh-web-settings
```

安装后重启 `dsh web`，设置页出现该菜单项。

## 配置

本包不提供插件配置 schema。家族卡片完全经由宿主原生配置表单与已认证的 settings Remote 平面读写设置；本包的宿主半区只提供用于挂载浏览器设置分组及其子槽的 bundle 行。

家族命名空间依据 `ctx.configForms.describe()` 所服务的命名空间解析：先匹配准确的 profile entry id，再按约定的家族行 id（聚合 `web-ui-*`、独立 `ui-*` 或裸行 id）匹配，最后匹配已服务行 Config 值中声明的嵌套子节键。命名空间对应的 profile 条目必须在 profile 名单中有存活且就绪的插件行。

返回的表单实现原生 `ConfigForm` 契约（`getSnapshot`、`subscribe`、`set`、`unset`、`mutate`），并支持调用方可选的 `decode` 收窄：某节被拒绝时保留上一次已接受的值。批量调用方还会拿到 `mutateBatch(fields, expectedRevision?)`：它以一次原子的 `ctx.remote.settings.mutate` 调用携带版本栅栏写入，通过 `acceptView` 把脱敏后的应答折入共享镜像，并依据回读的用户层与密钥已配置标记报告逐字段落地结果，全程不暴露密钥值。

## 安全模型

- 本包在宿主与浏览器两侧都不注册 HTTP 路由，也不新增任何匿名端点；宿主半区只提供挂载浏览器设置分组的 bundle 行。
- 所有设置读取都来自宿主设置域的共享 describe 镜像（`ctx.configForms`），镜像经由已认证的 `settings` Remote 命名空间在宿主侧脱敏后读取。
- 所有写入都经过原生 `ConfigForm` 变更或已认证的 `ctx.remote.settings.mutate` Remote API，宿主 schema 校验、跨字段校验与版本栅栏冲突检查始终在 Host 侧执行。
- 凭据与 schema 声明的密钥在所有读取路径上均保持脱敏；批量落地判断只读取脱敏后的用户层与布尔型密钥已配置标记，绝不读取密钥值。

## 故障排查

### "Failed to load plugins ... keyed slot `settings.plugin.item` requires options.key"（DSH 0.1.0-rc.6+）

0.1.17 及更早版本把组卡片注册进 keyed 槽 `settings.plugin.item` 时传的是 `id` 而不是必填的 `key`；DSH 0.1.0-rc.6 起在 loader entry 应用阶段直接拒绝这种注册，Web GUI 因此以 "Failed to load plugins" 启动失败。

0.1.18 起注册改到一级 `settings.section` 槽（list 槽，用 `id` 定位），0.2.0 已发布；`main` 上的代码与 rc.6 / rc.7 兼容。仍在报错的 profile 带的是冻结的旧安装：

1. 把 profile `package.json` 里所有 `@linxin666/*` 依赖升到 `^0.2.0`（至少 `^0.1.18`）。
2. 重装 profile 依赖（`pnpm install`）；Windows 下重建陈旧的 `node_modules/@linxin666/*` junction 链接（先 `cmd /c rmdir <链接>` 再 `cmd /c mklink /J <链接> <目标>`）。
3. 重启 `dsh web`。

参见 [issue #513](https://github.com/zhu1090093659/dsh-web/issues/513)。

## 已知限制

- 仅当依赖的 `@deepseek-ai/dsh-client-ui-settings` 存在时，该菜单项才会出现在 dsh 设置页；binder 依赖宿主共享的 `ctx.configForms` 与已认证的 `remote.settings` 服务。
- 家族卡片表单只有在 `ctx.configForms.describe()` 服务了匹配的 profile entry id（或以嵌套子节声明该命名空间的行）时才进入就绪；已应答镜像缺席的命名空间报告 `unavailable` 并在 describe 后续更新时自动恢复。
- 配置写入要求宿主 settings provider 与 profile 文档接受写入（`writable`）；`mutateBatch` 把 Host 拒绝与传输失败以带 code 和 message 的 `ok: false` 结果返回，不会写入部分本地状态。

## 数据遥测

浏览器半区每个 UTC 日向 dsh-market.com 发送一次匿名安装心跳：仅含一个 localStorage 随机 ID 与本包名，无其他数据。服务端只存储该 ID 的加盐哈希，不存 IP，且只暴露聚合计数。

「Web 插件」页顶部「通用」分组里的遥测开关一次性关闭全家桶心跳：默认开启，所以开关入页即为开，关掉才停止上报；偏好存在 localStorage 的 `dsh-web-ui-telemetry-opt-out` 键。浏览器发出 Do Not Track 时心跳同样自行停止，此时开关仍如实表示本机保存的偏好，这一行会说明这一点。无论开关如何，创意工坊、插件安装与在线更新照常可用。完整契约见 [docs/telemetry.md](../../docs/telemetry.md)。
