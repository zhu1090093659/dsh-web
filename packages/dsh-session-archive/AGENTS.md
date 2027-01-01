# Package rules for dsh-session-archive

包特有规则（通用规则见根 [AGENTS.md](../../AGENTS.md) 与 [packages/AGENTS.md](../../packages/AGENTS.md)）。

## 删除语义（本包的核心契约）

- 删除走宿主原生 `workspaceRegistry`（`>=0.4.1-alpha.2` 硬依赖，`deleteSession` 与布尔 `canDeleteSessions` 恒在），没有也不允许回退到 `sessionPersistence.reserveDeletion` / `capabilities()` 探测或插件自行 `removeSessionDir` / `deleteRdbSession` / 清 projcache 文件。
- `canDeleteSessions === false` 时在任何变更前对所有 `plan.targets` 目标返回 `failed` / `missing-seam` 且绝不调用 `deleteSession`。`inventory().canDeleteSessions` 直接取 `workspaceRegistry.canDeleteSessions`。
- 会话族保护：`planDelete` 先跳过运行中 / 当前会话 / attached / in-flight 成员及含受保护成员的整族（`reason: 'family-protected'`），被跳过的目标从不传给 `deleteSession`。
- 调用 `deleteSession` 前用 `groupDeleteFamilies(built.rows, plan.targets)` 基于全部目标与父子边做连通分组（混合存储链也不拆半删），对每族顶层根（父不在族内的成员）用原生拼写 `built.nativeIds[rootId] ?? rootId` 调 `deleteSession(rootId, { precondition })`；`precondition` 为 async 且只复核该族不含当前会话，绝不检查 `ctx.sessions.list()` 或 `this.busy`。
- 原生结果与错误映射：
  - `deleteSession` 返回非空 id 列表：其中（按 canonical 或 native 拼写匹配上的）族成员计入 `deleted` 并返回 `ok`。
  - 返回空列表（precondition 被拒）：整族未记录成员返回 `skipped` / `current`（detail `workspace registry declined session deletion precondition`），保留台账与投影缓存。
  - `WorkspaceSessionDeleteOriginError`：整族未记录成员返回 `skipped` / `family-protected`，保留台账。
  - `WorkspaceUnknownSessionError` 或 code `SESSION_NOT_FOUND`：仅对带 `no-data` issue 的成员清理归档标记（`unarchiveSession` 可用时）+ 工作区 `sessionIds`（`removeFromWorkspaceRows` / entity `mutate`）+ 台账并记 `ok`；非 `no-data` 成员返回 `skipped` / `not-found`。
  - `WorkspaceSessionDeleteUnsupportedError` 或 code `SESSION_DELETE_UNSUPPORTED`：`failed` / `missing-seam`。
  - `WorkspaceSessionReleaseTimeoutError` 或写锁冲突（`SESSION_ALREADY_OWNED` / `EBUSY` / `EAGAIN` / `SessionAlreadyOwnedError` / `already owned|write lock|already locked`）：`failed` / `busy`。
  - `WorkspaceSessionDeleteFailedError`：`remainingSessionIds` 仍存在的成员（及未列出的族成员）保持失败 `failed` / `error` 并保留台账 `archivedAt` 供重试，不在 `remainingSessionIds` 中的成员计入 `deleted` 并记 `ok`。
  - 其余异常：`failed` / `error`。
- 事后簿记（`finishDeletedBookkeeping`）只对 `deleted` 清理台账 `archivedAt`（canonical 与 native 键）并落盘，失效 `dirIndex` 与 `projcacheIndex` 缓存解析；projcache 行删除由宿主 `workspace/session-deleted` 监听负责，插件绝不自行改写 `session_projcache.json` 或删 per-session projcache 文件。手动与自动删除都走同一条 `executeNativeDelete` 管线。
- 归档台账（`$DSH_HOME/dsh-session-archive/archive-ledger.json`）是唯一归档时间事实源；台账中没有条目的归档会话按"归档时间未知"处理，永不进入自动删除。

## SDK seam 约束

- 归档走公开的 `workspaceRegistry.archiveSession`，**不传 `stopActivity`**（缺省 `stopActivity !== true` 时宿主先跑 `workspace/session-activity` waterfall，报告活跃则抛 `WorkspaceActiveSessionError`，不做任何写入也不触发停止；传 `true` 会先写归档再请求停止活跃工作，禁止开启）。取消归档与 `no-data` 工作区行清理走 `unarchiveSession` 与 entity `mutate`（`workspace-store.ts`
  中特征检测，禁止直接改写 `workspace.json` 文件）。
- 全部 `/api/dsh-session-archive/*` 路由声明 `auth: 'anonymous'` 并由共享 `src/host/connection-trust.ts`
  裁决：优先放行官方 `connection.admit` 认可的请求，否则严格回落至回环 + 同源围栏。
- 运行中判定 = 宿主 feed 的 `running` 位 ∪ 活跃 SessionStore 成员 ∪ 客户端声明的
  当前会话；三路来源都在 `protectedReason` 里合并。
- 自动归档时间口径 = feed `updatedAt`（`lastActivityReliable`）；自动删除时间口径 =
  归档台账 `archivedAt`。两条口径写死在 `core/auto-rules.ts`，不许改从文件时间推断。

## 测试与门禁

- `pnpm --filter @linxin666/dsh-session-archive test` / `typecheck` / `build`。
- 共享模块（`src/mount-once.ts`、`src/dsh-home.ts`、`src/host/http.ts`、`src/host/loopback.ts`、
  `src/host/connection-trust.ts`、`src/client/main-session.ts`、`src/client/settings-entry-form.ts`）
  是 sync-shared 生成副本，改 `shared/` 源后 `pnpm sync-shared`。
- 改删除/归档语义必须同步更新 `tests/janitor.spec.ts` 与双语 README 的语义说明。
