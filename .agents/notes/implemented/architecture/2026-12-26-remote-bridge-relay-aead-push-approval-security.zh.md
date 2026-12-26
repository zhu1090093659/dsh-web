# Agent Note: dsh-remote-bridge 中继帧级 AEAD、推送最小化与审批默认拒绝的安全边界

Status: implemented

## Problem

`dsh-remote-bridge` 的协议 v1 是明文 JSON WebSocket 协议，其公网 origin 的外部反向代理（Cloudflare Worker、隧道边缘或自建中继桥）会终结 TLS。在本决策之前，P-256 配对只校验 ES256 挑战应答，公网一跳上的帧向中间人暴露明文会话内容、发言、审批与 bearer 凭据，没有计数器、重放窗口，也不防跨会话拼接。提醒推送携带会话标题、工作区短名与正文字段，`RelaySender` 还会把会话标题与工作区发给公网推送中继接口。审批处理在无配对手机在线、撤回、超时或 abort 后都会回退给下游应答链，使非在线或自动批准链可能返回 `allowed-once`、永久悬挂，或在调用方取消后再作答。

## Decision

三条边界同时成立，把 alma `shared/lib/relayE2E` 的中继 E2E 模型适配到本桥的协议 v1 方法与 P-256 配对：

1. **不可信公网中继入口强制帧级 AEAD。** `/ios/v1` 上的连接在 `WebSocketCarrier`（`src/host/websocket.ts`）挂传输层 responder 会话，由 `AeadSession`、`src/core/envelope.ts` 信封编解码与 `src/core/crypto.ts` 原语驱动。`src/host/edge-origin.ts` 用本进程随机生成的 `x-dsh-edge-token` 与 `x-dsh-edge-origin` header 把升级请求分类为 `direct`、`lan`、`tunnel` 或 `relay-bridge`，这些 header 由本进程自己的转发器（LAN 转发器、接入闸门、中继桥接连接器）写入并剥离入站客户端自带值。`tunnel` 与 `relay-bridge` 在任何协议明文之前必须完成 AEAD；`direct` 与 `lan` 允许明文，但客户端先发 `aead.hi` 即可协商 AEAD。
2. **每方向独立的 P-256 ECDH + HKDF 密钥、计数器 nonce + AAD 与 ReplayWindow。** 发起方 `aead.hi` 携带单向路由标识 `rid = base64url(HKDF-SHA256(SHA-256(secret), <protocol>/routing, routing-id, 16))`、65 字节未压缩临时 P-256 公钥与 16 字节 nonce。宿主按 `rid` 非消耗匹配未过期的待配对 bootstrap token（`PairingService.secretForRoutingId`）或已配对设备 token 哈希（`DeviceRoster.tokenHashes()`），以 `SHA-256(secret)` 为 salt、协议标签 + 双方临时公钥 + 双方 nonce 的 transcript 哈希为上下文，经 HKDF-SHA256 导出 `c2s` 与 `s2c` AES-256-GCM 密钥及域分离确认标签 `confirmResponder` 与 `confirmInitiator`。首次配对时 `secret` 是 256 位 bootstrap token；已配对设备重连时 `secret` 是 `sha256Hex(deviceToken)`（名册存储的 `tokenHash`）。两个确认标签都经常量时间比对通过后双方才进入 ready。密封帧是外层 JSON 文本信封 `{"t":"aead","d":...}`，封装 `version(1) || counter(8 字节大端) || ciphertext || tag(16)`。Nonce 按方向密钥由计数器导出，AAD 绑定协议标签、transcript 哈希、方向字节与计数器。接收方维护 1024 项滑动 `ReplayWindow`，且只在 GCM 认证通过后推进窗口：重放帧与过时序号直接丢弃计数、不断开连接；认证失败或版本非法的新帧、以及就绪后注入的明文帧以 WebSocket 码 `1008` 关闭。密封流量绕过 deflate 压缩。就绪后 `hello`、`pair.begin` 与 P-256 ES256 `pair.finish` 都在 AEAD 内执行，一次性 bootstrap token 仍由内部 `pair.begin` 消耗。
3. **推送最小化到 id 与类型。** `buildPushNotification`（`src/core/push.ts`）只产出 `aps.alert.title = 'DSH'`（无 `body` 键）、`sound: 'default'`、审批事件的静态 `category`、会话 id `s`、事件类型 `st` 与由 `s` 派生的深链 `url`。工作区名（`w`）与会话标题不再进入载荷，`PushNotifierOptions` 移除 `titles`，`noteSessions` 仅作为连接分发兼容用的空方法保留。`buildRelayNotification`（`src/host/relay.ts`）向推送中继只 POST `{event, sessionId}`。直连 `ApnsSender` 序列化同一份最小化 `PushNotification`。锁屏 Live Activity 的 `content-state` 是另一份冻结契约，保持不变。
4. **审批无在线应答端默认拒绝。** `ApprovalRegistry.open` 在保留旧 `answer` Promise 的同时返回带类型的 `settlement` Promise（`decision`、`released`、`timeout`、`abandoned`、`aborted`），信号在打开时已 abort 则立即返回 `aborted` 结算且不登记定时器。`BridgeHub.approve`（`src/core/hub.ts`）对预先 abort 的信号返回 `cancelled`；无配对手机在线且无在线浏览器应答端（`gateway.hasLiveClient()`）时立即返回 `rejected` 且不调用 `next()`；手机明确作答直接返回其 `decision`；abort 返回 `cancelled` 且不等待面板链；超时、撤回或断开时，除非仍有在线浏览器应答端可用其受 signal 约束的链完成，否则立即返回 `rejected`。链返回值做词汇表校验，异常归一为 `unavailable`。

## 威胁模型与不可协商原则

- 公网中继运营者、Cloudflare 边缘与推送中继都在内容与内层凭据的信任边界之外：在它们那里终结 TLS 只保护传输链路，不向中间人保密。
- 不可信公网入口不做静默降级：`tunnel` 或 `relay-bridge` 来源的连接在 AEAD 就绪前不分发任何协议明文，就绪后也不接受明文。
- 先确认密钥再交付明文：错误的盐密钥或替换临时公钥的主动 MITM 会让 `cr` 或 `ci` 校验失败，绝不交付内层明文。
- 重放旧密文不能成为远程关停开关：重放与过时帧只丢弃不拆健康会话，未认证的新密文才关闭连接。
- 推送是唤醒指针而非内容通道：敏感详情由设备通过自己的会话连接按需拉取。
- 缺失或离线的应答端永远不等于同意，调用方 abort 永远不能转成迟到的放行。

## Alternatives considered

**只在 `core/connection.ts` 内、`pair.finish` 之后做 AEAD。** 否决：`connection.ts` 在 `BridgeTransport` 之上，压缩、传输重放与配对前明文已经跨过中继；而且明文跑完 `pair.begin` 与 `pair.finish` 再加密，会在握手本身把 bootstrap token、公钥与签名暴露给中继。把 `AeadSession` 放进 `WebSocketCarrier` 能把包括配对在内的整个协议 v1 面全部密封。

**只靠 TLS 加 bearer token 或配对 nonce 签名。** 否决：公网反代终结 TLS，链路加密对中继运营者不保密；ES256 验签只在配对时向宿主证明设备身份，不给后续帧带来密钥协商机密性，也不能阻止中间人在传输中改帧。

**只在直连 APNs 路径保留标题与工作区。** 否决：APNs 与苹果推送基础设施同样是第三方推送链路，同一个通知对象同时流向直连与 relay 两个发送器；统一最小 id/kind 载荷去掉对当前发送器配置的依赖。

**手机超时或断开时返回 `unavailable` 或继续委托 `next()`。** 否决：撤回后委托无界 `next()` 在无浏览器应答端时可能悬挂，也可能收下迟到或非在线链给出的 `allowed-once`。显式 `rejected` 让拒绝决定直接落地，不受下游回退影响。

## Testing

`tests/crypto.spec.ts` 用固定种子性质测试覆盖 ECDH 一致性、非法点拒绝、盐/nonce/transcript 分离、计数器唯一性、密文/标签/计数器篡改且不污染窗口、重放、滑动窗口过时边界与跨会话/跨方向拼接。`tests/relay-aead.spec.ts` 与 `tests/plugin.spec.ts` 覆盖握手 MITM 拒绝、真实 carrier 重放/过时/篡改处置、AEAD 内完整 P-256 配对与线上不可见性、用 `tokenHash` 重连、公网入口明文拒绝、伪造边缘 header 拒绝与真实 ingress gate 来源打标。`tests/push.spec.ts`、`tests/relay.spec.ts` 与 `tests/offline-claim.spec.ts` 断言直连与 relay 两个发送器的最小载荷。`tests/approvals.spec.ts` 与 `tests/hub.spec.ts` 覆盖无在线端拒绝且不调用自动批准或悬挂链、超时后的迟到放行无效、abort 与预先 abort 信号的取消及结算原因。

## Consequences

- 经公网隧道或中继桥接连接器拨号的客户端必须实现外层 `aead.hi` / `aead.accept` / `aead.confirm` / `aead` 信封协议；未升级的旧版纯明文手机构建在公网中继路由上会被拒，回环与局域网直连保持不变。
- 若客户端在 HTTP upgrade 处带了 header 或 query token，终结 TLS 的中间人仍能看到那一段，但 AEAD 内层流量从不需要它明文出现，`rid` 只暴露单向路由标识。宿主对 `rid` 的查找按每条 `aead.hi` 扫描待配对 token 与名册哈希，开销受名册规模约束、只是线性的小额 HKDF 计算。
- 推送横幅按设计失去会话标题与正文，客户端需在打开时拉取内容。
- 手机在线时桌面与手机审批卡仍共享同一问题；无在线浏览器应答端时的撤回变成立即拒绝而非静默委托。
- 相关笔记：[relay transport v2](../../proposed/architecture/2026-10-23-relay-bridge-transport.md) 与 [self-hosted relay meeting point](../../proposed/architecture/2026-11-01-selfhosted-relay-meeting-point.md)。
