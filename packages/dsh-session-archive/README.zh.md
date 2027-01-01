# dsh-session-archive · DeepSeek Harness (DSH) 全量会话多维检索、批量归档与生命周期清理插件

[English](README.md) | 中文

<p align="center">
  <img src="https://img.shields.io/npm/v/@linxin666/dsh-session-archive?style=flat-square" alt="Version">
  &nbsp;
  <img src="https://img.shields.io/badge/DSH-%3E%3D0.4.1--alpha.2-4c6ef5?style=flat-square&amp;labelColor=454a54" alt="DSH">
  &nbsp;
  <img src="https://img.shields.io/badge/license-Apache--2.0-blue?style=flat-square" alt="License">
</p>

<p align="center">
  <strong>DeepSeek Harness（DSH）官方 Web GUI 与桌面客户端全量会话归档与生命周期治理中心</strong><br>
  <em>全量会话集中视图 · 多维搜索与异常过滤 · 批量归档与级联物理删除 · 自动化保留与清理策略 · 磁盘空间释放</em>
</p>

面向 DeepSeek Harness (DSH) Web GUI 与官方桌面客户端的会话归档管理插件：集中查看全部会话，批量归档/恢复，并以完整、可审计的管线物理删除会话与释放磁盘。可选（默认关闭）的自动策略按未活动时长自动归档、按归档保留期自动清理。

## 功能

- **完整清单**：宿主可见的每一个会话——活跃、已归档、空白、子代理会话、不属于任何工作区的会话，以及元数据缺失的历史会话——均展示标题、会话 ID、工作区、最后活动时间、状态、归档时间（不可靠时明确显示"未知"）、大小与子会话数量。
- **筛选、搜索、排序**：按状态（全部 / 未归档 / 已归档）、工作区（含无工作区）、标题或会话 ID 搜索，按最后活动 / 归档时间 / 创建时间 / 标题 / 大小排序，并支持"仅看异常会话"快速过滤；结果数量始终可见。
- **真正的多选**：逐条勾选、按工作区全选/取消、跨完整筛选结果集的全选（不只是当前渲染的行）。筛选条件变化后保留选择，并在选中项落在当前结果之外时给出明确提示。
- **批量操作**：对选中集合执行批量归档、批量取消归档与批量物理删除，服务端分块执行，实时展示进度与逐会话结果（成功 / 跳过并说明原因 / 失败并说明原因），支持仅重试失败项。当前会话、运行中的会话、有运行中后代的会话始终受保护并被跳过，附原因说明。
- **物理删除的级联语义**：删除会话会同时清除其存储（`sessionPersistence` 预留删除，或旧版 jsonl.zstd 目录 / session-rdb 行）、工作区记录、归档集合条目、投影缓存与本插件归档台账。删除父会话会一并删除全部后代；会话族中任一成员受保护则整族跳过，绝不半删除。删除必须经过明确确认（展示直接选中数、级联数、最终总数、跳过的受保护数与预计释放空间）；大批量删除需要额外的知情勾选。
- **可选自动维护（默认关闭）**：按最后活动时间（不是创建时间）自动归档超期未活动会话；按记录的归档时间（不是文件时间）自动删除超过保留期的归档会话。手动与自动归档均支持裸 UUID 和 `session-` 前缀 ID，归档台账统一使用规范化 ID。两个开关相互独立，支持启用前预览、立即执行，并持久化上次运行与下次检查状态。本插件出现之前归档的会话没有可靠归档时间，界面显示"未知"，默认永远不会被自动删除；只有在开启下文记录的补记开关后，它们才会开始进入保留期。
- **默认安全**：全部路由要求宿主 connection 准入或严格回环校验（不受信任的隧道与局域网客户端得到 403）；删除绝不跟随符号链接越出会话根目录；操作串行化，两个批次永远不会交错执行。

## 安装

```sh
pnpm add @linxin666/dsh-session-archive
```

全家桶（`dsh-web-all`）已包含本插件。独立挂载到 profile：

```sh
dsh plugin --profile web add link:/path/to/dsh-web/packages/dsh-session-archive
```

重启 `dsh web` 后，插件新增自己的「已归档会话」设置入口：注册的 `settings.section` id 是本插件自己的命名空间（`dsh-session-archive`），导航 order 为 25，承载本插件的管理面。该设置区打开即已归档视图。

该 id 刻意使用本插件自己的命名空间，而不是官方的 `archived-sessions`：设置外壳对每条注册各渲染一个导航项、不合并同 id 的 section，并按「同一 id + 同一 priority（缺省 0）」拒绝重复注册，order 只决定排序。因此两个归档插件只要占用同一个 section id 就必然相撞，选什么 order 都避不开——其中一条注册抛错，或两条入口中的一条静默消失。使用自有 id 后，本入口可与官方归档会话页面以及任何第三方归档插件共存，各有一条入口。

单插件安装、或未启用其他归档插件时，设置里只有这一条入口。

## 配置

设置区提供：

- `enabled` — 整体关闭管理界面。
- `autoArchiveEnabled` + `autoArchiveDays`（1–3650，默认 7）— 按最后活动时间的自动归档阈值。
- `autoDeleteEnabled` + `autoDeleteDays`（1–3650，默认 7）— 归档保留期，超期后物理删除。
- `recordManualArchive`（默认关闭）— 为不经过本插件归档的会话补记归档时间，见下文。
- `checkIntervalMin`（15–1440，默认 60）— 自动检查的调度间隔。

无效或越界的值不会被保存，表单会显示校验提示。

## 语义说明

- **归档不删除数据。** 已归档会话只是从分组界面消失；取消归档会原位恢复其工作区位置。
- **物理删除不可恢复。** 它会清除会话历史、元数据、工作区关联、归档记录、投影缓存及其他归属于该会话的数据。共享的内容寻址附件保持不动（可能被其他会话引用）；本插件不回收孤儿附件。
- **原生工作区删除（DSH >=0.4.1-alpha.2）。** 当 `workspaceRegistry` 同时提供 `deleteSession` 与布尔型 `canDeleteSessions` 时，删除在既有 `planDelete` 保护校验之后优先走宿主原生接口（绝不强停运行中、当前或进程占用的会话族）。当 `canDeleteSessions` 为 `false` 时，在任何变更前整批返回 `missing-seam` 拒绝。否则每个安全会话族调用 `deleteSession(rootId, { precondition })`（可安全删除官方 `.segments/sessions.sqlite` 存储的会话）并清理归档台账；投影缓存行由宿主自身的 `workspace/session-deleted` 清理链路移除，本插件只丢弃保留的缓存解析。创建者仍存在的子代理根会话报告为 `skipped`（`family-protected`），precondition 被拒绝（`deleteSession` 解析为空列表）时报告为 `skipped`（`current`），两者都保留归档台账与投影缓存，不会误报为已删除。
- **持久化预留删除（按宿主能力启用）。** 当宿主 `sessionPersistence` 同时提供 `capabilities()` 与 `reserveDeletion(id)` 时，删除把全部 `plan.targets` 按所有父子边划分为互不相交的连通会话族（`groupDeleteFamilies` 在任何 SQLite 或存储过滤之前对完整目标集分组，因此「祖父 JSONL → 父 SQLite → 子 JSONL」这类混合链仍是一整族），并在改动取消归档、工作区或台账之前检查存储归属。`capabilities().delete` 不为 `true`（或 `capabilities()` 抛错）时，所有未跳过目标返回 `missing-seam` 拒绝（例如官方 SQLite 后端报告 `delete: false`），绝不回退到自行删目录。每个族在任何变更前依次检查：任一成员属于官方 `.segments` SQLite（`.segments/sessions.sqlite` 行或 `.segments/<sha256>.json` 标记）则整族以 `missing-seam` 拒绝；逐成员解析存储归属——经 realpath 校验的会话目录（`assertSessionDirInsideRoot`）、指纹匹配库中的旧版 session-rdb 行（`t_sessions` 按 `id` 或原生 id 命中），或纯 `no-data` 残留（既无目录也无 rdb 行且清单标有 `no-data`）；无目录且无 rdb 行但非 `no-data` 的成员使其整族以 `unreadable`（`no session storage found`）拒绝。只有含目录的成员才走 `reserveDeletion` 预留（传原生 ID 拼写，每成员最多一次）；仅 rdb 行与纯 `no-data` 的成员从不预留、也绝不发空预留。某族任一成员预留失败时先逆序释放该族已取得的预留、整族拒绝且不做任何变更（写锁冲突返回 `busy` 与原因 `write lock` 详情，可随「仅重试失败项」重试；`SESSION_DELETE_UNSUPPORTED` 返回 `missing-seam`），其他未被拒绝的族照常处理。所有预留完成后，未被拒绝的目标按固定顺序执行：取消归档 → 移除工作区 `sessionIds` → 按目标分流存储删除 → 清投影缓存 → 清归档台账。每个成员的存储步骤为：rdb 行用 `deleteRdbSession` 删除并用 `hasRdbSession` 复核消失；目录成员调用 `reservation.delete()`（此路径绝不调 `removeSessionDir`）并核验目录在磁盘上已不存在；纯 `no-data` 成员无需删存储，只清理归档集合、工作区 `sessionIds`、投影缓存与台账。只有存储删除已证实完成（或纯 `no-data`）的成员才进入已删除集合以清理投影缓存和归档台账；事后目录或 rdb 行仍存在（或 `delete()` 抛错）的成员返回 `status: 'failed', reason: 'error'`，并保留其台账 `archivedAt` 与投影缓存，待后端能删除数据后重试完成（目录仍存在时详情为 `session directory still present after reservation.delete()`）。全部持有的预留在外层 `finally` 中 `release()`（删除成功后 `release` 幂等无操作，中途失败则保证释放锁）。受 `family-protected` 跳过的会话族从不预留。只有 `sessionPersistence` 服务或 `capabilities`/`reserveDeletion` 方法缺席时才走保持不变的旧版逐目标路径（`removeSessionDir` / `deleteRdbSession`，官方 SQLite 成员逐目标过滤为 `missing-seam`）。
- **归档时间由本插件记录。** 归档台账（`$DSH_HOME/dsh-session-archive/archive-ledger.json`）始终是唯一的归档时间事实源，绝不从文件时间推断。安装之前归档的会话——包括通过官方侧栏归档、根本不经过本插件的会话——显示"归档时间未知"，在人工删除、取消归档后重新归档（重新计算保留期）、或由下文的补记记录时间之前，不会进入自动删除范围。
- **`recordManualArchive` 是默认关闭的补记开关。** 开启后，本插件首次观测到某个已归档但台账无条目的会话时，按观测时刻补记一条 `observed` 条目，使该会话从此开始保留期倒计时，到期后可能被自动删除。观测时刻是真实归档时刻的下界而非真实值，列表会在该时间后标注"（补记）"以便区分。补记与删除不会发生在同一轮：既有规则忽略不早于本轮启动时刻的归档时间，因此刚补记的会话不会在本轮被删除。关闭时不会写入任何台账，行为与开启前完全一致。
- **从现在开始倒计时是刻意的取舍。** 很久以前归档的会话，倒计时从观测时刻重新起算而不是按真实年龄；因此补记不可能删除归档时间比保留期更近的会话。
- **受保护会话无论手动还是自动都不会被删除**：运行中的会话、当前正在查看的会话、有运行中子会话的会话，以及正在执行其他归档操作的会话。绝不会通过强制停止会话来完成删除。
- **置顶会话不参与自动归档。** 宿主注册表的当前置顶集合是权威事实源：置顶会话不会成为自动归档候选，janitor 在每次自动归档写入前都会重新检查该集合，因此规划之后新增的置顶同样生效；无法读取置顶集合的轮次会失败关闭。该保护不改变手动归档行为。

## 安全模型

全部 HTTP 路由（`/api/dsh-session-archive/*`）先接受宿主 `connection` 服务（`admit`）认可的请求，否则回退到回环套接字 + 回环 Host 头 + 浏览器同源标记。已认证反向代理只有在宿主自身信任其 authority（例如配置 `--trusted-host`）时才可用；`X-Forwarded-For` 本身绝不充分，桥接缺失或抛错也不会放行。在两条路径上，删除都只通过插件自己的会话根目录索引解析存储路径（跳过官方 `.segments` SQLite 存储目录），并在移除或预留目录前重新校验 realpath 位于 `$DSH_HOME/sessions` 内（`assertSessionDirInsideRoot`）。在预留路径上，目录移除在后端持有的跨进程写锁下经 `reservation.delete()` 执行并做事后存在性证明，指纹匹配库中的旧版 session-rdb 行则由 `deleteRdbSession` 直接删除并复核消失。由官方 SQLite 持久化（`.segments/sessions.sqlite` 或 `.segments/<sha256>.json`）托管的会话在预留路径上使其整个连通族在触碰归档标记、工作区行、存储或锁目录前安全拒绝并返回 `missing-seam`（旧版路径上逐目标过滤拒绝）；报告 `capabilities().delete === false` 的持久化后端在任何变更前对所有未跳过目标返回 `missing-seam` 拒绝。客户端只提交会话 ID，从不提交文件路径。旧版 session-rdb（SQLite）在删除前校验存储指纹。

## 已知限制

- 未获宿主 connection 准入的远程浏览器无法使用本区块。管理员可经已认证且受 trusted-host 信任的反向代理显式开放；普通未认证局域网或隧道客户端仍会被拒绝，因为这些路由能够销毁本地会话数据。
- 既不在宿主会话列表也不在投影缓存中的会话会被标记"元数据不完整"，并排除在自动流程之外。
- `$DSH_HOME/attachments` 下的附件为共享内容寻址存储；本插件不回收孤儿附件。
