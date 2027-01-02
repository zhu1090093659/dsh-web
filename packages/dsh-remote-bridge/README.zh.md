# dsh-remote-bridge · DeepSeek Harness (DSH) 协议 v1 宿主适配包

[English](README.md) | 中文

<p align="center">
  <img src="https://img.shields.io/npm/v/@linxin666/dsh-remote-bridge?style=flat-square" alt="Version">
  &nbsp;
  <img src="https://img.shields.io/badge/DSH-%3E%3D0.4.1--alpha.2-4c6ef5?style=flat-square&amp;labelColor=454a54" alt="DSH">
  &nbsp;
  <img src="https://img.shields.io/badge/license-Apache--2.0-blue?style=flat-square" alt="License">
</p>

本仓库唯一的远程访问路径：手机 App 通过协议 v1 连上宿主。本包把 DeepSeek Harness（DSH）本体发布成协议 v1，在 `/ios/v1` 提供单个 WebSocket 面，原生手机 App 无需浏览器即可直连并驱动宿主。浏览器远程控制已退役，公网与局域网接入栈能力已迁入本包。

本包在同一进程内消费宿主——会话工作走 Typert gateway，权限请求走审批瀑布——并在仅回环路由上自行签发一次性 bootstrap token，拥有独立的公网中继、Cloudflare 隧道与局域网接入栈。

## 功能

本包发布一套协议，并在它旁边提供一个很小的浏览器面。宿主半区发布的是一套协议：

- **一个面。** 宿主 WebServer 上以精确路径注册的 `/ios/v1` WebSocket；线上帧为文本帧、一帧一个 JSON 对象、单帧上限 10 MiB（10485760 字节）——可以是直接协议 v1 JSON，也可以是密封 AEAD 信封，其解密出的内层帧仍是协议 v1 JSON。
- **会话面。** `session.list`、`session.titles`、`session.snapshot`、`session.prompt`、`session.interrupt` 分别覆盖带工作区、谱系与归档元数据的名册、一批会话标题、完整基线加实时订阅、带幂等键的发言，以及回合取消。
- **agent 面。** `presets.list` 转发宿主的 Agent 预设名册，`session.create` 转发一次创建请求，手机因此能像桌面一样从预设实例化一个 Agent；这两个身体在桥里都不被解释。
- **fork 面。** `session.fork` 把一条会话分叉成继承它上下文的新会话；切点与新会话的身份都属于宿主，因此请求与回包逐字穿过。
- **指令面。** `session.commands` 把一个会话的斜杠指令与技能列成同一份目录，`session.command` 执行其中一行并回报宿主是否认出了它；两份表都属于宿主，桥里不缓存任何一条。
- **用量面。** `usage.session` 回一条会话的上下文窗口（宿主自己的数字，且只在宿主广播过时才有）以及它下一次请求由什么构成的估算；`usage.balance` 回某条 provider 路由背后账户还剩多少，只在路由确实指向官方 origin 时才去问供应商自己的余额端点，且每分钟最多一次。`usage.stats` 回宿主自己那份按天记的 token 台账——今天与本月各五个桶，外加按日期升序的一天一行——读的是 `dsh-usage` 插件挂在这台机器回环 origin 上的两条 HTTP 路由，30 秒最多一次；没挂那个插件的宿主回 `no-usage-plugin`，而不是一堆 0。宿主没广播过窗口的会话还可能带上 `modelContextWindow`，那是它那条路由的模型目录自己声明的数字，永不与宿主实测的那个混用。
- **把一整页交给客户端，并把动作收回来。** `ui_present` 收下一整份自包含 HTML，作为 `ui.request` 事件下发到声明了 `ui.v1` 的客户端；
  用户在页面里的第一条动作就是那次工具调用的返回值，所以图表、表单或列表操作都能成为真正的答案，而不是一道带选项的提问。
  `ui.event` 结算它，`ui.list` 对账客户端此刻仍持有的卡。
- **订阅而非轮询。** `session.snapshot` 打开宿主的 follow 流并保持它，基线与其后的每一条增量都走同一条 socket。
- **审批直达客户端，重连的手机还能拿回仍悬着的那些。** 需要授权的工具以 `approval.request` 事件到达，客户端用 `approval.resolve` 作答；无人应答的请求按拒绝处理，而声明了 `approvals.v1` 的连接会在握手之后再次收到所有未结算的审批。
- **配对。** 一次性 bootstrap token 加 P-256 挑战应答产出可吊销的设备令牌；未配对连接只能触达三个方法。
- **一个配对面板，两处入口。** 同一插件行声明 `dsh.client` 浏览器半区：侧栏底部账户行右端放置圆形配对图标按钮（宽栏下与账户登录入口同一行，账户按钮占剩余弹性宽度、仅文字超出时才省略号截断；锚定宿主稳定的 `data-slot` 包装而非哈希类名，窄栏折叠或该行缺失时回落到底栏纵向区域顶部、动作行上方，账户行锚点缺失时退回原生 `sidebar.footer.action` 槽位），官方「设置 → 远程连接」页同时提供专属配对卡（`settings.remoteConnection.extensions`，`id: 'remote-bridge-ios'`，`order: 20`）；点击侧栏图标或卡片上带文字标签的「配对手机」按钮，都会打开同一个弹窗，展示 30 秒有效的一次性配对二维码与「重新取码」动作。
- **跨公网中继的端到端帧级 AEAD。** 协议搭在实例发布的 origin 上，而不可信公网接入（隧道与中继桥接连接器）在任何协议 v1 内层帧被接受之前，必须先完成 P-256 ECDH 与 HKDF 派生密钥的 AES-GCM 握手。

## 传输

| 帧 | 形状 |
| --- | --- |
| 请求 | `{"t":"req","id":<uint>,"m":"<method>","p":{...}}` |
| 响应 | `{"t":"res","id":<uint>,"ok":true,"r":{...}}` 或 `{"t":"res","id":<uint>,"ok":false,"e":{"code":"<str>","msg":"<str>"}}` |
| 事件 | `{"t":"ev","seq":<uint>,"m":"<topic>","p":{...}}` |
| 心跳 | `{"t":"ping","ts":<ms>}` 与 `{"t":"pong","ts":<ms>}` |

`seq` 属于每个连接，自 1 起单调递增：它给的是该连接收到的事件序号，不是宿主自身的历史。帧为文本帧、一帧一个 JSON 对象、单帧上限 10 MiB（10485760 字节）。空闲连接每 20 秒探活一次；客户端以 pong 回应 ping，桥接侧同样如此。客户端在收到 ping 后 10 秒内一帧都没发，连接会以关闭码 4000 关闭；没有对应 ping 的 pong 仍被忽略。

在协商了 AEAD 的连接上，上述协议 v1 帧全部封装在外层文本信封里传输。握手依次交换 `{"t":"aead.hi","v":1,"rid":"<base64url>","epk":"<base64url>","n":"<base64url>"}`（发起方到宿主）、`{"t":"aead.accept","v":1,"epk":"<base64url>","n":"<base64url>","cr":"<base64url>"}`（宿主到发起方）与 `{"t":"aead.confirm","ci":"<base64url>"}`（发起方到宿主）；双向确认标签都校验通过后，每个协议 v1 JSON 字符串都密封为 `{"t":"aead","d":"<base64url>"}`，就绪前的拒绝帧为 `{"t":"aead.refused","code":"aead-required"}` 或 `{"t":"aead.refused","code":"handshake-failed"}`。`d` 解码后为 `version(1) || counter(8 字节大端) || ciphertext || GCM tag(16)`：AES-256-GCM 密钥按方向独立（`c2s` 与 `s2c`），每次 nonce 为 12 字节（前 4 字节为零、后 8 字节大端计数器），AAD 绑定协议标签、握手 transcript 哈希、方向字节与计数器。每个接收方向维护 1024 项滑动 `ReplayWindow`：已接受过的计数器（重放）或滑出窗口的旧序号（过时）直接丢弃、不断开连接，且永远到不了 `handleText`；新计数器若 GCM 认证失败（篡改、跨会话或跨方向拼接）或在就绪后注入明文帧，连接以 WebSocket 关闭码 `1008` 关闭。密封帧永不做 deflate 压缩。

### 分片封包与调度（frame.packet.v1 与 relay.schedule.v1）

`frame.packet.v1`（协议 §41.12）是可选协商的帧承载包装，不新增方法或业务信封，也不提升 `hello.r.minor`（仍为 `24`），也不加入基础 `SERVED_CAPABILITIES` 集合。客户端必须在 `hello.cap` 中声明 `frame.packet.v1`，宿主才在 `hello.r.capabilities` 回显并启用；在写出 `hello` 应答之前绝不发送 `pkt`。逻辑 JSON 文本帧可按 `{"t":"pkt","v":1,"e":"raw"|"deflate","id","i","n","d"}` 封包：原文超过 64 KiB 字符时按不超过 64 KiB 字符切片；仅在压缩收益明显时采用裸 DEFLATE（无 zlib 头）加规范 base64url，压缩逐帧独立进行并发生在 AEAD/W1 之前，不压缩密文。每个分片都是独立的普通文本帧，随后各自经过既有 AEAD/W1 与承载层。它与 `frame.deflate.v1`（明文链路可用的整帧二进制 DEFLATE 形态）不同：`pkt` 在加密前仍是 JSON 文本信封。

接收端边界最多同时保留 8 个未完成 `pkt` id，`n` 不超过 256，id 为 8–32 个 base64url 字符，同一 `id` 的 `i` 必须从 0 起连续到达。累计保留的 `d` 字符受 10 MiB 帧预算约束，DEFLATE 解压使用 `maxOutputLength` 限定在 `MAX_FRAME_BYTES`；空 `d`、非规范 base64url、在途 `id` 元数据冲突、乱序下标、非 `{` 开头的载荷以及把 `pkt` 再包一层都会被拒绝。非法、超限或嵌套输入只丢弃当前未完成帧并记录静态脱敏原因——不会让宿主崩溃、不会自行中断存活会话，也绝不当作普通 JSON 分发。重新 `hello`、连接重建或切换 socket 会同时清空入站重组状态与未发队列；单帧确认迟到或部分输入不完整不会结束仍存活的会话。

双向 `pkt` 与车道调度（`relay.schedule.v1`，§46.3）只在独立会话（连接器带来的 standalone 传输或已激活的独立提供方）且双方同时声明 `frame.packet.v1` 和 `relay.schedule.v1` 并且配置允许调度时开启。上行 `pkt` 只接受 `e: "raw"`，并在信封解码前（承载层完成 AEAD 解密后）重组。未协商时——包括只声明 `frame.packet.v1` 的普通官方或局域网连接——拒绝上行 `pkt`，下行走严格有界的 FIFO 分片队列（默认最多 160 片 / 16 MiB 字符，入队前先核预算，超限拒绝准入而不无限堆积），每个事件循环轮次只发 1 片（约 64 KiB）且不跨逻辑帧重排。未协商 `frame.packet.v1` 的连接（或尚未写出 `hello` 应答前）保持原有同步直写路径，完全不走异步分片队列。

`relay.schedule.v1` 发送器同一时刻只让一个多片任务处于分片阶段，按车道游标在 `interactive`、`events`、`history`、`background` 间有界轮转选择下一个非短帧任务，每轮发出有界批次分片。只有其他车道队头中未分片且非 `pkt` 的短帧才能在批次间隙交错，并使用独立的短帧轮转游标（每次访问车道即推进游标），因此持续的交互短帧不会饿死后台短帧。由于交错帧从不产生 `pkt` 分片且同时只有一个大消息在途，对端未完成的 `pkt` id 数始终不超过 1，累计保留的 `pkt` `d` 字符也不会超过这一个逻辑帧的大小——即使大消息接近 10 MiB 也不会被插入分片撑爆预算。车道内严格保持 FIFO（有因果顺序要求的写方法回包与有序事件序列同放 `events` 车道），`ping`/`pong` 控制帧直接写出，已入队工作绝不驱逐，入队前先检查队列预算，重传只使用原密文。仍在调度器或有界分片队列中等待发送的有序写回包同样计入 `unconfirmedWrites()`（只在末片标记扣减，多片回包不会重复扣成负数），因此这些回包真正交给传输层之前切换中继提供方都会被 `write-pending` 拦截。

## 方法集

| 方法 | 请求 `p` | 响应 `r` |
| --- | --- | --- |
| `hello` | `{proto:1, minor:17, client:"ios/0.1", cap:["session.snapshot.trim.v1","subagent.thread.v1"]}` | `{proto:1, minor:24, server:"dsh-remote-bridge", capabilities:["session.snapshot.trim.v1","session.snapshot.page.v1","questions.v1","questions.list.v1","subagent.thread.v1","jobs.v1","agents.v1","delta.v1","session.list.omit-archived.v1","session.deep-history.v1","frame.deflate.v1","session.list.compact.v1","session.snapshot.since.v1","session.fork.v1","commands.v1","workspace.v1","session.admin.v1","session.delete.v1","squads.v1","push.v1","usage.v1","usage.stats.v1","ui.v1","ui.list.v1","session.attachment.path.v1","approvals.query.v1","push.prefs.v1","push.fcm.v1","host.ops.v1","jobs.output.v1","jobs.kill.v1","schedule.v1","queue.v1","queue.edit.v1","search.v1","session.file-references.v1","prompt.file.v1","files.read.v1","files.write.v1","diagnostics.v1","terminal.v1"], resume:"snapshot", auth:"paired" 或 "unpaired"}` |
| `transport.routes.v1` | `{}` | `{transport}`：已配对设备 AEAD 连接同时声明两项传输能力后，可刷新签名地址目录 |
| `session.list` | `{since?, cwd?, maxRows?, after?}` | `{mode, token, sessions:[{id, title, updatedAt, agentRunning, cwd?, parentSessionId?, origin?, blank, archived?}]}`；紧凑页为 `{mode:"reset", token:"", compact:true, sessions:[...], nextAfter?}` |
| `session.titles` | `{ids:[<sessionId>, ...]}` | `{titles:{"<id>":"<title>", ...}}` |
| `session.snapshot` | `{sessionId, sinceSeq?, maxBytes?}` | `{turns:[...], lastSeq:<uint>, hasMore?}`；增量另加 `mode:"since", reset:false`，替换客户端副本的基线另加 `mode:"full", reset:true` |
| `session.history` | `{sessionId, before?, maxBytes?}` | `{turns:[...], nextBefore?:<uint>, hasMore:<bool>}` |
| `session.history.deep` | `{sessionId, before?, maxBytes?}` | `{turns:[...], nextBefore?:<uint>, hasMore:<bool>}` |
| `session.attachment` | `{sessionId, attachmentId}` | `{attachment, data:"<base64>"}`——桥从本会话中查出完整的图片引用后才调用宿主。查不到 ID 时返回 `attachment-not-referenced`。并发冷读共享一次历史遍历，只缓存元数据。 |
| `session.attachment.path` | `{sessionId, path}` | `{image:{path, mediaType?, bytes?, width?, height?}, data:"<base64>"}`——该会话自身持久记录点过的图像引用及该路径对应的文件字节。路径必须为绝对路径且与会话记录逐字节一致；否则返回 `path-not-in-session`、`not-found`、`not-an-image` 或 `frame-too-large` |
| `session.prompt` | `{sessionId, text, requestId, attachments?, files?}`（有 `prompt.file.v1` 且带文件 receipt 时 `text` 可省略） | `{accepted:true}`（子代理 prompt 为 `{accepted:true, messageId?}`） |
| `session.interrupt` | `{sessionId}` | `{ok:true}`——已知子代理路由到 `subagents/interruptByUser`；未知会话在 `session/agent-busy` 或 `session/not-found` 时复核血缘后才回退（普通会话 `not-found` 原样透传） |
| `presets.list` | `{}` | 宿主 `agentPresets/list` 的身体，逐字转发 |
| `session.create` | 宿主自己的 `SessionCreateRequest` | 宿主 `session/create` 的身体，逐字转发 |
| `session.fork` | `{sessionId, atSeq?}` | 宿主 `session/fork` 的身体（`SessionForkValue`），逐字转发 |
| `session.commands` | `{sessionId}` | `{sessionId, items:[{name, description, kind, line}]}`，先全部指令、再全部技能 |
| `session.command` | `{sessionId, line}` | `{matched:<bool>}`——宿主没把该行解析成指令时为 false |
| `workspace.list` | `{}` | `{workspaces:[{id, path, title, createdAt?, updatedAt?}], archivedSessionIds:[...], pinnedSessionIds:[...], capabilities?:{sessionDelete:<bool>}}`——注册表自己的顺序，两个集合总是存在；宿主公布删除能力时附带 `capabilities.sessionDelete` |
| `session.rename` | `{sessionId, title}` | 宿主 `session/rename` 的身体（`SessionRenameValue`），逐字转发 |
| `session.pin` | `{sessionId}` | `{ok:true}` |
| `session.unpin` | `{sessionId}` | `{ok:true}` |
| `session.archive` | `{sessionId, stopActivity?}` | `{ok:true}` |
| `session.unarchive` | `{sessionId}` | `{ok:true}` |
| `session.delete` | `{sessionId}` | `{deletedSessionIds:[...]}`——单次调用宿主 `workspace/deleteSession`（绝不重试），清理被删会话的连接态，宿主错误码原样透传；需能力 `session.delete.v1` |
| `squads.state` | `{}` | `{squads:[Squad], runs:[Run], presets?:[string], host:{ownerPid?}}` |
| `squads.list` | `{}` | `{squads:[Squad]}`——同一次 `squads.state` 读取的定义半区 |
| `squads.runs` | `{}` | `{runs:[Run]}`——同一次读取的运行半区 |
| `squads.runMember` | `{squadId, memberId, firstMessage?}` | `{run:Run}`，其 `kind` 为 `"member"` |
| `squads.runSquad` | `{squadId, goal?}` | `{run:Run}`，其 `kind` 为 `"squad"` |
| `usage.session` | `{sessionId}` | `{contextWindow?, modelContextWindow?, composition?:{system, tools, messages, estimated:true}}`；会话存在但两项读数都没有时回 `{}`，会话不存在时回 `unknown-session` |
| `usage.balance` | `{provider}` | `{provider, currency, total, toppedUp, granted, updatedAt}`，或 `{provider, unsupported:"no-credential"|"not-deepseek-route"|"probe-failed", reason?}` |
| `usage.stats` | `{days?}` | `{updatedAt, today:Buckets, month:Buckets, days:[{day:"YYYY-MM-DD", ...Buckets}], observedSpend?:{cny, since}}`，`Buckets` 是那五个 token 桶；或 `{unsupported:"no-usage-plugin"|"probe-failed", reason?}` |
| `pair.begin` | `{token}` | `{nonce, expiresAt}` |
| `pair.finish` | `{devicePubKey, signature}` | `{deviceToken, deviceId}` |
| `approval.resolve` | `{id, decision}` | `{ok:true}` |
| `ui.event` | `{sessionId, callId, event:{type, payload?}}` | `{ok:true}`；第一条即结算那次工具调用，此后再来一条回 `ui-settled`，本桥从未认领过的回 `ui-unknown`，payload 超 8 KiB 回 `invalid-args` |
| `ui.list` | `{}` | `{cards:[{key, sessionId, state, payload}], complete:true}`——只有仍持有的卡；`key` 是 `"<sessionId>/<callId>"`，`payload` 是那张卡 `ui.request` 载荷的逐字副本，而这次读不认领、不改 deadline、不触发任何结算 |
| `approval.list` | `{}` | 本桥仍持有的 `{approvals:[{id, sessionId, toolName, summary, callId?, reason?, createdAt?}], complete:true}`，附带有界上下文；`approval.resolve` 仍按 `id` 结算；需能力 `approvals.query.v1` |
| `push.prefs` | `{}` 或 `{tier?, mutedSessions?, quietHours?, timeZone?}` | `{preferences:{tier, mutedSessions, quietHours, timeZone?}}`——传 `{}` 读取，携带任一偏好键时按设备合并并落盘；需能力 `push.prefs.v1` |
| `host.readiness` | `{}` | `{ready, proto, minor, hostTag?, domains}`——通过宿主 Typert 描述符做不触发调用的端点就绪探测；需能力 `host.ops.v1` |
| `devices.list` | `{}` | `{devices:[...]}`——不含任何令牌的设备摘要（`current?`、`push?` 只含元数据不含推送令牌、`relay?` 不含 grant）；需能力 `host.ops.v1` |
| `devices.revoke` | `{deviceId}` | `{ok:true, revoked:<bool>}`——立即从名册删除并关闭该设备其它在线 socket（关闭码 `1008`），撤销自己时先写出应答再断开；需能力 `host.ops.v1` |
| `jobs.output` | `{jobId, sessionId?, from?, maxBytes?}` | `{jobId, from, next, chunks, text, bytes, eof, lossy?, job?}`——基于宿主 `job/follow` 的有界字节游标读取；需能力 `jobs.output.v1` |
| `jobs.kill` | `{sessionId, jobId}` | 宿主 `job/kill` 的 `JobKillValue`（`requested` 或 `already-finished`）——只调用一次，绝不盲重试；需能力 `jobs.kill.v1` |
| `schedule.deliveryLimits` | `{}` | 宿主 `schedule/deliveryLimits` 返回值；需能力 `schedule.v1` |
| `schedule.catalog` | `{}` | 宿主 `schedule/catalog` 全量任务返回值；需能力 `schedule.v1` |
| `schedule.list` | `{active?, limit?, offset?}` | 宿主 `schedule/list` 的 `ScheduleListResult`；需能力 `schedule.v1` |
| `schedule.view` | `{id}` | 宿主 `schedule/view` 返回值（任务或 `schedule_not_found` 结果）；需能力 `schedule.v1` |
| `schedule.history` | `{id, limit?, before?}` | 宿主 `schedule/history` 投递分页（`limit` 默认 50，范围 1–100）；需能力 `schedule.v1` |
| `schedule.create` | `{title, prompt, timing, target?}` | 宿主 `schedule/create` 的 `ScheduleCatalogEntry`；需能力 `schedule.v1` |
| `schedule.edit` | `{id, action, patch?, expectedUpdatedAt?}` | 宿主 `schedule/edit` 返回值（`action` 取 `update` 或 `delete`）；需能力 `schedule.v1` |
| `schedule.run` | `{id}` | 宿主 `schedule/run` 返回值；需能力 `schedule.v1` |
| `schedule.deleteInactive` | `{}` | 宿主 `schedule/deleteInactive` 的 `{deleted}`；需能力 `schedule.v1` |
| `session.queue` | `{sessionId}` | 基于宿主 `session/state` 的 `{sessionId, running, cursor, items:[{itemId, rpcId?, placement, text, content:[{type:"text", text}]}]}`（`rpcId` 仅在宿主 `raw.rpcId` 为非空白字符串且 ≤200 字符时携带）；需能力 `queue.v1` |
| `session.queue.update` | `{sessionId, itemId, action, text?}` | 宿主 `session/updateQueue` 的 `{accepted:true}`——`action` 取 `edit`/`remove`/`steer`（`edit` 把 `text` 或 `action.content` 映射成 `TextBlock[]`）；需能力 `queue.edit.v1` |
| `session.queue.resume` | `{sessionId}` | 宿主 `session/resumeQueue` 的 `{accepted:true}`；需能力 `queue.edit.v1` |
| `search.global` | `{query, archived?, expanded?, limit?, cursor?}` | 由宿主 `session/searchStream` 适配的 `{items, hasMore, available, complete, nextCursor?}`（基于 `seen` 游标）；需能力 `search.v1` |
| `session.fileReferences` | `{agentId, query}` | 宿主 `fileReferences/list` 的 `{agentId, items:[{path, kind}]}`（平铺 `{agentId, query}` 线缆参数）；需能力 `session.file-references.v1` |
| `session.fileStage` | `{sessionId, data, name?}`（`sessionId` 也可用 `agentId`） | 宿主 `fileUploads/upload` 的 `{receiptId, file?:{attachmentId?, name?, bytes?}}`（平铺 `{agentId, request}` 线缆参数，base64 上限 6 MiB）；需能力 `prompt.file.v1` |
| `files.list` | `{workspaceFileScopeId, path, hostId?}` | 宿主 `workspaceFiles/list` 的 `WorkspaceDirectoryListing`；需能力 `files.read.v1` |
| `files.read` | `{workspaceFileScopeId, path, offset?, limit?, hostId?}` | 宿主 `workspaceFiles/read` 的 `WorkspaceFileText`（`limit` 1–20000）；需能力 `files.read.v1` |
| `files.stat` | `{workspaceFileScopeId, path, hostId?}` | 宿主 `workspaceFiles/stat` 的 `WorkspaceFileStat`；需能力 `files.read.v1` |
| `files.readBytes` | `{workspaceFileScopeId, path, offset?, length?, baseFile?, hostId?}` | `{absolutePath?, version?, offset, eof, bytes, data}`，`data` 为 base64（`length` 默认 256 KiB、上限 1 MiB）；需能力 `files.read.v1` |
| `files.writeBytes` | `{workspaceFileScopeId, path, data, options, hostId?}` | `{absolutePath, version, bytes?}`——单次调用宿主 `workspaceFiles/writeBytes`（canonical base64，上限 6 MiB，`options` 为 `{kind:"create"}` 或 `{kind:"replace", baseVersion}`，冲突错误码 `workspace-file/conflict` 原样透传不覆盖）；需能力 `files.write.v1` |
| `files.search` | `{workspaceFileScopeId, path, query, excludedPaths?, includeHidden?, respectGitignore?}` | 宿主 `workspaceFiles/search` 的 `WorkspaceFileSearchResult`；需能力 `files.read.v1` |
| `diagnostics.link` | `{}` | 不含机密的链路与宿主诊断 `{server, proto, minor, hostTag?, paired, deviceId?, connectedAt?, uptimeMs?, push, gateway:{ok, latencyMs, errorCode?}, endpoints}`；需能力 `diagnostics.v1` |
| `plugins.list` | `{}` | 宿主 `pluginInventory/list` 的 `PluginInventorySnapshot` 逐字透传；需能力 `diagnostics.v1` |
| `terminal.list` | `{sessionId}`（也接受 `agentId`） | 宿主 `terminal/list` 的 `WebTerminalInfo[]` 逐字透传（`sessionId` 平铺键，不激活 Agent 即可列出保留终端，离线/伪 session 亦可查询）；需能力 `terminal.v1` |
| `terminal.shells` | `{agentId}`（或 `sessionId`） | 宿主 `terminal/shells` 的 `TerminalShell[]` 逐字透传（`agentId` 平铺键）；需能力 `terminal.v1` |
| `terminal.create` | `{id, cols, rows, shellPath?, agentId?}`（或 `sessionId`，或嵌套 `request`） | 宿主 `terminal/create` 的 `WebTerminalInfo` 逐字透传（`{agentId, request}` 键，单次调用，宿主按 `id` 幂等；并发重复创建在桥内合并）；需能力 `terminal.v1` |
| `terminal.attach` | `{id, agentId?}`（或 `sessionId`） | `{ok:true, attached:true, id, sessionId}`——经 `gateway.stream` 打开宿主 `terminal/attach`（`{agentId, id}` 键）并传入有界 `uplink` 与 `uplinkWindow`；帧只以 `terminal.frame` 发给本连接；需能力 `terminal.v1` |
| `terminal.input` | 写入：`{id, data, typed?, sequence?}`；缩放：`{id, type:"resize", cols, rows, sequence?}` | `{ok:true, sequence, clientSequence?}`；桥按附件从 1 连续分配宿主 sequence，重复客户端 `sequence` 以 `{ok:true, duplicate:true, sequence}` 幂等吸收不重发；越界回 `invalid-args`、超速率回 `rate-limited`、队列满回 `terminal-input-overflow`（绝不静默丢弃）；需能力 `terminal.v1` |
| `terminal.detach` | `{id, sessionId?}` | `{ok:true, detached}`——幂等；只中止本连接的附件流并丢弃未读排队输入（绝不重放）；绝不调用 `terminal/close`，绝不杀 shell；需能力 `terminal.v1` |
| `terminal.close` | `{id, agentId?}`（或 `sessionId`） | `{ok:true, closed:true, id}`——调用宿主 `terminal/close`（`{agentId, id}` 键，宿主侧幂等）终止进程范围并清理本地附件；需能力 `terminal.v1` |
| `terminal.rename` | `{id, title, agentId?}`（或 `sessionId`） | 经宿主 `terminal/rename`（`{agentId, id, title}` 键，标题非空且至多 120 字符）回 `{ok:true}`；需能力 `terminal.v1` |
| `terminal.handBack` | `{id, confirmed?, agentId?}`（或 `sessionId`） | 以 `{agentId, id, confirmed}` 键调用宿主 `terminal/handBack`，逐字返回 `TerminalHandBackOutcome`（`returned`、`needs-confirmation` 或 `unavailable`）；需能力 `terminal.v1` |

`hello` 无需设备令牌即可调用，并回报本连接自身的 `auth` 状态。`session.snapshot` 把宿主 follow 流的开帧快照映射成 `turns`，把它的 cursor 作为 `lastSeq` 回报，随后保持该流作为本连接对该会话的订阅；`session.prompt` 幂等地确保同一条订阅，因此客户端可以跳过 snapshot。发言模式在每次发送时跟随 DSH 的 `ui-conversation.busyEnter` 设置（`steer` 或 `queue`，设置缺失或非法时回退为排队），`clientTimeZone` 由服务端填本机 IANA 时区，`requestId` 是幂等键：同名 `requestId` 在同一会话内只发一次，重复调用直接回 `{accepted:true}` 且不再发送。`session.interrupt` 取消回合，不拆除订阅。`session.prompt` 只投递新 prompt，无论宿主是否提供 `session/resumeQueue` 都绝不额外调用它。队列恢复在生产上由 `session.snapshot` 恢复路径自动触发（初次打开、断线重连或 `sinceSeq` 恢复）：`#sessionSnapshot` 在成功建立/复用 follow 订阅并取得基线后，先照常返回快照应答，仅对普通会话地址（`subscription.address.kind === 'session'`）后台调用 `#kickQueueResumeAfterSnapshot` → `resumeSessionQueue`（见 `src/core/queue-resume.ts`）；委派子会话（subagent 地址）遵守宿主队列所有权围栏与既有名册读取纪律，不触发队列恢复也不多发 `session/list`。`resumeSessionQueue` 先经网关读 `session/list` 与 `session/projections`（不激活 Agent），只在「Host 执行器空闲且已有 pending inbox」时调用新版 `session/resumeQueue`（冷普通会话由宿主 `resumeQueue` 自行恢复，不重复插入消息）；已在运行（`reason: 'running'`）或 inbox 已排空（`reason: 'queue-empty'`）时不发唤醒 RPC，会话不存在（`session/not-found`）或预检不可读（`stage: 'precheck'`）时静默清标记跳过，保持快照现状且不写错误日志。`session/prompt` 的空 `content: []` 只是失败回合的 retry continuation，在 pending 用户队列上会被宿主以 `session/agent-busy` 拒绝，因此 `resumeSessionQueue` 绝不用它做回退、绝不插入新消息。`session/resumeQueue` 端点缺席（`invocation-unavailable`、`definition-unavailable`、`method-unavailable`，含 `gateway/` 前缀）时返回 `{ ok: false, code: 'resume-queue-unsupported', msg: 'session/resumeQueue is not available on this host', stage: 'precheck' }`，并把共享端点缓存（直接调用时的 `options.cache`，或桥连接上的 `#queueResumeCache`）的 `endpointAbsent` 置为 `true`；后续调用命中缓存时在任何 gateway RPC 之前直接短路。桥连接上的 `#kickQueueResumeAfterSnapshot` 也先检查 `#queueResumeCache.endpointAbsent` 直接返回，因此旧宿主在整条连接生命周期内最多被探测一次：零 `session/prompt`、零额外 gateway RPC、零队列恢复日志，会话保持既有的 prompt/interrupt 行为。新宿主 `session/resumeQueue` 自身的业务拒绝以 `stage: 'resume'` 原样返回并保留宿主 `code`/`msg`，绝不回退成 `prompt`。幂等与并发/重复唤醒防护按 `sessionId` 记录（`#queueResumeStates` 与 `#queueResumeEpochs`）：`in-flight` 与 `attempted` 状态下并发的两个或多个 `session.snapshot` 以及同一停滞轮次的后续 `session.snapshot` 都不再发唤醒 RPC；当 follow 流观察到新 turn 活动（`isTurnStartDelta`）或当前订阅的 follow 流真正结束（断流/重连，`#subscriptions` 仍指向该订阅时才清理，旧订阅退出不覆盖新订阅）时重置 epoch 并清除标记，使下次停滞可恢复。恢复在后台异步执行，失败或拒绝绝不改变快照可读性或应答内容；只有已确认空闲且有 pending inbox 之后的恢复调用本身失败或被拒（`stage: 'resume'`，`session/not-found` 除外）才通过桥既有 `log` 回调记录一次 `session <id> queue resume after snapshot refused/failed: ...` 并保持 `attempted`（防止每次 snapshot 重试刷屏直到重臂），连接 `dispose` 时清空全部按会话状态并把 `#queueResumeCache.endpointAbsent` 复位为 `false`。此生产触发不改动冻结的 `protocol.ts` 方法表、`SERVED_CAPABILITIES` 或 `hello` 广播。

agent 的两个方法什么都不解释。`presets.list` 把宿主 `agentPresets/list` 的身体原样回给客户端——该端点不收请求，所以一行预设就是注册表发布的东西，连它的插件清单一起——`session.create` 把客户端的身体作为该端点唯一的 `request` 参数送出，再把宿主自己的回包原样回给客户端。字段名、默认值与拒绝码都属于宿主：客户端对着宿主自己的 `SessionCreateRequest` 校验创建请求，而不是对着桥里留的一份副本；宿主拒绝时它拿到的是宿主的 `code` 与 `msg`——没有错误码的失败以本桥的 `internal` 穿出，但消息仍是宿主的原文。两个方法只对声明了 `agents.v1` 的客户端存在：没声明时各自回 `unknown-method`，且什么都不发；声明了却从不调用，则宿主一次读取都不会发生。

fork 的方法同样什么都不解释。`session.fork` 把 `sessionId` 与客户端真的点名时才有的 `atSeq`（fork 包含的源事件 seq）作为该端点唯一的 `request` 参数送出，再把宿主自己的 `SessionForkValue` 原样回给客户端。省略的 `atSeq` 就保持省略：宿主把缺席的切点读成最新一个已完成轮，在这里补一个等于悄悄挪动切点。不是正整数的切点在这里以 `invalid-args` 拒绝，因为任何事件日志都没有这样的 seq；宿主拒绝的请求带着宿主自己的 `code` 与 `msg` 穿出，没有错误码的失败以本桥的 `internal` 穿出。该方法只对声明了 `session.fork.v1` 的客户端存在：没声明时回 `unknown-method`，且什么都不发。

指令通道同样什么都不解释。`session.commands` 读出宿主为同一个会话准备的两份表并折成一份目录：`commands/list` 是该 Agent 的有效视图——通过 Agent 作用域子上下文注册的指令会遮蔽全局那一条——`skills/list` 是该会话 cwd 与预设选出的技能表，因此手机列出的就是桌面输入框会为同一会话提供的东西。先全部指令、再全部技能，各自保持宿主的顺序，不重排、不去重、不分页。一行是 `{name, description, kind, line}`：`kind` 取 `command` 或 `skill`，`line` 是能唤起它的整行草稿文本，含分隔空格——两个宿主面都只在名字后面跟着空白或文本结尾时才认这个手势，而技能手势是 `/(^|\s)\/([a-z0-9]+(?:-[a-z0-9]+)*)(?=\s|$)/`。这条规则也正是技能行不是指令行的原因：技能从不注册进指令表，因此拿它调 `session.command` 只会回 `matched: false`，什么都跑不起来。`session.command` 把该行原样交给 `commands/execute`，附件列表为空，只回答一个确定的事实：宿主到底有没有认出这一行。认出就执行并回 `matched: true`；解析不出指令——没有前导斜杠、名字不认识、或技能手势——回 `matched: false` 且什么都没跑。两个方法都不缓存、不推送：每次调用都去读宿主，不持任何事件；从未声明 `commands.v1` 的客户端回 `unknown-method`，且不会为它读一次指令表或技能表。一个两端点都不导出的宿主回本桥自己的 `commands-unavailable`，而不是每次调用都失败一次；宿主主动拒绝的一次调用、以及仅仅还在激活中的服务，则带着它们自己的 code 与 msg 穿出。

会话管理通道同样什么都不解释，而它分成两个能力，是因为读与写是两份不同的提供。`workspace.list` 回的是宿主注册表自己的同步投影——每个已注册工作区一行、按注册表自己的顺序、这里不排序、也不带工作区自己的会话账本——旁边是两个全局会话集合；归档是会话级的事实而不是"已归档的工作区"，因此这张表里什么都不被过滤，已归档会话仍保留原槽位，`session.unarchive` 就把它放回那里。置顶是注册表全局集合而不是某个工作区内的排序：新的置顶前插、重复置顶既不写也不重排、对已归档会话置顶被宿主拒绝、归档在同一次持久写里丢掉置顶——因此客户端展示的可见顺序是它自己推导的，与桌面端一致。五个写方法一对一映射到本来就拥有这些语义的端点：`session.rename` 打到 `session/rename`，后者先恢复冷会话再写，并回它归一化后的标题与提交它的 seq，所以客户端不需要自己的 resume 路径；`session.pin`、`session.unpin`、`session.archive`、`session.unarchive` 分别打到 `workspace/pinSession`、`workspace/unpinSession`、`workspace/archiveSession`、`workspace/unarchiveSession`。这里不发明布尔参数、也不在桥里分支：`stopActivity` 只在客户端发来布尔值时透传，不带它而会话仍在跑时由宿主以 `workspace/session-active` 拒绝，正是这条拒绝告诉手机该弹确认。这条通道不推任何事件，因为宿主并不把这些写公告成连接能折进增量的 cordis 事件——改名只追加一条 `session/title` 记录——所以客户端每次写成功后自己重读：置顶集合读 `workspace.list`，名册读 `session.list`，新名字写进自己的副本并等标题缓存过期。代价写在这里而不是藏起来：桌面上做的置顶或归档，要等手机下一次刷新才看得见。从未声明 `workspace.v1` 或 `session.admin.v1` 的连接，其背后的方法一律回 `unknown-method`，既不为它读一次注册表，也不为它写一次。

小队通道是唯一一条不替换任何东西的通道：它读并驱动 `dsh-agents` 插件的小队域，与 `agents.v1` 并排而不是叠在它上面，因此早于它写下的手机仍然拿到当初依赖的预设名册与会话创建。`squads.v1` 背后是五条指令。`squads.state` 回 `{squads, runs, presets?, host:{ownerPid?}}`；`squads.list` 回 `{squads}`、`squads.runs` 回 `{runs}`，两者是同一次读取的两个半区、从同一份应答切出，所以小队名册与运行历史不可能互相矛盾；`squads.runMember` 发 `{squadId, memberId, firstMessage?}`、`squads.runSquad` 发 `{squadId, goal?}`，各自回 `{run}`。`Squad` 是 `{id, name, description?, workspaceId?, leadPreset?, leadHarness?, order?, members:[Member]}`，`Member` 是 `{id, name, preset?, harness?, permission?, model?, reasoningEffort?, brief?}`；`Run` 是 `{id, squadId, kind:'squad'|'member', memberId?, sessionId?, harness?, createdAt, status:'running'|'settled'|'failed', failure?}`，其中 `kind` 在这条线上必填，而整队运行出现之前记下的运行（压根不带 `kind`）按它本来就成立的成员运行读。`harness` 缺席时才有 `sessionId`：由 Harness 运行的成员记录与 Harness 担任 Lead 的整队运行都携带 `harness` 而没有会话 id，两者都不带或同时携带两者的运行行以 `squads-unavailable` 拒绝；小队行同时带 `leadPreset` 与 `leadHarness` 时同样拒绝。插件留给自己的东西一样都不过线：定义的 `createdAt`/`updatedAt`、成员回指团队的 `teamId`、以及交给 Lead 的 `goal` 都留在宿主那一侧。域是插件自己的域，拒绝也是插件自己的拒绝，带着插件自己的码与那一句有界文案过线——`team-not-found`、`member-not-found`、`preset-registry-unavailable`、`preset-unknown`、`preset-unavailable`、`workspace-unavailable`、`workspace-unknown`、`model-pin-invalid`、`session-create-failed` 及其邻居——桥自己只命名插件命名不了的两种条件：`squads-unavailable`，本宿主没有它能到达的小队域，或者回的应答体本构建读不懂；`squads-run-unavailable`，定义读得到、却到达不了任何运行路由，那时回的是这条码而不是一个从未启动的运行。畸形行被拒绝而不是被修补，空应答从不被发明，所以没装插件的宿主回错误而不回空板。域怎么到达属于本桥唯一那条不引依赖的规矩：优先走插件自己在这台机器 loopback origin 上的路由——`GET /dsh-agents/api/state`、`POST /dsh-agents/api/run`、`POST /dsh-agents/api/squad/run`，地址取自 `webServer` 已经在服务的 origin，并在 `origin` 头里带上同一个 origin，正是插件浏览器围栏读作同源信号的那个头——当 loopback 调用根本连不上时，改为只读地读插件账本 `$DSH_HOME/dsh-agents/ledger.json`，按同一套规则校验，此时 `host.ownerPid` 从旁边的插件自己的锁文件读出。任何状态码的应答都不是兜底：那是插件在说话，只有根本没连上的调用才走到账本。这两个方法都不替任何连接代调，从未声明 `squads.v1` 的客户端五条一律得到 `unknown-method`。

用量通道读的是两件属于宿主、而不属于某台设备的事实，因此一个实例服务所有连接。`usage.session` 点名一条会话并回 `{contextWindow?, composition?}`：窗口是本进程看到宿主广播的最近一次 `request/context` 里的 `RequestContext.contextWindow`，组成则是本桥对「下一次请求由什么构成」的估算，分三格——`tools` 取最近一次 `request/header` 的 tools schema 原文，`system` 取最近一条 `system/message` 的文本，`messages` 取此后观察到的每一条 `user/message`、`assistant/message` 与 `tool/result` 的文本——每一格都是 UTF-8 字节数除以四再向下取整，并恒带 `estimated: true`，因为手机绝不能把估算当成宿主的读数。宿主没广播过的键是缺席而不是 0；会话存在而两项读数都取不到时回 `{}`——存在有三处证词：宿主自己的会话名册（与名册方法服务的是同一个 `session/list`，因此本桥从未观察过、当前也不 live 的会话同样算存在）、活会话存储，以及本进程折过的事件——三处都不认这条 id 时才回 `unknown-session`。名册只在另外两处都答不上时才读，且它的答案在五秒内复用，所以一次开屏连问几条只花一次读取；读不到名册的桥退回活会话存储与折叠两条证词。折叠从这一行挂载时开始，且从不读会话日志：挂载之前广播的事件不算读数，因此整段都跑在挂载之前的会话回 `{}`，而不是回一份全是 0 的组成。`usage.balance` 点名一条 provider 路由，回 `{provider, currency, total, toppedUp, granted, updatedAt}`（元口径的金额，取自 `balance_infos[0]`），或回 `{provider, unsupported, reason?}`，取值 `no-credential`、`not-deepseek-route`、`probe-failed`。这条路由必须是官方 DeepSeek 的 id（`deepseek`、`deepseek-official` 或 `deepseek-account`），并且它配置的 `baseURL` 缺席或落在 `https://api.deepseek.com`：余额端点报的是某一个 origin 的账户，拿它去查一个只是复用了 `deepseek` 这个 id 的转售 profile，会把官方账户的钱印在那条路由名下。对于 `deepseek-account`，桥直接经宿主 `ctx.deepseekAccount.getBalance` 读取钱包余额；对于官方 API 路由，在 DSH 0.2.3-alpha.2+ 上优先调用 `ctx.deepseekAuth.authorize(...)`，否则按宿主用量插件的同一套顺序解析凭据——先 pi-ai 记录 `llm-pi-ai/<provider>`，再 profile 的 `apiKeyEnv`，最后 DeepSeek 适配器自己的引用（默认 `DEEPSEEK_API_KEY`）——OAuth grant 在这里不算凭据，因为官方端点只认 API key。同一条读数按 provider + 凭据缓存 60 秒，并发调用合并成一次上游请求；401、超时与认不出的应答体都回 `probe-failed`，绝不把上一轮的读数当成当前值发出去。从未声明 `usage.v1` 的客户端，这两个方法都回 `unknown-method`，桥也不会替它折一条事件、更不会替它打一次上游请求。`usage.stats` 读的是另一个插件记的台账，所以它是 `usage.stats.v1` 背后独立的一个能力、也是独立的一条读路：一条 `GET /api/dsh-usage/overview`，外加——只在请求的窗口比那份文档自带的 30 天更深时——对台账确实记过的每一天各一条 `GET /api/dsh-usage/day?date=YYYY-MM-DD`。台账里没有条目的日子按真实的 0 过线（宿主自己对那些日期答的也是全 0 的一天），而路由不存在（`no-usage-plugin`）、连接不上、形状不符或太慢都回 `probe-failed` 并带一句短原因，绝不拿上一轮的读数顶上。同一个 `days` 窗口在本桥这一侧缓存 30 秒，并发调用合并进去，所以两台手机同时问只让宿主读一次。`usage.session` 在窗口旁边多了一个可选键：宿主没广播过 `request/context` 窗口时，应答可以带上 `modelContextWindow`，取自这条会话当前路由的 `GET {baseURL}/models`——按模型 id 精确匹配后依次取 `context_length`、`context_window`、`max_input_tokens` 里第一个可用值，按路由缓存十分钟，并带上这条路由自己的凭据。两个数字永不混用：`contextWindow` 恒为宿主实测，`modelContextWindow` 恒为模型声明，后者也永不与前者同时出现。

`hello` 还携带客户端的能力声明，而能力是公告而非协商：基础能力不随 `cap` 变化，私有线路目录则需明确声明，未知名字被忽略；单帧上限在两个方向上都是同一个常量——约束接收帧的 10 MiB，同时也是拟合快照、以及丢弃超限出站事件的同一份预算。本桥自己服务四十个内置能力，并在 `hello` 的 `capabilities` 里公告它们：`session.snapshot.trim.v1`、`session.snapshot.page.v1`、`questions.v1`、`questions.list.v1`、`subagent.thread.v1`、`jobs.v1`、`agents.v1`、`delta.v1`、`session.list.omit-archived.v1`、`session.deep-history.v1`、`frame.deflate.v1`、`session.list.compact.v1`、`session.snapshot.since.v1`、`session.fork.v1`、`commands.v1`、`workspace.v1`、`session.admin.v1`、`squads.v1`、`push.v1`、`usage.v1`、`usage.stats.v1`、`ui.v1`、`ui.list.v1`、`session.attachment.path.v1`、`approvals.query.v1`、`push.prefs.v1`、`push.fcm.v1`、`host.ops.v1`、`jobs.output.v1`、`jobs.kill.v1`、`schedule.v1`、`queue.v1`、`queue.edit.v1`、`search.v1`、`session.file-references.v1`、`prompt.file.v1`、`files.read.v1`、`diagnostics.v1` 与 `terminal.v1`——插件注册的能力不在其中，因为桥不是它的作者。`ui.v1` 是这里唯一一个「只有真实现了另一半的桥才敢公告」的能力：它背后整页以 `ui.request` 到达，用户的动作以 `ui.event` 回来，而早于这条通道的宿主一帧都不发。`ui.list.v1` 是它的对账读，与 `questions.list.v1` 同一种公告形状：只有标了 `complete` 的应答才允许客户端退休它手里的卡。`approvals.v1` 也不在其中，它由客户端声明、本桥刻意从不公告：它门控的是一次重放而不是通道本身，因此握手对每个客户端都是同一个帧（见下文审批通道）。`questions.list.v1` 是这里唯一「公告一个方法而不是改变一条通道」的能力：`question.list` 回答本桥此刻仍持有的提问，而只有标了 `complete` 的应答才允许客户端退休它手里的卡。第一个就是裁剪基线。未声明它的客户端——包括该能力出现之前写下的所有客户端——拿到的基线与协议 v1 一直以来提供的逐字节一致。声明了它的客户端拿到的是裁剪过的基线：每个回合内部只保留它能渲染的 entry（`user/message`、`assistant/message`、`tool/call`、`tool/result`、`subagent/catalog`），宿主自己的记账记录（`system/message`、`request/header` 之类）在量帧大小之前就被剔除。快照的其余部分不变：保留哪些回合、它们的顺序，以及每个回合的 `seq`、`endSeq`、`reason`、`time` 都是投影自己的取值；一个回合的 entry 若全是记账记录，该回合仍保留为 `entries` 为空的回合；`lastSeq` 仍是宿主游标。帧预算在其后生效——先裁 entry，再丢最旧的整回合，仍然装不下才回 `snapshot-too-large`。

第二个能力 `session.snapshot.page.v1` 给首屏本身加上页预算。不声明时，一次快照仍是整个开帧窗口，逐字节与今天一致。声明之后，`session.snapshot` 只回最新一页，按 `maxBytes`（默认 524288，即 512 KiB；不是可用预算就拒绝，而不是悄悄夹取）衡量，并用 `session.history` 那同一套按 entry 的切片来切：一个回合的 entry 可以跨在这一页与下一页之间，而该回合保留自己的字段；比整页预算还大的单条 entry 独占一页；`snapshot-too-large` 再也不会回给这样的连接。预算按整个编码后的应答计量、从不按回合计量，因此它约束的是页而不是 entry：除最新那条 entry 自己就超过预算的情况之外，一页都在 `maxBytes` 之内，而那种情况下这一页就等于该 entry 的大小——一条 2.2 MB 的最新消息对着 512 KiB 的默认预算，回的是 2.2 MB 的一页，而一窗普通 entry 只回 513794 字节。这是分页快照仍可能付出的唯一代价。这一页带 `lastSeq` 与 `hasMore`，而它继续往回的游标就是它自己最旧那条 entry 的 `seq`——正是 `session.history` 的 `before` 所取的值，所以不再用 `nextBefore` 重述一遍。于是打开一个会话只需一页，`session.history` 以同样的 512 KiB 页把窗口其余部分往回走完。 让重连变便宜的能力是 `session.snapshot.since.v1`，而它要两处声明同时成立才改变任何东西：握手里的能力，以及请求里的 `sinceSeq`；缺任何一处，应答逐字节等于该能力出现之前的协议 v1，且不加任何字段，因此客户端可以先接受这个名字，再逐项依赖它。两处都成立时，客户端报出它已持有的那份快照的持久 `lastSeq`——宿主 cursor，从不是本连接自己的事件序号——桥则对着当前 follow 窗口证明连续性：只有当该窗口最旧那条 entry 的 seq 小于等于 `sinceSeq + 1`，或窗口为空时，应答才是增量 `{turns:[...], lastSeq, mode:"since", reset:false}`，只携带该水位之上被发出的 entry，且每个回合保留自己原本的 `seq`、`endSeq`、`reason` 与 `time`，与基线所呈现的形状一致。客户端从不渲染的 entry 仍是窗口持有的 entry，所以这个证明读的是未裁剪的窗口，只可能更保守。窗口若已经滚过该水位，就无法证明链条没断，此时——以及增量装不进一帧 10 MiB 时——应答是本连接本来就会收到的那份基线，另加 `mode:"full"` 与 `reset:true`，这是唯一让客户端丢弃自己副本的应答。裁剪、分页预算与单帧上限都没有动：增量切自同一份投影，而 reset 应答就是今天的应答加上这两个字段。

`frame.deflate.v1` 改的是帧的形态而不是内容，而它必须存在于这一层：101 响应不公告任何 `Sec-WebSocket-Extensions`，这个承载层拒绝所有 RSV 位，而 WebSocket API 无法提供 `permessage-deflate` 的客户端根本无从协商，因此线上走什么压缩只能在这里决定。声明了该能力的客户端可能会收到 WebSocket 二进制帧，其载荷是本该写成文本的那段 JSON 的裸 DEFLATE（RFC 1951，不带 zlib 头、不带 adler32 尾）：对载荷做 `inflateRaw` 得到的就是那一帧本身，逐字节一致。只有 UTF-8 文本达到 1024 字节的帧才会被考虑；压缩后没有变小的帧仍按文本发送——比原文更大的二进制帧什么也省不下来；方向是单向的，客户端一律继续发文本帧。10 MiB 上限不变，且仍按文本计量，所以本文档里的每一份预算都还是未压缩 JSON 的预算。未声明该能力的客户端拿到的，与协议 v1 一直以来写出的文本帧逐字节一致，握手在两种情况下也完全一样。

`frame.packet.v1` 是加密传输上的对应能力：只有声明的客户端在宿主 hello 应答之后才会收到 `pkt` 帧。超过 64 KiB 字符，或逐帧裸 DEFLATE 后转 base64url 能明显变小的 JSON 帧，会写成一组有序、分别封装的包，携带编码、消息 id、序号和总数。接收方在 AEAD 解密后重组，限制保留与解压后的字节数，并拒绝畸形、嵌套或超限的包。发送方每轮事件循环只写一个包，使 W1 回执和探测能插入；方法、事件、加密记录形状、单写者以及 10 MiB 未压缩上限都不变。此方向仅为宿主到客户端。

`subagent.thread.v1` 让一种 delta 存在：宿主持久事件 `subagent/catalog` 登记一个被委派的子会话，桥据此发 `subagent`，载荷 `{childId, label?, mode?, callId?}`。`callId` 是派生出该子会话的那次 `tool/call`，判定按两级、先问 spawn 自己的结果：某条 `tool/result` 点名了这个 child——`subagent` 工具返回的激活句柄 `{"kind":"activation","subagentId":…}`（单独返回，或嵌在 `run_code` 的答案里），或它打印的 `started subagent …` 通知——就由那次调用决定，哪怕这一步发过多条调用、或一次调用起了一整队子会话。没有任何结果点名该 child 时，退回原有判据：同一个 turn+step 里恰好一条 `tool/call` 时才给；那一步发过两条以上、或该 call 已经关联过另一个 child 时一律省略，因为猜出来的 id 会把线程挂到错的卡片上。spawn 的 catalog 事件可能先于它自己的结果被投影，因此实时 delta 只能用这条流到目前为止带过的内容作答，而基线用整个会话作答——两边是同一条规则、同一个 `SpawnCallIndex`。`subagent/catalog` 因此也成了裁剪基线保留的 entry 类型之一，并在 `data.callId` 里带上派生它的那次调用：在子会话已经被派生之后才打开会话的手机，直接读到标签、模式与造出它们的调用，而不是从 agent 消息反推线程。`user-message` 的 `actor` 不受任何能力约束：delta 与快照里的 `user/message` entry 都带 `{kind, sourceKind, sessionId?, label?}`，机械地取自宿主自己的 `source` 记录——`user` 与 `user-approval` 是 `human`，`agent-message` 与 `subagent-settled` 是 `agent`，其余来源种类一律 `system` 并保留原文——所以一条消息不会因为来源种类没被本协议分类过就被丢弃，而 source kind 不可读的事件干脆不带 `actor`。跟随一个会话需要授权，而不是默认成立：本连接已经打开过的会话、以及名册里作为普通会话列出的会话可以直接跟随；被委派的子会话只有它挂靠的父会话属于这两者之一时才可跟随。父会话无法由任何名册解析出来的子会话回 `session-not-followable`，且不为它打开任何流，因此放宽子会话这道闸门不会变成读取调用方从未被授权会话的通道。普通会话用它自己的 id 寻址；被委派的子会话——名册行带 `origin:"subagent"` 的那些——只能通过它的持久父会话寻址，而把一个子会话当作普通会话来问，宿主会回 `session/agent-busy`。父 id 来自名册——唯一携带谱系的端点——而桥在第一次尝试之前就读它，因此名册指明了父的子会话直接用 `{kind:"subagent", parentSessionId, childSessionId, mode:"unknown"}` 寻址，并拿到自己的真实历史。那次读取没解析出父时，改由宿主自己的拒绝当信号：只对这一个会话用委派地址重试一次。先列会话再打开会话的客户端不会多付一次读取，而每个连接最多读一次名册。普通会话永远不为此付费：它们用自己的 id 第一次尝试就打开。没有内容可看的会话也不等于失败：日志里只有宿主自己记账记录的会话，回的是真实投影加一个空回合；只有拿不到开帧、或宿主自己抛错，才会被拒绝。

`session.list.omit-archived.v1` 是这里唯一不协商任何东西的能力。桥从不传输已归档的会话——宿主归档集在每次列出时读一次，其中每个 id 都在该行构造之前被跳过——无论客户端是否声明该能力，因此那之后写下的客户端拿到的就是它本来要自己过滤掉的较短名册。在它之后：没有任何 `session.list` 行是归档集点名的会话；存活行在不变的 schema 下仍携带 `archived: false`；读不到归档集的那次列出则一行都不丢。已归档父会话的活跃子会话仍是自己的一行，并仍然点出那个父 id：父 id 由子会话自己的行走带，因此父被归档从不会让子会话失去谱系。名册同时也是 delta 机器做差分的那一集，所以两次列出之间被归档的会话以移除的形式到达，被恢复的则以变更的形式到达，两者都不需要任何特例。

`session.history` 以分页方式往回读一个会话的历史，而且它是纯读：既不打开、也不丢弃或改指任何订阅，同一个游标永远给出同一页。它的数据来自 `session.snapshot` 所用的那份开帧基线，因此两者永远不会在某个回合或某条 entry 上给出不同答案——`history` 只是对这份投影做切片。分页按 **entry** 切，不按回合切：一页从调用方游标之下取最新的 entry，直到编码后的页达到 `maxBytes`（默认 524288，即 512 KiB）；因此一个回合的 entry 可以跨页，而该回合仍保留自己的 `seq`、`endSeq`、`reason` 与 `time`；单条 entry 若比整页预算还大，就独占一页，而不是被拒绝。`before` 是持久水位而非下标：这一页取 `seq` 严格小于它的 entry，所以游标跨连接仍然有意义，投影在它之下改变形状也不会让分页跳号或重复。省略 `before` 即取最新一页；`hasMore` 说明下面是否还有更旧的 entry，而下一页的游标 `nextBefore` 恰好在 `hasMore` 为真时出现。裁剪能力在这里的生效方式与快照完全一致。

`session.list` 除名册自身字段外还带上手机用来分组与命名的元数据：`cwd`、`parentSessionId`、`origin` 只在宿主确实上报时才出现，`blank` 始终存在，`archived` 只在本次进程能读到宿主归档集时出现——读不到就省略该键，而不是回 `false`。已归档的会话根本不是一行：归档集每次列出只读一次，其中的 id 在构造该行之前就被跳过，因此真正穿过去的标记永远是 `false`，而手机本来要藏起来的那些行一个字节都不再花。`title` 就是该行自己带来的名字：宿主自己的 `projections.values.title`，冷会话与活跃会话都由它同步从投影缓存里折出；取不到才退回本连接已经通过 `session.titles` 解析过的值。只有带父链接的 `origin: "subagent"` 行再尝试子会话描述标签或对应父目录中该子项的标签、名字。仍无可用名称才填 `""`。因此列名册仍然只是一次调用，不会给每一行挂上一次标题读取；而 `session.titles` 依旧是活跃会话的即时来源——改名之后最先刷新的就是它——手机要给冷会话命名，两个方法都不必调用。`session.titles` 用宿主自己的标题服务回答一批 1 到 100 个 id——读的是本进程的活跃会话，绝不为每个会话各开一条 follow 流——且每个被请求的 id 都是键：本宿主没有活跃持有的 id、或标题尚未落地的 id，一律回 `""`。一个已解析的标题会在 10 秒内被直接复用，之后才再问服务，因此重命名最多要等这么久才可见。与其它会话方法一样，没有设备令牌时两者都回 `unpaired`。

紧凑名册是同一份名册的另一种形态，需要两半同时出现：`session.list.compact.v1` 能力，以及请求里至少一个紧凑参数。`cwd` 是布尔值，决定绝对目录是否过线；`maxRows` 把名册切成每页这么多行；`after` 是上一页最后一行的 id，因此是续页而不是重取。行按最近优先排序、id 作平手判据，这正是 `after` 成为游标而不是位置的原因；`nextAfter` 只在后面还有行时出现，而指不到任何行的游标回第一页——就像本窗口从未签发过的 delta 令牌回 reset。`updatedAt` 只在本连接尚未把该 id 的这个值发给该客户端时出现，因此重复列出时一个都不带；`compact:true` 表明这些行就在这个 schema 下，于是缺失的 `updatedAt` 永远不会被误读成宿主从来没有的值。不带任何紧凑参数的请求，以及未声明该能力的客户端发出的每一次请求，都按上面的 schema 得到整份名册，逐字节相同。紧凑页与 `since` 令牌是两个不同问题各自的答案，同时出现的请求以 `invalid-args` 拒绝。

移动客户端可在 `session.snapshot`、`session.history` 和 `session.history.deep` 上指定 `includeWork: true`。此时会在分页前和对应跟随流中，将嵌套的待办与文件操作（`todo_write`、`read`、`read_image`、`edit`、`write`、`apply_patch`）投影为调用与结果记录。保留真实子调用 ID、路径、任务状态与有界文件差异，不附加程序源码或原始子工具输出。实时 `tool-result` 事件可带含 `path`、`operation`、`diffs` 的可选 `meta`。未传标记的请求保持原行为。

## 事件

| 主题 | 载荷 |
| --- | --- |
| `session.delta` | `{sessionId, kind, ...}`——某会话某一回合的一条增量（种类见下） |
| `approval.request` | `{sessionId, id, summary, toolName, callId?, reason?, createdAt?, state?}`——有工具正在等待裁决（未决时无 `state`，结算时为 `"settled"`） |
| `schedule.changed` | `{changed:true, at}`——宿主 `schedule/changed` 后的重读提示；只发给已配对且声明 `schedule.v1` 的客户端 |
| `terminal.frame` | `{id, sessionId, type, ...}`——`snapshot` 带 `screen, info, writable, sequence, inputWindow?`；`output` 带 `data, sequence`；`state` 带 `info, writable`；`ack` 带 `sequence` 与可选 `clientSequence`；`end` 带 `reason`（`ended` 或 `error`）及错误时的 `code?`/`msg?`——只发给拥有该附件的连接，绝不广播 |

### session.delta 的种类

| 种类 | 附加字段 | 含义 |
| --- | --- | --- |
| `text` | `{text, blockIndex}` | 助手正文增量 |
| `reasoning` | `{text, blockIndex}` | 推理增量 |
| `tool-call` | `{callId, name, argumentsDelta}` | 工具调用增量；`argumentsDelta` 可为空串 |
| `tool-result` | `{callId, output, isError}` | 工具结果 |
| `turn-end` | `{reason}` | 回合结束；`completed` 之外都算异常结束 |
| `user-message` | `{text, messageId?, optimisticId?, attachments?, files?, actor?}` | 一条用户消息；`actor` 说明它从哪来；`optimisticId` 回传 `source.rpcId`（即 prompt 的 `requestId`），让乐观气泡认领真行后 UI key 不变 |
| `subagent` | `{childId, label?, mode?, callId?}` | 宿主登记了一个被委派的子会话；需能力 `subagent.thread.v1` |

跟随流的增量受订阅基线水位（`cursor`）约束：带 `sync: true` 的帧，以及 `seq` 小于等于该水位的事件帧属于同步或重放帧，既不发出 `session.delta`，也不触发「回合结束」副作用（推送、Live Activity 结束或静默门控）。`session.snapshot` 应答（`mode:"since"`，或 `reset:true` 的 `mode:"full"`）只携带历史与水位，自身绝不宣告回合完成。需要对账快照、增量与乐观行的客户端可复用 `src/core/reconcile.ts`（`reconcileSnapshot`、`applyCacheMetadata`、`mergeLiveRow`、`reconcileResetBaseline`、`applyVanishGuard`、`uiRowKey`）：只允许凭墓碑或发起时间晚于最后 live write 的快照删除行，`uiRowKey` 取 `optimisticId ?? id`，消失守卫原位恢复时上报 `thread_messages_vanish_guard_triggered`。

`approval.request` 的摘要取自宿主按客户端语言给出的显示理由，缺失时回落英文、再回落工具名，并附带工具名本身。客户端用 `approval.resolve` 作答，`decision` 取 `allowed-once` 或 `rejected`；未知或过期的 `id` 会被拒绝，而无人应答的请求在两分钟后按 unavailable 结算，宿主视之为拒绝。工具发起请求的那一刻，每一条已配对连接都会收到该事件——首播不在任何能力名之后——而声明了 `approvals.v1` 的连接会在 `hello` 之后再次收到所有仍在等待的请求，因此重连过的手机、或事后才打开该会话的界面，手里依然有卡片。只有未结算的请求会被重放：已作答、已超时、已撤回的请求早已离开认领表，而重新递一次请求绝不会挪动它的两分钟截止时间。该能力只门控这第二次送达，因此它不出现在 `hello` 的 `capabilities` 里、也不改动 `minor`：握手对每个客户端都回同一个帧。桥只在下游有已配对客户端连接时才认领审批请求：一个都没有时，请求交给下一个应答者，而不是干等一台不在场的手机。

提问通道是唯一一条能比套接字活得久的认领。提问以 `question.request` 事件到达手机，call id 用宿主自己的；阻塞式提问没有 call id，就由本桥另铸一个。手机用 `question.answer` 结算宿主的询问：询问仍然开着时，答案直接解开本桥手里的 promise；宿主自己的截止时间已经放走模型之后，迟到的答案改走宿主的 Remote `answer`。认领成立即刻让位给宿主自己的应答者链，两端同时持有卡片，先答者胜：宿主链先答时，桥向已声明 `questions.v1` 的连接广播 `state:"settled"` 的 `question.request` 并释放认领；手机先答时，桥返回手机的答案并忽略宿主链随后到达的结算；宿主链 reject 不是判决，认领保留，手机仍可作答。`question.list` 回答本桥此刻仍持有的提问，手机据此与手里的卡对账。没有任何已配对连接在线、但设备名册里有登记过推送令牌的设备时，桥照旧替那台手机认领这道题、在宿主没有在线浏览器客户端时发推送，并立刻让位给宿主自己的应答者链：认领活到被答、宿主自己的截止时间到点或本桥卸载；若 APNs 对名册上每个已登记令牌都拒绝，则放弃这次认领。审批沿用上面更严的那条规则：永远不为不在线上的手机认领任何东西。

手机先回答提问或处理审批后，电脑端对应的待处理表单自动关闭。这不会停止任务，也不会删除会话中的回答记录。手机在作答前断开时，仍可由电脑接手。

可交互回复是唯一一条「走一整页而不是走一个问题」的通道。`ui_present` 是本桥自己的模型工具：agent 写一整份自包含文档（以 `<!doctype html>` 开头，UTF-8 最多 256 KiB），它作为 `ui.request` 事件、用宿主自己的 `ToolCallId` 下发，于是这张卡正好挂在转录里那条工具调用行上。随后这次调用阻塞，直到用户在页面里的**第一条**动作为止——那个动作 `{type, payload?}`（`type` 是页面自己的闭集，`payload` 最多 8 KiB）就是这次工具调用的返回值：一张卡结算一个动作，需要继续接受动作就让 agent 再呈现一次。结算时这条卡以 `state:"settled"` 对每个声明了 `ui.v1` 的客户端再公告一次（包括刚作答的那台），所以手机上重复的第二次点击、以及第二台手机都能读到它已结束。`ui.list` 回答本桥此刻仍持有的卡，是手机重启后的对账依据，且只有 `complete` 的应答才允许退休一张卡。卡永不携带 `expiresAt`：工具 schema 不声明 `timeout`，本桥也就不发明超时；它拿的是与提问同一个宽限窗口——再没有人能作答的卡在「最后一次配对设备离开」留下的窗口到期时，以超时交还给 agent，而在这个窗口内声明了通道的手机则被重放活卡、并取消这次释放。没有任何声明了 `ui.v1` 的已配对连接时，`ui_present` 立即回 `{ok:false, reason:"unavailable"}`，不占用宿主的等待。真的到过线缆上的那次呈现，其结果在 `meta.ui` 里带着同一份展示载荷——`{key, title?, html, height?, state}`，`key` 是 `"<sessionId>/<callId>"` 拼法——供从转录渲染、手里没有 `ui.request` socket 的客户端使用；结果正文仍是一句人可读的话。

## 移动 Agent 运维台扩展（minor 23）

- **能力与门控。** `hello.r.minor` 为 `23`（`proto` 仍为 `1`）。与只做公告的 `session.attachment.path.v1` 不同，每个新方法都在客户端于 `hello.cap` 声明对应能力后才放行（见 `src/core/protocol.ts` 的 `METHOD_CAPABILITY`）：未声明一律在读取宿主状态前回 `unknown-method`；`approvals.query.v1`、`push.fcm.v1`、`terminal.v1` 等 16 个新能力全部写入 `hello.r.capabilities` 并进入 `SERVED_CAPABILITIES`。`queue.v1` 只放行 `session.queue`，而 `session.queue.update` 与 `session.queue.resume` 需 `queue.edit.v1`。
- **审批。** `approval.request`（首播与重放）和 `approval.list` 在原有字段外附带紧凑有界上下文：`toolName`、`summary`（上限 2048 字符）、`callId?`（上限 256）、`reason?`（上限 1024）与 `createdAt?`；内部 promise 与 timer 绝不跨线。`approval.resolve` 仍按 `id` 结算。
- **推送注册、平台分流与发送前过滤。** 本桥服务 `push.fcm.v1`。`push.register` 的 `platform:"android"` 形态只接受同样声明了 `push.fcm.v1` 的客户端：`environment:"production"`、非空 `bundle`、1–4096 UTF-8 字节且无空白/控制字符的不透明 `deviceToken`（逐字保留）、可选 `locale`/`relayToken`，且必须缺席 `liveActivityTokens`；省略 `platform`（或传 `"ios"`）保持原有 hex APNs 校验与落盘逐字节不变。每台设备行持久化 `pushPrefs`（`tier` 取 `all` 或 `decisions`、`mutedSessions`、`quietHours` `{enabled, startMinute, endMinute}` 及可选 `timeZone`）。调用任何推送发送器之前，`PushNotifier` 逐目标应用与 Whale 一致的策略：`mutedSessions` 屏蔽该会话全部事件；`quietHours` 与 `tier:"decisions"` 只屏蔽 `turn-end` 与 `turn-error`，绝不屏蔽 `question` 或 `approval`。`PlatformPushSender` 把 Android 令牌路由到 FCM（直连 `FcmSender`，环境变量 `DSH_REMOTE_BRIDGE_FCM_PROJECT_ID`/`CLIENT_EMAIL`/`PRIVATE_KEY`，或经 `relayToken` 走中继），把 iOS 令牌路由到 APNs 或中继，同一令牌绝不跨平台双发。FCM 载荷为 data-only（`priority:"HIGH"`、`ttl:"30s"`），明确返回 `UNREGISTERED`/`NOT_FOUND` 时清理该设备的推送登记。
- **推送载荷与通知分类。** `url` 保持 `whale://session/<sessionId>`，不追加查询参数（Android 会话深链校验拒绝 `?`）。非空 `hostTag`（取 `DSH_REMOTE_BRIDGE_HOST_TAG` 或本机 hostname）与 `approvalId`（仅审批事件，与 `approval.list` / `approval.request` 一致）在桥直连 APNs 顶层和直连 FCM `data` 字符串下发；提问推送还携带顶层 `questionKey`（`sessionId + "/" + callId`）。`approval` 的 `aps.category` 固定为 `dev.dsh.Whale.category.approval`；`question` 在有非空 `questionKey` 时设为 `dev.dsh.Whale.category.question.<fnv1a64hex(sessionId/callId)>`（FNV-1a 64 位，offset `0xcbf29ce484222325`，prime `0x100000001b3`，无前导零小写 hex；`s-1/c-1` 为 `ee8dcfd4f2014210`），`buildFcmPayload` 同步把非空 `questionKey` 与 `category` 放入 `data`。桥 `RelaySender` POST `/v1/push/relay` 发送 `{event, sessionId, hostTag?, approvalId?, questionKey?, category?}`，`category` 取自 `aps.category` 但作为**顶层键**（不发 `aps`、`url`、`body`）；Whale Server `/v1/push/relay` 经白名单过滤（`hostTag` ≤128、`approvalId` ≤200、`questionKey` ≤512、`category` ≤48 UTF-8 字节，非字符串/空串/超长/含控制字符逐个丢弃）后重建 APNs/FCM 载荷。代码与单测已交付；线上 relay 部署版本与真实 APNs/FCM 投递未验证。横幅点击只导航并重读事实；交互审批按钮只有在携带确切 `approvalId`（或 `aid`）并在持久连接上经 `approval.list` 对账后才可结算（活跃宿主走主连接、非活跃宿主走已 live 的池连接）；缺 `approvalId`、超时或结果不确定一律失败关闭且不盲重试。
- **主机运维与撤销。** `host.readiness` 只查端点描述符（`ctx.typert.local.get`），不发起宿主调用，`ready` 以 `session/list` 为准；可选域各自报告 `available`（默认 web profile 未装 `schedule` 时相关方法回 `schedule-unavailable`）。`devices.list` 绝不返回 `deviceToken`、`tokenHash`、`relayToken`、Live Activity 令牌或 relay `grant`。`devices.revoke` 先删除名册行使新认证与 AEAD 密钥解析立即失败。只有被撤销设备的连接会断开。撤销自身时，发起请求的连接在写出应答帧后关闭；该设备的其余连接立即关闭。
- **Jobs 与写操作绝不盲重试。** `jobs.output` 读取 `job/follow`（`{jobId, sessionId?, from?}` 字节偏移），在终态 `status` 帧、`maxBytes`（默认 64 KiB、上限 256 KiB）或有界静默窗口（基线后有数据后静默 `250 ms`、首帧上限 `5 s`）到达即停止，并中止、关闭流；`next` 是最后一个返回块之后的精确字节偏移，`job` 投影剥离 spill 路径。所有写方法（`jobs.kill`、`session.queue.update`、`session.queue.resume`、`session.fileStage`、`subagents/prompt` 与 schedule 的 `create`/`edit`/`run`/`deleteInactive`）遇到 `gateway/service-unavailable` 也只发一次 `gateway.invoke` 并立即返回，绝不盲重试——盲重试可能重复执行副作用已落库的写。普通 `session/prompt` 保留原有重试是因为宿主按 `requestId` 持久去重（`hasPromptRequest`），且本桥 `#receipts` 也按连接缓存已完成的 `requestId`。宿主业务错误码（`job/not-found`、`schedule/input-invalid`、`schedule_conflict`、`workspace-file/outside-workspace`、`session/queue-item-not-found` 等）原码透传。
- **Schedule 与搜索。** 九个 `schedule/*` Remote 方法全部在 `schedule.v1` 下转发；宿主 `schedule/changed` cordis 事件合并后向已配对且声明 `schedule.v1` 的连接发出一次 `schedule.changed` 提示（`{changed:true, at}`）。`search.global` 消费有界的 `session/searchStream` 批次直到 `done` 帧（单帧读取上限 15 秒），并把 `available`、`complete`、`hasMore` 如实带出（全文索引不可用时回 `{items:[], available:false, complete:true, hasMore:false}` 且 `ok:true`）；分页把已返回的 `sessionId` 放入 `seen`，编码进不透明的 base64url `nextCursor`（`limit` 1–200，默认 50）。
- **队列、`@` 文件引用、文件附件与只读文件。** `session.queue` 读 `session/state` 并映射出 TextBlock `content`、拼接 `text` 与 `itemId`。`session.fileStage` 通过 `fileUploads/upload` 暂存 base64 字节；声明 `prompt.file.v1` 的客户端还可在 `session.prompt` 中传 `files:[receiptId]` 或 `attachments` 里的 `{type:"file", receiptId}`，桥发出 `{type:"file", receiptId}` prompt 部分（此时 `text` 可省略；子代理 prompt 拒绝文件 receipt）。在线 `user-message` 增量在原有图像 `attachments` 旁新增 `files:[{attachmentId, name?, bytes?}]`，快照 `turns` 原始 entry `data` 中的文件块保持不变。所有 `files.*` 方法严格要求 `workspaceFileScopeId`（绝不回退取 `sessionId`），原样作为 `workspaceFileScopeId` 线缆键传递，路径边界交由宿主 `workspaceFiles` 服务裁决，`readBytes` 的 `Uint8Array` 转成 base64。
- **子代理寻址与冷会话血缘（本桥修复）。** 本桥 `#lineage` 在归档过滤之前就从全部原始 `session/list` 项记录 `origin:"subagent"` 的父链接，归档子会话不再丢血缘；当子会话不在 `session.list` 时，再通过 `lineageOf` 回退读取真实宿主会话头（在线 `ctx.sessions.get(id).header`，冷会话 `sessionPersistence.stat(id).header`）。以 `kind:"session"` 打开被拒 `session/agent-busy` 时仍只做一次有界 `subagent` 重试（`mode:"unknown"`）；缓存父 id 过期导致 `subagent/unauthorized` 时强制重查，且仅在新父 id 与旧值不同时再试一次。`#unfollowable` 沿嵌套子代理祖先链向上找（有深度上限、防环），只要存在已授权根祖先或宿主头确认的根会话即可放行；成功读取的 `session.list` 也立即更新 `#lineageRead`。
- **子代理 prompt、模型与 interrupt 路由。** 宿主对 `origin:"subagent"` 会话拒绝通用 `session/prompt`（`session/agent-busy` 归属围栏）。本桥对已确认为子代理的会话直接路由到真实的 `subagents/prompt`（`{requestId, childSessionId, delivery, content, clientTimeZone?}`，回 `{accepted:true, messageId?}`），未知会话在 `session/agent-busy` 后经头部血缘确认回退一次；`subagents/prompt` 的 content 只接受文本与图像部分。`session.interrupt` 路由到 `subagents/interruptByUser`（`{childSessionId}`）；未知/冷会话的 `session/cancel` 返回 `session/agent-busy` 或 `session/not-found` 时，先经 `#parentOf(..., true)` 重查血缘再回退（普通会话 `not-found` 原样透传）。子代理 `session.setModel` 与 `session.setEffort` 单次调用 `subagents/selectModelByUser`（`wire:"request"` → `{request:{childSessionId, provider, model, reasoningEffort?}}`，无需先打开子会话即可识别血缘）并要求有效 `selected` 回执；子代理与普通会话当前模型切换路径都在 RPC 成功后才 `modelEfforts.save`（普通非当前模型的纯偏好保存不变）。宿主把 prompt `requestId` 持久化为消息 `source.rpcId`，`session.queue` 将其投影为 `rpcId`，客户端按 `rpcId == requestId` 精确对账而非按文本对账。
- **快照/增量顺序与去重（本桥修复）。** 连接上 `session.snapshot` 读取期间，该会话的在线 `session.delta` 先进入缓冲，待快照应答帧写出后再发；快照成功应答时，缓冲中 `eventSeq <= lastSeq` 的持久增量视为基线已覆盖而丢弃。当目标 `SessionAddress` 变化（如子会话父地址被修正）或旧订阅已中止时立即退休旧订阅，并且每次 `await iterator.next()` 返回后先检查订阅未中止且仍是当前订阅再发出。`turnsOfRecords` 按 `seq` 稳定排序、剔除重复 `seq` 记录，并把非 `turn/start` 起始的窗口切片回合 `seq` 锚定到首条真实 entry `seq` 而非 `0`（修复 `since`/`reset` 合并时顺序错乱与重复行）。
- **客户端集成约束（Outbox、队列、会话切换，需客户端配合）。** 以下规则单靠桥无法代劳：(1) Outbox 项跨重试与重连必须保持同一个 `requestId`，`user-message` 回执优先用 `optimisticId === requestId` 精确认领（仅在缺 `optimisticId` 时才回退按文本匹配），不要只靠 `expectEcho` 文本匹配（两条同文提示会错配）。(2) 宿主 `session.prompt` 在消息进入 agent 收件箱（`agent/inbox/spliced`）时即回 `accepted:true`，此时还不是 `user/message` 表面事件：Outbox 一收到 `accepted` 就出队，但该消息在被循环消费前不会出现在快照 `turns` 里——重连后客户端必须结合 `session.queue`（`queue.v1`）对账或保留未结算的回执行，绝不能仅因快照 `turns` 里暂时没有就当成未发或丢弃。(3) 每条 `session.delta` 必须严格按顶层 `sessionId` 等于当前打开会话 id 过滤/路由；异步快照应答必须按当前选中会话 id 加请求代次/水位双重守卫（`lastSeq < sinceSeq` 或基线已变则回退整页重读；本地水位已越过应答 `lastSeq` 时丢弃迟到 `since`），并按持久 `entry.seq` 或 `message.id` 合并去重，而不是按数组位置拼接。
- **诊断与边界。** `diagnostics.link` 测量一次非变更的 `session/list` 网关往返并报告推送模式与端点挂载标志；`plugins.list` 在 `diagnostics.v1` 后转发 `pluginInventory/list`。terminal 各方法与 `terminal.frame` 见上方方法与主题表；bridge-core 决策记录见本包内 `.agents/notes/implemented/feature/2026-12-27-ops-console-v23-and-subagent-sync.md`，终端桥接记录见 `.agents/notes/implemented/feature/2026-12-28-terminal-v1-bidirectional-bridge.md`。
- **终端生命周期与双向 attach。** `terminal.v1` 门控全部九个 `terminal.*` 方法并在 `hello.capabilities` 中公告（`minor` 保持 23）。桥绝不自建 shell（不引入 `node-pty`）：只调用真实 `terminalController` Remote 端点（`terminal/list`、`shells`、`create`、`attach`、`close`、`rename`、`handBack`，每次 attach 另读只读 `terminal/environment` 限额）并把 `uplink` 与 `uplinkWindow` 传给 `gateway.stream`。`terminal.frame` 只发给拥有附件的已配对连接，绝不广播。线缆键严格按 `WIRE_TABLE`（`list` 为 `sessionId`；`shells`/`environment` 为 `agentId`；`create` 为 `agentId, request`；`attach`/`close` 为 `agentId, id`；`rename` 为 `agentId, id, title`；`handBack` 为 `agentId, id, confirmed`），所有网关调用一律使用桥自己的 owner peer。会话范围用 `unfollowable` 校验（委派子会话须挂在已授权祖先下），而 `terminal.list` 本身支持离线/伪 session id 且不激活 Agent。
- **终端输入序号、背压与限流。** 每个附件拥有独立 `TerminalUplinkQueue`，上限 256 KiB（对齐网关 `streamInboxBytes`，`frameOverheadBytes: 64`，使 `snapshot.inputWindow` 如实公告该预算给客户端）。宿主输入 sequence 在每个附件内从 1 连续递增分配，因为宿主 `BrowserTerminal.consumeInput` 拒绝跳号；客户端可选 `sequence`（应为按附件单调递增的正整数）用于幂等去重（`sequence <= lastClientSequence` 回 `{ok:true, duplicate:true, sequence}` 且不重发），并在 `ack` 帧上以 `clientSequence` 回显。输入入队前按宿主 `terminal/environment` 的 `maxInputBytes`（按 UTF-8 字节数）和 `maxCols`/`maxRows` 校验，非法输入回 `invalid-args` 而不会拖垮宿主附件流。每连接令牌桶（命令：突发 120、每秒 60；字节：突发 256 KiB、每秒 128 KiB）加每连接 16 个并发附件上限，超限分别回 `rate-limited` / `terminal-attachment-limit`。校验与入队之间没有 `await`（全同步），并发 WebSocket `handleText` 也不会打乱输入顺序。
- **detach/close 边界、清理与保密。** `terminal.detach`、socket 断连（`dispose`）与同 id 重新 attach 只中止附件流并关闭其 uplink，未读输入直接丢弃、绝不重放：宿主 shell 进程继续存活，之后重新 `terminal.attach` 会从宿主新 `snapshot` 恢复当前屏幕，序列号也从 1 重新计。只有 `terminal.close` 会调用宿主 `terminal/close` 终止进程范围。每次 `await iterator.next()` 返回后泵都先检查未中止、未停止且仍是当前附件再发出，被替换或已释放的附件绝不漏出迟到帧。宿主下行流自然结束或自身失败时，桥发出一帧 `{type:"end", ...}` 的 `terminal.frame`（`reason` 为 `ended` 或 `error`，错误时附 `code`/`msg`）。敏感输入（`data`）与屏幕内容（`screen`、输出 `data`）绝不写日志；错误日志只记录端点名与稳定错误码。

## 扩展缝

本包只发布一道通用扩展缝，自己的词表里不放任何业务词。已挂载的插件解析 cordis 服务 `remoteBridge`，即可向协议 v1 增加方法与事件，而桥不需要知道它们是什么意思：

| 成员 | 契约 |
| --- | --- |
| `registerMethods({capability?, methods})` | 增加一张客户端可调用的方法表，返回撤回它们的 disposer；`KNOWN_METHODS` 里的名字、空名字或另一张表已占用的名字一律拒绝，且整张表一起拒绝 |
| `broadcast(topic, payload, capability?)` | 向已配对的连接推送一个事件（指名能力时只投给声明了它的连接），返回实际收下该帧的连接数 |

已注册方法的派发排在两道协议闸门之后：没有插件注册的名字最先回 `unknown-method`；没有有效设备令牌的连接回 `unpaired`，与协议方法完全一致；从未声明该表所需能力的客户端同样回 `unknown-method`——方法对它而言不存在，而不是没有权限。处理器收到请求载荷与本连接 id，回 `{ok:true, r}` 或 `{ok:false, code, msg}`；两种都原样穿过，因为错误码归注册它的插件所有。处理器抛错、或两种形状都没回时，以桥自己的 `internal` 穿过。

`hello` 现在回 `minor:23`：`minor:23` 是移动 Agent 运维台通道，新增 14 个门控能力名（对应 29 个方法与 `schedule.changed` 主题）外加 `push.fcm.v1` 与 Android `platform` 注册能力，另有 `terminal.v1` 门控 9 个终端方法与 `terminal.frame` 主题——共 16 个新能力名全部公告在 `hello.capabilities`，38 个受门控方法均要求客户端在 `hello.cap` 声明对应能力后才可调用；审批推送补 `approvalId`、推送载荷补 `hostTag`、提问推送补分类，并修复子代理冷会话寻址与重连后快照/增量顺序与去重。`minor:22` 起自按路径取图通道落地：`session.attachment.path.v1` 只是一个公告（与 `session.deep-history.v1` 同例），名字背后客户端可以调 `session.attachment.path`，读回这次会话自己的持久记录点过的某一张图的字节——来源要么是消息体里的 offload 占位符，要么是持久工具结果发布的那个图像引用——因此它从线上读到一种新的应答体，并且必须先读到这个名字才敢问。这个方法对每一条已配对连接都开放：能力名只决定客户端知不知道它存在，不决定桥放不放行，不声明这个名字的客户端只是少了这份知情。没有任何既有帧、既有主题或既有方法改形状。`minor:21` 是当时可交互回复通道落地：它新增两个能力名（`ui.v1`、`ui.list.v1`）、一个主题（`ui.request`）、两个方法（`ui.event`、`ui.list`）与一个模型工具（`ui_present`），因此客户端从线缆上读到两个新名字、一种新事件与两种新应答体，而任何既有帧、方法与键都不改形状。`minor:20` 是用量台账通道落地时：`usage.stats.v1` 背后，客户端可以调 `usage.stats` 读宿主自己的台账，`usage.session` 也多了可选的 `modelContextWindow`（取自那条路由的模型目录），因此它从线缆上读到一个新的应答体和一个新的可选键，并且必须先读到这个名字才敢问——低于这一版的桥回 `unknown-method`、也不带那个键，而任何帧、主题与既有方法都不改形状。`minor:19` 是用量通道落地：`usage.v1` 背后，客户端可以调 `usage.session` 与 `usage.balance`，因此它从线缆上读到两个新的应答体，并且必须先读到这个名字才敢问——低于那一版的桥对两者都回 `unknown-method`。`minor:18` 是「一张实况卡排下几个会话」：`content-state` 可以带 `rows`，最多三项 `{name, status, phase}`，顺序由桥定——先提问中的会话（按提问到达顺序），再正在跑的会话（按最近更新倒序）——因此不新增方法、不新增能力名、也不改动任何既有键，`minor` 只加一。行的 `name` 是宿主自己的标题摘掉尾部路径组的结果，因为线上不许出现路径。`minor:17` 是实况卡推送落地：锁屏卡与灵动岛由 `push.v1` 既有的登记面驱动，桥侧只新增发送路径（`liveactivity` 推送、按会话投影的 `SessionActivityState`）。`minor:16` 是通知推送通道落地：`push.v1` 背后，客户端可以调 `push.register`，让设备表记住自己的 APNs 令牌，于是回合结束或出现待答提问时手机会被叫醒，而它自己的 socket 并没有开着。`minor:15` 是小队通道落地：`squads.v1` 背后，客户端可以调 `squads.state`、`squads.list`、`squads.runs`、`squads.runMember` 与 `squads.runSquad`，因此它从线上读到五种新的应答体，并驱动宿主的小队域而不是从别处推导 agent。`minor:14` 是会话管理通道落地：`workspace.v1` 背后，客户端可以调 `workspace.list` 并读到宿主的工作区与两个全局会话集合；`session.admin.v1` 背后，它可以改名、置顶、取消置顶、归档与取消归档一条会话，因此它从线上读到六种新的应答体。`minor:13` 是待答提问列表落地：`questions.list.v1` 背后，客户端可以调 `question.list`，拿回本桥此刻仍持有的提问——手机据此对账它手里的卡，也是它得知「自己离线时某个提问已经结束」的唯一途径，因为最后一个配对设备离开时，桥会撤回全部认领。`minor:12` 是指令通道落地之时：`commands.v1` 背后，客户端可以调 `session.commands` 与 `session.command`，因此它从线上读到一种新的应答体。`minor:11` 是 fork 通道落地之时（比先一步在集成分支上落地的快照增量通道高一位）：`session.fork.v1` 背后，客户端可以调 `session.fork` 并拿到宿主自己的 fork 结果。`minor:10` 是快照可按请求增量之时：`session.snapshot.since.v1` 背后，带 `sinceSeq` 的 `session.snapshot` 要么只回该水位之上的 entry，要么回一份带 `mode` 与 `reset` 的完整基线，所以这一位是为客户端能从线上读到的应答形状而提的。`minor:9` 是紧凑名册之时：`session.list.compact.v1` 背后，带 `cwd`、`maxRows` 或 `after` 的列出得到更短、且可分页的行，所以这一位是为客户端能从线上读到的行 schema 而提的。`minor:8` 是下行帧的形态本身成为一种能力之时：`frame.deflate.v1` 背后，声明了的客户端可能收到承载裸 DEFLATE 的 binary 帧，所以这一位是为客户端能从线上读到的东西而提的。`minor:7` 是两条通道汇合之时；`minor:6` 是其中任一条单独在位——agent 通道在 dev 上，持久历史分页在它自己的分支上；`minor:5` 时是名册不再携带已归档会话。`agents.v1` 背后，`presets.list` 与 `session.create` 转发宿主的预设名册与一次创建请求；`session.deep-history.v1` 背后，`session.history.deep` 把会话的持久存储一直翻到最早一条 entry；`session.fork.v1` 背后，`session.fork` 把一条会话分叉成继承它的新会话。`minor:4` 加了字节级增量，`minor:3` 是后台作业通道，`minor:2` 是子代理线程，`minor:1` 是本扩展缝。它们都没有改动主版本 1、任何冻结字段、方法名或主题名。唯一对每个客户端都变短的响应体是名册本身，它不再点名已归档会话；其余答案对什么都不声明的客户端仍是协议 v1 自己的。

## 错误码

| 错误码 | 含义 |
| --- | --- |
| `unpaired` | 本连接没有有效设备令牌，而该方法不在未配对白名单内 |
| `snapshot-unavailable` | 读不到该会话的开帧——follow 流没产帧就结束，或 10 秒内没有开帧。宿主自己抛出的失败则带着它自己的错误码穿过 |
| `token-invalid` | bootstrap token 未知、已被用掉，或已超过 30 秒 |
| `nonce-invalid` | `pair.finish` 用的 nonce 从未签发、已被用掉或已过期 |
| `signature-invalid` | ES256 签名无法用所给公钥与 nonce 验证通过 |
| `approval-unknown` | `approval.resolve` 指的审批 id 未知或已过期 |
| `unknown-method` | 方法名不属于协议 v1 |
| `invalid-args` | 载荷与方法形状不符 |
| `proto-unsupported` | `hello` 握手声明的协议版本本桥说不出来 |
| `snapshot-too-large` | 开帧快照无法压缩进单帧：连一个回合都放不下 |
| `squads-unavailable` | 本宿主没有本桥能到达的 `dsh-agents` 小队域：插件 loopback 路由没有应答、旁边没有可读的账本，或者应答体不是本构建读得懂的那一个域。小队读取从不以空板回答，而插件自己抛出的拒绝带着插件自己的码穿过 |
| `squads-run-unavailable` | 定义读得到，但两条运行指令服务不了：到达不了任何 loopback 运行路由，只读账本也启动不了会话。回一个从未启动的运行是这条通道唯一不做的事 |
| `path-not-in-session` | `session.attachment.path` 点名的路径不在这次会话自己的持久 transcript 里——客户端自选的路径，或 `realpath()` 解析后不再等于它自己的那种 |
| `not-found` | 白名单里有这个路径，但那里已经没有常规文件：被删了，或被换成了目录、设备或 fifo |
| `not-an-image` | 文件自己的头几个字节不是 PNG、JPEG、WebP 或 GIF 中的任何一种；扩展名一律不作数 |
| `frame-too-large` | 该帧超过 10 MiB 上限，未被解析 |
| `malformed` | 该帧不是形状可辨的单个 JSON 对象 |
| `direction-violation` | 客户端发来了只有宿主才发的 `res` 或 `ev` 帧 |
| `terminal-unavailable` | 宿主未挂载对应 `terminalController` Remote 端点（或端点不可用）；桥未自建任何 shell |
| `terminal-not-attached` | `terminal.input` 指定的终端当前未在本连接附件中（或已 detach/close） |
| `terminal-input-overflow` | 本连接有界终端上行缓冲已满；本条输入未入队，待宿主确认排空后可重试 |
| `terminal-attachment-limit` | 本连接已持有 16 个并发活动终端附件 |
| `rate-limited` | 本连接终端输入命令或字节令牌桶耗尽；未入队任何输入 |

在 DSH 内部产生的失败同样不被改名：它带着 gateway 自己的错误码穿过桥，例如 `service-unavailable`、`invocation-unavailable`、`definition-unavailable`、`arguments-invalid`。`dsh-agents` 插件抛出的拒绝也这样穿过：带它自己的稳定错误码——`team-not-found`、`member-not-found`、`preset-unknown`、`workspace-unavailable` 及其邻居——以及它自己那一句有界文案。只有服务激活窗口会被重试（5 次、间隔 2 秒），因为那是唯一「片刻后即成功」的失败。

## 鉴权

在回环直连（`direct`）与 LAN 转发器（`lan`）连接上，设备令牌随 WebSocket upgrade 以 `Authorization: Bearer <deviceToken>` 携带——这是首选载体——并对不便设置 header 的客户端接受 `?token=<deviceToken>`。比对为定长比较，不会在长度不符时短路。若客户端改走可选 AEAD 并以 `secret = tokenHash(deviceToken)` 协商，宿主也会在密钥确认后从 `rid` 绑定名册 `deviceId`（即使升级请求不带 query 或 header 令牌），因此重启或入口分类差异不会把已配对设备重连判成 `unpaired`。没有有效设备令牌的连接只放行三个方法——`hello`、`pair.begin`、`pair.finish`——其余方法在任何会话工作发生之前一律回 `unpaired`。在不可信公网入口（`tunnel` 与 `relay-bridge`）上，query 与 header 里的令牌都不用于绑定设备身份：URL 只要带 `token` 查询键（包括空的 `?token=`，`hasQueryToken` 判定）就在 `101` 之前回 HTTP `403 Forbidden`，`Authorization` 也不参与身份判定。

在不可信公网中继接入（经 Cloudflare 隧道接入闸门进入，origin 为 `tunnel`；或经中继桥接连接器进入，origin 为 `relay-bridge`）上，任何协议明文帧——包括 `hello` 与 `pair.begin`——之前必须先完成 AEAD：握手完成前收到的明文会收到 `aead.refused`（`aead-required`）并以关闭码 `1008` 关闭，不分发给桥内层。直连回环与 LAN 转发器连接不强制 AEAD，但客户端先发 `aead.hi` 即可协商同一会话。外层 `rid` 是单向 128 位路由标识 `HKDF-SHA256(ikm=SHA-256(secret), salt=<protocol>/routing, info=routing-id, len=16)` 的 base64url：首次配对时 `secret` 是 32 字节 bootstrap token（对 `PairingService` 中未过期待用 token 做非消耗匹配），已配对设备重连时 `secret` 是 `sha256Hex(deviceToken)`（即名册的 `tokenHash`），因此原始令牌不必出现在 `rid` 或线上。会话密钥由临时 P-256 ECDH（65 字节未压缩公钥点）加 HKDF-SHA256 派生，salt 为 `SHA-256(secret)`，transcript 哈希覆盖协议标签、双方临时公钥与双方 16 字节 nonce，`confirmResponder`（`cr`）与 `confirmInitiator`（`ci`）以常量时间比对通过后才进入 ready。AEAD 就绪后，`hello`、`pair.begin` 与 P-256 挑战应答 `pair.finish` 都在 AEAD 内部执行，因此 bootstrap token、nonce、设备公钥、ES256 签名与新签发的设备令牌都不会以明文暴露给公网中继。在公网入口，`serveUpgrade` 还会把 `hub.attach` 推迟到 responder 会话进入 ready（即 `ci` 密钥确认通过）之后，并通过 `createAeadSecretLookup` 与 `DeviceRoster.deviceForTokenHash`（把 `tokenHash` 常量时间匹配到名册行）从 `rid` 解析出的 secret 推导 `auth.deviceId`：`tokenHash` secret 直接得到已配对连接，URL 里没有令牌也不需要 `Authorization` header；bootstrap token secret 得到未配对连接，直到在 AEAD 内跑完 `pair.begin` 与 `pair.finish`；`Authorization` header 即使写着另一台设备也不能改绑身份。公网连接若在 10 秒内（`AEAD_HANDSHAKE_TIMEOUT_MS`，可按 handoff 用 `aeadHandshakeTimeoutMs` 覆盖）未达到 AEAD ready，会以 WebSocket 关闭码 `1008` 关闭且从不挂进 hub。边缘来源 header（`x-dsh-edge-token`、`x-dsh-edge-origin`）携带本进程随机密钥，由本进程自己的转发器写入并剥离入站客户端自带同名 header：外部调用方无法靠自填 header 伪造 `lan` 或 `direct` 分类。在 `direct` 与 `lan`（`aead.required: false`）且传入 `resolveAeadAuth` 时，`serveUpgrade` 不启动上述 10 秒计时器：先发 `aead.hi` 的连接在 `ci` 确认时以 `resolveAeadAuth() ?? handoff.auth` 挂载（bootstrap token 的 `rid` 不解析出名册设备，回退到升级时的 Bearer/query 身份），而首个明文帧会立即以 `handoff.auth` 挂载，明文配对与 `?token=` 客户端不必等待 AEAD。

### Bootstrap token

配对入口有两处：侧栏底部账户行右端的圆形配对图标按钮（宽栏下与「已登录 DeepSeek」等账户入口同一行，账户按钮按内容收窄；窄栏折叠时放在底栏动作行上方；账户行锚点缺失时退回原生 `sidebar.footer.action` 槽位），以及官方「设置 → 远程连接」页面的专属配对卡（`settings.remoteConnection.extensions`）上带文字标签的「配对手机」按钮；两者打开同一个弹窗。该面板只在本机可用：令牌路由 `GET /remote-bridge/pair/token` 受回环门控保护，来源地址与 `Host` header 必须均为本机（非本机或经隧道访问一律返回 403）。

配对码一次性有效且具备 30 秒时效（`BOOTSTRAP_TOKEN_TTL_MS = 30_000`），被首次 `pair.begin` 用掉即失效；在面板中点击「重新取码」会使上一张配对码作废并生成新码。面板中没有「停止」按钮，也没有「吊销所有已连接设备」的操作。本机链接会以 `pair a device with <ws 链接>` 打印到宿主日志，而这一行后面只跟手机侧地址的种类：宿主把这个 origin 叫作局域网地址、或者该字面量本身就只在当前网络内可达时是 `(phone: lan)`，其余情形是 `(phone: public)`，一个地址都没有时不带后缀。配对码本身则渲染在配对面板中供扫码。

```sh
curl -s http://127.0.0.1:3080/remote-bridge/pair/token
# {"token":"...","expiresAt":1760000030000,"url":"ws://127.0.0.1:3080/ios/v1?token=..."}
```

当这台机器能解析出公网或局域网地址时——无论来自实时的中继租约/隧道状态、`DSH_REMOTE_PUBLIC_BASE_URL` 还是正在监听的局域网转发器——同一个响应里会多出地址那一半：

```json
{
  "token": "...",
  "expiresAt": 1760000030000,
  "url": "ws://127.0.0.1:3080/ios/v1?token=...",
  "origin": "wss://<id>.dsh-market.com",
  "originSource": "realtime",
  "pairingUrl": "wss://<id>.dsh-market.com/ios/v1#token=..."
}
```

二维码原样编码 `pairingUrl` 字符串（`PairPanel` 取 `pairingUrl ?? token`），查不到地址时编码 43 个 base64url 字符的裸 token。`pairingDialUrlOf` 将 `https` 转为 `wss`、`http` 转为 `ws`，并按 `isLanOrigin(origin, source)` 选择令牌载体：公网 origin（`fragmentToken: true`）的 `pairingUrl` 是 `wss://<origin>/ios/v1#token=<bootstrapToken>`，局域网 origin 则保持 `ws://<origin>/ios/v1?token=<bootstrapToken>`。URL fragment 不会进入 HTTP 请求行，因此公网中继、Cloudflare 边缘或反代日志都收不到 `#token=...`；手机在本地从 fragment 读出 `token`，拨号时使用不带 query 与 fragment 的干净路径 `<origin>/ios/v1`。局域网 `?token=` 链接所在的 `lan` 入口前没有不可信的 TLS 终结中继，保留它可兼容不能设置 `Authorization` header 的分享面板客户端。回环 `url` 字段（`ws://127.0.0.1:.../ios/v1?token=...`）同样保留 query 形式，因为签发它的路由本身只回应带本机 `Host` 的回环请求，那条链接供本机操作者或 CLI 使用，从不发往公网中继。查不到可用 origin 时 `origin`、`originSource` 与 `pairingUrl` 缺省而非盲目猜测，面板退回裸 token，手机保持已有地址不变。

### 设备令牌

`pair.begin` 应答一个 nonce 及其过期时刻；客户端用 P-256 密钥对 nonce 的原始字节签名，并以 base64url 的 SPKI 公钥与 base64url 的 ES256 签名调用 `pair.finish`。签名必须是 WebCrypto 与 CryptoKit 产出的原始 64 字节 `r||s` 形态，不能是 DER 包装：宿主先校验长度再验签，重新编码过的签名会被拒绝。宿主回一个 32 随机字节的 base64url 设备令牌及其 deviceId。服务端只存该令牌的 SHA-256 哈希，因此名册文件即使被拿走也换不出可用凭据。

## 设备名册

名册落在 `$DSH_HOME/remote-bridge/devices.json`，是一份带版本号的文档，每个已配对设备一行：

```json
{
  "version": 1,
  "devices": [
    {
      "deviceId": "dev_9Qm2r0Tn1Zk4",
      "pubKey": "<base64url SPKI, P-256>",
      "fingerprint": "<sha256 of the SPKI>",
      "createdAt": 1760000000000,
      "lastSeenAt": 1760000000000,
      "tokenHash": "<sha256 of the bearer token>"
    }
  ]
}
```

文件里没有任何可直接使用的明文凭据：一行保留设备的公钥、指纹，以及签发给它的令牌的 SHA-256，从不保留令牌本身。目录为 0700、文件为 0600；写入先落临时文件、flush 后再原子 rename，崩溃不会留下半截名册，解析失败的文件会被改名加上 `.corrupt-<时间戳>` 后缀隔离，而不是被当作空名册。协议 v1 没有吊销方法，所以吊销一个设备就是移除它的那一行（或删掉整个文件）再重启宿主：名册每个进程只读一次，自那次启动起该设备连接即未配对。一行就是一台手机，一枚 APNs 令牌只投一次：重配对是在该设备已有的那一行上换掉 bearer 令牌——deviceId、创建时刻与推送登记原样保留——而读取时会把同一 fingerprint 的多行、以及同一枚令牌落在多行上的情况压缩掉，所以重配对是换凭据而不是加设备，一次事件也不会把同一块锁屏响两遍。

## 中继

把私网实例发布到公网的中继是**全量反代**：它查出实例当前的隧道目标，只重写 `Host` header，其余原样转发 origin 的响应——唯一按路径区分的规则是对内容哈希的 `/assets/*` 加不可变缓存。WebSocket upgrade 走的是同一跳：Workers 运行时在客户端发出 `Upgrade` 请求且 body 为空时，会让该 `fetch` 升级为 WebSocket。因此协议 v1 只是同一 origin 上的又一条路径：Worker 无需改动、不需要第二条隧道、也不需要多发布一个 origin。

公网 origin 的 TLS 在公网中间人处终结，因此放在 URL query（`?token=`）里的凭据会被终结 TLS 的中继、Cloudflare 边缘或反代访问日志看到。公网 `pairingUrl` 因此把 bootstrap token 放在 URL fragment（`#token=...`）里，fragment 不会进入 HTTP upgrade 请求行，而公网 WS upgrade 对任何 `token` 查询键一律回 HTTP `403`。公网入口的设备重连使用 `rid = aeadRoutingId(tokenHash(deviceToken))`、secret 为 `tokenHash(deviceToken)`，upgrade 请求既不需要 `?token=` 也不需要 `Authorization`，原始令牌与 token 哈希都不穿过 TLS 终结点；AEAD 握手与内层协议帧只暴露单向路由标识 `rid`，协议载荷全部在密文里。而 `GET /remote-bridge/pair/token` 会像其他路径一样被转发，但它的 loopback 门禁会拒掉这条转发请求，因此配对只能从本机发起。

### 个人自建中继提供方（standalone-v1）

除了上述默认使用的官方中继，配对面板还可由用户显式选择个人自建中继（`standalone-v1`，Whale 协议 §46）。个人自建是独立的提供方，不是官方的第二租约：它从不读写 `relayControlUrl`、`relayPublicSuffix`、`relaySecondaryControlUrl` 或 `relaySecondaryPublicSuffix`，从不按 `id + publicSuffix` 推算入口，从不提交商业 `grant`，也从不启动官方双租约。它使用服务端确认的完整 `publicOrigin`（规范的 `wss://host[:port]`）、`instanceId`、`routeId`（22 个 base64url 字符）、本宿主自己的租约 `id`（`[a-z0-9]{16}`）与 32 字节随机 `secret`，并独立存放于官方注册表之外。个人自建激活时，宿主会结束官方转发——释放并销毁官方租约连接器、释放备用半区、停止 `cloudflared` 隧道进程、撤下公告中的 `relay`，并让 `applyPlan` 跳过隧道、官方认领与 ingress 同步。显式解绑则按当前设置与端口恢复原官方方案，不会让转发永久停在关闭状态。

绑定在 `src/host/standalone-relay.ts` 中严格按以下顺序进行：草稿校验（地址框与邀请中的 `publicOrigin` 必须一致；邀请是单行 JSON、不超过 2 KiB，字段仅限 `relay`、`publicOrigin`、`instanceId`、`invite`、`expiresAt` 及可选 `pin`，`expiresAt` 为未来 Unix 秒）→ 不带凭据、通过已核验 TLS 的 `GET /healthz`（须返回 `{ok:true,relay:"standalone-v1",instanceId,publicOrigin}` 且实例与地址匹配）→ 原子持久化受保护的 `pending` 记录 → `PUT /v1/relay/claim`（请求体仅含 `{instanceId,id,secret,invite?}`，绝不带 `grant`）→ 完整校验响应（`mode:"bridge"`、`instanceId` 与 `publicOrigin` 匹配、`routeId` 语法合法、`expiresAt` 大于当前时间且最多未来 25 小时、`bridge.endpoint` 严格等于无 query 的 `wss://<同一authority>/__relay/connector`、`bridge.instance` 等于租约 `id`、`credential:"lease-secret"`）→ 启动独立反向连接器并等待附挂 → 用户显式确认 → 原子提升 `binding` 与 `activeProvider` → 结束旧官方转发并尽力释放被替换的旧绑定。仅有连接器附挂和有效租约并不会激活提供方或展示可扫二维码；必须经过用户显式确认。

邀请秘密本身绝不落盘、绝不写入日志，也绝不通过任何 HTTP 路由返回。在客户端它通过 password 类型的密码框输入，在开始提交 stage 的那一刻立即清空（不等网络响应返回），并在取消、确认、解绑或关闭时清空。浏览器向本机管理接口发请求显式使用 `redirect: "error"` 与 `mode: "same-origin"`；所有发往个人中继的 HTTPS 调用也一律拒绝 3xx 重定向而不跟随。只有健康核验先通过才会在本地写入 `pending`；持久化失败会在发送任何租约秘密之前中止。若认领响应丢失或结果不明（网络状态码 0 或 HTTP 5xx），恢复流程使用同一份已落盘的 `id` 和 `secret` 重认：复用既有 `pending` 时先不带邀请查询，仅在 `404 unknown-id` 且邀请尚未过期时才回退到带邀请认领，绝不重发过期的邀请。确定的 HTTP 拒绝（如认领返回 400/403/404/409/421/429）或身份/地址不符会清除本地 `pending` 记录，且绝不会向身份不符的对端发送 `release` 或其他租约秘密。租约秘密不会出现在状态 JSON、错误详情或日志中（服务端错误串只放行短 slug 格式，其余一律映射为通用的 `http-<状态码>`；传输异常只记录静态日志句子）。

租约带服务端有效期（预期 24 小时），默认每 6 小时（`refreshMs`）按 `min(refreshMs, remaining/2)` 的间隔续租，续租请求体不带邀请且强制要求 `routeId` 不变。租约到期会停止本地连接器与转发但保留磁盘上的归属记录，之后续租成功会自动恢复转发。限流（429 并尊重 `retryAfterMs`）与网络/5xx 故障按有界指数退避重试（默认基准 30 秒、上限 300 秒）；确定性拒绝（400、403、404、409、421）或连接器附挂认证被拒（401/403）会停止连接器并停止针对该目标的自动秘密重发。续租停止标记按租约槽位隔离：暂存候选 B 续租失败绝不会设置 `#haltedBinding` 或停止活跃绑定 A 的续租定时器。进程退出、插件销毁或 DSH 重启只停止本地连接器与定时器——绝不调用远端释放。若当前已有未确认的 `staged` 暂存草稿或其他实例/地址的 `pending` 记录，再发起 stage 会被 `409 draft-conflict`（`cancel-staged-first`）拒绝，既不覆盖文件，也不会产生 `staged` 与 `pending` 并存的非法状态。

草稿与退出语义明确分离。`cancel` 只释放并移除 `staged` 与 `pending` 草稿，绝不触碰已提交的 `binding`——即使正在从个人自建 A 切到暂存 B 也是如此。`unbind` 先停止本地转发，再调用 `POST /v1/relay/release`（请求体仅 `{instanceId,id,secret}`，返回 200 `{ok:true}` 或 `404 unknown-id` 均视为已释放）；若释放未获确认，本地 `activeProvider` 仍切回 `official`（停止个人自建转发）但保留遗留 `binding` 并置 `releasePending: true`，返回 `released: false`，供用户再次确认解绑时重试远端释放。切换确认（`confirm`）时若被替换旧绑定的释放未获确认，新提供方仍然生效，但动作返回 `ok: true, released: false, detail: "release-unconfirmed"` 并在界面给出可见提示而不静默吞掉。存在结果未确认的写操作时，切换确认与解绑都会返回 `409 write-pending` 且不干扰正在运行的连接器；配对面板通过 `hub.unconfirmedWrites()` 判断未确认写。

持久化位于独立目录 `$DSH_HOME/remote-web-ui-standalone/<profile>.json`，与 `remote-web-ui-registry/` 分开，通过同目录临时文件加重命名原子写入，文件权限 `0o600`。私有目录必须是真实的非符号链接目录（用 `lstat` 检查，遇到符号链接或 junction 时绝不跟随写入），且在 POSIX 上不得对组或其他账号开放（`mode & 0o077 === 0`）；对既有不安全目录或文件绝不静默 `chmod`——须由操作者手动修正权限，Windows 上依靠 `DSH_HOME` 的私有 ACL。文件超过 16 KiB 或不符合 schema 同样视为损坏。损坏文件或符号链接会故障关闭：`isStandaloneActive()` 保持为真以阻止自动回退官方与官方二维码，`pairFacts().ready` 保持为假（入站准入保持关闭），只有用户显式确认 `unbind` 才能在本地重置回 `official`，且不发送任何远端释放秘密（返回 `released: false`、`detail: "state-reset-unreleased"`）。

宿主注册 5 个本地管理路由，均标记 `auth: 'anonymous'` 并自带门禁：`GET /remote-bridge/standalone` 与 `POST /remote-bridge/standalone/stage`、`/confirm`、`/cancel`、`/unbind`。每个路由都执行 `sameOriginLoopbackDenialOf`（socket 来源为回环、`Host` 为回环、无代理转发头、`Sec-Fetch-Site` 非 `cross-site`/`same-site`，且 `Origin` 头若存在则必须与请求 `Host` 一致）；POST 强制要求 `application/json` Content-Type（允许带 `charset=utf-8` 等参数）、8 KiB 真实字节上限与严格的按路由键白名单，方法错误返回 `405` 并带 `Allow` 头，响应统一带 `cache-control: no-store` JSON。响应只包含受限制的公开状态（`provider`、`phase`、`scheduleEnabled`、`releasePending`、`writePending`、安全错误 slug 与租约视图）——绝不包含租约 `secret` 或邀请字符串，且 `staged` 视图刻意省略 `routeId`，避免未确认的草稿被提前用于手机寻址。通过非回环地址打开的浏览器页面既不渲染地址/邀请输入框，也会被 hook 拦截提交邀请（`relay.localOnlyHint`）。

连接器隔离与入站准入依赖进程内部可信标记，而非客户端自报。独立连接器以 pin 或系统信任校验过的 WSS 连接 `bridge.endpoint`，带 `Authorization: Bearer <secret>` 与 `?id=<leaseId>`（不跟随跨源重定向），并向本机 ingress gate 发送 `edgeMarkerHeaders('relay-bridge', true)`：其中包含进程随机生成的 `x-dsh-edge-token`、`x-dsh-edge-origin: relay-bridge` 与 `x-dsh-edge-standalone: standalone-v1`。这三个边缘头既在 `EDGE_REWRITTEN_HEADERS` 中（ingress gate 先剥掉外部伪造副本，核验进程 token 后才重新加盖），也在 `BRIDGE_HOP_BY_HOP` 中（连接器绝不透传客户端伪造的这三个头或 `x-whale-route`）。在独立流上，连接器还会删除上游 `authorization` 与 `cookie`、禁用商业区域边缘车道（`hasRegions` 为假），并拒绝非 `wss:` 端点而不发起拨号。每个连接器都注入按连接器判定的 `allowInbound` 闭包（`() => this.#bindingSlot === slot && this.pairFacts().ready`），在 `ws-open` 与 HTTP `req` 转发前共同检查，因此暂存连接器不能承载业务流量，旧绑定连接器在新绑定提升后也会立即失去准入资格。

在宿主升级入口，带有可信独立内部标记的升级请求只有在当前绑定就绪（`pairFacts().ready`）时才放行，否则一律 HTTP 403，且带独立标记的连接绝不接受 `?token=`。此外，只要个人自建提供方处于已确认激活状态（`isStandaloneActive()`，包括冷启动尚未附挂和租约已过期的阶段，但绝不包含仅有未确认 `staged` 草稿的情况），所有升级路径（包括普通 LAN 直连）都会被强制设为 `publicIngress`：拒绝 `?token=`（403），忽略旧 `Authorization`/Bearer 身份认证，强制要求设备级帧 AEAD。官方模式与仅有未确认暂存的阶段保持原有回环/LAN 鉴权规则不变。

## 接入栈与安全模型

`@linxin666/dsh-remote-bridge` 拥有完整的公网与局域网接入栈：
- **中继身份与租约**：`relay-registry` 在 `$DSH_HOME/remote-web-ui-registry/<profile>.json` 下持久化中继身份（id 与 secret）；改 relay 配置会重挂载插件行。在未配置隧道（`tunnel.mode === 'off'`）且尚无已配对设备时，插件启动保持静默，不铸造身份也不申领租约；仅当名册读出已配对设备、本机打开配对面板取码、新设备完成配对或开启隧道时才按需触发申领（同时过滤 `idle`/`claiming`/`dialing` 过渡态日志并对连续相同的失败日志去重）。当以 `relay=false` 挂载且盘上存在身份时，挂载时撤销上一次留下的注册行并 `pair.release()` 释放租约各一次（失败各记一行；卸载时不释放也不撤行，保留手机收藏地址由服务端 GC 回收；`relay=false` 挂载绝不铸造新身份，盘上无身份时零副作用、不写盘）。
- **中继连接器**：`relay-connector` 并行维护快速隧道与命名隧道连接器；`relay-bridge-connector` 经 WSS 连接 Cloudflare Durable Object 会合点，并将连接状态记录在 `$DSH_HOME/remote-web-ui-relay-bridge.json`（状态文件写入经行为级验证，缺省落到 `$DSH_HOME`，非源码文本断言）。
- **中继保活**：出站 WebSocket 升级限时 12 秒。连接器每 15 秒发一次控制帧 ping，收到任何入站数据即清零漏答次数。连续两次未获回应时在下一个检查点断开并退避重拨（默认 1–30 秒）。控制帧独立于手机心跳，不进入会话消息。
- **隧道生命周期**：`tunnel`、`tunnel-plan` 与 `tunnel-orphan` 管理平台原生 `cloudflared` 子进程，具备指数退避重启机制并自动清理崩溃遗留的孤儿进程。
- **命名隧道端口同步**：`ingress-sync` 在宿主监听端口变化时，把 Cloudflare 命名隧道的 ingress 规则原子收敛到本机闸门端口。
- **局域网转发与防火墙**：`lan`、`lan-bind`、`lan-bind-plan`、`lan-forward`、`host-bind-capability` 与 `firewall` 管理局域网边缘转发器与操作系统防火墙规则（Windows Defender 与 Linux firewalld/ufw/iptables），宿主 webserver 本身始终严格保持回环绑定。

本包的安全模型对所有外部接入入口实施严格的白名单隔离：
- **入站网关（`src/host/ingress-gate.ts`）**：仅绑定 `127.0.0.1`，且仅将 `/ios/v1` 的 WebSocket 升级转发到本机协议端口，同时将 `Host` 头改写为回环权威。其余任何普通 HTTP 请求与非白名单升级一律直接返回 `404 {"error":"not-found"}` 并关闭连接，绝不建立上游连接。
- **隧道的目标是入站网关而非 webServer 端口**：cloudflared 快速隧道与命名隧道的目标均指向 `ingress-gate` 的动态回环端口，绝不直连 `webServer` 端口。外界经隧道传入的请求无法触达 webServer 路由、内部 API 或其他插件。
- **中继注册行与公网暴露面**：中继注册行只写入快速隧道的 URL，也就是入站闸门，公网因此只看得见 /ios/v1。计划为 quick 且隧道 running 时把闸门 URL 注册给中继 Worker（代理稳定子域名到本机，端点与后缀由配置决定、缺省为 `<id>.dsh-market.com`）；卸载时只清本地引用不撤行。二维码公网地址由 `livePublicOriginOf` 裁定：bridge 或 named 租约优先稳定子域名；quick 租约在注册未成功时退回隧道 running URL；无租约用隧道 URL；皆无则无地址。其后退回 `DSH_REMOTE_PUBLIC_BASE_URL`，局域网兜底仅当局域网转发器真的在监听时才按实际绑定的 address 与 port 给出（不猜地址列表首项，转发器停止即无兜底；已彻底移除磁盘 registry 行作为兜底地址，消除了对老插件数据文件的最后一处依赖）。
- **局域网转发器的目标同样是入站网关**：局域网转发器监听本机局域网 IPv4 地址，并将请求严格转发至 `ingress-gate` 端口，因此局域网入口的暴露面同样仅有 `/ios/v1`。
- **中继桥会合点白名单**：`relay-bridge-connector.ts` 对 Durable Object 汇聚的入站流执行完全相同的白名单检查，非 `/ios/v1` 的 HTTP 流直接应答 `404 {"error":"not-found"}`，非白名单 WebSocket 升级直接回复 `ws-fail 404 {"error":"not-found"}`，两条路都不建立上游连接。通过白名单的流会丢弃调用方的 `accept-encoding`、改向回环宿主索取 `identity`，于是桥接响应遇到的压缩只可能来自边缘自己：在这一端压缩过的 body 到边缘时已经不可读，边缘再压一层，调用方就只解开了两层中的一层（issue #2052）。
- **身份目录沿用历史拼写与并存禁忌**：中继身份目录 `$DSH_HOME/remote-web-ui-registry/` 与状态文件 `remote-web-ui-relay-bridge.json` 有意沿用历史拼写，确保既有 profile 保持身份连续性，已配对设备升级后无需重新配对。**已知风险与并存禁忌**：同一 profile 切勿同时启用本插件与已弃用的 `dsh-remote-web-ui` 的中继——两者按 profile 共用同一份身份文件；若新桥以 `relay=false` 挂载，会撤销该身份下的注册行并释放租约，从而打断老插件正在使用的公网中继；若两侧 relay 同时开启，bridge 传输下两个连接器会拿同一凭据竞争同一个 Durable Object 连接互相顶掉，quick 传输下后注册者覆盖前者。该收尾行为是有意设计的。
- **本插件不含浏览器配对面**：本包不包含配对 cookie 门控、`/api/pair` 路由族、`/remote` 代理通道以及手机浏览器竖屏触控适配层。

## 配置

本插件通过 profile YAML（如 `cordis.patch.yml` 或 profile 配置）进行配置，不提供设置界面。未配置的字段回退到内置默认值：

| 配置项 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `relay` | boolean | `true` | 是否申领 relay 租约。默认开启；无隧道时在已有配对设备或发起配对时按需 claim 租约。 |
| `relayControlUrl` | string | `'https://dsh-market.com/api/relay'` | 中继控制面基址，claim/release/register/unregister 都从它派生。 |
| `relayPublicSuffix` | string | `'.dsh-market.com'` | 稳定主机名后缀。 |
| `autoTunnel` | boolean | `false` | 是否启动指向入站网关的 Cloudflare 快速隧道。 |
| `lanBind` | boolean | `undefined`（关） | 仅在私网 IPv4 地址上启动转发器。每 15 秒检查一次，保留仍可用的地址，原地址消失后重新绑定或停止。 |
| `transportMdns` | boolean | `false` | 仅在私网 IPv4 转发器正在监听时公告 `_whale-remote._tcp` 和公开身份提示。 |
| `transportNat` | boolean | `false` | 显式开启独立 TLS 监听的 NAT-PMP 租约。需同时启用 `lanBind` 并完成下方网络配置。 |
| `tunnelToken` | string | `undefined` | 运行 Cloudflare 命名隧道所需的隧道令牌。 |
| `publicBaseUrl` | string | `undefined` | 命名隧道的固定公网 HTTPS 基地址。 |
| `ingressSync` | boolean | `false` | 是否自动将命名隧道 ingress 服务端口同步至 Cloudflare。 |
| `cfApiToken` | string | `undefined` | 用于 ingress-sync 的 Cloudflare 账户级 API 令牌。 |
| `cfAccountId` | string | `undefined` | 用于 ingress-sync 的 Cloudflare 账户 ID。 |
| `cfTunnelId` | string | `undefined` | 用于 ingress-sync 的 Cloudflare 命名隧道 ID。 |
| `profile` | string | `'desktop'` | 受管 profile 名称（缺省读取 `$DSH_PROFILE` 或 `'desktop'`）。 |
| `relaySchedule` | boolean | `true` | 在双方协商成功时启用仅独立会话的 `relay.schedule.v1` / 双向 `raw` `pkt` 调度；对非独立连接无影响。 |

本文中的协议级取值——30 秒一次性 bootstrap token、仅 loopback 的 token 端点、10 MiB 单帧上限、固定的 `/ios/v1` 路径——都是协议 v1 常量而非可配置项。配对与吊销保存在 `$DSH_HOME/remote-bridge/devices.json` 设备名册中。

`DSH_REMOTE_RELAY_SCHEDULE` 环境变量可不修改 profile YAML 直接覆盖 `relaySchedule`：去空白转小写后为 `on`、`1`、`true` 或 `yes` 表示开启；`off`、`0`、`false` 或任何其他未知非空值表示关闭；未设置或空白时回落到 `relaySchedule` 配置。关闭该开关只会在后续 `hello` 握手时关闭 `relay.schedule.v1` 与双向 `pkt` 调度，不会切换已配置的中继提供方。

### 自适应连接

使用兼容的 Whale 手机扫描公网配对码，保留自动选择。中继负责配对、信令和回退。手机在已配对设备 AEAD 会话内验证签名目录后，双方可通过 `transport.bond.v1` 协商 `transport.auto-direct.v1`，无需开启 `lanBind`、安装边缘程序、手动映射端口或另配证书。只有收到通过认证的业务回执，才算经 UDP 交付。UDP 被阻断或网络映射变化时中继仍可承载流量。这是加密 UDP，不是 QUIC。

宿主进程的 `DSH_REMOTE_AUTO_DIRECT` 控制本扩展。未设置或 `all` 依次尝试同网段私网 IPv4、公网 IPv6 和 IPv4 打洞；`lan` 限制到局域网；`off` 关闭，无法识别的非空值也会关闭。更改后重新加载宿主桥。双方使用临时 UDP 端口，只与已配对的对端交换候选。IPv4 打洞默认自动查询共用的 12 项公开 STUN 池。这些第三方可看到源 IP、端口、时间和随机事务标识，不接收对端地址、凭据、密钥或消息，均不转发业务。`lan` 和 `off` 均不访问这些外部观测服务。

第二种可选承载是 WebRTC DataChannel（`transport.webrtc.v1`），与现有路径并行竞速。同时声明该能力的兼容手机会在加密 bond offer 中收到 `webrtc: true`，并只经已配对 AEAD 通道交换 SDP。有序可靠通道承载与其他备路相同的 HMAC 认证 W1 帧，超过 60,000 字节时按有界二进制分片；两端只在通道 open 且 W1 探测通过后才注册它。中继、UDP/TCP/QUIC 路径和单 writer 都保持原状，所以一次 ICE 失败或通道关闭本身不会拆掉主会话。瞬时 ICE 断开有 5 秒恢复窗，45 秒未验证的通道会被移除。`DSH_REMOTE_WEBRTC` 默认开启；`off`、`0`、`false` 及无法识别的非空值关闭它。`DSH_REMOTE_WEBRTC_ICE_SERVERS` 接受最多 12 个含 STUN/TURN 地址的 JSON 服务器对象，TURN 必须同时有用户名和凭据；无效 JSON 会关闭扩展，而不是静默丢掉用户配置的中继分配。默认 STUN 池共 12 项，与原生客户端一致，覆盖 Cloudflare、Google、小米、哔哩哔哩、Nextcloud、HITV、斗鱼、BlackBerry、hot-chilli、VoIPBuster、SIPNET，端口包括 3478、19302、18000、443。原生客户端当前不会收到宿主 TURN 凭据，因此这不等同于端到端的 TURN 保证。WebRTC 的 DTLS 不是配对信任根：SDP 留在已配对 AEAD 内，每条 W1 帧仍通过自己的会话 HMAC 和内层 AEAD。

如果还需要局域网 WebSocket，在可信网络保留 `relay`，并设置 `lanBind: true`。两条线路同时就绪时，公网配对二维码在 fragment 里附加可选的 `&lan=`，存放经 URL 编码的私网 IPv4 WebSocket 地址，不进入升级请求。若码中只有局域网地址而需要外网访问，等公网租约就绪后重新取码。请勿公开二维码或复制的链接。

手机用设备身份完成 AEAD 确认后重新连接，同时声明 `transport.p2p.v1` 和 `transport.routes.v1` 时，能从 `hello.r.transport` 取得签名的 TCP 地址目录。原连接可刷新目录，无需重复 `hello`。只有 Bearer 或只有配对码的连接不下发目录。`$DSH_HOME/remote-bridge/transport.pk8` 是跨重启保留的宿主签名身份，需妥善保密；若身份变更，请先核实宿主再重新配对。

开启 `autoTunnel` 且隧道实际运行时，每个公网 HTTPS 入口也会作为 WAN WSS 候选写入该签名目录。快速隧道模式会在上限内启动多个独立的 `cloudflared` 进程（`DSH_REMOTE_TUNNEL_COPIES`，默认 2，范围 1–3），各取得自己的有效 Cloudflare 主机名，只发布正在运行的入口。停止、启动失败或 URL 替换后，目录以新一代次撤回旧地址。命名隧道仍只有一个进程。手工写进 `DSH_REMOTE_DIRECT_ORIGINS` 的 `trycloudflare.com` 地址仍会被忽略，官方中转域名也不会经由该字段放行。这是宿主自有的入口路径，不是点对点路径，也不是订阅中继公告：客户端仍须验证宿主签名与设备 AEAD，现有竞速按真实握手测量，并且只在业务回执后采用存活入口。Cloudflare 和公网隧道观测方仍能看到传输元数据；连接仍使用与证书匹配的主机名作为 SNI，不固定裸边缘 IP，轮换的是另一个有效主机名，而不是伪装成别的 SNI。

可设置 `DSH_REMOTE_DIRECT_ORIGINS`，以逗号分隔直连 WSS 地址（域名、IPv4 或带方括号的 IPv6，不带路径、凭据或查询串）。最多考虑 16 项，包含自动映射。请配置证书，仅将 `/ios/v1` 转给桥接服务。这些地址只作为候选，并不保证网络可达。

如需 NAT-PMP 租约，仅在自己管理的网络开启 `transportNat: true`。将 `DSH_REMOTE_NAT_GATEWAY` 设为私网 IPv4 路由器，将 `DSH_REMOTE_NAT_HOST` 设为唯一 A 记录与网关公网地址一致的域名，`DSH_REMOTE_NAT_CERT_FILE` / `DSH_REMOTE_NAT_KEY_FILE` 分别设为仓外 TLS 证书链和私钥的绝对路径。这会额外开放独立的 WSS 监听，**不映射** DSH 网页端口。只接收 `/ios/v1`，强制设备或配对码 AEAD，在租期过半时续约，失败撤回地址公告。系统防火墙也须允许该监听。运营商级 NAT、网关不支持、DNS 不一致或证书缺失时，已配置的中继仍然可用。这不是 UDP 打洞。

### 可选多路径与区域中继

部署 Whale 的 `Server/edge`（Go 1.26+）后，在宿主进程通过密钥管理器设置 `DSH_REMOTE_EDGES`。值为最多三个对象的 JSON 数组，每个对象含唯一 `origin`（规范 `https://域名[:端口]`，无路径）、`secret`（与相应 `WHALE_EDGE_SECRET` 配对的独立 32 字节随机值，无填充 base64url），可选 `match`（`公网IPv4:端口`，1024–65535）。未设置或无效时关闭。不要把密钥放进二维码、配置仓库或日志。各区域使用独立域名和密钥；同区的 WSS、HTTPS、HTTP/3 和观测流量须到同一实例。

仅已配对且设备 AEAD 确认的连接可在两个目录能力之外再协商 `transport.bond.v1`。自动模式可并行维护多个区域，已有合格备用入口的直连只预热中继；中继连接还可请求 UDP 与 TCP 同时打开。路径需通过双向认证，丢包只补发该会话的同一密文，序号去重；不会把未决写操作作为新 RPC 重放。区域出口为 HTTPS（系统可协商 HTTP/3），不是手机到宿主的原生 QUIC 直连。故障期间仍可能延迟、回退或重连。请保留原有配对和公网入口；不保证穿透所有运营商网络。

### 原生 QUIC 直达本机

如需单独的原生 QUIC 路径，请将配套 Whale `Server/edge` 可执行文件安装在**同一台宿主电脑**。配置五个环境变量：绝对路径 `DSH_REMOTE_QUIC_BIN`、`DSH_REMOTE_QUIC_CERT`（受信 PEM 证书链）、`DSH_REMOTE_QUIC_KEY`（PEM 私钥），以及 `DSH_REMOTE_QUIC_ADDR`（UDP 绑定地址，例如 `0.0.0.0:7443`）和 `DSH_REMOTE_QUIC_ORIGIN`（规范公网 HTTPS 源，例如 `https://pc.example.org:7443`，不带路径）。域名必须匹配证书，UDP 须能直达本机。桥以 `direct` 模式启动程序并通过本地管道通信，不要公开控制通道。不需要区域服务。

仅在完成配对设备 AEAD 确认、签名目录协商及 `transport.bond.v1` 且监听端已就绪时，兼容手机才可协商 `transport.direct-quic.v1`。iOS 使用原生 `whale-v1` QUIC 流。Android 使用单条全双工 HTTP/3 流，确认实际协商 `h3` 后才发送槽标识。只有已认证的业务确认才计作 QUIC 交付。请保留 WSS 引导与回退，不能保证 UDP 必然可达。旧目录保留的 `transport.quic.v1` 候选未放开。

## Web GUI 配对面板

浏览器半区存在的理由，是让从不开终端的操作者也有一条发起配对的路径。侧栏配对入口只读取宿主稳定钩子：`pair-entry-seat.tsx` 锚定官方渲染器输出的 `data-slot` 包装（设置区的 `sidebar.settings`、账户启动行的 `settings.launcher`、底栏区域的 `sidebar.footer.action`），并按帧上的 `data-sidebar-collapsed` 属性或账户按钮的 `data-collapsed` 属性判断窄栏状态，不依赖哈希类名。它挂载自有 React 根容器（`data-dsh-remote-bridge-seat`、`css.seat`）到账户启动行末尾，渲染 `PairEntry` 圆形图标按钮（保留 `data-dsh-plugin="remote-bridge"`、`data-dsh-part="entry"`）：宽栏下 36px 容器（`flex: none`）以 `margin-inline-start: auto` 落在行右端，同行启动按钮由宿主自身的 flex 收缩与文字省略号规则分配剩余宽度，不挤压也不挤出二维码；窄栏折叠或该行缺失时，容器移到 `footArea` 纵向堆叠顶部、`footerActions` 上方并沿用窄栏样式，复用共享 `body-mutations` 失效订阅随壳层变化重挂，全程不搬运官方 React 节点，插件停用时容器卸载并移除。插件同时注册一个原生 `sidebar.footer.action` 条目（`id: 'remote-bridge'`、`order: 20`），仅在账户行落座未挂载时渲染 `PairEntry`，因此宿主 DOM 变化会退回到官方底栏槽位而不是丢失入口；`tests/pair-seat-host-contract.spec.ts` 固定已安装宿主的 `data-slot` 包装、槽位声明与折叠属性，SDK 升级一旦移动这些钩子就会在 CI 失败，而不是让落座悄悄移位。悬停提示与无障碍名称均为「配对手机」。官方「设置 → 远程连接」扩展槽位 `settings.remoteConnection.extensions`（`id: 'remote-bridge-ios'`，`order: 20`）渲染带「配对手机」文字标签的 `RemoteConnectionExtension` 配对卡。两处各自维护独立的开关与取码状态，共用 `usePairPanel` 与同一张官方 `Modal` 面板组件，这张无头卡片由本包填充。它渲染的每个控件都是库里已有的 primitive——弹窗、三个动作与它们的字形——因此遮罩、卡片、焦点圈定、Esc、焦点归还，以及每个 hover/focus/disabled 状态都是官方壳自己的行为，而不是本包的一份复制品。它由同一插件行承载：产物是 `exports["./client"]`，`dsh.client` 声明必须先就位的 client 模块。

面板只做一件事——把活着的那个一次性配对码摆到操作者面前，且只有这一个阅读顺序：

- **卡头帮助钮收纳说明。** 标题为「手机 App 配对」，旁边平级的 `?` 帮助钮在同一个气泡里说明副标题「用 Whale App（iOS 或 Android）扫描二维码，把手机连到这台电脑上。配对码只在本机显示。」与一次性规则「配对码一次性有效：手机一开始配对就作废，重新取码也会作废上一张。」；气泡在悬停、键盘聚焦或点击时打开，弹窗初始自动聚焦落在触发器上时保持关闭。
- **二维码本身就是那个码。** 它要么装 43 个 base64url 字符的裸 token，要么在宿主说得出 origin 时装 `pairingUrl` 字符串（公网为 `#token=` fragment 链接，局域网为 `?token=` 链接），扫一次就把手机配好。若放一个宿主没背书过的 URL，App 端的解析器会顺手把 origin 改写成这台机器的 loopback 地址，而那恰恰是手机够不到的地址。编码串只在二维码部件的 `data-dsh-qr-value` 属性里留一份镜像，供 UI 检查不必解码就比对；它从不以文字形式渲染。
- **二维码下方只有一条状态行。** 活着的码在进度条旁倒数那 30 秒；过期的码在同一个固定高度里直说过期，变的只有那句话。
- **一条地址说明。** 定位到的公网地址只交代种类，不写成文字：「二维码已包含公网地址，扫码后手机自动连上这台电脑」。一次性配对码 30 秒即焚，而持久公网主机名一旦以文字渲染，会比它出现的每张截图活得久；二维码本身已带手机需要的地址，「复制配对码」交出的仍是同一个 `pairingUrl` 串。局域网字面量不属于这一类事实：当宿主把这个 origin 叫作局域网地址，或者该字面量本身就只在当前网络内可达时，这一行都点名它——「二维码指向局域网地址 {origin}，手机需与本机在同一网络」。定位不到地址时，它直说「没有找到公网地址：先在 App 里把连接地址填成你的公网中继，再扫码。本页的 {host} 只有本机能连。」。
- **一行动作。** 复制把二维码里那个字符串原样放进剪贴板，「重新取码」签发新 token 并作废上一张；两者都是同一个库控件、同一个尺寸，交互态不会各走一套。码一旦过期，回到可扫状态的唯一路径就是重新取码：复制被禁用，二维码原地降级变暗，而不是缩小或被移除。
- **两种获取 App 的入口。** 提供「[Android 版可从 GitHub Releases 下载 APK](https://github.com/zhu1090093659/whale/releases)」与「[iOS App 还在内测，欢迎来 Discord 交流](https://discord.gg/JdKTTdpUH)」，每行整行可点击，并在面板的每种状态下保留。
- **失败不静默。** 取码走的就是操作者本可以用 curl 打的那条仅 loopback 路由：`403` 渲染成「这个页面不是从本机打开的」且不给出可点的动作；请求没到达则渲染成它自己的不可达状态并给出重试；宿主回了别的状态就把那个状态码说出来。

开与关是同一段动效的两条腿：卡片保持挂载，把弹窗自己的进场淡入反向播完才卸载；reduced-motion 下这条生命周期换成一段短淡出，而不是干脆没有出场。几何在每种状态里都钉住——二维码的盒子、状态行、地址说明与复制标签都不改高度和宽度——所以倒计时、过期与复制确认都不会挪动它们旁边的元素。

面板从不消耗设备配对令牌（`pair.begin` 始终是手机那一侧的动作），从不写入设备名册，也不新增任何协议 wire 面——信封、方法名、主题名与事件一律不动。它新增管理的是本机自身的中继提供方绑定：通过上述仅回环管理路由在官方与个人自建之间切换、确认或取消暂存切换，以及显式解绑回官方。本插件依然不提供浏览器客户端配对面或 cookie 门控。

在二维码卡上方，“中继服务”区提供显式的“官方 / 个人自建”切换按钮（`aria-pressed` 反映当前选择，绝不暗中切换）。选择个人自建后显示公开地址文本输入框与 password 遮蔽的邀请输入框（均有关联 `<label>`）、本地化的阶段与错误文案，以及仅在草稿非空且不忙碌时可点的暂存绑定按钮。草稿进入已附挂且租约有效的 `staged` 后，界面展示暂存说明与“确认切换”入口；切换确认与解除绑定都要求先勾选确认框才会启用主按钮，且提示文案明确说明已配对手机不会自动获知新地址、需重新扫码。解除当前中继后本地切回官方且释放未获确认时（`releasePending` 为真），界面展示可重试解绑的提示并在“官方”标签页提供重试入口；而切换或取消后原设置或当前绑定仍生效的释放未确认（`releasePending` 为假）则展示 `relay.previousReleaseUnconfirmed`，明确提示不要解绑当前中继，而应到旧中继服务器核对租约列表并由其管理员按需吊销旧租约。遇到 `write-pending` 时展示专门提示，引导先核对会话状态。邀请草稿在开始提交 stage 时立即清空，在关闭、取消、确认或解绑时也清空，关闭后迟到的结果绝不覆盖再次打开的面板。

配对码严格按 `pairFacts` 与 pair-token 路由生成：个人自建已激活但未就绪时（连接器未附挂或租约已过期），`GET /remote-bridge/pair/token` 完全不铸造令牌，只返回 `{ok:true,token:"",expiresAt:0,relayProvider:"standalone-v1",standaloneOrigin?,standaloneReady:false}`，不带 `url`、`pairingUrl` 或 `origin` 字段。此时面板不绘制二维码 SVG，`data-dsh-qr-value` 为空字符串，禁用复制按钮并展示 `relay.qrNotReady` 引导；绝不会回退展示官方二维码或裸令牌。就绪时，令牌接口铸造一次性令牌并返回格式严格为 `wss://<host>/ios/v1#token=<一次性值>&relay=standalone-v1&route=<routeId>[&pin=<SPKI指纹>][&lan=<百分号编码的ws局域网提示>]` 的 `pairingUrl`（不含 `url` 字段），只有此时面板才绘制二维码并允许复制完全相同的字符串。可选的 `lan` fragment 字段纯粹是局域网直连拨号提示：经百分号编码的 `ws://私网IPv4:显式端口` 来源（严格校验路径为 `/`、无 query、无 fragment）。它绝不随请求行发往中继，直连 LAN 拨号也绝不附带路由头（`X-Whale-Route` 只发给精确绑定的自建中继来源，直连与官方链路均清除该头），且在个人自建激活时直连 LAN 同样强制设备级 AEAD。个人自建发码相关的服务端日志绝不包含令牌、配对 URL、`token=` 或个人中继域名。

## 会话里的整页卡

`ui_present` 把一整页自包含文档交进会话，浏览器半区把它画在官方工具行里：这份呈现是**一次**按线路工具名 `ui_present` 的 keyed `tool.call.toolview` 注册，因此工具行原有的调用身份、耗时与 dispatch 树照旧由官方渲染，本包没有影子化任何 Chat Node 渲染器。这是可交互回复扩展的桌面落点；没有组合出 Tool 层的客户端没有这个 keyed 格，卡片在那种合成里就是不出现。

这一行从两个来源读卡，且两个都不丢：

- **调用进行中**，线路上只有参数，页面取自这次调用自己的 `html` 参数，卡头标注等人操作。
- **结果落地后**，展示载荷 `meta.ui` 就是这张卡自己的记录——它的 `key`、`title`、`html`、`height` 与 `state`——卡头标注已结算。结果没带这个载荷时回退到参数里的页面，并且照样读作已结算：决定这一点的是阶段，不是那个缺席的字段。
- **画框是 `srcdoc` 加扩展允许的那一个 sandbox 值。** 取值只有 `allow-scripts`，永不带 `allow-same-origin`，因此页面是不透明源，够不到 GUI 的存储、cookie 与 DOM；顶层导航、弹窗与表单一律不授权，相机、麦克风、定位与剪贴板读取由显式的权限策略拒绝。
- **桌面端只渲染，不作答。** 页面发出的操作会到这里变成一句可见提示，让操作者去手机上作答；不转发、不落库、不发任何请求，所以这一半不新增任何 wire 面。
- **高度与主题都由外向内给。** 宿主建议的 `height` 只顶第一帧，注入的报告脚本把文档自身的内容高度发出来、以实测为准；主题的语义令牌从 GUI 根元素读出后交给页面，卡片因此跟随当前明暗，读不到主题时损失的是那几个变量而不是卡片。
- **拒收是可见的。** 超过 256 KiB 的页面不会交给画框，并直说它没有被渲染；一次没带页面的调用保留一行中性说明，而不是留一格空白。


## 客户端脚本

`scripts/client.mjs` 是一个零依赖的协议 v1 客户端——只用 Node 22 的内置全局，不引任何包——用于对活着的桥接做检查，也给没有 Secure Enclave 的测试机配对。它按固定顺序跑一遍，给每帧加方向前缀、把事件按到达顺序编号，整段输出可直接粘进报告；它自身不执行任何模型调用。

```sh
# check a paired connection: hello -> session.list -> session.snapshot -> session.prompt -> session.delta
BRIDGE_URL=ws://127.0.0.1:3080/ios/v1 BRIDGE_TOKEN=<deviceToken> node scripts/client.mjs

# pair this machine with a throwaway P-256 key and print the device token
node scripts/client.mjs --pair --pair-base http://127.0.0.1:3080
```

## 安装

### 从 npm 安装

```sh
dsh plugin --profile web add @linxin666/dsh-remote-bridge@latest
```

### 从仓库安装

```sh
git clone https://github.com/zhu1090093659/dsh-web.git
cd dsh-web
pnpm run deps:install && pnpm build
dsh plugin --profile web add link:$(pwd)/packages/dsh-remote-bridge
```

本插件是家族成员：聚合包 `@linxin666/dsh-web-all` 会把它作为 `remote-bridge` 行连同家族其余内容一起装上，因此装上聚合包就够了。单装本包仍然受支持，且仍是只跟随本插件自身版本、不跟聚合包版本的做法。两条路加载的是同一个 npm 包，所以 profile 里同时存在两行时宿主半区仍只注册一份——`/ios/v1` 与 token 路由归先挂载的那个来源，家族的单实例守卫会在该来源在宿主运行期间被拆除时重放那次被拒的挂载。安装或更新后需重启 `dsh web`——宿主半区在插件行挂载时注册路由，提供服务的就是那个运行中的宿主——随后刷新 Web GUI 页面，浏览器半区的侧栏配对图标与配对卡才会出现。

## 安全模型

- **配对即完全控制凭据。** 已配对设备在同一进程内触达宿主：会话、发言、审批。只配对你掌控的设备，吊销方式是移除名册那一行并重启宿主。
- **进程内调用以 owner 身份发言，且只在桥自己的门禁之后。** 自 DSH 0.2.1 起，宿主网关要求每次调用都指明代表谁发言，桥的回答是自己在挂载时铸造的一个进程内 owner peer（`{kind:'owner'}`），挂到每一次网关调用上。这个声明之所以安全，是因为它只在桥自己的配对检查之后才会被用到——未配对连接在任何网关调用存在之前即被拒——且协议帧的任何字段都不能设定 principal：客户端在载荷里自报的身份会被忽略。该 peer 不接收转发事件交互，因此它也永远收不到宿主转发事件。
- **token 端点仅 loopback 可达，且看两个条件。** 来源地址必须是 loopback，且 `Host` header 必须写本机。经隧道的请求由本机的隧道客户端终结，所以对一条全互联网可达的请求，来源地址也读作 `127.0.0.1`；而中继与普通隧道都会把 `Host` 改写成公网名。任一条件不成立即 403。token 只存内存、30 秒过期、被一次 `pair.begin` 用掉即焚，本机链接还会写进宿主日志——把那一行日志当作活着的密钥。那一行里手机侧只有地址种类（`(phone: public)` 或 `(phone: lan)`，没有地址时不带后缀）：这一行配对日志正是操作者会粘贴到别处的那一行，公网主机名或局域网字面量写在里面，就会比它对应的配对码活得更久。
- **配对面板渲染的是一份活密钥，也仅止于此。** 它用同源请求读同一条仅 loopback 门禁的路由，所以在 `curl` 够得到的地方它才够得到，别处都不行。它不能签发设备令牌、不能消耗配对码、不能列名册、不能吊销设备：`pair.begin` 始终是手机那一侧的动作，吊销始终是改名册加重启宿主。二维码里装的是裸 token 或那份应答里的 `pairingUrl`，因此本页的 `127.0.0.1` origin 永远不会被交给手机。
- **未配对连接只有三个方法的白名单。** `hello`、`pair.begin`、`pair.finish`；其余方法在分发前即回 `unpaired`，因此没有设备令牌就够不到会话面、审批面与名册面。
- **设备令牌只存哈希。** 名册保留公钥及其 SHA-256 指纹，从不存令牌本身，所以该文件不是凭据库。令牌丢失、轮换或被拒的处置就是重新配对——这是常规流程而非异常路径（重新签发一条 bootstrap 链接，或在桌面配对流程里重扫），且从不需要手工改名册。
- **令牌比对不泄漏长度。** 用的是定长比较而非提前返回的比较，因此错误令牌无法被逐字节逼近。
- **无在线应答端时审批默认拒绝。** 当既无已配对手机在线、也无在线浏览器应答端（`gateway.hasLiveClient()`）时，桥立即返回 `rejected` 且不调用下游 `next()` 链，因此下游自动批准逻辑不能静默放行，悬挂链也不能卡住请求。已认领审批超时、最后手机断开或桥卸载被撤回、或一个客户端都没送达时，同样返回 `rejected`——除非仍有一个在线浏览器应答端能完成它自己的链。调用方 `signal` abort（包括进入前已 abort）返回 `cancelled` 并丢弃迟到的答案。手机沉默永远不等于同意。
- **公网 URL 不把令牌放进 query，公网身份由 AEAD `rid` 绑定。** 公网 origin 的配对令牌放在 `#token=`（不进入 HTTP 请求），WS upgrade 对 `?token=` 回 HTTP `403` 并忽略 `Authorization` 身份作用；`hub.attach` 只在 `ci` 确认后执行并把 `deviceId` 绑到从 `rid` 解析出的名册 `tokenHash`，帧级 AEAD 把 `pair.begin`、`pair.finish` 与所有会话载荷放进密文。回环与 LAN 仍接受 `Authorization: Bearer` 与 `?token=`，且 AEAD 保持可选：不走 AEAD 的连接在首个明文帧到达时按升级令牌挂载身份；协商了 AEAD 的连接在 `ci` 校验通过后优先把 `rid` 对应的名册 `tokenHash` 绑定到设备（bootstrap `rid` 回退到升级身份）。
- **一张图只能由点过它的那条会话取。** `session.attachment.path` 只在拿到的字符串逐字节等于**这次会话自己的持久 transcript** 点过的某个路径时才回字节：来源是消息体里的 offload 占位符，或持久工具结果发布的图像引用。白名单每次请求都从该会话自己的存储现算，别的什么都不读——走的就是 `session.history.deep` 那条持久读面、同一道栅栏，所以父会话不是本连接可读的委派子会话在任何存储调用之前就被拒——而客户端一个路径都贡献不了。白名单与字节之间还立着四道判定：逐字节相等、`realpath()` 必须解析回它自己（指向别处的软链接被拒而不是被跟随）、那里必须是常规文件、头几个字节必须是四种图像签名之一；扩展名一律不看。白名单之外的文件一个都不读，也不会去列目录。不是宿主绝对路径的条目根本不进白名单，所以 `browser_screenshot` 那个磁盘上没有对应文件的插件命名空间名永远发不出去。
- **中继档位分流与授权凭据边界。** 名册（`devices.json`）schema 3 → 4，每台设备行新增可选的 `relay: {grant, receivedAt}`。那枚 `grant` 是账号服务签发的 30 天 HS256 凭据，经**已配对的加密连接**由手机交给宿主，宿主只把它原样放进 claim 请求体。宿主因此仍然不知道账号是谁、也不知道档位：它只知道「我有没有一份被中继承认的租约」。档位判定发生在自建中继与账号服务之间的一次回环请求里，中继只把额度写进租约行，不落任何用户标识。`hello.relay`、能力名 `relay.tier.v1`、`relay.grant` 这一帧**只在配置了第二个会合点时才存在**；不配置时握手逐字节等于今天，那一帧回 `unknown-method`。两个配置项名：`relaySecondaryControlUrl` 与 `relaySecondaryPublicSuffix`，缺省都不配置。
- **`ui_present` 执行宿主边界。** `ui_present` 声明 `host: 'independent'`（DSH 0.3.0-rc.2+）：它仅通过宿主 hub 向已配对的远程客户端推送自包含 HTML 交互卡片，不读写任何宿主或远程执行环境文件系统。

- **帧级 AEAD 在手机与宿主之间端到端生效。** 临时 P-256 ECDH 加 HKDF-SHA256（以 bootstrap token 或设备 `tokenHash` 作盐）导出相互独立的 `c2s` 与 `s2c` AES-256-GCM 流、双向常量时间确认标签与计数器 nonce，AAD 绑定 transcript 与方向；1024 计数器重放窗口允许有限乱序各接受一次，并拒绝重放、滑出窗口的过时序号、篡改帧以及跨会话或跨方向拼接。
- **推送只携带标识与类型，绝不携带用户内容。** 桥直连 APNs 载荷含会话 id（`s`）、事件类型（`st`）、深链（`url`）、静态 `DSH` 标题（无 `body`）、提示音、分类（审批分类或提问 FNV 分类）以及可选路由标识（`hostTag`、`approvalId`、`questionKey`）；桥 FCM `data` 与桥推送中继请求（`{event, sessionId, hostTag?, approvalId?, questionKey?, category?}`）携带同一有界路由元数据。会话标题、工作区名以及问题、审批或消息正文绝不进入桥推送载荷或桥中继请求。经服务端中继的 APNs alert 由 Whale Server 按其固定文案重建；手机打开深链后通过自己的会话通道按需拉取详情。
- **回合结束横幅受聚焦、启动与重复回合闸约束。** APNs 请求还带有按 `(st, s)` 派生的 `apns-collapse-id`（不超过 64 字节），使同一 session 与事件类型的未投递重复推送在设备端合并，而不会把审批合并进回合结束。在插件组合根装配下，启动后 20 秒窗口（`PUSH_STARTUP_QUIET_MS`）内的 `turn-end` 与 `turn-error` 推送被抑制，`approval` 与 `question` 告警立即放行。投递时 `PushNotifier` 还会在 `sessionStatus` 阅读记录显示最新已完成回合已被可见且聚焦的主视图确认（`readTurn >= completedTurn`）时抑制 done 横幅（由 `SessionFocusTracker` 结合 `sessionStatus.follow` 与本地 `session/event` `turn/end` 跟踪；阅读服务缺席或基线未就绪绝不抑制投递）。同一逻辑 `turn`（缺 `turn` 时为同一 `eventSeq`）的重复 done 信号按身份跨时间窗去重（有界 512 条记忆），且被抑制的调用不占用限流时间窗名额；`StandingWatchers` 也执行与实时连接一致的 `sync` 与基线水位闸，重放的 `turn/end` 帧绝不重复告警。

`src/host/standalone-tls.ts` 的独立 TLS 与 pin 绑定从不安装全局根证书、从不全局放宽系统信任、从不从首次未核验网络应答学习 pin，也绝不降级为 `ws://`。规范 `publicOrigin` 只接受不超过 300 字节 ASCII 的 `wss://host[:port]`，主机名为小写 DNS（至少两段，国际化域名使用 A-label）或规范 IP（IPv6 带方括号），省略 443 端口，显式端口限 1–65535；拒绝 userinfo、路径、query、fragment、通配符、回环、未指定地址、链路本地、组播、区域标识、所有 `::` 开头的特殊或映射 IPv6（含 `::1` 与 `::ffff:` 映射）、`localhost`、`.local` 以及官方 `dsh-market.com`、`relay.chatwithai.icu` 及其子域。系统信任路径使用正常 CA 链校验（`rejectUnauthorized: true`）加主机名或 IP SAN 校验（IP 字面量用 `checkIP`，DNS 用 `checkHost`，纯 IP 入口绝不接受只含 DNS SAN 的证书）。

`pin`（叶子公钥 DER SPKI 的 SHA-256 无填充 base64url，43 个字符）只允许用于纯 IP 字面量入口。pin 路径在握手阶段用 `rejectUnauthorized: false` 仅完成 TLS 握手而不发送应用层数据，并在把 socket 交给 HTTP 或 WebSocket 客户端之前同步核验证书：严格有效期（`nowMs` 满足 `from <= nowMs < to`，即 `nowMs === NotAfter` 已算过期）、精确 IP SAN 匹配、P-256 密钥类型、自签信任锚（`subject === issuer` 且 `cert.verify(publicKey)`）以及常量时间 pin 摘要比对。只有全部核验通过后才会发出第一个 HTTP 请求字节或 WSS 升级字节，因此错误 pin 不会发出任何 HTTP 应用数据。租约认领与释放的 HTTPS 请求还额外限制路径白名单（仅 `/healthz`、`/v1/relay/claim`、`/v1/relay/release`）、限制响应字节上限并设置单次请求超时。

注意令牌日志规则按提供方有意区分：官方回环配对保留既有的本地终端日志行（含带 `?token=` 的回环 `ws://` 地址，仅用于本机终端使用；公网来源绝不记录 URL），而个人自建发码只记录静态句子，一次性令牌只出现在回环面板响应与 fragment 二维码中。

## 已知限制

- **`session.titles` 只回答活跃会话。** 它读的是本宿主进程活跃持有的会话的标题，本宿主没有活跃持有的 id 在那里一律回 `""`；名册自己的行带的是该行投影出的标题，冷会话同样有，不必调这个方法来命名。
- **已服务过的标题最多可能旧 10 秒。** 一个已解析的标题在 10 秒内被直接复用，之后才再问标题服务，因此重命名或刚生成的标题最多要等这么久才出现。
- **读不到归档集时没有 `archived` 键。** 该标记来自宿主的 workspace registry；该服务未挂载时，每一行都省略此键，而不是回 `false`，并且一行都不丢——读不到的桥不会给出更短的名册。
- **已归档的父会话不授权任何东西。** 已归档父会话的活跃子会话仍会被列出、也仍点出那个父，但在父被恢复之前跟随该子会话会回 `session-not-followable`：授权一个会话的是名册，而已归档的那个已不在名册上。
- **`lastSeq` 与 `seq` 是两个计数器。** `session.snapshot` 的 `lastSeq` 是宿主流的 cursor，事件的 `seq` 是本连接自己的事件序号，二者不可比较；续传状态属于客户端。
- **增量只在连续性可证之处存在。** 证明取的是当前 follow 窗口最旧那条 entry，因此重连进一个已经滚过 `sinceSeq` 的窗口、或增量装不进一帧时，应答是带 `reset:true` 的完整基线；本包仍不为断开的客户端缓存任何东西，它读的就是本来也会打开的那个窗口。
- **被委派的子会话每个连接最多付一次名册读取。** 子会话的持久父 id 只有 `session.list` 会发布，所以一个连接在没先列名册的情况下打开的第一个子会话，要付一次名册读取；此后任何父名下的任何子会话都不再付费，而先列名册再打开的客户端一分不付。名册若解析不出该子会话的父，桥回 `session-not-followable`，而不是编造一个地址；父不是本连接已授权会话的子会话同样如此。
- **`session.history` 到不了开帧窗口之下。** 分页走的就是 `session.snapshot` 所用的那份基线，因此最旧可达的 entry 就是那个窗口里最旧的 entry——受宿主自己的 `maxMessages` 窗口（200 条消息）限制。开帧上的 `hasMore` 是宿主对更旧内容的回答，桥不会越过它去取。
- **比一帧还大的单条 entry 无法被塞进预算。** 分页首屏与 `session.history` 都会让这样的 entry 独占一页而不是拒绝，因此承载它的那一页可能超过 10 MiB 单帧上限；其余每一页都留在自己的预算之内。
- **工具调用参数以增量到达。** `tool-call` 增量的 `argumentsDelta` 可以为空串，参数由客户端拼装；整次调用不会被重发。
- **订阅比 interrupt 活得久。** `session.interrupt` 只取消回合；订阅在连接关闭时结束，一个连接名下的 follow 流由同一个 AbortController 一起 abort。
- **`clientTimeZone` 由宿主侧填写。** 桥接用本机 IANA 时区填充它；v1 里客户端无法指定自己的时区。
- **名册改动在下一次宿主启动时生效。** 名册每个进程只读一次，因此移除设备要等 `dsh web` 重启才起作用。
- **面板只显示一个配对码，别的都不做。** 它不能列出、命名或吊销已配对设备，也从不消耗配对码——配对发生在手机上，吊销仍然是改名册加重启宿主。
- **面板的新鲜度只到它上一次取码为止。** 它在打开时取一次码，之后每按一次「重新取码」再取一次；一直开着时过期的码会翻成过期状态，而不会自己悄悄续期。
- **白名单按会话水位算，不按请求算。** `session.attachment.path` 要读完一条会话的整份持久存储才能算出白名单，在宿主当前最长的那条会话上（5680 条 entry、压缩后 6.0 MiB）解压要 40.8 ms、解压加解析要 108 ms，而这条路按桥自己的窗口一次要翻两页，每页都付一次。因此每条连接只记住最近四个会话的白名单，键是读它时的那个 `asOfSeq`，最久没用的先逐出：同一水位下的第二次请求不再翻页，而任何一条事件落盘都会推高水位、逼出一次重算。这不是图像字节的缓存——字节每次调用都从磁盘直取，与 `session.attachment` 完全一致。
- **`scripts/client.mjs` 是检查用的工具，不是客户端 SDK。** 它只按固定顺序跑一遍，不保存状态，也没有重连逻辑。
- **卡片自己的子帧在桌面端没有被拦。** 手机端把卡片里的嵌套 `<iframe>` 当作跨文档跳转一律拒绝；这里沙箱化的画框没有等价的拦截点，所以页面自己的子帧仍会渲染，只是每一帧都保持不透明源。
- **keyed 注册经由一条本地缝到达槽位。** 声明 `tool.call.toolview` 的那个 SDK 包不是本包的依赖，因此槽位是经窄化后的 `ctx.slots` 端口到达的，端口里镜像了 owner 的阶段联合；把那个包收作 devDependency 后，这条缝会被 SDK 自己的类型替掉。
- **只会发明文的客户端无法使用不可信公网入口。** 未实现外层 `aead.hi` / `aead.accept` / `aead.confirm` / `aead` 信封层的手机版本，在隧道与中继桥接连接上会收到 `aead-required` 拒绝；它仍可走回环或局域网直连（直连不强制 AEAD）。
- **公网手机客户端必须读 `#token=` 并拨干净路径。** 在手机端拨号 URL 里仍带 `?token=` 的公网连接会在 upgrade 处收到 HTTP `403`（中继桥接连接器侧表现为上游非 `101` 失败），而只靠 `Authorization: Bearer`、却不以 `tokenHash` 作 AEAD `secret` 的手机版本会落成未配对连接。iOS 客户端接入公网入口遵循四条规则：（1）解析扫码或粘贴的配对码时在本地同时接受 URL fragment 的 `#token=...`、`?token=` query 与裸 token；（2）连接公网 origin 前从 WebSocket URL 剥掉 query `token` 与 fragment，让请求路径为干净的 `/ios/v1` 且不附令牌 header；（3）首次配对时以 `secret = bootstrapToken` 发起 `aead.hi`，并在 AEAD 内发送 `pair.begin {token}` 与 `pair.finish`；（4）已配对设备重连时以 `secret = tokenHash(deviceToken)`（`sha256Hex(deviceToken)`）与 `rid = aeadRoutingId(secret)` 发起 `aead.hi`，`aead.confirm` 完成后 `hello` 即回 `auth: "paired"`。客户端还必须在 10 秒内完成 AEAD 握手，且不在公网 origin 上回退到 `?token=`；带 `?token=` 的局域网 `pairingUrl` 在局域网内拨号仍然可用。由于 `tokenHash` 的 `rid` 身份绑定同样覆盖 `direct` 与 `lan`，重启后客户端用 `secret = tokenHash(deviceToken)` 重连会认证为名册里同一台已持久化的设备，不受入口来源分类影响；待配对的 bootstrap token 仍只存于进程内存、重启即失效，这是有意设计。
- **系统横幅只显示静态应用名。** 因为推送载荷不含会话标题、工作区名与正文字段，系统横幅只显示 `DSH` 与类型/深链元数据，直到手机打开会话并经 AEAD 或直连会话拉取具体内容。
