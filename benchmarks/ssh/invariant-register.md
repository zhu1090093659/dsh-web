# SSH 插件隐式不变量登记册

范围：`packages/dsh-ssh` 与 `packages/dsh-task-board-ssh` 的纯逻辑、存储、连接池、隧道、终端会话、流式执行与远端项目配置。`src/remote-projects/session-parser.ts`、`remote-scripts.ts`、`manager.ts` 仅作只读分析，不新增内部断言（由 Lead 并行改动）。

状态定义：
- `proved-by-enumeration`：有限小域穷举全部输入并断言输出域。
- `proved-by-model-check`：把并发/重试行为建模为有限状态与转移并逐状态验证。
- `pbt`：`shared/testing/pbt.ts` 固定 seed 属性测试（含缩小）。
- `existing-test`：仓库既有测试已钉住该不变量。
- `counterexample`：实现与不变量不一致，登记最小复现，不写失败测试。
- `fixed`：反例已修复，并由新增或更新的断言钉住。

## 统计

| 项目 | 数量 |
| --- | --- |
| 不变量总数 | 43 |
| proved-by-enumeration | 17 |
| proved-by-model-check | 1 |
| pbt | 11 |
| existing-test | 10 |
| fixed（反例已修复） | 4 |
| 反例小节条目（含附注在 SSH-10/SSH-23 的 2 条） | 6 |
| 有可复跑测试钉住（枚举 + 模型检查 + PBT + 既有测试） | 39 |

## dsh-ssh 不变量

| ID | 类型 | 不变量 | 源位置 | 验证方式 | 状态 |
| --- | --- | --- | --- | --- | --- |
| SSH-01 | 安全/解析 | `validateAlias` 仅接受首字符字母数字、其余为 `[A-Za-z0-9._-]` 的非空别名；因此合法别名不含路径分隔符、空白、控制字符，也不是 `.` 或 `..` | `src/store.ts:163-169` | 14 字符字母表长度 0..3 共 2955 个候选穷举；`tests/invariants-parsers.spec.ts` | proved-by-enumeration |
| SSH-02 | 安全 | `host` / `user` 拒绝空白与前导 shell 元字符（反引号、美元、分号、管道、与/或、重定向、括号、单双引号、反斜杠），且该检查在 ProxyCommand 展开之前 | `src/store.ts:80-97` | 既有 PBT `tests/host-validation-pbt.spec.ts`（固定 seed，host/user 注入元字符全部拒绝） | pbt |
| SSH-03 | 解析 | `port` 只接受 1..65535 的整数；0、负值、小数、非数与字符串全部拒绝 | `src/store.ts:102-104`, `308-310` | 15 个边界/非数输入穷举；`tests/invariants-parsers.spec.ts` | proved-by-enumeration |
| SSH-04 | 状态机/解析 | `proxyCommand` 与 `proxyJump` 互斥（create 校验输入、update 校验合并后的条目）；空白与 `none`（大小写无关）归一化为清空；归一化幂等 | `src/store.ts:111-116`, `320-326`, `778-784` | 10 组组合穷举 + 11 组归一化表；`tests/invariants-parsers.spec.ts`；既有 `tests/store.test.ts` 运输互斥用例 | proved-by-enumeration |
| SSH-05 | 资源上限/解析 | key 认证的私钥必须是 PEM/OpenSSH 头且 UTF-8 字节数不超过 49152；49152 通过、49153 拒绝；PUBLIC KEY 与无头文本拒绝 | `src/store.ts:14`, `807-811` | 5 个合法头、5 个非法头与两个边界长度穷举；`tests/invariants-parsers.spec.ts` | proved-by-enumeration |
| SSH-06 | 状态机/安全 | key 材料（`keyPath` 或 `privateKey`）变化且未给新口令时丢弃旧 passphrase；材料未变时保留旧 passphrase | `src/store.ts:349-357` | 既有 `tests/store.test.ts`「drops the stored passphrase when the key path changes without one」「keeps the stored passphrase when the key path is unchanged」 | existing-test |
| SSH-07 | 安全 | `summarize` 投影不含 password/passphrase/privateKey/agentPath；`forwardAgent` 恒为布尔；缺失的可选字段不输出 | `src/store.ts:235-264` | 既有 `tests/service.test.ts` 逐字段断言 + `tests/store.test.ts` 投影用例 | existing-test |
| SSH-08 | 安全 | 跨插件服务面固定为 `apiVersion`、`hosts.list/find`、`exec`、`upload`、`download`，只暴露公开主机字段 | `src/service.ts:9-21`, `93-121` | 既有 `tests/service.test.ts` | existing-test |
| SSH-09 | 解析/安全 | ProxyCommand token 展开单遍：`%h/%p/%r/%n/%%` 替换一次，插入值中的 token 不再展开，未知 `%X` 与孤立 `%` 原样保留 | `src/engine/proxy-command.ts:25-35` | 7 字符字母表长度 0..3 共 400 个命令对照参考实现穷举（目标字段本身含 `%` token）；`tests/invariants-parsers.spec.ts` | proved-by-enumeration |
| SSH-10 | 解析 | `parseJumpSpec` 接受的规格必有非空 host；port 缺省或为 1..65535 整数；user 缺省或非空；规范形式往返得到同一结果 | `src/engine/connection-pool.ts:266-300` | 6 host × 3 user × 10 port 共 180 组穷举 + 往返 + 10 个拒绝样例；`tests/invariants-parsers.spec.ts` | proved-by-enumeration |
| SSH-11 | 状态机/安全 | 损坏的 store 文件必须改名旁置为 `.corrupt-*` 并降级为空列表，不能覆盖原文件或把异常抛给调用方 | `src/store.ts:654-669` | 既有 `tests/store.test.ts`「renames a corrupt store aside instead of silently overwriting it」与新增 `tests/store-corrupt-shape.spec.ts`（内层条目形状校验） | fixed |
| SSH-12 | 状态机/安全 | store 写入先写同目录临时文件再 rename，文件模式 0600、目录 0700，失败清理临时文件 | `src/store.ts:750-763` | 既有 `tests/store.test.ts`「writes the store with owner-only permissions」「renames a corrupt store aside...」 | existing-test |
| SSH-13 | 状态机/资源上限 | 池清扫只回收 `!pinned && inFlight === 0 && idleAt < cutoff` 的记录；pinned 或在途记录永不回收 | `src/engine/connection-pool.ts:500-507` | pinned × inFlight(0/1/2) × 过期/未过期共 12 状态穷举；`tests/invariants-concurrency.spec.ts` | proved-by-enumeration |
| SSH-14 | 并发 | `disposeRecord(engine, alias, record)` 仅当该 record 仍是 alias 当前所有者时才删除并 end；过期 record 的销毁请求是空操作，不误杀新连接 | `src/engine/connection-pool.ts:483-489` | 新/旧 record 两状态所有权用例；`tests/invariants-concurrency.spec.ts` | proved-by-enumeration |
| SSH-15 | 并发/状态机 | `withClient` 重试上限为 `attempts`（默认 3）；非 `broken` 失败不重试；取消（前置或中途）不重试、不销毁、不重放；成功与失败后 `inFlight` 归零 | `src/engine/connection-pool.ts:544-573` | 记录状态 × 结果 × 取消时机 × attempts 有限状态模型（8 个场景，含 1/2/3/默认上限）；`tests/invariants-concurrency.spec.ts` | proved-by-model-check |
| SSH-16 | 并发/状态机 | 同 alias 并发 `acquire` 复用同一个 pending promise，不发起第二次连接；`markPoolDisposed` 后 `acquire` 立即拒绝；`invalidateAlias` 清除 pending 并递增代数 | `src/engine/connection-pool.ts:423-449` | 三状态用例；`tests/invariants-concurrency.spec.ts`；既有 `tests/connection-pool.test.ts` 覆盖在途代数与销毁拒绝 | proved-by-enumeration |
| SSH-17 | 并发/状态机 | `stopTunnel`：先摘 listener/detach/关闭 server/销毁 sockets；同一 pooled record 仍被其他 tunnel 共享时不 unpin 不 end；最后一个所有者停止时 `broken` 或 `inFlight > 0` 走 dispose，否则清除 pinned 并保留连接 | `src/engine/tunnel.ts:157-183` | 共享(2) × 池归属(same/other/none) × broken(2) × inFlight(0/1) 共 24 状态穷举；`tests/invariants-concurrency.spec.ts` | proved-by-enumeration |
| SSH-18 | 解析/资源上限 | `startTunnel` 的 remotePort/localPort 必须是 1..65535 整数，且校验发生在 store 查询、id 自增与监听之前 | `src/engine/tunnel.ts:49-59` | 6 个非法端口 × remote/local 穷举并断言 store 未被访问、`nextTunnelId` 未变；`tests/invariants-concurrency.spec.ts` | proved-by-enumeration |
| SSH-19 | 状态机/资源上限 | 终端会话远端退出只标记 exited 并保留记录供回放；`end` 清理 reapTimer、sockets、shell 与待答 2FA；无 socket 时按 idleMs / exitGraceMs 回收 | `src/engine/terminal-sessions.ts:205-234`, `324-334` | 既有 `tests/terminal-sessions.test.ts` 多例（idle 回收、退出宽限重连、dispose 释放 2FA） | existing-test |
| SSH-20 | 并发/资源上限 | 终端背压迟滞：任一 socket `> 1 MiB` 才 pause，全部 `<= 512 KiB` 才 resume；exit/无 shell 时不调整 | `src/engine/terminal-sessions.ts:14-17`, `293-309` | 既有 `tests/terminal-sessions.test.ts`「operator sees a backpressured terminal resume automatically once the socket drains or disconnects」 | existing-test |
| SSH-21 | 资源上限/编码 | 终端 scrollback 累计字节 `<= maxBufferBytes`；按 UTF-8 码点边界截尾；最新 chunk 永不丢失；回放是完整输出流的后缀且无 U+FFFD/孤立代理项 | `src/engine/terminal-sessions.ts:237-271` | 固定 seed 随机多字节 chunk 序列（createPrng(0x7e4a11)，120 runs，cap 4..24）；`tests/invariants-stream.spec.ts` | pbt |
| SSH-22 | 资源上限/编码 | `appendOutput`：未截断时输出等于输入且字节数 `<= maxBytes`；截断时输出为可解码前缀 + `…[output truncated]`，前缀字节 `<= maxBytes`、不拆码点、无 U+FFFD；截断后不再接受数据 | `src/engine/connection-pool.ts:221-258` | 随机 UTF-8 字节切分与 cap 0..40 PBT（seed 0x51a7c0，250 runs）；`tests/invariants-stream.spec.ts` | pbt |
| SSH-23 | 资源上限/并发 | `execStreamCommand` 的 stdout/stderr 各自有累计字节上限；stdout 超限置 `truncated`；`collectStdout=false` 时 buffer 为空且不置位；`attempts` 缺省为 1（不重放） | `src/engine/stream-exec.ts:65-80`, `94`, `229-247` | stdout cap 5 值 × 分片、stderr cap 3 值（含截断置位断言）、单次尝试与取消用例；`tests/invariants-stream.spec.ts` | proved-by-enumeration |
| SSH-24 | 解析/资源上限 | `ssh_config` Include 以 realpath 去重，循环引用只读一次；深度上限 16（根为 0，最多 17 个文件）；`Match` 块不并入前一个 Host | `src/ssh-config.ts:27`, `78-108`, `129-133` | 两文件 16 个全体有向 include 图穷举 + 25 层链断言恰读 17 个 Host；`tests/invariants-stream.spec.ts`；Match 用例既有 `tests/store.test.ts` | proved-by-enumeration |
| SSH-25 | 资源上限/解析 | 远端项目配置归一化：pinned 去重且最多 64；设备 alias 去重且去控制字符；缓存写入截到 32 设备、80 projects、50 sessions、200 models、100 presets，`syncing -> idle`、`stale: true`，坏版本缓存读为空；文件 0600 原子写 | `src/remote-projects/config-store.ts:18-21`, `55-100`, `211-258` | 三组用例（70 次 pin、手工脏配置、40 份超限快照 + 版本不匹配 + removeAlias）；`tests/invariants-stream.spec.ts` | proved-by-enumeration |
| SSH-26 | 解析/资源上限 | `parseGitHead` 仅 40/64 位十六进制 commit 返回 7 位前缀，branch ref 取叶名；`normalizeSessionMetaPaths` 丢弃非字符串、保序去重，唯一路径超过 100 抛错 | `src/remote-projects/session-meta.ts:11-49` | 十六进制长度 0..70 穷举 + ref 表 + 100/101 边界；`tests/invariants-parsers.spec.ts` | proved-by-enumeration |
| SSH-27 | 资源上限/状态机 | ProxyCommand 子进程 stderr 只保留尾部 4096 字节；kill 只触发一次，SIGTERM 后 2 s 升级 SIGKILL；正常退出清理升级定时器且重复 stdin 错误不叠加监听 | `src/engine/proxy-command.ts:19-22`, `81-112` | 既有 `tests/proxy-command.test.ts`（清理升级定时器、去重 stdin 错误、死亡子进程报错） | existing-test |
| SSH-28 | 并发/状态机 | 在途 `acquire` 完成时若代数变化或池已 dispose，必须结束新连接且不写入池并报错；dispose 后后续 acquire 立即拒绝 | `src/engine/connection-pool.ts:423-434`, `459-464` | 既有 `tests/connection-pool.test.ts`「operator dropping an alias while acquire is in flight...」「operator disposing the pool while acquire is in flight...」 | existing-test |

## dsh-task-board-ssh 不变量

| ID | 类型 | 不变量 | 源位置 | 验证方式 | 状态 |
| --- | --- | --- | --- | --- | --- |
| TB-01 | 安全/编码 | `shellQuote` 生成单一 POSIX 单引号词，真 `sh` 展开后与原值逐字节一致（含单引号、换行、`$`、反引号、分号、竖线、星号、问号）；含 NUL 抛 `RangeError` | `src/core/shell.ts:9-12` | 12 字符字母表长度 0..3 共 1885 个值经真实 `sh -c printf '%s\0'` 往返；`tests/invariants-core.spec.ts` | proved-by-enumeration |
| TB-02 | 安全/编码 | `shellWriteFile` 用 `printf '%s'` 精确写回含引号、换行、替换与反引号的内容；`shellWriteFiles` 以 `&&` 串联 | `src/core/shell.ts:25-31` | 既有 `tests/core-shell.spec.ts`（真实 sh 写入后读回精确字节、目录路径含空格与引号） | existing-test |
| TB-03 | 安全/解析 | `isRunId` 只接受 1..128 位 `[A-Za-z0-9._-]` 且非 `.`/`..`；因此恒为单一路径段；`runDirectory`/`runFilePath` 对非法 runId 在拼接前抛 `RangeError` | `src/core/launcher.ts:36`, `59-69` | 13 字符字母表长度 0..3 共 2380 个候选穷举 + 127/128/129 长度边界；`tests/invariants-core.spec.ts` | proved-by-enumeration |
| TB-04 | 解析/安全 | `parseSshTarget` 对任意结构值不抛出；拒绝未知字段；接受域满足 host 字符集/长度、in-place 路径绝对且无 NUL/换行、git url 不以 `-` 开头且无空白/NUL、base 不以 `-` 开头且满足 git ref 规则、custom agent 必有 command、内置 agent 不得带 command | `src/core/target.ts:132-143`, `180-229`, `297-310` | 300 runs 任意嵌套 JSON  totality PBT + 400 runs 目标域 PBT + 前导 `-`/空白/NUL/base 有限表；`tests/invariants-core.spec.ts` | pbt |
| TB-05 | 解析 | `parseSshRunRecord` 接受域：runId 1..128 合法字符且非 `.`/`..`、phase 闭集、数值有限、可选文本 `<= 2048`；未知键拒绝；对任意值不抛 | `src/core/target.ts:312-337` | 400 runs 随机记录 PBT（合法与损坏字段混合）；`tests/invariants-core.spec.ts` | pbt |
| TB-06 | 解析/安全 | `parseSshActionRequest` 对任意值不抛；action 闭集；非 refresh 必须有合法 taskId（非空、无空白、`<=128`）；follow-up/rework 文本非空且 `<= 4000`；set-target 必须通过 `parseSshTarget`；未知信封/载荷键拒绝 | `src/core/action.ts:103-142`, `153-228` | 400 runs 随机 action 信封 PBT；`tests/invariants-core.spec.ts` | pbt |
| TB-07 | 解析 | `parseSshLedgerPayload` 对任意值不抛；version 必须为 1；坏 history 条目丢弃不拒绝整包，坏 pending 丢弃，target/activeRun 严格校验；已接受载荷再次解析结果相同（幂等） | `src/core/ledger.ts:211-279` | 400 runs 随机/损坏载荷 PBT（含 re-parse 深等）+ 既有 `tests/core-ledger.spec.ts` 容错用例 | pbt |
| TB-08 | 资源上限/编码 | `trimSshLedgerPayload` 在 `maxBytes >= 256` 时序列化结果严格 `< maxBytes`；history 为原数组尾缀且 `<= maxHistory`；文本按字段上限（runId 128、sessionId/branch 200、summary/error 512、pending 4000、errorCode 64）裁剪；不拆代理对；结果可解析且幂等 | `src/core/ledger.ts:73-206` | 150 runs 随机长文本/多字节/多记录载荷 PBT（cap 256..2048，maxHistory 0..6）；`tests/invariants-core.spec.ts` | pbt |
| TB-09 | 状态机 | 裁剪丢失顺序：最旧 history -> activeRun 文本原子剥离（branch/summary/error 同时去留）-> activeRun -> target -> 最后 pending；pending 仅在只含 pending 的最小外壳仍 `>= maxBytes` 时丢弃；保留 activeRun 时 target 必保留 | `src/core/ledger.ts:146-206` | 两条 150 runs PBT（pending 阈值判定、丢失顺序与原子剥离）；`tests/invariants-core.spec.ts` | pbt |
| TB-10 | 解析 | `parseLauncherStatus` 状态词表闭集（running/exited/cancelled/lost/missing/not-running），未知词降级为 `unknown` 且不输出其他字段；pid 仅正整数；exit/bytes 仅整数；首个非空行生效 | `src/core/launcher.ts:153-187` | 状态/数值有限表穷举（含空数值与负 bytes 拒绝）+ 400 runs 任意状态文本 PBT；`tests/invariants-core.spec.ts` | pbt |
| TB-11 | 安全/资源上限 | launcher 安装经 PID 后缀 staging 文件 + chmod 700 + `mv -f`；调用命令的 stateDir/runId/verb/offset 全部为独立引用词；run 文件由 provider 与 launcher 分片持有互不覆盖 | `src/core/launcher.ts:72-141` | 既有 `tests/core-launcher.spec.ts`（真实 sh 安装、幂等、覆盖、含空格目录、动词与非法 offset 拒绝） | existing-test |
| TB-12 | 解析/状态机 | `composeDraftPayload` 仅在 `parseSshLedgerPayload` 接受时返回草稿；返回的草稿解析后 target 与输入一致、history 为空 | `src/core/ledger.ts:285-287` | 300 runs 随机目标 PBT；`tests/invariants-core.spec.ts` | pbt |
| TB-13 | 解析/安全 | 任务卡 host 别名语法与 dsh-ssh 主机别名语法一致（首字符字母数字，1..128 位） | `src/core/target.ts:109`、`src/host/settings.ts:21` 对 `packages/dsh-ssh/src/store.ts:163` | `tests/invariants-core.spec.ts` 新增 alias 语法用例 + 既有目标测试 | fixed |
| TB-14 | 解析 | 状态行数字字段必须是非空整数（exit 可为负、bytes 非负），空串不得被读成 0 | `src/core/launcher.ts:178-195` | `tests/invariants-core.spec.ts` 数值表穷举（含空串与负 bytes） | fixed |
| TB-15 | 资源上限 | `trimSshLedgerPayload` 仅在 `maxBytes` 不小于最小载荷外壳时严格小于 `maxBytes`，注释已与实现及 TB-08 的 `maxBytes >= 256` 域对齐 | `src/core/ledger.ts:146-150`, `199-205` | TB-08 的 150 runs PBT 覆盖 `cap 256..2048` | fixed |

## 反例

以下 6 条反例均已由 Lead 验收修复，并补充或更新断言；原始最小复现保留作为回归依据。

### SSH-C1：store 内层条目损坏时读取抛 TypeError 且未旁置文件
- 位置：`packages/dsh-ssh/src/store.ts:654-669`（`readStored` 只校验 `hosts` 为数组）、`685-695`（`hydrate` 直接读 `host.auth.password`）、`235-243`（`summarize` 直接读 `entry.auth.kind`）。
- 最小复现：文件内容 `{"version":2,"hosts":[{"alias":"a"}]}`，构造 `new HostStore(path, missingConfig, testVault)` 后调用 `store.list()`。
- 当前行为：`store.list()` 抛 `TypeError: Cannot read properties of undefined (reading 'password')`；`store.listSummaries()` 抛 `TypeError: Cannot read properties of undefined (reading 'kind')`；文件仍在原路径，未生成 `.corrupt-*` 备份。
- 期望：与非法 JSON 一致，旁置为 `<path>.corrupt-<ts>` 并降级为空列表（秘密无关的 `listSummaries` 至少不抛错），不覆盖原文件。
- 影响：任何手工编辑/部分写入导致的合法 JSON 损坏会让主机列表、面板、Agent 工具读取全部抛错，且没有恢复路径。

### SSH-C2：execStreamCommand 的 stderr 截断不置位 `truncated`
- 位置：`packages/dsh-ssh/src/engine/stream-exec.ts:229-247`（stdout 分支 `if (next.truncated) truncated = true`，stderr 分支只更新 `errBytes`）；结果字段见 `stream-exec.ts:148-160`。
- 最小复现：fake client 的 `exec` 同步回调一个假 channel；调用 `execStreamCommand(engine, 'h', 'cmd', { timeoutMs: 0, maxStdoutBytes: 100, maxStderrBytes: 0 })`，随后触发 `channel.stderr.emit('data', Buffer.from('err'))` 与 `channel.emit('close', 0)`。
- 当前行为：`settled.stderr === ''`，`settled.truncated === false`；同样在 `maxStderrBytes: 3` 下 stderr 只保留 3 字节但 `truncated` 仍为 `false`（stdout 未超限时）。
- 期望：stderr 发生截断时同样置位 `truncated`（或新增明确的 stderr 截断字段）。
- 影响：`remote-projects/manager.ts` 等调用方无法区分完整 stderr 与被截断的 stderr，诊断信息可能静默丢失。

### SSH-C3：parseJumpSpec 接受内含空白的跳板地址
- 位置：`packages/dsh-ssh/src/engine/connection-pool.ts:266-300`（只在 `268` 行对整串 `trim()`，未校验 host 段空白）。
- 最小复现：`parseJumpSpec('a b')` 与 `parseJumpSpec('h :22')`。
- 当前行为：分别返回 `{ host: 'a b' }` 与 `{ host: 'h ', port: 22 }`，被当作合法跳板地址。
- 期望：返回 `undefined`（与 `'   '`、`'h:0'` 一样在解析期拒绝）。
- 影响：错误延后到 ssh2 的连接/DNS 阶段，报错不指向配置错误；host 不进 shell，未发现命令注入路径。

### TB-C1：parseLauncherStatus 把空数字字段读成 0 并接受负 bytes
- 位置：`packages/dsh-task-board-ssh/src/core/launcher.ts:178-185`（`Number(fields.get('exit'))` 对空串得 0，`fields.has('exit')` 仍为真；`bytes` 未要求 `>= 0`）。
- 最小复现：`parseLauncherStatus('state=exited exit=')`、`parseLauncherStatus('state=running bytes=')`、`parseLauncherStatus('state=running bytes=-1')`。
- 当前行为：分别返回 `{ state: 'exited', exitCode: 0 }`、`{ state: 'running', bytes: 0 }`、`{ state: 'running', bytes: -1 }`。
- 期望：空数字字段视为缺省（不放入 `exitCode`/`bytes`）；`bytes` 必须为非负整数。
- 影响：损坏或被篡改的远端状态行可把缺失的 exit 读成成功码 0（`src/host/engine.ts:1371` 以 `exitCode !== 0` 判失败，0 走成功分支）；负 bytes 进入 `run.bytes` 与日志游标（`src/host/engine.ts:1021`, `1076`, `1283`），后续 `tail` 以负 offset 调 `buildLauncherCommand`（`src/core/launcher.ts:102`）抛 `RangeError`，被 `engine.ts` 捕获后重复记日志，日志游标可停留在负值。自有 launcher 脚本正常不会输出这些形态，属远端输出信任边界加固项。

### TB-C2：任务卡 host 别名语法比 dsh-ssh 主机别名语法更宽
- 位置：`packages/dsh-task-board-ssh/src/core/target.ts:109`（`HOST_ALIAS_RE = /^[A-Za-z0-9._-]{1,128}$/`）对 `packages/dsh-ssh/src/store.ts:163`（`ALIAS_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/`）。
- 最小复现：`parseSshTarget({ mode: 'direct', host: '-bad', agent: { kind: 'dsh' }, workspace: { kind: 'in-place', path: '/work/dir' } })`。
- 当前行为：返回 `ok: true`，`value.host === '-bad'`；而 `validateAlias('-bad')` 返回错误 `alias must be letters, digits, dots, hyphens or underscores`。
- 期望：任务卡与 dsh-ssh 共用同一别名语法（首字符字母数字），或在解析期明确拒绝 store 永远无法创建的别名。
- 影响：卡片可以保存一个 `dshSsh` 主机存储永远无法创建/导入的 alias（如 `-bad`、`.x`、`_x`），执行时才以 `alias ... not found` 失败；无命令注入（该字段只作服务查找键）。

### TB-C3：账本裁剪在极小 maxBytes 下无法满足「结果恒严格小于 maxBytes」
- 位置：`packages/dsh-task-board-ssh/src/core/ledger.ts:146-150`（注释）、`199-205`（所有可丢字段丢完后直接返回 `candidate`）。
- 最小复现：`trimSshLedgerPayload({ version: 1, updatedAt: 1, history: [] }, { maxBytes: 10 })`。
- 当前行为：返回 `{"version":1,"updatedAt":1,"history":[]}`，序列化 40 字节，`>= 10`。
- 期望：当 `maxBytes` 小于最小外壳字节数时抛出参数错误，或把注释/契约改为「`maxBytes` 不小于最小外壳时严格小于」。
- 影响：当前唯一生产调用方 `src/host/payload.ts:25` 使用默认 `64 KiB`，不触发；仅影响传入极小 `maxBytes` 的直接调用方与契约文字。

## 复跑

```sh
node scripts/test-standards.mjs --check packages/dsh-ssh/tests/invariants packages/dsh-task-board-ssh/tests/invariants
(cd packages/dsh-ssh && ../../node_modules/.bin/vitest run tests/invariants-parsers.spec.ts tests/invariants-concurrency.spec.ts tests/invariants-stream.spec.ts)
(cd packages/dsh-task-board-ssh && ../../node_modules/.bin/vitest run tests/invariants-core.spec.ts)
```

新增测试文件：
- `packages/dsh-ssh/tests/invariants-parsers.spec.ts`（10 用例）
- `packages/dsh-ssh/tests/invariants-concurrency.spec.ts`（10 用例）
- `packages/dsh-ssh/tests/invariants-stream.spec.ts`（11 用例）
- `packages/dsh-task-board-ssh/tests/invariants-core.spec.ts`（16 用例）
