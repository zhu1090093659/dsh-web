# Agent Note: 侧栏远程会话行使用原生状态圆点

Status: implemented

## Problem

并入侧栏工作区列表的远程会话行在运行时使用自绘的 7px 琥珀色脉冲圆点（`.dot.dotSyncing`），而紧邻的本地运行会话使用官方 `StateDot` 转圈加载器。操作者看到两种不同的「运行中」动效不一致；此外，归档或草稿态但标记为运行中的远程会话也会显示圆点，而原生行在这些情况下让左侧槽位留空。

## Decision

`RemoteSessionRow` 在 `session.running && !session.archived && !session.blank` 时于 `css.sessionSlot` 内渲染官方 `StateDot`（来自 `@deepseek-ai/dsh-client-ui-primitives/client`，`state="ongoing"`），并配一个 `.visuallyHidden` 的 `projects.session.running` 文案（中文「进行中」、英文「Running」、俄语在 `dsh-i18n` 同步补齐）供读屏器朗读。空闲、草稿和归档行渲染空槽位，与原生 `Rows.tsx` 一致（`!row.archived && !row.blank && showStatus`，其中 `showStatus = primaryStatus.state !== 'idle'`）。外层槽位去掉 `aria-hidden="true"`，让读屏标签可达，与原生 `SessionStatusDots` 结构对齐。

改动只涉及侧栏会话行指示器。`.dot` 与 `.dotSyncing` CSS 保留，因为 `RemoteSessionView.tsx` 远程会话页头状态行仍在使用；`RemoteSessionSummary` 协议字段不变。

## Alternatives considered

保留侧栏自绘黄色闪烁圆点被拥有者否决：旁边的本地运行行已经是原生转圈，同一个「运行中」事实混用两套动效语言不一致。

给空闲远程行渲染 `<StateDot state="idle" />` 被否决：官方 `StateDot` 的 `idle` 画的是实心 6px 圆芯，而原生 `Rows.tsx` 在空闲时根本不渲染 `StateDot`（`showStatus` 为 false）。给每条空闲远程行加圆点会让远程行比本地行更嘈杂。

不改 `RemoteSessionRow`、改走 `sidebar.session.row.leading` 槽位注册来显示远程运行状态也不适用：远程行由本包自己的 `SidebarRemoteProjects` 组件绘制，不是官方 `Rows.tsx`。

## Consequences

侧栏中运行中的远程会话现在以原生 16x20 槽位几何渲染与本地完全相同的官方转圈器，空闲、草稿与归档行也与本地空闲行一致留空。相关行元数据布局见 [SSH 侧栏设备行与本机会话元数据](2026-12-18-ssh-sidebar-device-row-and-local-metadata.md)。单元测试覆盖运行/空闲/归档行的槽位内容与读屏文案；重新构建客户端 bundle 后无需重启宿主。
