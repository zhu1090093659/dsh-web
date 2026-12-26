# Agent Note: Browser view agent-loop fidelity and efficiency

Status: implemented

## Problem

`dsh-browser-view` 能显示实时 Chromium 并发送基础 CDP 输入，但快照是扁平 DOM 清单，ref 在动作时还要靠 CSS selector 重新查找。页面重渲染后，旧 ref 可能落到另一个元素上。点击也只看矩形非零：禁用、被遮挡或尚未渲染的目标会立即被尝试。每个动作只返回一句摘要，模型必须再取一整份快照才知道变化；控制台和网络观察也没有堆栈、头、正文与耗时。所有 DSH 会话还共用同一套浏览器存储上下文。

## Decision

- `browser_snapshot` 给可见 DOM 节点补充可选语义字段（description、value、状态列表与 interactive 标记），返回单调递增的 revision，接受 `query`、`max_nodes` 与 `since_revision`，并可在不改 ref 编号的前提下附带计算好的差异。`since_revision` 不匹配时只省略差异。
- 快照表达式把实时元素登记在每个文档的 `Symbol.for('dsh.browser-view.snapshot.nodes')` 注册表里。ref 只在注册表中查找；元素脱离文档时报告可操作的错误，不会退回 `document.querySelector`。新快照和文档替换会清掉上一份 ref 映射。
- `browser_click`、`browser_type` 与 `browser_hover` 会轮询目标，直到它在命中点可见、启用/可编辑且未被遮挡，并提供逐调用超时。重试只发生在输入派发之前。新增 `browser_wait`（等待文本、选择器状态或 URL）、`browser_find`（只返回匹配节点）、`browser_evaluate`（返回有界值；当 `evaluatePage` 收到 `onOverflow` 接收器时把截断完整文本写入 `overflowPath` spill 文件，`browser_snapshot` 被内联字符预算裁剪时同样把完整 JSON 写入 `overflowPath`）与 `browser_hover`。
- `CdpClient.handleMessage` 在兑现 `CdpTransport.send` 之前已经解包了 CDP 帧最外层的 `result`，因此所有 `Runtime.evaluate` 调用方直接拿到 `{ result: RemoteObject, exceptionDetails? }`。`evaluatePage`（支撑 `browser_evaluate`）从 `response.result` 读取 `RemoteObject`、从 `response.exceptionDetails` 读取页面异常，绝不读取 `response.result.result`。
- 点击、输入、悬停、按键与滚动返回紧凑的动作后观察，带新的 revision 与相对上一份快照的差异。差异只是诊断证据，不宣称业务结果已经成功。
- Chrome 提供堆栈时，`browser_console` 记录来源坐标与堆栈。`browser_network` 暴露从 1 开始的索引；`browser_network_request` 读取请求与响应头、请求体、有界响应体、耗时与编码传输量；被 500 条环形缓冲淘汰的详情会同步删除。
- 默认隔离模式下，`TabManager` 为每个 DSH 会话创建一个 CDP browser context，并在其中创建该会话的 target。启隔离时，会话列表、显式跨会话标签访问与面板状态都会按会话收窄；上下文创建失败直接报错，绝不静默回退共享上下文。真实浏览器模式仍明确由整个宿主共享。
- 使用会话的宿主工具操作按先进先出排队，避免导航与输入交错。`browser_wait` 取得标签后在该队列之外轮询，因此长等待不会阻塞其他会话。

## Alternatives considered

**直接采用 Playwright MCP 或其定位引擎。** 暂不采用：会增加大依赖和第二套连接生命周期，而现有 CDP 传输、投屏与真实浏览器接管都是可用资产。可操作性规则可对照 Playwright 的公开检查，并在现有动作接口后面实现。

**保留 selector 回退作为重试路径。** 不采用：重渲染后的同一 selector 可能指向不同元素，这正是本次要避免的静默误点。ref 应失败而不是猜测。

**每个动作都直接返回完整快照。** 不采用：token 成本等于把旧的全量快照循环再来一遍。动作结果只带计数和变化节点；模型需要时可自行请求全量或过滤后的快照。

**让 `evaluatePage` 再解一层 `.result`，并让测试替身按双层结构构造。** 不采用：`CdpTransport.send` 返回的已经是解包后的命令结果，再取一次 `.result` 会丢掉 `RemoteObject`，使所有表达式都返回 `undefined`，而双层嵌套的 mock 依然全绿。

## Consequences

节点带上状态和值后快照会变大，但 `query`、`max_nodes` 和差异给了模型更窄的选择。每个变更动作现在都会在页面内再做一次完整快照来计算差异，所以宿主侧工作量增加，尽管工具往返通常减少。先进先出保护共享状态，代价是除轮询等待外跨会话并行有限。会话隔离依赖 Chrome 的 `Target.createBrowserContext`；不接受它的浏览器第一次隔离调用就会明确失败。真实浏览器标签仍按设计由全宿主共享与可见。

来自 `OverflowStore` 的 overflow 文件位于私有 `0700` 临时目录中，以 `0600` 文件创建，按 `toolCallId` 组保留最新 3 组并在 `dispose`/退出时删除；截图仍只走附件服务。流式 `frame` 扇出按 sink 用 `coalesceLatest` 与 `bufferedAmount` 背压合并。完整 spill 与合并契约见[工具输出 overflow 指针与帧合并](2026-12-26-tool-output-overflow-and-frame-coalescing.md)。

由于命令结果解包归属 `CdpClient` 而非各个工具，任何针对 `Runtime.evaluate` 的 `FakeTransport` 响应都必须表示解包后的 `{ result: RemoteObject, exceptionDetails? }` 结构。多套一层 `result` 的测试替身验证的是传输层从不产生的契约。

## Testing

包内测试覆盖 waits、evaluate、可操作性、语义快照、差异、会话隔离、控制台堆栈与网络详情用例，并通过 typecheck、lint、docs、i18n、emoji、test standards 与包构建。除 `FakeTransport` 与 jsdom 用例外，`evaluatePage` 还通过真实 `CdpClient` 在回环 WebSocket 上对 `startFakeCdpEndpoint` 运行，该端点用 CDP 信封 `{ id, result: <command result> }` 包装响应；这些契约测试覆盖数字、字符串与对象结果、截断、`exceptionDetails` 异常描述、`sessionId` 路由与 `awaitPromise` 参数。单测不启动 Chrome，因此真实 `Target.createBrowserContext` 路径与真实布局命中仍需 GUI 冒烟验证。
