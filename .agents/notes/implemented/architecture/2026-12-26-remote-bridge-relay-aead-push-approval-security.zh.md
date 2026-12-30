# Agent Note: dsh-remote-bridge 中继帧级 AEAD、推送最小化与审批默认拒绝的安全边界

Status: implemented

## Problem

`dsh-remote-bridge` 的协议 v1 是明文 JSON WebSocket 协议，其公网 origin 的外部反向代理（Cloudflare Worker、隧道边缘或自建中继桥）会终结 TLS。在本决策之前，P-256 配对只校验 ES256 挑战应答，公网一跳上的帧向中间人暴露明文会话内容、发言、审批与 bearer 凭据，没有计数器、重放窗口，也不防跨会话拼接。提醒推送携带会话标题、工作区短名与正文字段，`RelaySender` 还会把会话标题与工作区发给公网推送中继接口。审批处理在无配对手机在线、撤回、超时或 abort 后都会回退给下游应答链，使非在线或自动批准链可能返回 `allowed-once`、永久悬挂，或在调用方取消后再作答。

## Decision

三条边界同时成立，把 alma `shared/lib/relayE2E` 的中继 E2E 模型适配到本桥的协议 v1 方法与 P-256 配对：

1. **不可信公网中继入口强制帧级 AEAD。** `/ios/v1` 上的连接在 `WebSocketCarrier`（`src/host/websocket.ts`）挂传输层 responder 会话，由 `AeadSession`、`src/core/envelope.ts` 信封编解码与 `src/core/crypto.ts` 原语驱动。`src/host/edge-origin.ts` 用本进程随机生成的 `x-dsh-edge-token` 与 `x-dsh-edge-origin` header 把升级请求分类为 `direct`、`lan`、`tunnel` 或 `relay-bridge`，这些 header 由本进程自己的转发器（LAN 转发器、接入闸门、中继桥接连接器）写入并剥离入站客户端自带值。`tunnel` 与 `relay-bridge` 在任何协议明文之前必须完成 AEAD；`direct` 与 `lan` 允许明文，但客户端先发 `aead.hi` 即可协商 AEAD。在 `tunnel` 与 `relay-bridge` 升级请求上，`makeUpgradeHandler` 对任何携带 `token` 查询键的 URL（包括空值 `?token=`，由 `hasQueryToken` 检测，URL 解析失败时也按 fail-closed 处理）在 `serveUpgrade` 之前回 HTTP `403` 拒绝，不调用 `presentedTokenOf` 或 `roster.authenticate` 做身份判定，并向 `serveUpgrade` 传入 `resolveAeadAuth`。设置 `resolveAeadAuth` 后，`serveUpgrade` 把 `hub.attach` 推迟到 `WebSocketCarrier` 触发 `onAeadReady`（responder 验证 `ci` 通过）时才执行，并启动一个不阻退出（unref）的 `AEAD_HANDSHAKE_TIMEOUT_MS`（10 秒，可由 `aeadHandshakeTimeoutMs` 覆盖）定时器，超时未 ready 即以 `CLOSE_AEAD_POLICY`（`1008`）关闭 carrier；就绪前的套接字因此不占 hub 连接槽，也不启动心跳定时器。在 `direct` 与 `lan` 升级上，不走 AEAD 的连接仍由 `presentedTokenOf`（`Authorization: Bearer` 或 `?token=`）经 `roster.authenticate` 认证并在首条明文帧到达时以 `handoff.auth` 挂载；协商可选 AEAD 的 `direct`/`lan` 客户端也在 `ci` 确认时绑定经密钥确认的 `rid` 名册 `tokenHash`（见 [可选 AEAD `rid` 重连](../bug-fix/2026-12-27-remote-bridge-optional-aead-rid-reconnect.md)）。
2. **每方向独立的 P-256 ECDH + HKDF 密钥、计数器 nonce + AAD 与 ReplayWindow。** 发起方 `aead.hi` 携带单向路由标识 `rid = base64url(HKDF-SHA256(SHA-256(secret), <protocol>/routing, routing-id, 16))`、65 字节未压缩临时 P-256 公钥与 16 字节 nonce。宿主按 `rid` 非消耗匹配未过期的待配对 bootstrap token（`PairingService.secretForRoutingId`）或已配对设备 token 哈希（`DeviceRoster.tokenHashes()`），以 `SHA-256(secret)` 为 salt、协议标签 + 双方临时公钥 + 双方 nonce 的 transcript 哈希为上下文，经 HKDF-SHA256 导出 `c2s` 与 `s2c` AES-256-GCM 密钥及域分离确认标签 `confirmResponder` 与 `confirmInitiator`。首次配对时 `secret` 是 256 位 bootstrap token；已配对设备重连时 `secret` 是 `sha256Hex(deviceToken)`（名册存储的 `tokenHash`）。两个确认标签都经常量时间比对通过后双方才进入 ready。密封帧是外层 JSON 文本信封 `{"t":"aead","d":...}`，封装 `version(1) || counter(8 字节大端) || ciphertext || tag(16)`。Nonce 按方向密钥由计数器导出，AAD 绑定协议标签、transcript 哈希、方向字节与计数器。接收方维护 1024 项滑动 `ReplayWindow`，且只在 GCM 认证通过后推进窗口：重放帧与过时序号直接丢弃计数、不断开连接；认证失败或版本非法的新帧、以及就绪后注入的明文帧以 WebSocket 码 `1008` 关闭。密封流量绕过 deflate 压缩。在公网入口，`rid` 解析出的 secret 同时绑定连接身份：`createAeadSecretLookup` 包装 `createAeadSecretResolver`，对命中名册 `tokenHash` 的 secret 再经 `DeviceRoster.deviceForTokenHash`（32 字节十六进制常量时间比较）取回对应名册行，于是 `makeUpgradeHandler` 里的闭包在 `ci` 验证通过后向 `resolveAeadAuth` 提供该行的 `deviceId`；bootstrap token secret 不对应任何名册行，`auth` 保持未定义。就绪后 `hello`、`pair.begin` 与 P-256 ES256 `pair.finish` 都在 AEAD 内执行，一次性 bootstrap token 仍由内部 `pair.begin` 消耗。

公网与局域网 bootstrap 链接把一次性 token 放在 URL 的不同位置。`makePairTokenHandler` 计算 `onLan = isLanOrigin(discovered.origin, discovered.source)` 并调用 `pairingDialUrlOf(origin, token, { fragmentToken: !onLan })`：公网 origin 生成 `<ws(s)>://<host>/ios/v1#token=<token>`（query 为空串），局域网 origin 保持 `ws://<host>/ios/v1?token=<token>`，本机 `url` 保持 `ws://<loopbackHost>/ios/v1?token=<token>`。Fragment 从不进入 HTTP 请求行，因此公网 `pairingUrl` 里的 bootstrap token 不会到达 TLS 终结点。局域网链接保留 `?token=`，是因为 `lan` 转发器链路前方没有不可信的 TLS 终结中继，且分享面板客户端无法设置 `Authorization` header；回环 `url` 保留 query 形式，是因为签发路由本身已由 socket 回环加 `Host` 回环双重门禁保护，且面向本机操作者。`PairPanel` 原样编码 `pairingUrl`（无地址时退回裸 `token`），`readPairToken` 的 `wss?:\/\/\S+` 校验天然覆盖带 fragment 的地址，无需改动。
3. **推送最小化到 id 与类型。** `buildPushNotification`（`src/core/push.ts`）只产出 `aps.alert.title = 'DSH'`（无 `body` 键）、`sound: 'default'`、审批事件的静态 `category`、会话 id `s`、事件类型 `st` 与由 `s` 派生的深链 `url`。工作区名（`w`）与会话标题不再进入载荷，`PushNotifierOptions` 移除 `titles`，`noteSessions` 仅作为连接分发兼容用的空方法保留。`buildRelayNotification`（`src/host/relay.ts`）向推送中继只 POST `{event, sessionId}`。直连 `ApnsSender` 序列化同一份最小化 `PushNotification`。锁屏 Live Activity 的 `content-state` 是另一份冻结契约，保持不变。
4. **审批无在线应答端默认拒绝。** `ApprovalRegistry.open` 在保留旧 `answer` Promise 的同时返回带类型的 `settlement` Promise（`decision`、`released`、`timeout`、`abandoned`、`aborted`），信号在打开时已 abort 则立即返回 `aborted` 结算且不登记定时器。`BridgeHub.approve`（`src/core/hub.ts`）对预先 abort 的信号返回 `cancelled`；无配对手机在线且无在线浏览器应答端（`gateway.hasLiveClient()`）时立即返回 `rejected` 且不调用 `next()`；手机明确作答直接返回其 `decision`；abort 返回 `cancelled` 且不等待面板链；超时、撤回或断开时，除非仍有在线浏览器应答端可用其受 signal 约束的链完成，否则立即返回 `rejected`。链返回值做词汇表校验，异常归一为 `unavailable`。

5. **撤回仍在等待的桌面卡，不取消回合。** 提问和审批被认领后，仍然只调用一次 `next()`。Cordis 沿用同一请求，网关异步读取它。下游应答链在返回前借用单卡信号，同时受原请求生命周期约束。手机先答只取消这条支路，网关随即撤回对应的桌面事件。断线后若交还桌面，保留这条支路。

## 威胁模型与不可协商原则

- 公网中继运营者、Cloudflare 边缘与推送中继都在内容与内层凭据的信任边界之外：在它们那里终结 TLS 只保护传输链路，不向中间人保密。
- 不可信公网入口不做静默降级：`tunnel` 或 `relay-bridge` 来源的连接在 AEAD 就绪前不分发任何协议明文，就绪后也不接受明文。
- 先确认密钥再交付明文：错误的盐密钥或替换临时公钥的主动 MITM 会让 `cr` 或 `ci` 校验失败，绝不交付内层明文。
- 公网升级凭据不进入 HTTP 请求行与 header：公网配对密钥只放在 URL fragment 里由手机本地解析，公网升级拒绝 `token` 查询键，公网入口的 `deviceId` 只绑定到由 `rid` 解析并经密钥确认的 AEAD secret，绝不绑定到 TLS 终结者可以注入或在不同套接字间调包的 `Authorization` header 或 query 值。
- 重放旧密文不能成为远程关停开关：重放与过时帧只丢弃不拆健康会话，未认证的新密文才关闭连接。
- 推送是唤醒指针而非内容通道：敏感详情由设备通过自己的会话连接按需拉取。
- 缺失或离线的应答端永远不等于同意，调用方 abort 永远不能转成迟到的放行。

## Alternatives considered

**只在 `core/connection.ts` 内、`pair.finish` 之后做 AEAD。** 否决：`connection.ts` 在 `BridgeTransport` 之上，压缩、传输重放与配对前明文已经跨过中继；而且明文跑完 `pair.begin` 与 `pair.finish` 再加密，会在握手本身把 bootstrap token、公钥与签名暴露给中继。把 `AeadSession` 放进 `WebSocketCarrier` 能把包括配对在内的整个协议 v1 面全部密封。

**只靠 TLS 加 bearer token 或配对 nonce 签名。** 否决：公网反代终结 TLS，链路加密对中继运营者不保密；ES256 验签只在配对时向宿主证明设备身份，不给后续帧带来密钥协商机密性，也不能阻止中间人在传输中改帧。

**只在直连 APNs 路径保留标题与工作区。** 否决：APNs 与苹果推送基础设施同样是第三方推送链路，同一个通知对象同时流向直连与 relay 两个发送器；统一最小 id/kind 载荷去掉对当前发送器配置的依赖。

**手机超时或断开时返回 `unavailable` 或继续委托 `next()`。** 否决：撤回后委托无界 `next()` 在无浏览器应答端时可能悬挂，也可能收下迟到或非在线链给出的 `allowed-once`。显式 `rejected` 让拒绝决定直接落地，不受下游回退影响。

**公网配对 URL 只放 `rid`（`#rid=` 或 `?rid=`）。** 否决：刚扫码的新手机既没有 bootstrap token 也没有派生密钥。`rid` 是 `SHA-256(token)` 的单向 HKDF，既反推不出 ECDH 密钥派生盐 `SHA-256(secret)` 所需的 `token`，也无法让手机发出 `pair.begin {token}` 消耗一次性票据。Fragment `#token=` 把密钥本体交给手机，同时不进入 HTTP 请求行。

**公网升级忽略 `?token=` 而不是回 HTTP 403，或只拒 bootstrap 查询 token。** 否决：静默忽略仍会诱导客户端把密钥写进 TLS 终结点与访问日志；而且若旧客户端同时发 `aead.hi`（`rid = aeadRoutingId(token)`），带 `?token=` 的 URL 依然能完成配对，无法实现「旧式 `?token=` 公网握手确定性被拒」。若保留设备令牌 `?token=`，原始 `deviceToken` 仍会暴露给中继日志，URL query 也会继续充当 `rid` 之外的第二身份载体。在 `hub.attach` 之前对所有 `token` 查询键统一回 `403` 语义明确、不消耗任何票据，并强制升级后的客户端走 fragment 传递与 `rid` 绑定的 AEAD。

**只丢弃迟到的答案，或直接取消智能体。** 前者保住了判决，却留下仍能操作的桌面卡。取消父信号又会打断正在执行的任务和无关提问。

## Testing

`tests/crypto.spec.ts` 用固定种子性质测试覆盖 ECDH 一致性、非法点拒绝、盐/nonce/transcript 分离、计数器唯一性、密文/标签/计数器篡改且不污染窗口、重放、滑动窗口过时边界与跨会话/跨方向拼接。`tests/relay-aead.spec.ts` 与 `tests/plugin.spec.ts` 覆盖握手 MITM 拒绝、真实 carrier 重放/过时/篡改处置、AEAD 内完整 P-256 配对与线上不可见性、用 `tokenHash` 重连、公网入口明文拒绝、伪造边缘 header 拒绝与真实 ingress gate 来源打标。`tests/pair-token.spec.ts` 与 `tests/client-pair-token.spec.ts` 钉住公网 `pairingUrl` 的 fragment 形式（query 为空、`token` 只出现在 `#` 之后）以及局域网与回环 `?token=` 链接保持不变、客户端正常解析。`tests/public-url-token.spec.ts` 用真实回环 TCP 与真实 ingress gate 驱动挂载后的插件：公网 `pairingUrl` 带 `#token=` 而到达宿主的 HTTP 请求行是干净的 `/ios/v1`；`tunnel` 与 `relay-bridge` 两侧的旧式 `?token=`（bootstrap、设备令牌、空值、重复键、bearer 加 query）都收到 HTTP `403` 而非 `101`，且 bootstrap token 未被消耗；干净路径的 `rid` AEAD 完成内部 P-256 配对，在 `pair.finish` 前 `session.list` 回 `unpaired`，外层帧不含任何密钥；仅凭 `tokenHash(deviceToken)` 的 `rid` 重连即可让 `hello` 回 `auth: "paired"`；不匹配的 `Authorization` bearer 不能改绑会话（通过 `devices.json` 中 canary `push.register` 落点验证），未知 `rid` 即使有合法 bearer 也以 `handshake-failed` 与 `1008` fail-closed；回环 `?token=` 在伪造边缘 header 下仍正常；fake timers 证明 10 秒就绪期限触发 `1008` 关闭且 `hub.attach` 调用次数为零。`tests/push.spec.ts`、`tests/relay.spec.ts` 与 `tests/offline-claim.spec.ts` 断言直连与 relay 两个发送器的最小载荷。`tests/approvals.spec.ts` 与 `tests/hub.spec.ts` 覆盖无在线端拒绝且不调用自动批准或悬挂链、超时后的迟到放行无效、abort 与预先 abort 信号的取消及结算原因。

`tests/questions.spec.ts` 和 `tests/approvals.spec.ts` 的手机先答用例覆盖限时与阻塞式提问、同回合多张卡片的隔离，以及没有父信号的审批。

## Consequences

- 经公网隧道或中继桥接连接器拨号的客户端必须实现外层 `aead.hi` / `aead.accept` / `aead.confirm` / `aead` 信封协议，公网 origin 上的手机客户端还必须把 URL 载体与 `rid` 绑定的 AEAD 配套使用。旧版手机构建要恢复公网连接需配合四处改动：（1）解析配对码时在本地同时接受新的 `#token=` fragment、传统 `?token=` query 与裸 token；（2）打开 WebSocket 前剥掉 `token` query 项与 fragment，让公网拨号 URL 为干净的 `wss://<host>/ios/v1`，不带 `?token=`（带 `?token=` 会在 upgrade 处收到 HTTP `403`，经中继桥接连接器表现为非 `101`/`ws-fail`），也不需要 `Authorization` 令牌 header；（3）首次配对以 `secret = bootstrapToken`、`rid = aeadRoutingId(bootstrapToken)` 发起 `aead.hi`，并在 30 秒 token 有效期内于 AEAD 内发送 `pair.begin {token}` 与 ES256 `pair.finish`；（4）已配对设备重连以 `secret = tokenHash(deviceToken)`（`sha256Hex(deviceToken)`）与 `rid = aeadRoutingId(secret)` 发起 `aead.hi`——公网入口的 `Authorization: Bearer` 不参与身份绑定，因此只靠 header/query bearer、不用 `tokenHash` 作 AEAD secret 的旧重连会变成未配对连接，直到改用 `tokenHash` 作为 AEAD secret。公网客户端还必须在 10 秒内（`AEAD_HANDSHAKE_TIMEOUT_MS`）完成 AEAD 密钥确认，否则以 `1008` 关闭。回环与局域网直连完全不变，包括 `direct`/`lan` 升级上的 `?token=` 与局域网 `pairingUrl` 链接。
- 在公网 origin 上，bootstrap token、设备令牌与 `tokenHash` 都不会出现在 URL query、线上 URL fragment 或 HTTP header 里：fragment 不离开手机进入 HTTP，`?token=` 在 upgrade 处被拒，重连密钥只存在于 AEAD 密钥协商内部（`rid` 只暴露单向路由标识）。宿主对 `rid` 的查找按每条 `aead.hi` 扫描待配对 token 与名册哈希一次，开销受名册规模约束、只是线性的小额 HKDF 计算；`deviceForTokenHash` 只在命中 `tokenHash` 后再做一次常量时间名册哈希扫描。把身份绑到 AEAD secret 还消除了 TLS 终结中间人跨套接字调换 `Authorization` header 以混淆设备身份的可能。
- 推送横幅按设计失去会话标题与正文，客户端需在打开时拉取内容。
- 手机在线时桌面与手机审批卡仍共享同一问题；无在线浏览器应答端时的撤回变成立即拒绝而非静默委托。
- 相关笔记：[relay transport v2](../../proposed/architecture/2026-10-23-relay-bridge-transport.md)、[self-hosted relay meeting point](../../proposed/architecture/2026-11-01-selfhosted-relay-meeting-point.md) 与 [可选 AEAD `rid` 重连](../bug-fix/2026-12-27-remote-bridge-optional-aead-rid-reconnect.md)。
