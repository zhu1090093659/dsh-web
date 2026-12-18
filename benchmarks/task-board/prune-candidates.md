# dsh-task-board 插件群删减候选审计

审计范围：`packages/dsh-task-board`、`packages/dsh-task-board-remote`、`packages/dsh-task-board-ssh`、`packages/dsh-task-board-github`、`packages/dsh-task-board-team`（仅 `git ls-files` 已跟踪文件，按 HEAD 快照统计；审计期间其他会话可能并行改动工作树，快照数字不受影响，复核时行号以符号名为准）。

行数口径：按 `git show HEAD:<path>` 的换行字节数统计（与 `wc -l` 同口径）。**注意 docs/e2e 下 36 个 PNG 以二进制换行计 63,594 行（约 16.3 MB）**，不是代码；后文同时给出剔除 PNG 的文本口径（97,628 行）与仅 src+tests 的代码口径（94,738 行）。

## 结论

- 当前五个包合计 **161,222 行**（src 43,749 + tests 50,989 + PNG 63,594 + README/AGENTS/LICENSE 1,689 + 配置 880 + locale 60 + e2e 文本 261）。
- 50% 目标是不超过 **80,611 行**，即需删掉至少 **80,611 行**。
- 可安全删减（跨 4 包 14 处未引用声明 + 4 处未使用 CSS 规则）合计约 **99 行**（0.06%）。
- 再做共享重构（CSS 规则共享、provider 重述契约收敛到 `shared/`、provider 启动样板、host 凭证/设置 face、测试 setup helper）：现实可执行约 **659-909 行**（0.4%-0.6%）；把高风险的同文件 CSS 重复声明合并（约 236 行）全部算上，上限约 **1,145 行**（0.7%）。
- **50% 不可达**。即使授权删除全部 36 个 e2e PNG（63,594 行），剩余约 96,483-96,969 行，离 80,611 还差 **约 15,872-16,358 行**；这段缺口只能来自删除产品行为：整包删除 `dsh-task-board-ssh`（20,098 行）可直接达标；或删 `dsh-task-board-github` 非 PNG 部分 14,863 + `dsh-task-board-remote` 1,585 = 16,448 行后再补约 576 行；或删掉 12 项 board 功能（合计约 17,741 行）。
- 若不删 PNG（只删文本）：需要在 97,628 行文本里删掉 80,611 行（82.6%）；即使把 50,989 行测试全删，剩下 46,639 行文本仍超门槛，还得再删 29,622 行 src（67.7% 的 src）。这不是“删减”，是删掉产品。

## 每包行数

| 包 | src | tests | e2e 文本 | PNG | README/AGENTS/LICENSE | 配置/清单 | locale | 合计 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| dsh-task-board | 21,489 | 30,135 | 183 | 49,877 | 711 | 241 | 12 | 102,648 |
| dsh-task-board-remote | 429 | 875 | 0 | 0 | 156 | 113 | 12 | 1,585 |
| dsh-task-board-ssh | 9,740 | 9,920 | 0 | 0 | 261 | 165 | 12 | 20,098 |
| dsh-task-board-github | 7,617 | 6,621 | 78 | 13,717 | 352 | 183 | 12 | 28,580 |
| dsh-task-board-team | 4,474 | 3,438 | 0 | 0 | 209 | 178 | 12 | 8,311 |
| **合计** | **43,749** | **50,989** | **261** | **63,594** | **1,689** | **880** | **60** | **161,222** |

PNG 分布：`dsh-task-board/docs/e2e/` 26 个（12.92 MB，49,877 行）+ `dsh-task-board-github/docs/e2e/` 10 个（3.41 MB，13,717 行）。

## 分类统计

| 分类 | 保守可缩减 | 可选上限 | 说明 |
| --- | ---: | ---: | --- |
| dead-code（src） | 58 | 58 | 14 处全仓无引用的声明与常量 |
| dead-code（CSS） | 41 | 41 | `task-markdown.module.css` 3 个类 21 行 + `github.module.css` `linkButton` 16 行 |
| duplication（CSS 规则跨包共享） | 160 | 160 | github 26 条规则 162 行与 board 完全相同，抽到 `shared/` |
| duplication（重述契约收敛到 shared） | 200 | 280 | github 128 + team 133 + ssh 183 + task-record 110 = 554 行重述，共享模块约 250-300 行 |
| duplication（provider 启动样板 / host face） | 100 | 170 | client/index、index、extension、credentials、configuration/setup、timers |
| stale-tests（只合并重复 setup，不删断言） | 100 | 200 | 同包与跨包重复的 fixture/mount 样板 |
| styles（同文件重复声明合并，高风险） | 0 | 236 | board.module.css 205 + github.module.css 27 + team.module.css 4 |
| **合计** | **659** | **1,145** | 保守口径不含高风险 CSS 合并 |

口径：duplication 为“抽出共享源后的净减少”，已扣除共享文件本身的行数；stale-tests 只合并 setup 与 helper，不改断言、不改标题、不删用例。

## 候选表（按优先级）

验证列使用文末“验证命令图例”编号。

| # | 候选与锚点 | 分类 | 估算行数 | 风险 | 验证 |
| ---: | --- | --- | ---: | --- | --- |
| 1 | `dsh-task-board/src/client/index.ts:370-379` 删除 `servedEntryId`（全仓无引用；`dsh-liangshen/src/client/index.ts:33` 是另一份独立实现） | dead-code | 10 | 低 | V-tb |
| 2 | `dsh-task-board/src/core/extension.ts:14-19` 删除 `TASK_BOARD_EXTENSION_SEATS` | dead-code | 6 | 低 | V-tb |
| 3 | `dsh-task-board/src/core/attachment.ts:165-169` 删除 `findAttachment` | dead-code | 5 | 低 | V-tb |
| 4 | `dsh-task-board/src/core/handover.ts:63-65` `handoverOf`、`:76-78` `permissionCarriedBy` | dead-code | 6 | 低 | V-tb |
| 5 | `dsh-task-board/src/core/tasks.ts:109-112` `schedulePlannedAt`、`:265` `RUNNER_SETTLE_STATUSES` | dead-code | 5 | 低 | V-tb |
| 6 | `dsh-task-board/src/host/attachments.ts:491` `ATTACHMENT_KINDS` | dead-code | 1 | 低 | V-tb |
| 7 | `dsh-task-board-ssh/src/host/workspace-seam.ts:15-17` `SshWorkspaceAssemblyInput` | dead-code | 3 | 低 | V-ssh |
| 8 | `dsh-task-board-team/src/core/hub-protocol.ts:102-110` `HubActivity`、`:117-120` `HubClientFrame`；`src/core/timers.ts:21-22` `Clock`；`src/host/hub-client.ts:187-192` `ActivityEntry`；`src/index.ts:64` `DEFAULT_HOST_TOKEN_REF` | dead-code | 22 | 低 | V-team |
| 9 | `dsh-task-board/src/client/board/task-markdown.module.css:50-56` `.taskItem`、`:58-62` `.taskCheckbox`、`:99-107` `.imagePlaceholder`（`task-markdown.tsx` 只按 `css[...]` 动态取 `headingN`，这三类无引用） | dead-code | 21 | 低 | V-ui,V-tb |
| 10 | `dsh-task-board-github/src/client/github.module.css:165-174` `.linkButton`、`:175-177` `:hover`、`:222,234,248` 三处组合选择器中的 `.linkButton` 引用 | dead-code | 16 | 低 | V-ui,V-github |
| 11 | `dsh-task-board/tests/card-defaults-config.spec.ts:46` 与 `host-apply.spec.ts:63` 起 32 行相同的 fake `webServer` fixture 抽到 `tests/support/` | stale-tests | 25 | 低 | V-tb |
| 12 | `dsh-task-board/tests/extension-launch.spec.ts:27-38,59-69,109-115` 与 `extension-sessions.spec.ts:22-33,64-74,98-104` 约 40 行相同 helper 抽到 `tests/support/` | stale-tests | 25 | 低 | V-tb |
| 13 | 跨包/同包 settings 与视图测试样板：`github/tests/client-mount.spec.ts`、`settings-card.spec.ts` 与 `board/tests/card-defaults-settings.spec.tsx`、`trust-forwarded-proxy-settings.spec.tsx`、`settings-binder.spec.ts` 共享 mount/ctx 模板；同包 `card-defaults-settings` ↔ `trust-forwarded-proxy-settings`、`project-view` ↔ `tag-view`、`task-detail-panel` ↔ `task-detail-seat-order`、`model-display-label` ↔ `reasoning-effort-ui` 各 24-28 个 5 行窗口 | stale-tests | 50 | 低 | V-tb,V-github |
| 14 | `dsh-task-board-github/src/client/github.module.css:16-24,31-36,82-105,112-129,142-159` 等 26 条规则、162 行与 `dsh-task-board/src/client/board.module.css:1249-1257,2185-2191,1164-1187,1118-1123,1070-1081,1096-1117,1270-1280` 等 165 行完全相同，抽到 `shared/client/` 并接入 `sync-shared` | duplication | 160 | 中 | V-ui,V-all |
| 15 | 重述契约：`dsh-task-board-github/src/core/contract.ts`（181 行中 30 个声明 128 行与 board `src/core/extension.ts` 同名同形，如 `:18` `TaskBoardExtensionActionRequest`、`:48` `TaskBoardTasksFace`、`:98` `TaskBoardExtension`）、`team/src/core/contract.ts` 133/213、`ssh/src/core/contract.ts` 183/377；`task-record.ts` github 29/34、ssh 51/58、team 30/33 重述 board `TaskStatus/ExecutionRecord/TaskRecord`。经 `shared/` 建单一事实源 + `sync-shared` 生成 | duplication | 240 | 中高 | V-all,V-contract |
| 16 | `dsh-task-board-github/src/client/index.ts:65` 起 22 行与 `ssh/src/client/index.ts:74` 起相同；`github/src/index.ts:247-255` 与 `team/src/index.ts:196-204`；`ssh/src/client/ssh/extension.ts:64-76` 与 `github/src/client/github/extension.ts:54-66`；`github/src/index.ts` ↔ `team/src/index.ts` 共 51 行一致 | duplication | 100 | 中 | V-all |
| 17 | `dsh-task-board-github/src/host/credentials.ts:8-18,21-32` ↔ `team/src/host/credentials.ts:7-17,21-31`（30 行相同）；`github/src/host/configuration.ts:8-19,24-34` ↔ `team/src/host/setup.ts:9-19,26-36`（34 行相同）；`ssh/src/host/timers.ts:6-20` ↔ `team/src/core/timers.ts:3-17`（16 行相同） | duplication | 50 | 中 | V-all |
| 18 | 同文件重复 CSS 声明体合并：`board.module.css` 27 组（估算净省 205）、`github.module.css` 5 组（27）、`team.module.css` 1 组（4） | styles | 236 | 高 | V-ui |
| 19 | 旧数据兼容层：`dsh-task-board/src/protocol.ts:15-22`（旧 schema 版本常量）、`host-ledger.ts:475`（teamRun 历史字段）、`:1347-1378` `migrateLegacyDocument`、`core/subtask.ts:163-165` `LEGACY_AGENT_TEAMS_TOOL/REASON`、`github/src/core/prompt.ts:77` `legacyIssuePrompt`、`client/user-message-action.tsx:25,80` legacy 快照（可选上限，需产品决定是否停止兼容旧账本） | legacy（不建议） | 300-400 | 高 | V-all |

## 证据与复核

### dead-code

- **未引用声明 14 处（58 行）**：对五个包全部 tracked `src` 统计 `export function/const/let/class/type/interface/enum` 与 `export { }`，在全仓 tracked TS/TSX（含 tests、shared、scripts、market）里按标识符检索；只有定义自身出现、本文件其他位置也不使用的共 14 处，即上表 #1-#8 所列。逐条复核命令示例：`git grep -n -w 'servedEntryId\|TASK_BOARD_EXTENSION_SEATS\|handoverOf\|permissionCarriedBy\|schedulePlannedAt\|RUNNER_SETTLE_STATUSES\|ATTACHMENT_KINDS\|findAttachment' -- ':!packages/*/lib'`。
- **已排除的误报：317 处“仅本文件使用的导出”**（如 `CardDefaultPresetFieldProps`、`TaskBoardTaskDraft` 以外的 props 类型、各包的 `Ssh*Props` 等）：它们在同文件被引用，只删 `export` 关键字不减少行数，不计入可减行数。外部无引用的导出合计 332 处，其中只有 14 处连本文件也不使用（可删），其余 318 处属于此类。
- **未引用 CSS 类 4 个（37 行，含空行 41）**：`task-markdown.module.css` 在 `task-markdown.tsx:56` 以 `css[...]` 动态取 `heading1`-`heading6`（不计入死类），其余 18 个类中被引用 15 个；`.taskItem`（50-56）、`.taskCheckbox`（58-62）、`.imagePlaceholder`（99-107）在 `src` 与 `tests` 中零命中。`github.module.css` 的 `.linkButton`（165-174、175-177 与 222/234/248 的选择器列表项）在 `github/src` 与 `github/tests` 中只出现在 CSS 文件自身。`ssh.module.css`、`team.module.css`、`board.module.css`、`board-settings.module.css` 未使用类为 0。
- **未引用 locale 键为 0**：对四个 `src/client/locales.ts` 的 zh 键（board 397、ssh 90、github 130、team 65）在同一包 `src`/`tests` 中按字面量与模板前缀（如 `exec.permission.${id}`、`detail.agent.${kind}`、`detail.state.${state}`、`prompt.state.${tone}`）检索，全部有引用。
- **“完全相同 client 文件”已是既成事实**：`RangeBubble.tsx`、`SegmentGroup.tsx`、`settings-form.ts`、`settings-card.module.css`、`PluginSettingsCard.tsx` 在 board/github/ssh/team 下的同名文件是 `scripts/sync-shared.mjs` 从 `shared/client/settings/` 生成的副本，已被 `.gitignore`（如 `.gitignore:133,144,158,163`）排除，`git check-ignore -v` 对四个包均命中；它们不计入 161,222 行，也不是可删候选。

### duplication

- **归一化扫描规则**：对 tracked `src` 做 5 行滑窗（去空行、压缩空白、MD5）统计跨包共享窗口，再对最长重复用 `difflib` 复核；对 tracked `tests` 用同样方法；对 CSS 按完整规则块归一化比较。
- **CSS 跨包重复**：`board.module.css` 与 `github.module.css` 有 26 条完整规则逐字符相同（github 162 行 / board 165 行）。锚点见上表 #14。当前两包各自维护一份；抽到 `shared/client/` 后由 `sync-shared` 物化到各包（与 `settings-card.module.css` 同一机制），两处原文件只保留 `composes` 或直接 import 共享类名，净省约 160 行。
- **契约重述**：`github/src/core/contract.ts` 30/31 个声明、`team` 28/34、`ssh` 34/46 与 `dsh-task-board/src/core/extension.ts` / `protocol.ts` 的声明同名同形，合计 444 行；三个 `task-record.ts` 再重述 `TaskStatus`、`ExecutionRecord`、`TaskRecord`，合计 110 行；共 554 行。包注释（`github/src/core/contract.ts:2`、`team:2`、`ssh:2`）明确说明“不能 import board internals”，直接 import 会违反包边界，唯一合规路径是 `shared/` 单一事实源 + `sync-shared` 生成（gitignored 副本）。共享模块本身约 250-300 行，净省约 240 行；需要同时重跑 `pnpm typecheck`、`pnpm test` 与契约对照测试（`board/tests/extension-contract.spec.ts`、`ssh/tests/client-host-contract.spec.ts`、`team/tests/contract-samples.spec.ts`、`wire-contract.spec.ts`）。
- **provider 启动样板**：`github/src/client/index.ts:65` 与 `ssh/src/client/index.ts:74` 起 22 行相同；`github/src/index.ts` 与 `team/src/index.ts` 有 51 行一致（9 块，最长 9 行，如 `:247-255` ↔ `:196-204`）；`ssh/src/client/ssh/extension.ts:64-76` 与 `github/src/client/github/extension.ts:54-66` 13 行一致。合计约 120-150 行重复，抽公共启动 helper 净省约 100 行。
- **host face 小重复**：`credentials.ts` 30 行（`CredentialInfo`、`resolveCredentialFace`）、`configuration.ts` ↔ `team/setup.ts` 34 行（`SettingsDescriptor`、`resolveSettingsFace`）、`timers.ts` 16 行（`HostTimerFace`）；抽到 `shared/` 后净省约 50 行。
- **测试内重复 setup**：见上表 #11-#13；`dsh-task-board/tests` 内部 5 行窗口重复最高的对为 `extension-launch` ↔ `extension-sessions`（47）、`card-defaults-config` ↔ `host-apply`（43）、`card-defaults-live-refresh` ↔ `client-option-feeds`（42）、`card-defaults-settings` ↔ `trust-forwarded-proxy-settings`（28）、`project-view` ↔ `tag-view`（26）、`task-detail-panel` ↔ `task-detail-seat-order`（26）、`model-display-label` ↔ `reasoning-effort-ui`（24）、`schedule-dst` ↔ `schedule`（23）；跨包最高为 github `client-mount`/`settings-card` ↔ board `card-defaults-settings`/`trust-forwarded-proxy-settings`（各 11）。这些以挂载/fixture 样板为主，抽 helper 净省约 100-200 行，断言与标题不变。

### stale-tests

- 五个包 `tests` 中 `it.skip`/`describe.skip`/`it.todo`/`it.only` 计数为 0；没有整文件已无行为证据的测试。
- 疑似“过时”但实际承担回归保护的用例：`board/tests/retired-options-compat.spec.ts:1`（187 行）验证旧账本里已下线的字段仍可加载且不再写回；`board/tests/alpha4-slots.spec.tsx:1`（182 行）验证槽位与 `user-message-action`/`native-panel` 的注册行为；`board/tests/power-native-smoke.spec.ts:22`（45 行）是 `DSH_POWER_SMOKE=1` 才启用的原生 helper smoke。这些都不作为删减项。
- 唯一跨测试层的重复标题：`ssh/tests/client-detail.spec.ts:131` 与 `client-host-contract.spec.ts:106` 都断言“card detail 从首字节回放日志”，两者分别覆盖客户端与 host 契约层，直接删一层会丢证据；最多列作约 29 行的可选压缩。
- 测试行数不能靠删除凑数：`host-ledger.spec.ts` 1,222、`host-service.spec.ts` 1,351、`agent-tools.spec.ts` 1,261、`ssh/tests/invariants-core.spec.ts` 765、`github/tests/github-service.spec.ts` 511 等是账本原子写、并发锁、迁移、安全边界与 UI 行为的主要证据；删任何一组都等于放弃对应行为保障，需要单独说明代价。

### styles

- 同文件重复声明体（高风险、可选）：按“同一文件内声明体完全一致”归组，`board.module.css` 27 组（如 `.search::placeholder`/`.input::placeholder`、`.cardResult[data-result='failed']`/`.executionBadge[data-result='failed']`/`.cardSubtask[data-tone='failed']`、`.cardAction::after` 等 6 个伪元素命中区），估算净省 205 行；`github.module.css` 5 组（27 行）；`team.module.css` 1 组（4 行）；`ssh.module.css` 0 组。合并会改变规则顺序与层叠关系，且部分组与后面的覆盖规则相互作用，必须逐组拆分并做同视口/主题 Before/After 截图，故只列可选上限。
- 跨包 CSS 重复（26 条规则）不同于同文件合并：它只搬移同一规则到共享源，不改层叠顺序，风险中；但 `composes`/类名导入会改 CSS Module 生成的类名映射，仍需真实 GUI 截图核对。

## 不建议的大项（不可删或需产品决策）

| 大项 | 表面行数 | 不推荐/不可删理由 |
| --- | ---: | --- |
| 整批测试（5 包 tests） | 50,989 | 行为、并发、迁移与安全边界证据；无 skip/todo；删测试只改数字不减少产品复杂度，必须逐项说明放弃的行为保障 |
| docs/e2e PNG（36 个，16.3 MB） | 63,594 | 历史 e2e 视觉证据；`.agents/notes/implemented/feature/2026-10-01-task-board-settings-disclosure-cards.md:102,107` 引用其路径，3 个 transcript 列出 PNG 文件名；删它属于文档/证据决策，不是代码删减。它同时是当前 161k 口径里最大的“非代码行”来源 |
| README 双语三件套 + AGENTS + LICENSE | 1,689 | `pnpm docs:check` 要求 `README.md`/`README.zh.md`/`README.i18n.yaml` 同步；AGENTS 是维护约束；LICENSE 是发布要求 |
| 配置与清单（package.json、tsconfig、tsdown、vitest、cordis.patch.yml、icon.svg） | 880 | 构建、挂载与测试入口；`pnpm aggregate:check` / `pnpm typecheck` 依赖 |
| locale/*.json | 60 | `pnpm i18n:check` 要求 zh/en/ru 键集一致；行数已最小 |
| docs/e2e 文本 transcript | 261 | 与 PNG 配套的 e2e 证据 |
| 旧数据兼容层 | 约 300-400 | 删除会拒绝加载旧 schema 账本/旧卡字段、丢 legacy Agent Teams 降级提示、丢 GitHub 旧 prompt 回退；需产品明确“停止支持旧数据”后才能动 |
| 317 处仅本文件使用的 `export` | 0 | 删 `export` 不减行；属于代码卫生，不进行数目标 |
| 已由 `shared/` 生成的同名副本（RangeBubble/SegmentGroup/settings-form/settings-card.module.css/PluginSettingsCard） | 0 | `.gitignore` 排除，不在 161k 口径内，不能再次删除 |

## 50% 目标可达性量化论证

目标：≤ **80,611** 行（161,222 的 50%），需删 ≥ 80,611 行。

| 步骤 | 删减 | 剩余 | 说明 |
| --- | ---: | ---: | --- |
| 基线 | 0 | 161,222 | 含 PNG 63,594 |
| 保守删减（dead-code + 共享重构） | 659-909 | 160,313-160,563 | 0.4%-0.6% |
| 加高风险 CSS 同文件合并 | 再 +236 | 160,077-160,327 | 上限 1,145 行/0.7% |
| 再删全部 e2e PNG | 63,594 | 96,483-96,969 | 仍超门槛 15,872-16,358 |
| **剩余缺口的唯一来源** | **15,872-16,358** | — | 只能删产品行为（见下） |

缺口来源选项（均在已删 PNG 的前提下，括号内为包/功能全部 tracked 行数）：

| 选项 | 删减 | 剩余 | 是否达标 | 代价 |
| --- | ---: | ---: | --- | --- |
| A. 整包删除 `dsh-task-board-ssh`（src 9,740 + tests 9,920 + 配置 165 + README/AGENTS 261 + locale 12） | 20,098 | 76,385-76,871 | 是（52.3%-52.6% 删减） | 失去 SSH 远端执行目标整条产品能力；需同步移除聚合包依赖、README、bench 场景 |
| B. 整包删除 `dsh-task-board-github`（不含已计 PNG 的 14,863）+ `dsh-task-board-remote`（1,585） | 16,448 | 80,035-80,521 | 差约 90-576 行 | 失去 GitHub Issue 同步与跨 host board delta；再删 `handover`（439）+ `freeze-snapshot`（360）可补足 |
| C. 删除 12 项 board 功能（仅计专属文件，未含 host-runner/TaskDetail/NewTaskModal/locales 里的胶水）：attachments 2,842、extensions 3,188、agent-tools 2,451、subtasks 2,070、card-defaults 1,854、settings-card 1,573、schedule 1,508、power 681、ai-parse 484、handover 439、freeze-snapshot 360、claim 291 | 17,741 | 78,742-79,228 | 是（50.9%-51.2% 删减） | 12 项用户可见能力消失，且胶水代码需另行清理 |

其他口径：

- **不删 PNG 的文本口径**：文本共 97,628 行，目标要求删 80,611 行（82.6%）。删掉全部 50,989 行测试后剩 46,639 行，仍需再删 29,622 行 src（67.7% 的 src）——等价于删掉大部分源码。结论同样不可达。
- **仅代码口径（src+tests = 94,738，50% = 47,369）**：保守+共享删减后约 93.8k-94.1k，需再删约 46.5k；删掉 4 个 provider 包全部 src+tests（ssh 19,660 + github 14,238 + team 7,912 + remote 1,304 = 43,114）后仍剩 51,624 行 board，还需再删 4,255 行 board 功能（例如 attachments 2,842 + schedule 1,508 = 4,350）。即“代码 50%”必须删掉 4 个 provider 包再砍 board 功能。

结论：**在“不删用户可见行为、不降测试/文档保障”的约束下 50% 不可达**；当前五个包代码已经高度去重（跨包相同规则 26 条、契约重述是按包边界有意重述、无未引用 locale 键、仅 14 处死声明），可安全压缩空间不足 1%。任何达到 80,611 行的方案都必须删掉 PNG 证据并再删除至少约 1.6 万行产品行为代码。

## 验证命令图例

- **V-tb**：`pnpm --filter ./packages/dsh-task-board typecheck && pnpm --filter ./packages/dsh-task-board test`
- **V-remote**：`pnpm --filter ./packages/dsh-task-board-remote typecheck && pnpm --filter ./packages/dsh-task-board-remote test`
- **V-ssh**：`pnpm --filter ./packages/dsh-task-board-ssh typecheck && pnpm --filter ./packages/dsh-task-board-ssh test`
- **V-github**：`pnpm --filter ./packages/dsh-task-board-github typecheck && pnpm --filter ./packages/dsh-task-board-github test`
- **V-team**：`pnpm --filter ./packages/dsh-task-board-team typecheck && pnpm --filter ./packages/dsh-task-board-team test`
- **V-contract**：`pnpm --filter ./packages/dsh-task-board test -- extension-contract` 与 `pnpm --filter ./packages/dsh-task-board-ssh test -- client-host-contract`、`pnpm --filter ./packages/dsh-task-board-team test -- contract-samples wire-contract`
- **V-all**：`pnpm typecheck && pnpm lint && pnpm test && pnpm test:standards && pnpm docs:check && pnpm i18n:check && pnpm emoji:check`（合并前必跑）
- **V-bench**：`pnpm bench:task-board`（或 `node benchmarks/task-board/run.mjs --filter=store,ledger,wire,client,github,team,remote,ssh --iterations=5`），与 `benchmarks/task-board/baseline.json` 同机比较中位数；涉及 `host-ledger`、`host-service`、`core/tasks`、`core/schedule`、`client/board/card-view`、`source-group`、`github/core`、`team/host/service`、`remote/core`、`ssh/host/queue` 的改动必须跑。
- **V-ui**：`pnpm build` 后在真实 DSH Web GUI 以同一视口/主题抓 Before/After 截图并逐项比对（按 `dsh-web-web-qa` 的 CDP 流程）；任何 CSS 改动（候选 #9、#10、#14、#18）不可只靠 jsdom 测试判定。

## 执行顺序建议

1. 零行为风险：候选 #1-#8（死声明 58 行）、#9-#10（死 CSS 41 行）。每包单独提交，跑 V-tb/V-ssh/V-team/V-github 与 V-ui（CSS）。
2. 测试 setup helper 合并：#11-#13（约 100-200 行），只抽 helper，断言与标题不变，跑 V-tb/V-github。
3. 中风险 duplication：#17（host face 约 50 行）→ #16（启动样板约 100 行）→ #14（CSS 跨包规则约 160 行，需 V-ui）→ #15（契约收敛到 `shared/`，需 V-all 与 V-contract，放最后）。
4. 高风险可选：#18（同文件 CSS 重复声明合并 236 行），仅在授权视觉回归后执行，不计入保守目标。
5. 不执行：#19（旧数据兼容层）与“不建议的大项”里的任何整批删除；若产品确认要冲 50%，需单独审批选项 A/B/C 之一（整包删除 SSH、或 GitHub+remote、或 12 项 board 功能 + 全部 PNG），并同步清理聚合包、README、benchmark 场景与引用笔记。

## 复核命令

```sh
# 每包行数（含 PNG 行）
git ls-files -z packages/dsh-task-board packages/dsh-task-board-remote packages/dsh-task-board-ssh packages/dsh-task-board-github packages/dsh-task-board-team | xargs -0 wc -l | tail -1
# 确认生成副本已被忽略（不计入行数）
git check-ignore -v packages/dsh-task-board/src/client/RangeBubble.tsx packages/dsh-task-board-github/src/client/settings-card.module.css
# 死声明复核
git grep -n -w 'servedEntryId\|TASK_BOARD_EXTENSION_SEATS\|ATTACHMENT_KINDS' -- packages shared scripts docs market ':!packages/*/lib'
# 跨包 CSS 相同规则数（26 条 / 162 行）
rg -n '^\\.(detailText|statusBadge|formError|field|fieldLabel|scheduleToggle|primaryButton|ghostButton)' packages/dsh-task-board/src/client/board.module.css packages/dsh-task-board-github/src/client/github.module.css
```
