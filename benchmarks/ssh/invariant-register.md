# SSH 插件隐式不变量登记册

> **2026-12-21 校准提示**：下方原表保留初版登记标签（仅对 `SSH-08`、`SSH-17`、`SSH-26`、`SSH-33` 修正了文字/状态，并刷新了 `store.ts` 相关行的漂移行号与统计表计数使其与实际行一致）。2026-12-20 审计核实初版的 `proved-by-enumeration`、`proved-by-model-check`、`pbt` 标签存在高估（大量手写样例或小抽样标成穷举、1 条 `model-check` 实际无 BFS/visited 集、多条裸 `generate` 无缩小或纯样例标成 `pbt`）。标签真实强度校准与审计第 5 节 **C-01..C-25** 反例的最新闭环状态见文末 `## 2026-12-21 审计校准与 C-01..C-25 反例闭环表`，引用本登记册时请同时读该节。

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
| 不变量总数 | 73 |
| proved-by-enumeration | 22 |
| proved-by-model-check | 1 |
| pbt | 22 |
| existing-test | 11 |
| fixed（反例已修复） | 16 |
| counterexample（未修复反例） | 0 |
| 反例小节条目（含原有 6 条、AG-C1..AG-C8 与 CE1..CE4 共 18 条） | 0 |
| 有可复跑测试钉住（枚举 + 模型检查 + PBT + 既有测试） | 0 |

## dsh-ssh 不变量

| ID | 类型 | 不变量 | 源位置 | 验证方式 | 状态 |
| --- | --- | --- | --- | --- | --- |
| SSH-01 | 安全/解析 | `validateAlias` 仅接受首字符字母数字、其余为 `[A-Za-z0-9._-]` 的非空别名；因此合法别名不含路径分隔符、空白、控制字符，也不是 `.` 或 `..` | `src/store.ts:208, 211` | 14 字符字母表长度 0..3 共 2955 个候选穷举；`tests/invariants-parsers.spec.ts` | proved-by-enumeration |
| SSH-02 | 安全 | `host` / `user` 拒绝空白与前导 shell 元字符（反引号、美元、分号、管道、与/或、重定向、括号、单双引号、反斜杠），且该检查在 ProxyCommand 展开之前 | `src/store.ts:80-97` | 既有 PBT `tests/host-validation-pbt.spec.ts`（固定 seed，host/user 注入元字符全部拒绝） | pbt |
| SSH-03 | 解析 | `port` 只接受 1..65535 的整数；0、负值、小数、非数与字符串全部拒绝 | `src/store.ts:104` | 15 个边界/非数输入穷举；`tests/invariants-parsers.spec.ts` | proved-by-enumeration |
| SSH-04 | 状态机/解析 | `proxyCommand` 与 `proxyJump` 互斥（create 校验输入、update 校验合并后的条目）；空白与 `none`（大小写无关）归一化为清空；归一化幂等 | `src/store.ts:111-116`, `320-326`, `778-784` | 10 组组合穷举 + 11 组归一化表；`tests/invariants-parsers.spec.ts`；既有 `tests/store.test.ts` 运输互斥用例 | proved-by-enumeration |
| SSH-05 | 资源上限/解析 | key 认证的私钥必须是 PEM/OpenSSH 头且 UTF-8 字节数不超过 49152；49152 通过、49153 拒绝；PUBLIC KEY 与无头文本拒绝 | `src/store.ts:865` | 5 个合法头、5 个非法头与两个边界长度穷举；`tests/invariants-parsers.spec.ts` | proved-by-enumeration |
| SSH-06 | 状态机/安全 | key 材料（`keyPath` 或 `privateKey`）变化且未给新口令时丢弃旧 passphrase；材料未变时保留旧 passphrase | `src/store.ts:404` | 既有 `tests/store.test.ts`「drops the stored passphrase when the key path changes without one」「keeps the stored passphrase when the key path is unchanged」 | existing-test |
| SSH-07 | 安全 | `summarize` 投影不含 password/passphrase/privateKey/agentPath；`forwardAgent` 恒为布尔；缺失的可选字段不输出 | `src/store.ts:280` | 既有 `tests/service.test.ts` 逐字段断言 + `tests/store.test.ts` 投影用例 | existing-test |
| SSH-08 | 安全 | 跨插件服务面固定为 `apiVersion`、`hosts.list/find`、`exec`、`openChannel`、`upload`、`download` 六个成员，只暴露公开主机字段；消费方 `dsh-task-board-ssh` 的 `contract.ts` 将后增 `openChannel` 记为可选 `openChannel?` 以兼容旧版宿主服务并由 AST 测试钉住签名 | `src/service.ts:135`（`openChannel` 接口） | `tests/service.test.ts`（含 `openChannel` 成员断言）+ `packages/dsh-task-board-ssh/tests/contract-surface-pbt.spec.ts`（AST 对齐与 `on*` 返回类型） | existing-test |
| SSH-09 | 解析/安全 | ProxyCommand token 展开单遍：`%h/%p/%r/%n/%%` 替换一次，插入值中的 token 不再展开，未知 `%X` 与孤立 `%` 原样保留 | `src/engine/proxy-command.ts:25-35` | 7 字符字母表长度 0..3 共 400 个命令对照参考实现穷举（目标字段本身含 `%` token）；`tests/invariants-parsers.spec.ts` | proved-by-enumeration |
| SSH-10 | 解析 | `parseJumpSpec` 接受的规格必有非空 host；port 缺省或为 1..65535 整数；user 缺省或非空；规范形式往返得到同一结果 | `src/engine/connection-pool.ts:266-300` | 6 host × 3 user × 10 port 共 180 组穷举 + 往返 + 10 个拒绝样例；`tests/invariants-parsers.spec.ts` | proved-by-enumeration |
| SSH-11 | 状态机/安全 | 损坏的 store 文件必须改名旁置为 `.corrupt-*` 并降级为空列表，不能覆盖原文件或把异常抛给调用方 | `src/store.ts:702` | 既有 `tests/store.test.ts`「renames a corrupt store aside instead of silently overwriting it」与新增 `tests/store-corrupt-shape.spec.ts`（内层条目形状校验） | fixed |
| SSH-12 | 状态机/安全 | store 写入先写同目录临时文件再 rename，文件模式 0600、目录 0700，失败清理临时文件 | `src/store.ts:808` | 既有 `tests/store.test.ts`「writes the store with owner-only permissions」「renames a corrupt store aside...」 | existing-test |
| SSH-13 | 状态机/资源上限 | 池清扫只回收 `!pinned && inFlight === 0 && idleAt < cutoff` 的记录；pinned 或在途记录永不回收 | `src/engine/connection-pool.ts:500-507` | pinned × inFlight(0/1/2) × 过期/未过期共 12 状态穷举；`tests/invariants-concurrency.spec.ts` | proved-by-enumeration |
| SSH-14 | 并发 | `disposeRecord(engine, alias, record)` 仅当该 record 仍是 alias 当前所有者时才删除并 end；过期 record 的销毁请求是空操作，不误杀新连接 | `src/engine/connection-pool.ts:483-489` | 新/旧 record 两状态所有权用例；`tests/invariants-concurrency.spec.ts` | proved-by-enumeration |
| SSH-15 | 并发/状态机 | `withClient` 重试上限为 `attempts`（默认 3）；非 `broken` 失败不重试；取消（前置或中途）不重试、不销毁、不重放；成功与失败后 `inFlight` 归零 | `src/engine/connection-pool.ts:544-573` | 记录状态 × 结果 × 取消时机 × attempts 有限状态模型（8 个场景，含 1/2/3/默认上限）；`tests/invariants-concurrency.spec.ts` | proved-by-model-check |
| SSH-16 | 并发/状态机 | 同 alias 并发 `acquire` 复用同一个 pending promise，不发起第二次连接；`markPoolDisposed` 后 `acquire` 立即拒绝；`invalidateAlias` 清除 pending 并递增代数 | `src/engine/connection-pool.ts:423-449` | 三状态用例；`tests/invariants-concurrency.spec.ts`；既有 `tests/connection-pool.test.ts` 覆盖在途代数与销毁拒绝 | proved-by-enumeration |
| SSH-17 | 并发/状态机 | `stopTunnel`：先摘 listener/detach/关闭 server/销毁 sockets；同一 pooled record 仍被其他 tunnel 共享时不 unpin 不 end；`pool` 已替换该 record 时走 `endRecordChain` 不误杀新链；`id` 不存在返回 `false`；最后一个所有者停止时 **`!broken && inFlight > 0` 清除 pinned 保留连接**（保护在途请求），`broken || inFlight === 0` 才 `disposeRecord` | `src/engine/tunnel.ts` | 新增独立参考模型 PBT：`packages/dsh-ssh/tests/pbt-tunnel-and-pool-wave.spec.ts`（K08 `stopTunnel` 随机模型，带 shrink 与 2 个负向变异断言）+ 既有 `tests/invariants-concurrency.spec.ts` | pbt |
| SSH-18 | 解析/资源上限 | `startTunnel` 的 remotePort/localPort 必须是 1..65535 整数，且校验发生在 store 查询、id 自增与监听之前 | `src/engine/tunnel.ts:49-59` | 6 个非法端口 × remote/local 穷举并断言 store 未被访问、`nextTunnelId` 未变；`tests/invariants-concurrency.spec.ts` | proved-by-enumeration |
| SSH-19 | 状态机/资源上限 | 终端会话远端退出只标记 exited 并保留记录供回放；`end` 清理 reapTimer、sockets、shell 与待答 2FA；无 socket 时按 idleMs / exitGraceMs 回收 | `src/engine/terminal-sessions.ts:205-234`, `324-334` | 既有 `tests/terminal-sessions.test.ts` 多例（idle 回收、退出宽限重连、dispose 释放 2FA） | existing-test |
| SSH-20 | 并发/资源上限 | 终端背压迟滞：任一 socket `> 1 MiB` 才 pause，全部 `<= 512 KiB` 才 resume；exit/无 shell 时不调整 | `src/engine/terminal-sessions.ts:14-17`, `293-309` | 既有 `tests/terminal-sessions.test.ts`「operator sees a backpressured terminal resume automatically once the socket drains or disconnects」 | existing-test |
| SSH-21 | 资源上限/编码 | 终端 scrollback 累计字节 `<= maxBufferBytes`；按 UTF-8 码点边界截尾；最新 chunk 永不丢失；回放是完整输出流的后缀且无 U+FFFD/孤立代理项 | `src/engine/terminal-sessions.ts:237-271` | 固定 seed 随机多字节 chunk 序列（createPrng(0x7e4a11)，120 runs，cap 4..24）；`tests/invariants-stream.spec.ts` | pbt |
| SSH-22 | 资源上限/编码 | `appendOutput`：未截断时输出等于输入且字节数 `<= maxBytes`；截断时输出为可解码前缀 + `…[output truncated]`，前缀字节 `<= maxBytes`、不拆码点、无 U+FFFD；截断后不再接受数据 | `src/engine/connection-pool.ts:221-258` | 随机 UTF-8 字节切分与 cap 0..40 PBT（seed 0x51a7c0，250 runs）；`tests/invariants-stream.spec.ts` | pbt |
| SSH-23 | 资源上限/并发 | `execStreamCommand` 的 stdout/stderr 各自有累计字节上限；stdout 超限置 `truncated`；`collectStdout=false` 时 buffer 为空且不置位；`attempts` 缺省为 1（不重放） | `src/engine/stream-exec.ts:65-80`, `94`, `229-247` | stdout cap 5 值 × 分片、stderr cap 3 值（含截断置位断言）、单次尝试与取消用例；`tests/invariants-stream.spec.ts` | proved-by-enumeration |
| SSH-24 | 解析/资源上限 | `ssh_config` Include 以 realpath 去重，循环引用只读一次；深度上限 16（根为 0，最多 17 个文件）；`Match` 块不并入前一个 Host | `src/ssh-config.ts:27`, `78-108`, `129-133` | 两文件 16 个全体有向 include 图穷举 + 25 层链断言恰读 17 个 Host；`tests/invariants-stream.spec.ts`；Match 用例既有 `tests/store.test.ts` | proved-by-enumeration |
| SSH-25 | 资源上限/解析 | 远端项目配置归一化：pinned 去重且最多 64；设备 alias 去重且去控制字符；缓存写入截到 32 设备、80 projects、50 sessions、200 models、100 presets，`syncing -> idle`、`stale: true`，坏版本缓存读为空；文件 0600 原子写 | `src/remote-projects/config-store.ts:18-21`, `55-100`, `211-258` | 三组用例（70 次 pin、手工脏配置、40 份超限快照 + 版本不匹配 + removeAlias）；`tests/invariants-stream.spec.ts` | proved-by-enumeration |
| SSH-26 | 解析/资源上限 | `parseGitHead`：`ref: refs/heads/<name>` 返回完整分支名 `<name>`（如 `refs/heads/a/b` 返回 `a/b` 而非叶名 `b`，空名返回 `null`）；其它 `ref:` 返回最后一个 `/` 后片段；40/64 位十六进制 commit 返回前 7 位前缀，其余返回 `null`；`normalizeSessionMetaPaths` 丢弃非字符串、保序去重，唯一路径超过 100 抛错 | `src/remote-projects/session-meta.ts` | `tests/invariants-parsers.spec.ts` 固定表用例（hex 长度、分支 ref 期望 `a/b`、100/101 边界）；非全域穷举，标 `existing-test` | existing-test |
| SSH-27 | 资源上限/状态机 | ProxyCommand 子进程 stderr 只保留尾部 4096 字节；kill 只触发一次，SIGTERM 后 2 s 升级 SIGKILL；正常退出清理升级定时器且重复 stdin 错误不叠加监听 | `src/engine/proxy-command.ts:19-22`, `81-112` | 既有 `tests/proxy-command.test.ts`（清理升级定时器、去重 stdin 错误、死亡子进程报错） | existing-test |
| SSH-28 | 并发/状态机 | 在途 `acquire` 完成时若代数变化或池已 dispose，必须结束新连接且不写入池并报错；dispose 后后续 acquire 立即拒绝 | `src/engine/connection-pool.ts:423-434`, `459-464` | 既有 `tests/connection-pool.test.ts`「operator dropping an alias while acquire is in flight...」「operator disposing the pool while acquire is in flight...」 | existing-test |
| SSH-29 | 资源上限/解析 | 每次完整索引探测（worker 或一次性脚本）在远端 `$DSH_HOME/dsh-ssh-index-cache-v1.json` 以临时文件 + rename 原子写入 0600、≤1 MiB 的快照（`version`、`inputKey`、`roots`、`result`）；写入失败被吞掉，不影响探测结果；`unchanged` 短路不重写 | `src/remote-projects/remote-scripts.ts`（`run()` 缓存块） | `tests/remote-probe-cache.spec.ts`（首次同步写入 0600、version 1；miss 后重写） | proved-by-enumeration |
| SSH-30 | 解析/编码 | `decodeIndexCacheCheck` 只接受 marker 之后的 fresh 信封且 `version`、`inputKey`、`roots`、`dshPath`、`ok===true`、`unchanged!==true` 全部匹配；`miss`/`stale` 按字面返回；任意 stdout 不抛错 | `src/remote-projects/remote-scripts.ts`（`decodeIndexCacheCheck`） | 固定 seed `0x7ca11e` 300 runs 任意文本 PBT + 10 条结构性拒绝表；`tests/remote-probe-cache.spec.ts` | pbt |
| SSH-31 | 安全/解析 | `buildIndexCacheCheckCommand` 用 POSIX 单引号引用 `dshHome`/`dshBin`（含空格与单引号仍可被真实 `/bin/sh` 解析）；快照缺失→miss；`find` 失败或存在比快照更新文件→stale；根存在性掩码与缓存不一致→拒绝 fresh；快照不可读→stale | `src/remote-projects/remote-scripts.ts`（`buildIndexCacheCheckCommand`、`shellPathExpression`） | 真实 `/bin/sh`：空格/引号 home 的 fresh 往返、空 home miss、`utimes` 未来时间 stale、`sessions` 根消失拒 fresh；`tests/remote-probe-cache.spec.ts`；benchmark `probe.cache.cold`/`probe.cache.stale` | proved-by-enumeration |
| SSH-32 | 状态机/资源上限 | manager 仅在 `!force && prev !== undefined && prev.platform !== 'win32' && 无存活 worker` 时走 shell 戳快路径；fresh 命中不创建 worker、不跑 node 探测；`miss` 丢弃 `previousFingerprint` 强制完整重扫并重写缓存；stale/decode 失败/exec 失败回退到原 worker 或一次性探测 | `src/remote-projects/manager.ts`（`tryIndexCache`、`executeDeviceSync`） | 4 个 manager 用例（冷启动命中不 spawn node、stale 回退、miss 强制重扫、force/win32 跳过）；`tests/remote-probe-cache.spec.ts` | proved-by-enumeration |
| SSH-33 | 解析 | `satisfiesDshVersionRange` 与 semver `includePrerelease: true` 语义一致（含带预发布的 hyphen 上下界与非法逗号区间拒绝）：C-25 已修复，对齐 `semver.satisfies(v, r, { includePrerelease: true })`（30,000 随机 + 4,000 边界组合差分 0 分歧） | `src/remote-projects/remote-scripts.ts:2276` | `tests/remote-scripts-hardening-pbt.spec.ts` semver 差分 PBT + 既有 `tests/counterexample-fixes.spec.ts` | fixed |
| SSH-34 | 解析 | `parseJumpSpec` 拒绝 user 段含空白的规格（`u @h`、`u\t@h`） | `src/engine/connection-pool.ts:266-301` | `tests/counterexample-fixes.spec.ts`；`tests/bugfix-pbt-recent-fixes.spec.ts` R11 PBT | fixed |
| SSH-35 | 安全/状态机 | `isStoredHostShape` 拒绝 `proxyCommand` 非字符串、`createdAt`/`updatedAt` 非有限数、`proxyJump` 含空串、`host`/`user` 为空；损坏条目旁置为 `.corrupt-*` 并降级为空列表 | `src/store.ts`（`isStoredHostShape`） | `tests/counterexample-fixes.spec.ts` 7 类坏条目 + 合法样例仍加载 | fixed |
| SSH-36 | 状态机 | `turn_started` 在草稿会话首次带 `sessionId` 时立即把该行的 `running=true` 镜像进设备列表（并触发一次强制同步），不再等 `turn_event` | `src/client/remote-projects/controller.ts`（`turn_started` 分支） | `tests/counterexample-fixes.spec.ts`；`tests/bugfix-pbt-recent-fixes.spec.ts` R9 | fixed |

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

## dsh-agents SSH runner 不变量

范围：`packages/dsh-agents/src/host/harness-ssh.ts`（`SshHarnessRunner` 及私有 `remoteCwd` / `parseExitCode` / `remoteExit` / `fetchLog` / `killRemote` / `cleanup`）、`harness-shell.ts`（`harnessShellQuote` / `harnessShellJoin`）与 `harness-runner.ts`（`boundHarnessText` / `firstNonEmptyLine` / `interpretHarnessOutcome`）。私有函数一律经公开的 `start` / `probe` 路径或真实 `/bin/sh` 观察，不导入私有成员。

| ID | 类型 | 不变量 | 源位置 | 验证方式 | 状态 |
| --- | --- | --- | --- | --- | --- |
| AG-01 | 安全/编码 | `harnessShellQuote` 生成单个 POSIX 单引号词，经真实 `/bin/sh` 展开后逐字节还原（含单双引号、反斜杠、`$`、反引号、换行、制表符、通配符、控制字符与 Unicode）；含 NUL 抛 `RangeError` | `packages/dsh-agents/src/host/harness-shell.ts:3-6` | 12 字符字母表长度 0..3 共 1885 词穷举 + 全部 1..127 非 NUL ASCII 单字 + Unicode 样例经 `/bin/sh` 往返；5 个 NUL 位置抛 `RangeError`；`tests/invariants-harness-ssh.spec.ts` | proved-by-enumeration |
| AG-02 | 安全/编码 | `harnessShellJoin` 等于各词 `harnessShellQuote` 以单空格连接（空表为 `''`），经 `/bin/sh` `set --` 展开词数与内容逐一相等；任一词含 NUL 抛 `RangeError` | `packages/dsh-agents/src/host/harness-shell.ts:8-10` | 6 组固定词表 + 200 组固定 seed 随机词表（`createPrng(0x5a11c0)`）经真实 `/bin/sh` 展开对照 + 3 个 NUL 位置拒绝；`tests/invariants-harness-ssh.spec.ts` | proved-by-enumeration |
| AG-03 | 解析 | `firstNonEmptyLine` 按 `/\r?\n/` 切分返回首个 `trim` 非空行的 trim 结果；全空白或空串返回 `undefined` | `packages/dsh-agents/src/host/harness-runner.ts:93-99` | `forAll` 固定 seed（`0x1f37a9`，300 runs）随机行序列对照参考实现；`tests/invariants-harness-ssh.spec.ts` | pbt |
| AG-04 | 资源上限/编码 | `boundHarnessText` 在 UTF-8 字节数 `<= maxBytes`（非负整数，NaN 视为 0）时原样返回；超限时按 UTF-8 码点边界回退截断点并追加 `...`，输出不含 U+FFFD 且字节数 `<= maxBytes + 3` | `packages/dsh-agents/src/host/harness-runner.ts:87-94` | `forAll` 固定 seed（`0x77b0d1`，400 runs）多字节码点混合文本与 cap 0..80 对照参考模型及字节上界，加多字节/负数/NaN 边界表；`tests/invariants-harness-ssh.spec.ts` | pbt |
| AG-05 | 解析/状态机 | `interpretHarnessOutcome`：`interpret` 抛错转 `ok:false`；`exitCode === 0` 时按 `parsed.ok` 决定成败（失败 error 取 `parsed.error ?? 'the harness reported a failure'`）；`exitCode !== 0` 或 `null` 恒 `ok:false`，error 优先级为 `parsedError ?? firstNonEmptyLine(stderr) ?? firstNonEmptyLine(stdout) ?? fallback`；除 interpret 抛错分支外 error 经 `boundHarnessText(..., 4096)` | `packages/dsh-agents/src/host/harness-runner.ts:101-116` | `forAll` 固定 seed（`0x33c9e2`，300 runs）随机退出码/verdict/error/stdout/stderr/抛错组合对照参考模型 + 非 Error 抛出用例；`tests/invariants-harness-ssh.spec.ts` | pbt |
| AG-06 | 安全/解析 | `probe` 在 face 缺失或 alias 空/未注册时返回 `ok:false` 且不调用 `exec`；命令取 `profile.command.trim()` 或 `adapter.defaultCommand`，行命令为 `[command, ...(versionArgs ?? ['--version'])]` 经 `harnessShellJoin` 引用，`timeoutMs` 为 15000，`signal` 原样透传 | `packages/dsh-agents/src/host/harness-ssh.ts:368-379` | 4 组前置拒绝用例（0 次 exec）+ 3 组命令/versionArgs/signal 组合断言引用行与 options；`tests/invariants-harness-ssh.spec.ts` | pbt |
| AG-07 | 状态机/资源上限 | `probe` 结果映射：`timedOut` 优先返回超时错误；`success && exitCode === 0` 返回 `version`（stdout 首非空行优先于 stderr，缺省 `''`，200 字节截断）；其余失败 error 取 `firstNonEmptyLine(stderr)`、`error` 或 `the version probe exited with code X`（4096 字节截断）；`exec` 抛错归一化为 `ok:false` 有界 error | `packages/dsh-agents/src/host/harness-ssh.ts:379-388` | 固定 seed（`createPrng(0x70b3aa)`，200 runs）随机 exec 结果对照参考模型 + 3 种抛错类型用例；`tests/invariants-harness-ssh.spec.ts` | pbt |
| AG-08 | 状态机/资源上限 | `start` 前置校验：无 face/无 `upload` 抛 `harness-ssh-unavailable`，alias 空/未注册抛 `harness-ssh-host-unknown`，预取消 signal 在 `exec` 前拒绝；远端 HOME 须成功退出、非空、不含换行且以 `/` 开头；mkdir/upload 失败清理远端目录并删除本地 scratch | `packages/dsh-agents/src/host/harness-ssh.ts:129-141`, `161-179` | 6 组前置拒绝（0 次远端命令）+ 5 组非法 HOME + mkdir 失败与 upload 抛错清理及本地 scratch 零泄漏断言；`tests/invariants-harness-ssh.spec.ts` | pbt |
| AG-09 | 安全/解析 | `remoteCwd`：空白 cwd 取 `remoteHome`，绝对路径原样，相对路径拼到去尾斜杠的 `remoteHome` 后；`cmd.sh` 依次为 `cd <runCwd>` 失败退 125、合法 env 的 `export KEY=<quoted>`、`exec <quoted argv>` 加 stdin 重定向（无 stdin 用 `/dev/null`，有则 `< prompt.txt`）与 stdout/stderr 重定向；`wrapper.sh` 固定，上传集合与 `prompt.txt` 内容精确 | `packages/dsh-agents/src/host/harness-ssh.ts:96-101`, `143-160` | 固定 seed（`createPrng(0x9c4d21)`，60 runs）随机 HOME/cwd/env/argv/stdin 对照参考公式并逐份经 `/bin/sh -n` 语法校验 + 4 组 NUL 输入在 mkdir 前抛 `RangeError`；`tests/invariants-harness-ssh.spec.ts` | pbt |
| AG-10 | 安全/编码 | 经真实 `/bin/sh` 执行时，含单引号、空格、换行、`$`、反引号、通配符、Unicode 的 cwd、env 值、argv 与 stdin prompt 原样到达远端子进程，退出码与 stdout 正确回传，运行目录被清理 | `packages/dsh-agents/src/host/harness-ssh.ts:152-160`, `218-242`, `391-395` | 8 组固定敌意样例经 `makeFakeSshFace`（真实 `/bin/sh` + 临时 HOME）端到端执行并等待 `rm -rf` 完成后核对目录为空；`tests/invariants-harness-ssh.spec.ts` | proved-by-enumeration |
| AG-11 | 状态机/解析 | `remoteExit` 只看首行（trim）：`state=running` 继续轮询；`state=exited` 取第二行解析退出码（非法/缺失为 `null`）；`state=lost` 不读日志直接报 `disappeared without an exit record` 并清理；未知首行转 `failed`，detail 取 `error` 或按首行空否给 empty/not readable 文案，发 TERM 并按 kill 成败决定是否清理；`exitCode === null` 时读取日志放入 `text` | `packages/dsh-agents/src/host/harness-ssh.ts:110-117`, `263-275`, `347-353` | 固定 seed（`createPrng(0x51a7e5)`，100 runs）随机 running 前缀 + 四类终态与 killSuccess 组合经 `start` 断言 outcome、interpret 入参、tail/kill/rm 行为；`tests/invariants-harness-ssh.spec.ts` | pbt |
| AG-12 | 并发/状态机 | 状态轮询传输异常或 `!success` / `exitCode !== 0` 累计连续失败；成功 poll 将失败计数清零；连续 3 次失败发送 `kill -TERM` 并以 `the dsh-ssh status poll failed: <lastDetail>`（4096 字节截断）收尾，`text` 为空，kill 成功才清理目录 | `packages/dsh-agents/src/host/harness-ssh.ts:316-345` | 固定 seed（`createPrng(0x2f91c4)`，40 runs）0..2 次失败夹 running 后恢复序列 + 3 组三连失败 × killSuccess 两值穷举；`tests/invariants-harness-ssh.spec.ts` | pbt |
| AG-13 | 资源上限/编码 | `fetchLog` 只读日志尾部 `min(size, maxBytes)` 字节，按每片 `<= 1,000,000` 原始字节发 `tail -c` 加 `head -c` 加 `base64` 命令，忽略 base64 空白重组字节；stdout 上限 16 MiB、stderr 上限 256 KiB；wc/tail 失败或抛错产生 `the ssh <stream> log could not be read: ...`（4096 截断）并使 `ok:false`（优先于退出码 0），stdout 错误优先于 stderr，保留已读部分 stdout | `packages/dsh-agents/src/host/harness-ssh.ts:218-242`, `254-275` | 2.1 MB 跨码点 3 分片重组、超 16 MiB / 256 KiB 尾窗偏移、5 组 wc/tail 失败与优先级用例经 `start` 断言；`tests/invariants-harness-ssh.spec.ts` | pbt |
| AG-14 | 状态机/并发 | `cancel()` 或 `AbortSignal` 触发取消并发送 TERM，收尾为 `{ ok:false, aborted:true, text:'', error:'the harness run was cancelled' }`；`timeoutMs` 到期收尾为 `{ ok:false, text:'', error:'the harness run timed out after X ms' }`；结算后重复 `cancel` 不改变结果；`cleanup` 抛错不掩盖已决 outcome | `packages/dsh-agents/src/host/harness-ssh.ts:244-281`, `283-310`, `360-365` | 固定场景穷举（handle 并发 cancel、signal abort、timeout 20 ms、settled 后 cancel、cleanup 抛错）；`tests/invariants-harness-ssh.spec.ts` | proved-by-enumeration |
| AG-15 | 解析/数值安全 | `parseExitCode` 仅接受匹配 `/^-?\d+$/` 且 `Number.isSafeInteger` 的安全整数；`2^53`、超精度整数与溢出 `Infinity` 一律按缺失退出记录处理，不传给 `interpret` | `packages/dsh-agents/src/host/harness-ssh.ts:103-108` | `±9007199254740991`、`-0` 与 `9007199254740992`/`9007199254740993`/超界负数/400 位 9 边界表经 `start` 断言；`tests/invariants-harness-ssh.spec.ts` | fixed |
| AG-16 | 安全/注入防护 | `profile.env` 的键必须匹配 `/^[A-Za-z_][A-Za-z0-9_]*$/`（与 `protocol.ts` `ENV_KEY_RE` 一致），非法键在远端 mkdir/upload 之前抛错，绝不原样拼入 `cmd.sh` 的 `export` 行 | `packages/dsh-agents/src/host/harness-ssh.ts:27`, `153-156` | 6 个合法键（含 `__proto__`/`constructor`）与 10 个含空格/等号/换行/元字符/NUL 的非法键穷举；`tests/invariants-harness-ssh.spec.ts` | fixed |
| AG-17 | 安全/注入防护 | `invocation.argv[0]` 不得以 `-` 开头（防止 `/bin/sh` 为 bash 时 `exec` 内建解析 `-a`/`-l` 选项），空命令与选项形命令均在 mkdir 前拒绝 | `packages/dsh-agents/src/host/harness-ssh.ts:146-147` | `-a`/`-l`/`--help`/`-` 拒绝与 `./-a`/`/bin/echo`/`echo-tool` 放行对照；`tests/invariants-harness-ssh.spec.ts` | fixed |
| AG-18 | 安全/数值边界 | launch 返回的 pid 取最后一行 trim 后必须匹配 `/^\d+$/` 且为正安全整数；`0`、负数、非数与超界 pid 在启动阶段拒绝并清理目录，绝不进入 `kill -<sig> -<pid>` 命令 | `packages/dsh-agents/src/host/harness-ssh.ts:188-195`, `202-210` | 9 组非法 pid 输出穷举（断言 0 次 kill、0 次 poll、1 次清理）+ 多行 pid 取末行 `222` 断言；`tests/invariants-harness-ssh.spec.ts` | fixed |
| AG-19 | 资源上限/解析 | `fetchLog` 的 `wc -c` 输出 trim 后必须匹配 `/^\d+$/` 且为安全整数；空串、空白、十六进制、指数、负数与小数一律报 `the remote log size was unreadable` 且不发起 `tail` 读取 | `packages/dsh-agents/src/host/harness-ssh.ts:221-226` | 11 个非法 wc 输出穷举（0 次 tail）+ 带空白十进制 `'  5  \n'` 正常读取对照；`tests/invariants-harness-ssh.spec.ts` | fixed |
| AG-20 | 状态机/错误归一 | `probe` 的命令引用（`harnessShellJoin`）在 `try` 内执行；command 或 `versionArgs` 含 NUL 时 `probe` 返回 `{ ok:false, error:'a shell word cannot carry a NUL byte' }` 而不 reject，且不调用 `exec` | `packages/dsh-agents/src/host/harness-ssh.ts:375-382` | 3 个 NUL 位置（profile.command、defaultCommand、versionArgs）经 `probe` 断言返回 outcome 且 0 次 exec；`tests/invariants-harness-ssh.spec.ts` | fixed |
| AG-21 | 状态机/资源清理 | launch 阶段 `exec` 抛错、非零退出或 pid 非法时，`start` 均先执行远端 `rm -rf` 清理再以 `the ssh harness could not start: <detail>` 拒绝，不进入状态轮询 | `packages/dsh-agents/src/host/harness-ssh.ts:180-194` | launch 抛 `Error`、非零退出 stderr、非法 pid 三组用例断言 1 次清理、0 次 poll；`tests/invariants-harness-ssh.spec.ts` | fixed |
| AG-22 | 资源上限/编码 | `boundHarnessText` 按字节截断多字节 UTF-8 时不产生 U+FFFD 替换字符（码点边界回退），负 `maxBytes` 与 NaN 截为 0 | `packages/dsh-agents/src/host/harness-runner.ts:87-94` | `tests/invariants-harness-ssh.spec.ts` boundHarnessText PBT 与显式边界断言（`'中'.repeat(10)` cap 4/2、`-1`、`NaN`、`'a中'`） | fixed |

## 反例

原有 6 条反例（SSH-C1..C3、TB-C1..C3）与新增 AG-C1..AG-C8 共 14 条均已修复并补充或更新断言（AG-C8 由 Lead 在 `packages/dsh-agents/src/host/harness-runner.ts` 修复）；Lead 复核修复矩阵时又发现并修复 CE1..CE4 共 4 条（见文末）。原始最小复现保留作为回归依据。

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

### AG-C1：`parseExitCode` 把溢出与超安全整数读成 `Infinity` 或舍入值
- 位置：`packages/dsh-agents/src/host/harness-ssh.ts:103-108`（修复前 `parseExitCode` 只校验 `/^-?\d+$/` 后直接 `Number(trimmed)`）。
- 最小复现：fake ssh face 在状态轮询返回 `state=exited\n` + `'9'.repeat(400)` + `\n`（或 `9007199254740993`），调用 `SshHarnessRunner.start`。
- 修复前行为：分别把 `Infinity` 或 `9007199254740992` 传给 `adapter.interpret`，产生 `the harness exited with code Infinity` 或被舍入的错误退出码。
- 期望与修复：与 TB-14 `readInteger` 一致，要求 `Number.isSafeInteger(value)`，否则返回 `null` 走缺失退出记录分支。已由 AG-15 测试钉住。

### AG-C2：`profile.env` 键未校验直接拼入 `cmd.sh` 导致换行命令注入
- 位置：`packages/dsh-agents/src/host/harness-ssh.ts:153-156`（修复前 `'export ' + key + '=' + harnessShellQuote(value)` 只引用 value，不校验 key）。
- 最小复现：`profile.env = { ['X\ntouch /tmp/PWNED\n#']: 'v' }`，经 `makeFakeSshFace`（真实 `/bin/sh`）执行 `start`。
- 修复前行为：远端 `cmd.sh` 出现独立一行 `touch /tmp/PWNED`，命令被真实执行（实测生成 `PWNED` 文件且运行 `ok:true`）；即使无换行，`A B` 会被 `export` 当成两个参数、`1ABC` 导致 `bad variable name` 中断脚本。
- 期望与修复：键必须匹配包内既有 `ENV_KEY_RE`（`/^[A-Za-z_][A-Za-z0-9_]*$/`，见 `protocol.ts:493`、`harness-ledger.ts:80`），在 mkdir/upload 前抛错。已由 AG-16 测试钉住。

### AG-C3：`exec` 后接前导 `-` 的 `argv[0]` 在 bash 下触发内建选项注入
- 位置：`packages/dsh-agents/src/host/harness-ssh.ts:158`（修复前 `'exec ' + harnessShellJoin(invocation.argv)`）。
- 最小复现：`invocation.argv = ['-a', 'spoofed', '/bin/sh', '-c', 'printf %s "$0"']`，生成的 exec 行为 `exec '-a' 'spoofed' '/bin/sh' ...`，在 `/bin/sh` 指向 bash 的主机（如 RHEL/Fedora）上执行。
- 修复前行为：bash 的 `exec` 内建把 `-a` 解析为设置 `argv[0]` 的选项而非命令名（实测子进程 `$0` 变为 `spoofed`），参数整体错位；`LocalHarnessRunner` 对同样 `argv[0]` 则直接 `spawn -a ENOENT` 失败。
- 期望与修复：在 `start` 中拒绝 `invocation.argv[0].startsWith('-')`（mkdir 前抛错），与本地 runner 拒绝行为对齐。已由 AG-17 测试钉住。

### AG-C4：launch 返回 `pid=0` 时 `killRemote` 发送 `kill -TERM -0` 杀整个远端进程组
- 位置：`packages/dsh-agents/src/host/harness-ssh.ts:190`（修复前仅校验 `/^\d+$/`，接受 `'0'` 与任意长数字串）与 `203`（`kill -<sig> -<pid> ... || kill -<sig> <pid>`）。
- 最小复现：fake ssh face 在 launch 命令返回 `stdout: '0\n'`，随后调用 `handle.cancel()`；在隔离会话中实测 `setsid /bin/sh -c 'kill -TERM -0 2>/dev/null || kill -TERM 0 2>/dev/null || true'` 被 `SIGTERM` 杀死（`signal: 'SIGTERM'`）。
- 修复前行为：`kill -TERM -0` / `kill -TERM 0` 向执行该命令的远端 shell 所在整个进程组发送 SIGTERM，波及周边进程；超长数字 pid 也会进入 kill 命令。
- 期望与修复：要求 `Number.isSafeInteger(pidNumber) && pidNumber > 0`，非法 pid 在 launch 校验处清理并拒绝。已由 AG-18 测试钉住。

### AG-C5：`fetchLog` 用 `Number()` 解析 `wc -c` 把空串读成 0 并静默丢日志
- 位置：`packages/dsh-agents/src/host/harness-ssh.ts:223-226`（修复前 `Number(sizeResult.stdout.trim())` 仅检查 `Number.isFinite(size) && size >= 0`）。
- 最小复现：fake ssh face 对 `wc -c < .../stdout.log` 返回 `{ success: true, exitCode: 0, stdout: '' }`（或 `'0x10'`、`'1e2'`），远端日志实际非空。
- 修复前行为：空串被 `Number('')` 读成 `0`，跳过整个 `while` 读取循环并返回 `{ text: '' }` 且无 `error`，最终运行 `ok:true` 但 stdout 静默为空；`'0x10'` 被当成 16 字节、`'1e2'` 被当成 100 字节读取。
- 期望与修复：要求 trim 后匹配 `/^\d+$/` 且 `Number.isSafeInteger(size)`，否则返回 `the remote log size was unreadable` 错误。已由 AG-19 测试钉住。

### AG-C6：`probe` 的命令引用在 `try` 外，NUL 使 `probe` reject 而非返回失败 outcome
- 位置：`packages/dsh-agents/src/host/harness-ssh.ts:378`（修复前 `harnessShellJoin` 在 `try` 块之外）。
- 最小复现：`adapter.defaultCommand = 'bad\0cmd'`（或 `versionArgs` 含 NUL）调用 `SshHarnessRunner.probe`。
- 修复前行为：`harnessShellQuote` 抛出的 `RangeError` 直接逃逸为 rejected promise；而 `probe` 其余所有失败路径（含 `LocalHarnessRunner.probe` 的 NUL spawn 失败）都返回 `{ ok:false, error }`。
- 期望与修复：把 `harnessShellJoin` 移入 `try` 内，由既有 `catch` 归一化为 `boundHarnessText` 后的 `{ ok:false, error }`。已由 AG-20 测试钉住。

### AG-C7：launch 的 `exec` 抛错时 `start` 不清理已创建的远端运行目录
- 位置：`packages/dsh-agents/src/host/harness-ssh.ts:181-187`（修复前 `await face.exec(alias, launch, ...)` 在准备阶段的 `try/catch` 之外，也无自身 `try/catch`）。
- 最小复现：fake ssh face 正常完成 mkdir 与 upload，但在 launch 命令（含 `cat pid`）上 `throw new Error('ssh connection dropped during launch')`。
- 修复前行为：`start` 直接以原始错误 reject，不调用 `cleanup`，远端已上传 `cmd.sh`/`wrapper.sh` 的 `~/.dsh/dsh-agents/harness-runs/<uuid>` 目录残留（若远端已部分启动还留下无跟踪进程）；而非零退出或坏 pid 分支都会清理。
- 期望与修复：为 launch `exec` 增加 `try/catch`，抛错时先 `await this.cleanup(...)` 再以 `the ssh harness could not start: <message>` 拒绝。已由 AG-21 测试钉住。

### AG-C8：`boundHarnessText` 在多字节码点中间截断产生 U+FFFD
- 位置：`packages/dsh-agents/src/host/harness-runner.ts:87-94`（修复前 `buffer.subarray(0, maxBytes).toString('utf8') + '...'`）。
- 最小复现：`boundHarnessText('中'.repeat(10), 4)`；或经公开面 `SshHarnessRunner.probe`：fake `exec` 返回 `stdout = 'a'.repeat(199) + '中'`、`exitCode = 0`、`success = true`。
- 修复前行为：前者返回 `'中\uFFFD...'`（9 字节，超出 `maxBytes + 3 = 7`）；后者 `probe` 返回的 `version` 末尾为 `'a\uFFFD...'`（含 U+FFFD，205 字节）。此外负 `maxBytes`（如 `-1`）走 `Buffer.subarray(0, -1)` 语义保留 `length - 1` 字节而非 0 字节。
- 期望与修复：截断点从 `maxBytes` 起向前回退到 UTF-8 起始字节（`(buffer[end] & 0xc0) === 0x80` 时递减），cap 规整为 `max(0, floor(NaN → 0))`；输出不拆码点、不含 U+FFFD、字节数 `<= maxBytes + 3`。已由 `tests/invariants-harness-ssh.spec.ts` 的 boundHarnessText PBT 与显式边界断言钉住。

### CE1：`satisfiesDshVersionRange` 的 `^`/`~` 预发布上界与通配写法偏离 semver
- 位置：`packages/dsh-ssh/src/remote-projects/remote-scripts.ts`（`satisfiesDshVersionRange`；修复前 `^`/`~` 上界为不带 `-0` 的 release 版本，且不支持 x-range、部分版本与 hyphen range）。
- 最小复现：`satisfiesDshVersionRange('0.4.0-rc.1', '^0.3.0-rc.4')` 修复前返回 `true`（node-semver 7.8.5 为 `false`）；`0.3.x`、`1.x`、`1.2.3 - 2.0.0` 修复前错判。
- 影响：远端 `sdk-preset` 启动器选择 `dsh` 运行时可能选到不兼容的版本；`buildTurnPatches` 也未在 `engines.dsh` 缺失时回退读取 `peerDependencies['@deepseek-ai/dsh']`。
- 修复：按 semver `includePrerelease: true` 语义重写（部分版本/x-range 下界带 `-0`、`^`/`~` 上界 `-0`、hyphen range 与 `<=`/`<` 部分版本规则），并补 `peerDependencies` 回退；开发期用 node-semver 对 726 组合比对 0 偏差；`tests/counterexample-fixes.spec.ts` 钉住 38 条。

### CE2：`parseJumpSpec` 未拒绝 user 中的空白
- 位置：`packages/dsh-ssh/src/engine/connection-pool.ts:266-301`。
- 最小复现：`parseJumpSpec('u @h')` 修复前返回 `{ host: 'h', user: 'u ' }`；`parseJumpSpec('u\t@h')` 返回 `{ host: 'h', user: 'u\t' }`。
- 修复：user 段匹配 `/\s/` 时返回 `undefined`；`tests/counterexample-fixes.spec.ts` 钉住。

### CE3：`isStoredHostShape` 漏检 `proxyCommand`、时间戳等可选字段类型
- 位置：`packages/dsh-ssh/src/store.ts`（`isStoredHostShape`）。
- 最小复现：`hosts: [{ alias: 'a', host: 'h', user: 'u', auth: { kind: 'agent' }, proxyCommand: 123 }]` 修复前被当作合法条目返回；后续连接在 `expandProxyTokens` 中抛 `TypeError`。
- 修复：补 `proxyCommand` 字符串检查、`createdAt`/`updatedAt` 有限数检查、`proxyJump` 空串拒绝、`host`/`user` 非空；损坏条目按既有路径旁置为 `.corrupt-*` 并降级为空列表；`tests/counterexample-fixes.spec.ts` 钉住。

### CE4：宿主桥新草稿首轮 `turn_started` 带 `sessionId` 时侧栏行不立即转圈
- 位置：`packages/dsh-ssh/src/client/remote-projects/controller.ts`（`turn_started` 分支）。
- 最小复现：草稿会话 `sendPrompt` 后收到 `turn_started { sessionId: 'sess-new-1' }`，设备列表已有该 session 行时 `summary.running` 仍为 `false`，直到下一次 `turn_event` 或 snapshot。
- 修复：`turn_started` 首次把 `sessionId` 赋给草稿会话时调用 `syncRunningToDevices(alias, sessionId, true)` 并触发 `syncDevices({ force: true })`；`tests/counterexample-fixes.spec.ts` 钉住。
## 复跑

```sh
node scripts/test-standards.mjs --check packages/dsh-ssh/tests/invariants packages/dsh-task-board-ssh/tests/invariants
(cd packages/dsh-ssh && ../../node_modules/.bin/vitest run tests/invariants-parsers.spec.ts tests/invariants-concurrency.spec.ts tests/invariants-stream.spec.ts tests/remote-probe-cache.spec.ts tests/counterexample-fixes.spec.ts tests/bugfix-pbt-recent-fixes.spec.ts)
(cd packages/dsh-task-board-ssh && ../../node_modules/.bin/vitest run tests/invariants-core.spec.ts)
(cd packages/dsh-agents && ../../node_modules/.bin/vitest run tests/invariants-harness-ssh.spec.ts)
```

新增测试文件：
- `packages/dsh-ssh/tests/invariants-parsers.spec.ts`（10 用例）
- `packages/dsh-ssh/tests/invariants-concurrency.spec.ts`（10 用例）
- `packages/dsh-ssh/tests/invariants-stream.spec.ts`（11 用例）
- `packages/dsh-task-board-ssh/tests/invariants-core.spec.ts`（16 用例）
- `packages/dsh-agents/tests/invariants-harness-ssh.spec.ts`（32 用例）
- `packages/dsh-ssh/tests/remote-probe-cache.spec.ts`（7 用例）
- `packages/dsh-ssh/tests/counterexample-fixes.spec.ts`（4 用例）
- `packages/dsh-ssh/tests/bugfix-pbt-recent-fixes.spec.ts`（13 用例）


## 2026-12-21 审计校准与 C-01..C-25 反例闭环表

### 1. 原 73 条标签的真实强度校准（审计 1.5 复核结论，作为对下方历史标签的修正说明）

| 原登记标签 | 初版数量 | 审计逐项核查后的真实强度（校准前快照） | 本轮补充 |
| --- | ---: | --- | --- |
| `proved-by-enumeration` | 24 | 只有 SSH-13（12 状态分支等价类）与 SSH-17（24 状态但原文命题写反）覆盖分支等价类；5 条（SSH-01、SSH-09、TB-01、TB-03、AG-01）仅在字母表长度 <=3 有界子域内真全枚举；其余 17 条是 2~12 个手写样例或小抽样 | 保持原标签但在本节如实说明真实强度；SSH-26 已在本轮改标为 `existing-test`，SSH-17 已补充独立模型 PBT 后改标 `pbt` 并修正命题文字 |
| `proved-by-model-check` | 1 | SSH-15 只是 4 个 `it` 共 8 次 `withClient` 调用，无 BFS/DFS 与 visited 状态集 | 不自称模型检验，命题仍由既有测试钉住 |
| `pbt` | 22 | 当时真正走 `forAll` 且带 `shrink` 仅 1 条（且 `oneOf` 丢 shrink）；12 条裸 `generate` 无缩小；6 条手写 PRNG 循环；3 条固定样例误标 `pbt`（AG-06、AG-08、AG-13） | `pbt.ts` 内核已修 `map`/`oneOf` shrink 与 async 假绿拦截（`437425cdd`）；本轮新加的 PBT 自定义 Arbitrary 均提供 `shrink` 或显式 `createPrng` 循环 |
| `existing-test` | 10 | 测试均存在，但 SSH-08 命题文字漏了后来加的 `openChannel` | SSH-08 已修正为含 `openChannel` 六成员并附 AST 对齐测试；`contract.ts` 已补可选 `openChannel?` 与包 AGENTS 同步 |
| `fixed` | 16 | 初版 16 条里有 1 条 SSH-33 / CE1（`satisfiesDshVersionRange`）在审计时仍可复现 C-25 反例 | C-25 已在本轮 `8e5fc5946` 真正修复并做 34,000 组 semver 差分 0 分歧验证，16 条现在均已修复 |

其它文字/位置修正：SSH-17 命题已按 `src/engine/tunnel.ts` 实际代码改为 `!broken && inFlight > 0` 取消 pinned 保留连接；SSH-26 命题已按 `parseGitHead` 改为 `refs/heads/a/b` 返回 `a/b`；跨包契约漂移已在 `7b52a2220` 闭环（`contract.ts` 记可选 `openChannel?` 兼容旧宿主，同时包 `AGENTS.md` 写明该可选规则，`contract-surface-pbt.spec.ts` AST 对齐）；上方 `store.ts` 漂移行号已按当前源码刷新（`store.ts` 缓存身份另新增 `ino` 字段，见 C-01..C-25 表末补充反例）。下方底部若干条历史反例详情段落（如 `CE1` 早期段落）中的旧行号是当时发现时的历史快照，不作为当前行号引用。

### 2. 审计第 5 节 C-01..C-25 反例当前状态（25 条：23 条已修复并钉测试，1 条协议权衡保留但安全不变量有测试，1 条模型未证实项）

| 反例 | 当前状态 | 修复提交（或说明） | 当前钉住它的测试 |
| --- | --- | --- | --- |
| C-01 | 已修复 | `3a41bc5a1`（`openSsh` 与 `SshHarnessRunner` 共用 `assertSshLaunchCommand`） | `packages/dsh-agents/tests/harness-session-transport-pbt.spec.ts`、`transport-lifecycle-pbt.spec.ts` |
| C-02 | 已修复 | `7b52a2220`（`HostStore.create/update` 均拒绝前导 `-` 的 host） | `packages/dsh-ssh/tests/channel-pool-guards-pbt.spec.ts`、`store.test.ts` |
| C-03 | 已修复 | `7b52a2220`（`privateKeyError` 正则加 `^` 锚并 trim 校验） | `packages/dsh-ssh/tests/channel-pool-guards-pbt.spec.ts`、`pbt-store-and-summarize-wave.spec.ts` |
| C-04 | 已修复 | `deeda8ae0`（本地 `decodeMirrorSeqRanges` 展开 `sourceEventSeqs` 区间） | `packages/dsh-ssh/tests/mirror-official-invariants-pbt.spec.ts`（真实官方 Session 类） |
| C-05 | 已修复 | `deeda8ae0`（`mapSurfaceOptions` 对被跳过的非重复引用安全跳过不再 throw） | `packages/dsh-ssh/tests/mirror-official-invariants-pbt.spec.ts` |
| C-06 | 已修复 | `deeda8ae0`（初始 seed 与 live 同样跳 `ignorable`；新壳 `mode:'create'`、持久化恢复用 `'restore'`） | `packages/dsh-ssh/tests/mirror-official-invariants-pbt.spec.ts` |
| C-07 | 已修复 | `deeda8ae0`（非壳子会话 `localId` 用 `<remoteId>-<aliasHash8>`；`findRegistryByRemote` 兼容旧记录） | `packages/dsh-ssh/tests/mirror-official-invariants-pbt.spec.ts`、`pbt-mount-image-mirror-wave.spec.ts`（targets/localId 映射） |
| C-08 | 已修复 | `8e5fc5946`（`session-cancels/<sha256>.json` 早取消标记、runner 启动消费退出 130 带 5s 窗口与 24h 清理、`markerWritten` 计入） | `packages/dsh-ssh/tests/detached-cancel-marker-pbt.spec.ts` |
| C-09 | 已修复 | `942c1c968`（task-board runner `pid.start`）、`7936b6e35`（harness-ssh `pid.start` 0600 侧车与 `lost` 判态）、`8e5fc5946`（detached `pidStart`/`childStart` 核对） | `packages/dsh-task-board-ssh/tests/launcher-process-pbt.spec.ts`、`packages/dsh-agents/tests/harness-ssh-process-pbt.spec.ts`、`packages/dsh-ssh/tests/remote-scripts-hardening-pbt.spec.ts` |
| C-10 | 已修复 | `942c1c968`（无 setsid 不杀负 pgid；按启动标识核对后序清理子进程与孙辈并升级 KILL） | `packages/dsh-task-board-ssh/tests/launcher-process-pbt.spec.ts` |
| C-11 | 已修复 | `3a41bc5a1`（`inFlightSession` 引用计数与内部 `AbortController`：`consumeSessionTask` 递减消费者，归零才 abort 传给底层 `executeSessionRead` 的内部 signal 并抑制写缓存副作用） | `packages/dsh-ssh/tests/transport-lifecycle-pbt.spec.ts` + 本轮 `read-session-abort-refcount-pbt.spec.ts`（`f957ccf11`） |
| C-12 | 已修复 | `3a41bc5a1`（unchanged 轮询保留 `previousRunning`、最佳努力 `refreshDetachedRuns` 后再 `reconcilePageRunning`） | `packages/dsh-ssh/tests/transport-lifecycle-pbt.spec.ts`（unchanged 轮询运行态保持属性，394 行起） |
| C-13 | 已修复 | `7b52a2220`（`openExecChannel` `settleInner` 守恒 + `acquire` 期间 pre-`innerResolve` 超时回收内层句柄） | `packages/dsh-ssh/tests/channel-pool-guards-pbt.spec.ts` |
| C-14 | 已修复 | `7b52a2220`（`openExecChannel` 收到 abort 本地 `settleInner` 收敛不依赖对端回帧，原生 Promise 幂等） | `packages/dsh-ssh/tests/channel-pool-guards-pbt.spec.ts` |
| C-15 | 已修复 | `7b52a2220`（Worker 在 `ensureChannel` 之后二次复核 64 在途上限，冷启动并发不再绕过） | `packages/dsh-ssh/tests/channel-pool-guards-pbt.spec.ts` |
| C-16 | 协议权衡保留（本地多路复用安全由现有测试覆盖） | 不改：Worker 是多路复用共享长驻通道，单请求 abort 若关掉整条通道会误杀其它并发健康请求（审计 C-16 原文亦如此建议）。本地行为为 reject 该请求等待者，远端取消帧协议属于未来增强 | `worker.ts` `handleLine` 按 id 匹配、对已删除 pending 的迟到响应安全忽略；共享多路复用不串扰见 `packages/dsh-ssh/tests/remote-worker.spec.ts` 与 `transport-lifecycle-pbt.spec.ts`。如实声明：无取消帧协议前远端单次请求仍可能跑完，未声称远端 CPU/IO 已立即中断 |
| C-17 | 已修复 | `7b52a2220`（`ExecChannel`/`DshSshChannel`/`contract.ts` 四个 `on*` 返回可选 disposer `void | (() => void)`） | `packages/dsh-task-board-ssh/tests/contract-surface-pbt.spec.ts`（AST 类型对齐） |
| C-18 | 已修复 | `963527a0d`（`connected` 但未 OPEN 的 attach socket 关闭不再只靠本地 `connection.close()`，改走 `requestTerminalClose` 经 `api.closeTerminalSession` 做可证明关闭） | `packages/dsh-ssh/tests/terminal-close-invariants-pbt.spec.ts`（真实 `<TerminalTab>` 未 OPEN attach 关闭轨迹） |
| C-19 | 已修复 | `963527a0d`（关闭探测与 in-flight 去重上移到 `PanelController`，不再放在切面板即销毁的视图 `useRef`；前台再关 join 同一探测） | `packages/dsh-ssh/tests/terminal-close-invariants-pbt.spec.ts`（含真实卸载重挂再关轨迹） |
| C-20 | 已修复 | `963527a0d`（`settleTerminalClose` 校验当前 token、`sessionId` 未变且 `status === 'connected'` 才写 `closeError`） | `packages/dsh-ssh/tests/terminal-close-invariants-pbt.spec.ts`（80 runs 随机交错序列模型） |
| C-21 | 模型未证实项（非已确认线上 bug） | 审计原文已声明这是抽取简化模型的 BFS 轨迹、未在真实 `PanelController` 上证实 `attachDetachBeforeReady` 语义；其中真实变体已由 C-19 证实并修复（见上），重叠关闭与 ready 前关闭路径现由关闭不变量测试与既有 adopt 测试覆盖 | `packages/dsh-ssh/tests/terminal-close-invariants-pbt.spec.ts`、`tests/panel-terminal-tabs.test.tsx` |
| C-22 | 已修复 | `8e5fc5946`（伴随 `$S` `.stamp` 戳 mtime 精确设 `scanStartMs`、`$C` mtime 回拨 2 秒配合 `-cnewer` 抓回拨写入、`find -H` 跟随软链目标） | `packages/dsh-ssh/tests/remote-scripts-hardening-pbt.spec.ts` |
| C-23 | 已修复 | `8e5fc5946`（快照上限改按 UTF-8 `Buffer.byteLength` <= 1048576 判定，超限同时删除旧 `$C` 与 `$S`） | `packages/dsh-ssh/tests/remote-scripts-hardening-pbt.spec.ts` |
| C-24 | 已修复（结构性根治） | `deeda8ae0`（`nonEmptyString` 统一非空规范、`contextInfo` 与 `model` 省略对齐、文件版本正则统一）+ `a65f3a5d2`（B1 构建期单源：`remote-scripts.ts` 远端直接调用 `session-parser.ts` 转译出的 `__SP.parseSessionJsonl` / `sliceSessionPage` / `createSessionJsonlProjector`，删除 667 行手工双写岛） | `packages/dsh-ssh/tests/session-parser-context-pbt.spec.ts`、`remote-session-parser.spec.ts` 及 B1 构建产物无回退 `readFileSync` 检查 |
| C-25 | 已修复 | `8e5fc5946`（`satisfiesDshVersionRange` 对齐 `semver.satisfies(v, r, { includePrerelease: true })`：预发布 hyphen 下界保留显式 `pre`、完整版本上界含 `-0` 修正、非法逗号区间拒绝；30k+4k 差分 0 分歧） | `packages/dsh-ssh/tests/remote-scripts-hardening-pbt.spec.ts`（含 hyphen 预发布生成域 semver 差分 PBT） |