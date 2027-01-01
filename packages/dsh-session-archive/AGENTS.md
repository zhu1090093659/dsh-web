# Package rules for dsh-session-archive

包特有规则（通用规则见根 [AGENTS.md](../../AGENTS.md) 与 [packages/AGENTS.md](../../packages/AGENTS.md)）。

## 删除语义（本包的核心契约）

- 物理删除管线优先探测宿主原生删除能力（DSH `0.4.1-alpha.2+` 的 `workspaceRegistry.deleteSession` + boolean `canDeleteSessions`）：
  `canDeleteSessions === false` 时在任何变更前整批返回 `missing-seam` 拒绝且绝不回退自行 `rm`；可用时仍先经 `planDelete` 保护运行中/当前/attached 家族，再按顶层根 id 调 `workspaceRegistry.deleteSession(rootId, { precondition })`（`precondition` 仅复核不在存活集合且非当前会话，绝不检查 `this.busy`），支持官方 `.segments/sessions.sqlite` 会话安全删除并在完成后清理投影缓存与归档台账。
- 旧宿主缺原生 seam 时回退预留删除（`sessionPersistence.capabilities` + `reserveDeletion`）与更老路径，顺序固定：归档集合 → 工作区 `sessionIds` → 存储 → 投影缓存 → 归档台账。
  预留路径的存储按成员归属分流：`isSessionRdb` 指纹匹配库中 `hasRdbSession` 命中的 `t_sessions` 行用 `deleteRdbSession` 删除并用
  `hasRdbSession` 复核消失（不调预留）；`dirIndex` 目录用 `reservation.delete()` 删除并核验 `existsSync(dir) === false`（不调 `removeSessionDir`）；
  无目录且无 rdb 行但带 `no-data` issue 的纯残留只清理归档集合/工作区/投影缓存/台账，不做存储删除也不预留。
  中断或存储失败只会留下数据与台账仍在的可重试状态。
- 会话族（直接选中 + 全部后代）中任一成员受保护（运行中 / 当前会话 / 在途操作）→
  整族跳过，reason `family-protected`，受跳过的族从不预留。
- `sessionPersistence` 同时具备 `capabilities` 与 `reserveDeletion` 时走预留删除（传 native id）：
  `capabilities().delete !== true`（或抛错）在任何变更前对所有 `plan.targets` 目标 `missing-seam` 拒绝且绝不回退自行 `rm`。
  族划分（`groupDeleteFamilies(built.rows, plan.targets)`）必须在任何 SQLite 或存储过滤之前，基于全部 `plan.targets` 与所有父子边做连通分组
  （如 `GP(JSONL) -> P(SQLite) -> C(JSONL)` 三代链仍是一族，绝不拆成半删）。
  族内任一官方 `.segments` SQLite 行/标记、任一 `prepareTargetStoragePlan` 失败（realpath 越界 `error`、无目录无 rdb 行且非 `no-data` 的 `unreadable` `no session storage found`、rdb 读错 `error`）、
  或任一目录成员 `reserveDeletion` 失败，都先逆序 `release()` 回滚该族已持预留并在任何取消归档、工作区、存储或台账变更前整族拒绝
  （写锁冲突 `busy` 带 `write lock` 详情，`SESSION_DELETE_UNSUPPORTED` `missing-seam`），不影响其他独立族继续。
  只对 `storage.dir !== undefined` 的成员调 `reserveDeletion`（每成员一次，传 `nativeIds[id] ?? id`）；RDB-only 与纯 `no-data` 成员绝不预留。
- 事后删除事实证明：只有 rdb 行复核消失（`removedAny` 且无残留行）且目录 `reservation.delete()` 后磁盘上已不存在（或纯 `no-data` 无存储需删）的成员
  才加入 `deleted`，进入 projcache 清理与台账 `archivedAt` 清理。未通过证明的目标返回 `status: 'failed', reason: 'error'`
  （目录仍在 detail 为 `session directory still present after reservation.delete()`，rdb 未删掉 detail 为 `session rdb row was not removed`），
  保留台账 `archivedAt` 与 projcache 供「仅重试失败项」重试。外层 `finally` 对全部仍持有的 reservation `release()`（`delete` 后幂等）。
- 归档台账（`$DSH_HOME/dsh-session-archive/archive-ledger.json`）是唯一归档时间事实源；
  台账中没有条目的归档会话按"归档时间未知"处理，永不进入自动删除。
- 两条路径的删除目录都只允许来自 `indexSessionDirs` 的解析结果（跳过官方 `.segments` SQLite 存储目录）并经 `assertSessionDirInsideRoot`
  校验 realpath 在 sessions 根内且不等于根（预留路径在 `prepareTargetStoragePlan` 预留前校验，`removeSessionDir` 内部同样调用它）；任何客户端提交的路径都是非法输入。
- 由官方 SQLite 持久化（`sessions/.segments/sessions.sqlite`、`.segments/<sha256>.json`）托管的会话：
  预留路径上族内任一成员命中即在触碰归档标记、工作区行、存储或锁目录之前整族拒绝 `missing-seam`；旧路径上逐目标过滤拒绝 `missing-seam`，均绝不留半删除状态。
- 仅当 `sessionPersistence` 服务或 `capabilities`/`reserveDeletion` 接口缺席时才走 `executeLegacyDelete` 旧路径（逐目标过滤官方 SQLite、
  `removeSessionDir`/`deleteRdbSession`、原有 `no-data`/无存储判断保持不变）。

## SDK seam 约束

- 归档走公开的 `workspaceRegistry.archiveSession`；取消归档与工作区行清理走
  `requireState`/`setState` 与 entity `mutate`（alpha.2 运行时 seam，`workspace-store.ts`
  中特征检测，缺失时报 `missing-seam`，禁止直接改写 `workspace.json` 文件）。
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
