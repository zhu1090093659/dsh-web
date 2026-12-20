# Agent Note: dsh-agents 发现数据快照缓存（#2149）

Status: implemented

## Problem

小队面板每次读取初始数据时，`GET /dsh-agents/api/state` 都会调用 `AgentsHostService.stateView()`。每次调用都会等待 `listOfferedPresets` 和 `listOfferedModelCatalog`，而模型目录读取会调用宿主 `models.catalog` 路由，逐个列出来自所有 provider 的模型并解析每个模型，从而全量重建目录。在报告中的 9 个 provider、81 个模型部署上，一次 state 读取耗时 8.5 秒并把宿主单核打到 100%，四个并发读取则分别排队 8.5 秒、17.3 秒、25.8 秒和 30.0 秒。客户端给 state 的 15 秒上限因此把一个正常但昂贵的重建变成了反复出现的「后台 15 秒内没有响应」错误，而 `POST /describe` 在调用模型前还可能再次重建同一目录。读取规则本身正确，缺陷只在重复工作。

## Decision

`packages/dsh-agents/src/host/discovery-cache.ts` 新增 `DiscoveryCache<T>`，按服务实例记忆成功的发现数据读取：

- 每个缓存值存活 `AGENTS_DISCOVERY_CACHE_TTL_MS`（30 秒）。同类并发冷读共享同一个在途 Promise，因此 N 个面板只触发一次宿主目录重建，而不是 N 次。
- 只保存 `{ ok: true }` 结果。缺失或失败的读取仍会从 state 中省略，但下一次调用会重试失败读取，不会让缺失的选择器在整个 TTL 内持续缺席。
- `invalidateDiscovery()` 清空两份快照并推进代数标记。失效前已开始的读取仍可回答它原来的调用方，但迟到结果不能写入新一代缓存。

`AgentsHostService` 分别持有一份可用 preset 缓存和一份模型目录缓存。`stateView()` 通过它们并行读取两者；`describe()` 和小队设计器共用这些缓存结果。启动时解析固定 preset 的 `resolvePinnedPreset` 仍直接读取注册表，因此缓存的 state 列表永远不会放行已被删除的 preset。插件应用时，其宿主 effect 订阅 `llm/models-updated` 和 `llm/adapters-updated` 并调用 `invalidateDiscovery()`；这些订阅随其他宿主资源一并释放。

客户端 state 请求使用独立的 `STATE_TIMEOUT_MS = 30_000`，不再沿用共享的 15 秒默认值。它只保护仍须首次重建宿主目录的冷读；其他请求类别保持原有上限。

## Alternatives considered

**只放宽客户端超时。** 更长的等待掩盖报错，但每次轮询和每个并发请求仍会重建目录，CPU 饱和与排队延迟依旧存在。独立的 state 超时窗口只作为快照之外对冷读的兜底。

**只在单次 state 响应内缓存。** 让 state 字段与基于同一响应起草的描述共用目录，无法消除面板重新打开、轮询或重试之间的成本，而这些正是报告中反复发生的调用。

**只依赖宿主事件而不要 TTL。** 一次遗漏事件、某个未宣告刷新的 provider，或发生在订阅建立前的变更，都会让陈旧快照永久保留。30 秒窗口为陈旧时间设上限，同时事件仍能让已宣告的变更立即生效。

**把失败或空目录缓存为有效答案。** 启动顺序可能让 provider 注册表较晚才响应；记住这种缺失会让选择器在宿主已经可用后仍空缺整个缓存窗口。只有成功读取会进入快照（包括成功读到没有任何可用路由的结果），失效操作仍会移除它。

**把缓存移进宿主 SDK 的目录构建器。** 宿主级缓存能惠及所有消费方，但那段代码位于本仓库的插件边界之外，这里不能修改。按服务持有的快照只依靠官方事件契约，就解决了报告中的 `dsh-agents` 路径。

## Consequences

- 预热后的 state 读取直接返回缓存的 preset、模型与推理级别，不再调用 `agentPresets.list` 或 `models.catalog`；重复轮询和描述共用一次重建。首次冷读仍需支付一次重建，但并发调用会加入同一任务，不再排队做重复工作。
- 已宣告的模型或适配器变更在下一次读取时可见。没有事件宣告的变更最多滞后 30 秒；启动时的 preset 校验保持实时，而描述功能可能从最多陈旧 30 秒的快照里选择模型路由。
- state 为了冷目录最多可等待 30 秒，其他请求的超时保持不变。发现失败仍省略对应字段，而不会声称没有任何 preset 或模型。
- 缓存属于单个 `AgentsHostService` 实例且不持有计时器。释放与插件重载都会丢弃缓存，新挂载从空快照开始。

## Testing

- `packages/dsh-agents/tests/service.spec.ts` 覆盖 state 与描述之间的复用、并发合并、TTL 刷新、失败读取重试、显式失效，以及防止陈旧在途结果回填。
- `packages/dsh-agents/tests/apply-inject.spec.ts` 断言两个 LLM 事件订阅；`packages/dsh-agents/tests/client-failure-classes.spec.ts` 证明 state 到 15 秒仍存活，并在 30 秒窗口触发超时。
- 在当前 Windows 主机上，`pnpm typecheck` 通过，`packages/dsh-agents` 中的 `pnpm test` 报告 50 个文件、602 个测试通过；失败的 3 个文件、16 个测试是既有的 SSH/harness 用例，它们会启动本机不存在的 `/bin/sh`（`spawn /bin/sh ENOENT`）。
