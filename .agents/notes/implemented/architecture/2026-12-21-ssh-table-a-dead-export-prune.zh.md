# Agent Note: 零行为损失表 A 死导出与 locale 键精简

Status: implemented

## Problem

SSH 代码库存在一小组导出符号和一个 locale 键，全仓精确词搜索与 AST 核查显示它们只有定义和直接测试引用、零生产调用。保留这些未使用的导出包装壳和同义重复字段断言迫使测试去 import 非契约辅助函数而非生产入口，增加了零行为收益的维护面。

## Decision

删除六项零行为损失内容：（1）`controller.ts` 中不在接口上且零调用的 `localMirrorIdForRemote` 方法；（2）locale 键 `projects.sessionOps.archivedBadge` 从 `dsh-ssh` 的 zh/en `locales.ts` 与 `dsh-i18n` 的 `src/client/ru/ssh.ts` 同步删除（`i18n:check` 保持 zh/en/ru 键集一致）；（3）`task-board-ssh` `src/core/ledger.ts` 的 `sshLedgerPayloadBytes` 包装壳删除，同时因前置 `trimSshLedgerPayload` 改造不再调用私有 `jsonBytes` 而变为零引用的 `jsonBytes` 私有函数一并删除，测试原位展开为 `new TextEncoder().encode(JSON.stringify(...)).length`；（4）`client/ssh/model.ts` 的 `isSshTargeted` 删除，`client-model.spec.ts` 保留已覆盖同一条件的 `view.target` undefined 断言；（5）`src/host/settings.ts` 的 `DEFAULT_SSH_SETTINGS` 常量删除，测试支撑改用 `parseSshSettings({})`（已 `deepStrictEqual` 验证与旧常量全等）；（6）`src/core/shell.ts` 的 `shellWriteFiles` 删除，测试同行内联 `entries.map(...).join(' && ')`。

被删符号均无任何字符串拼接动态引用（`css['diff_' + kind]` 与动态 locale 前缀键均已排除保护）。刻意不做 C3 等产品截肢项（保留旧自绘回退视图、侧边对话与三个旧工具）。

## Testing

`dsh-task-board-ssh` 全量 vitest 通过，`dsh-ssh` 的 locale 与 `remote-projects-ui.spec.tsx` 测试通过（保留第一批补上的 diff span 非空类名断言），所有改动文件 `oxlint --deny-warnings` 0 警告 0 错误，`test-standards` 无文件新增违规，`pnpm i18n:check` 通过（zh 2205 / ru 2205 键），集成时全仓 `pnpm typecheck` 与 `pnpm test` 通过。

## Alternatives considered

表 A 次级候选（远端模板内残余 `expandHome` 重复合并与 `controller.ts` 的 `sendSteerPrompt`/`startPromptTurn` 残余去重）本次不做，避免碰远端模板字符串或与 parser 单源化重叠的控制器路径。

朴素扫描器报出的动态拼接 locale 键（如 `detail.agent.${kind}`、`run.${phase}`）绝不删除，它们经字符串拼接被引用。

## Consequences

表 A 在 `dsh-ssh` 与 `dsh-task-board-ssh` 两包内净减 **37 行**（`src` 净 -34、`tests` 净 -3——比原预估 33 行多减 4 行，原因是前置 `trimSshLedgerPayload` 优化让私有 `jsonBytes` 失去最后一个调用点），外加 `dsh-i18n` 删除 1 行 ru 键。对应行为的测试覆盖断言保留，运行时行为与对外契约零变化。相关规模与基准背景见 [SSH plugin benchmark baseline](../testing/2026-12-18-ssh-plugin-benchmark-baseline.zh.md)。
