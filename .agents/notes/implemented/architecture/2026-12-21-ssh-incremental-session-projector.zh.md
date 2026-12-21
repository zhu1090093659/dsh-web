# Agent Note: 会话 JSONL 纯追加增量投影器

Status: implemented

## Problem

Host 本地兜底解析（`manager.ts` 的 `raw-zstd` 分支）和远端会话投影在每次文件追加几条事件时都重新全量解析整份 JSONL（16.52 MB、48,000 items 的基准日志单次全量解析约 163 ms）。不断增长的会话每追加一个 turn（约 98 行）都要付出 O(全量日志) 的解析与投影代价。简单的「只解析后缀行」无法与 `parseSessionJsonl` 等价，因为解析器持续累积未闭合 turn 状态、turn 映射、累计 token 统计、tool 索引、重试/命令关联 Map、todos 与 title/model；而末尾未换行的一行稍后被补全或拼接也可能改变其 JSON 含义。

## Decision

`session-parser.ts` 保持 `parseSessionJsonl` 与 `sliceSessionPage` 签名和行为不变，新增导出 `createSessionJsonlProjector(options)`（接口 `{ parse(text), reset() }`）。全量解析与增量解析**共用同一份 `ParserState` + `feedSessionChunk` + `buildSessionResult` 循环代码**，从结构上杜绝两套解析实现漂移。

增量游标只提交以换行符结尾的完整行（`committedEnd = lastIndexOf('\\n') + 1`）。未换行尾行先做预览式 feed，再通过 undo 日志回滚（标量快照、Map set/delete 逆序恢复、保留原对象引用的 item/toolCall/subCall 原地还原、数组长度还原）而不推进 `committedEnd`，使半截 JSON、合法但未换行的 JSON 后被续写、CRLF 及末尾带/不带换行都与全量解析逐字节一致。

纯追加自校验用 `nextText.length > lastText.length && nextText.slice(0, lastText.length) === lastText`（原生 `slice` + `String::Equals` memcmp 在 18 MB 串上约 2.4 ms，而 V8 `startsWith` 走 CSA 逐字符循环需 12-16 ms、ConsString flatten 甚至约 46 ms；二者对含孤立代理项在内的任意 UTF-16 码元数学等价）。非纯追加（重写/compact/截断/相同或更短输入）自动 reset 全量重喂并更新 `lastText`，后续追加恢复增量。返回的 `ParsedSessionLog` 快照在后续 `parse` 后绝不被原地改写：所有原地改 item/toolCall 的分支先调 `markDirty`，`ensureTurn` 改为写时复制，`buildSessionResult` 返回 `publishedItems.slice()` 并只重拷脏/新增槽位的 item 与 `toolCalls`/`subCalls` 树。

Host `manager.ts` 把 `projector` 存在 `CachedParsedSession` LRU 项上复用于 `raw-zstd` 本地解析（默认工具/文本截断参数），随既有 LRU 条数与字节预算一并约束和回收（远端 `parsedCache` 的 projector 复用与远端单源嵌入一起接线）。

## Testing

`tests/session-tail-incremental-pbt.spec.ts`（5 个 `it`，固定 seed PRNG 循环、纯同步、零墙钟断言、全部 `toStrictEqual`）验证：数百组含工具/reasoning/usage/重试/触发来源/压缩/ignorable 的随机多 turn JSONL 按随机 3~12 段切分追加时，每步增量结果与全新全量解析 `toStrictEqual` 相等；重写/compact/截断等非纯追加自动回退全量且输出一致；随机窗口 `sliceSessionPage` 一致；首份快照做深 `Object.freeze` 后连续追加并穿插未换行尾行证明零原地篡改；CRLF、无尾换行与 EOF 边界行为一致。连同 `remote-session-parser`、`session-parser-pbt`、`session-parser-context-pbt`、`counterexample-fixes`、`bugfix-pbt-recent-fixes` 及 `dsh-ssh` 全量测试（74 文件 668 用例）全部通过。

`benchmarks/ssh/perf-tail-projection.mjs` 在 16.52 MB / 48,000 items / 1,000 turns 基础日志上测量（3 轮预热 + 20 轮实测，`deepStrictEqual` 在每轮计时外执行且全部通过）：追加 1 个 turn 全量中位 163.58 ms vs 增量中位 2.99 ms（**54.78x**，p90 3.84 ms）；`--turns=10` 追加 10 个 turn 时 183.01 ms vs 4.35 ms（**42.04x**，p90 5.89 ms）。完整数字记入 [benchmarks/ssh/README.md](../../../../../../benchmarks/ssh/README.md)。

## Alternatives considered

只从「最后一个 turn 起点」重解析被否决：单个超长 turn 含几万条流式事件时仍要重算几乎整份文件。

另写一套独立增量解析实现被否决：会复制 600+ 行并立刻与主解析器漂移。共用同一 `ParserState` 循环从结构上保证等价。

用 `startsWith` 判前缀被否决：实测 V8 在 16-18 MB 字符串上走逐字符循环慢于原生 `slice` 前缀 memcmp。

## Consequences

纯追加场景在大日志上解析提速数十倍，回滚开销只限于最多一条未换行尾行。非纯追加重写或压缩会多付一次全量重解析，并在后续追加自动恢复增量。缓存的 projector 保留上一份文本引用，在 Host 受 LRU 条数/字节上限、远端受 `PARSED_CACHE_LIMIT` 上限约束。改动位于宿主 bundle 与内嵌 worker 脚本中：需重启 DSH 服务刷新宿主代码，远端脚本内容哈希变化会自动触发缓存重装。相关 worker 与缓存决策见 [ssh-persistent-remote-worker](2026-12-18-ssh-persistent-remote-worker.zh.md)。
