# Agent Note: 跨语言共享 fixtures 与 golden 更新纪律

Status: implemented

## Problem

跨语言契约此前在 TS 与 Go 两侧分别硬编码重述。`team-hub/contract/README.md` 声称 Go hub 与宿主插件测试都读 `team-hub/contract/*.json`，但实际上只有 `dsh-task-board-team` 测试读取，Go hub 测试写死了握手拒绝、帧与状态码。错误码分散在三处各自漂移：Go `statusByCode` 有 28 项，而 `PROTOCOL.md` 的 Unified Error Codes Table 只有 23 项（漏了 5 个 OAuth 与账号绑定错误码），TS `HubClient` 的错误解析也只对测试内临时字面量断言。TS `readServerFrame` 与 Go WebSocket 帧产出同样没有共享向量。手抄的向量表还可能悄悄缩成空表或单行表而空泛通过。

仓内此前没有 golden 机制，也没有 golden 更新纪律。Vitest 的 `toMatchSnapshot` / `toMatchInlineSnapshot` 在 `vitest -u` 下批量重写，没有按套件区分的显式环境变量，而单独依赖 golden 会诱发用 golden 取代独立 oracle 与属性测试。并行卡片（尤其是状态对账真值表）也需要在多个代理写 `shared/testing/fixtures` 之前先约定统一目录与文件规范，避免布局互不兼容。

## Decision

- **共享 fixture 归属与信封。** 跨语言 JSON 向量统一放 [shared/testing/fixtures](../../../../shared/testing/fixtures)，命名为 `<kebab-domain>-<kebab-topic>.cases.json`，信封固定为 `{ minCases, cases }`：`minCases` 是 `>= 2` 的整数，`cases` 非空且 `cases.length >= minCases`，每项是带唯一非空字符串 `id` 的对象。真值表文件沿用同一信封，每行作为一个带 `id` 的 case。`shared/testing/` 下这些文件与辅助模块仅供测试相对导入，不进 `sync-shared` 运行时清单。
- **两侧各自断言非空与显式下限。** TS 测试经 `loadFixtureCases`（[shared/testing/fixtures.ts](../../../../shared/testing/fixtures.ts)）以调用方字面量 `minimum` 加载，并在测试体内断言 `cases.length > 0` 与 `cases.length >= N`。Go 测试用 `runtime.Caller` 定位路径，并在 Go 测试代码里断言非空与 `len >= N`；两侧都不只信 JSON 内的 `minCases` 自证。
- **首组迁移契约：task-board / team-hub 线协议向量。** [team-hub-errors.cases.json](../../../../shared/testing/fixtures/team-hub-errors.cases.json)（下限 28）覆盖 `statusByCode` 全部错误码；[PROTOCOL.md](../../../../team-hub/PROTOCOL.md) 的 Unified Error Codes Table 补齐 5 个缺失错误码，使 `PROTOCOL.md`、`statusByCode` 与 fixture 在 Go 测试中一一对应，同时 TS `HubClient` 解析每条 fixture `envelope` 得到对应 `HubError`。[team-hub-server-frames.cases.json](../../../../shared/testing/fixtures/team-hub-server-frames.cases.json)（下限 16）包含在真实 Go hub socket 上验证产出的 `pong`、`resync_required`、`event` 规范帧及 TS `readServerFrame` 结果，以及 TS 宽容补默认值的非规范输入与被忽略的客户端帧、未知帧或畸形帧。`channel.ts` 改为复用 `HUB_PROTOCOL_VERSION` 与 `HUB_PROTOCOL_HEADER` 常量，去掉字符串字面量重复。
- **补齐 Go 对 `team-hub/contract` 的共读。** Go `contract_samples_test.go` 读取 `ws-handshake.json`（校验 header 形状、至少 3 条 `rejected` 样本在真实监听器上拨号得到精确 status 与 error code、客户端帧样本触发样本内 server 帧类型回复）与 `ws-events.json`（至少 12 个事件，并把真实 Go 域操作产生、从 channel 回放的事件对照目录中该事件的 payload 键与 JSON 值类型核验）。TS 继续经 `tests/support/contract.ts` 读同一批文件；REST 样本保持单一事实源在 `team-hub/contract/`。
- **显式环境变量 golden 与 oracle、PBT 配对。** `assertGolden` 与 `formatGoldenDiff`（[shared/testing/golden.ts](../../../../shared/testing/golden.ts)）默认做精确 UTF-8 字节比对，失败时报带 `-`/`+` 行的 diff。只有更新变量（默认 `DSH_UPDATE_GOLDEN`，可用套件专属 `updateEnv`）严格等于 `1` 或 `true` 时才写盘，且 `CI` 为真值时拒绝更新；更新时打印 diff，提交前须审 `git diff`。入库的差分 golden 位于 `dsh-task-board-team/tests/shared-fixtures.spec.ts`，与独立表驱动 oracle `oracleReadServerFrame`、400 次固定 seed 随机与对抗输入的 `forAll` PBT 以及两条具体负变异断言同文件运行。

## Testing

- **并入 `pnpm test:scripts` 的机械门禁。** [scripts/golden-discipline.mjs](../../../../scripts/golden-discipline.mjs) 及其 `node:test` 测试随 `pnpm test:scripts` 运行，该步骤本就在 CI 中启用。它禁止所有测试文件出现 `toMatchSnapshot` / `toMatchInlineSnapshot` 与直接 `writeFile*` 写 `.golden.` 路径；对入库 golden（非 `tmpdir`）的 `assertGolden` 测试强制要求 PBT 与 oracle（测试 helper 自身的 `tmpdir` 临时单测不受影响）；校验 `.cases.json` 信封；fixtures 目录为空即失败；任一 fixture 缺 TS 或 Go 任一侧测试引用即失败。fixture 共读核验检查 `scanSource(source).code`（抹除注释、保留字符串），只在注释里提到文件名不算该侧读取；入库 golden 判定限定在每个 `.golden.` 引用所属的 `assertGolden(...)` 调用区间或所在语句窗口内（窗口内出现临时目录调用、`/tmp/` 或 `.tmp` 路径，或引用了由 `tmpdir`/`mkdtempSync`/`inTempDir`/`withTempDir`/`usingTempDir` 绑定的变量/回调参数时才算临时 golden），文件别处的 `tmpdir(` 调用不再豁免入库 golden。词法屏蔽直接复用 `test-standards.mjs` 的 `scanSource`，不另写解析器。
- **Helper 单元测试。** `shared/tests/fixtures-golden.spec.ts` 覆盖 `loadFixtureCases` 的下限与重复 `id` 拒绝，以及 `assertGolden` 的字节一致通过、不一致报错不写盘、`0` 与 `yes` 等非布尔环境变量不触发更新、缺失 golden 拒绝、`CI` 更新拒绝、本地 `1`/`true` 更新、自定义 `updateEnv` 与 diff 渲染。
- **已执行的语言与包级检查。** 在 worktree 中实际运行并通过：`dsh-task-board-team` 包 vitest 与 `typecheck`、`shared` 定向 vitest 与 `tsgo --noEmit`、`team-hub/go` 的 `go vet ./...` 与 `go test ./...`（含 `-count=2` 重复运行）以及 `pnpm test:scripts`。
- **与 test-standards 的边界。** BDD 标题、Given/When/Then 标记、禁 sleep、禁 mock 与断言形态规则继续归属 [business test discipline gates](2026-09-16-business-test-discipline-gates.md)（`scripts/test-standards.mjs`）；新增 fixture 与 golden 测试满足这些规则且不增加基线计数。

## Alternatives considered

**把 `team-hub/contract/*.json` 复制或软链进 `shared/testing/fixtures/`。** 把 REST 样本复制到第二个目录等于给同一批线协议形状建了两个家，容易只改一处。REST 接口样本留在 `team-hub/contract/`，`shared/testing/fixtures/` 只放不重复的错误信封与 server 帧向量，并统一用 `.cases.json` 信封，保证一个事实只有一个家。

**把 golden 规则加进 `scripts/test-standards.mjs` 的 `RULES`。** 扩展 `RULES` 会改写 `scripts/test-standards-baseline.json` 的 `rules` 头，牵动与 golden 无关的基线与扫描器测试，且 P1-4 正在并行施工。独立的 `golden-discipline.mjs` 由 `scripts/*.test.mjs` 驱动，立刻经 `pnpm test:scripts` 获得 fail-closed CI 覆盖且零基线改动，同时复用 `scanSource` 避免重写词法屏蔽。

**直接用 Vitest 自带 `toMatchSnapshot` 与 `-u` 更新。** 自带快照在一次 `vitest -u` 下重写所有变化快照，无法要求按套件显式设置环境变量，也不能在 CI 拒绝更新，还容易诱导缺少独立 oracle 与 PBT 的纯快照测试。`assertGolden` 用一个小 helper 统一强制字节比对、显式布尔环境变量开启、CI 拒绝与 diff 输出。

## Consequences

今后在 `shared/testing/fixtures/` 新增共享 fixture，必须具备合法的 `.cases.json` 信封、字面量非空与下限断言，以及 TS 和 Go 双侧读取，否则 `pnpm test:scripts` 变红。新增 Go `statusByCode` 错误码或改动 `PROTOCOL.md` 错误表，若不同步共享错误 fixture，Go 测试即失败；改动 `readServerFrame` 或 Go server 帧键集会让 TS、Go fixture 测试与逐字节 golden 同时拦截。

更新入库 golden 成为显式本地动作：带 `DSH_UPDATE_GOLDEN=1`（或套件自己的 `updateEnv`）跑定向 vitest，并在提交前审 `git diff`。在 CI 设置该变量会直接抛错且不写盘，设成 `0` 或 `yes` 也不会触发更新。helper 自身的单元测试仍可在 `tmpdir` 下自由写临时 golden。

`shared/testing/` 保持纯测试用途，不由 `sync-shared.mjs` 镜像进包运行时产物，与 `pbt.ts`、`posix-shell.ts` 一致。后续 P0-1 等卡片可按 `.cases.json` 信封把真值表放进 `shared/testing/fixtures/`，直接继承非空、最少条数与 TS/Go 共读门禁。
