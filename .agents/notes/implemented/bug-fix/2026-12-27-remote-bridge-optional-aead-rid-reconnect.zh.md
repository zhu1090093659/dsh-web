# Agent Note: direct 与 LAN 可选 AEAD 下的 `tokenHash` `rid` 重连身份绑定

Status: implemented

## Problem

`dsh-web` 重启后，已登记的 iOS 设备按文档约定的 AEAD secret `secret = tokenHash(deviceToken)` 与 `rid = aeadRoutingId(secret)` 重连，只要它的 WebSocket upgrade 被归类为 `direct` 或 `lan`（而非 `tunnel` 或 `relay-bridge`），就可能落成 `unpaired`。`makeUpgradeHandler`（`packages/dsh-remote-bridge/src/index.ts`）只在不可信公网入口向 `serveUpgrade` 传入 `resolveAeadAuth`；在 `direct`/`lan` 上它立即用 `presentedTokenOf(req)`（`Authorization: Bearer` 或 `?token=`）挂载连接。因此，走干净 `/ios/v1` 路径、不带 query 或 header 令牌的 AEAD 客户端挂载时 `auth` 为 `undefined`：`hello` 回 `auth: "unpaired"`，后续方法一律被拒 `unpaired`，手机于是认定本地持久凭据失效并要求重新扫码——尽管 `devices.json` 里这台设备的 `tokenHash` 行一直都在。

两类实际路径都会踩进这个缺口：（1）手机按 URL hostname 判定的「公网 AEAD origin」与宿主按边缘 marker 判定的 `direct`/`lan` 分类不一致（例如 URL 直接到达回环 webServer，或 LAN 转发器 origin 落在客户端私网 IP 字面量白名单之外）；（2）任何客户端在回环或 LAN 上按文档的 `tokenHash` `rid` 规则重连，而不是发 `Bearer`/`?token=`。

## Decision

`direct` 与 `lan` 继续保持 AEAD 可选、`Authorization: Bearer` 与 `?token=` 兼容且不强制 AEAD；`makeUpgradeHandler` 现在在这些来源也传入基于 `createAeadSecretLookup` 的 `resolveAeadAuth`，`serveUpgrade`（`packages/dsh-remote-bridge/src/host/websocket.ts`）按 `aead.required` 区分处理 `resolveAeadAuth`：

1. **公网强制入口（`aead.required: true`，来源 `tunnel` 与 `relay-bridge`）保持不变。** `hub.attach` 推迟到 `ci` 确认之后，`resolveAeadAuth` 从 `rid` 解析出的名册 `tokenHash` 给出 `{ deviceId }`（绝不取 `Authorization` 或 query）；未完成确认的连接在 `AEAD_HANDSHAKE_TIMEOUT_MS`（10 秒，可用 `aeadHandshakeTimeoutMs` 覆盖）到达时以 `1008` 关闭且从不挂载。公网 `?token=` 升级仍在 `serveUpgrade` 之前回 HTTP `403`。
2. **可选入口（`aead.required: false`）按先发生的传输方式只挂载一次。** 客户端先发 `aead.hi` 时，连接在 `ci` 确认时以 `resolveAeadAuth() ?? handoff.auth` 挂载：绑定到密钥已确认 AEAD 会话的 `tokenHash` `rid` 给出已登记设备的 `deviceId`，bootstrap token 的 `rid`（无对应名册行）回退到升级时的 Bearer/query 身份。若 AEAD 就绪前先到达明文协议帧，`carrier.onMessage` 立即以 `handoff.auth` 挂载（query/bearer 身份或未配对身份），因此明文 `hello`、`pair.begin`/`pair.finish` 与 `?token=` 客户端永远不必等待或遭受 AEAD 超时关闭。`direct`/`lan` 可选连接不启动 10 秒 AEAD 计时器；`attach` 幂等守卫与单一的 `carrier.onMessage` 监听保证即使 `aead.confirm` 与密封 `hello` 在同一个 TCP chunk 到达也至多执行一次 `hub.attach`。
3. **Bootstrap token 与 nonce 仍只存于进程内存。** `PairingService` 及其 30 秒一次性 token 和 nonce 不变：重启 `dsh-web` 仍按设计作废未使用的配对码。跨重启保留的只有已签发的设备凭据（`remote-bridge/devices.json` 中的 `tokenHash` 行），且现在在所有入口分类下都能一致解析。

签名 TCP 目录只在设备绑定的 AEAD 确认完成且双方声明 `transport.p2p.v1` 和 `transport.routes.v1` 时开放。即使在已加密的配对码连接上，升级请求 Bearer 兜底身份也不足以取得目录。使用带内目录而不是把只允许 WSEC 的 `transport.rendezvous.v1` 读取凭据塞进文本通道。公网码可附带真实监听的私网地址提示；提示不承担鉴权。局域网发现和网关映射分别显式开启。映射端口须独立终结 TLS 并强制 AEAD，不转发管理网页端口。

进一步可选的 `transport.bond.v1` 只接受同一已确认设备通道上的请求。每个 AEAD 会话用单独的随机包密钥，独立区域节点只看到不透明包与分离的短期会合凭据，不接触设备令牌。物理 WebSocket 失效时，仍有已验证路径就能保留原连接的业务归属；策略关闭、吊销与销毁仍会终止。这样避免每条路径各建立业务写者，也无需在重连后重放应用调用。

直连 QUIC 只承载同一已确认的 AEAD 会话，不建立第二个写者。宿主明确配置的同机子进程只监听 UDP，使用 TLS 1.3 与 `whale-v1` 或 HTTP/3 全双工流，按连接分配临时槽。监听端未通过校验或退出后不能发放新槽。控制口不暴露到网络，不允许降级到 HTTP/2，避免把区域 HTTPS 当成真正直连。

加密中继上的活动写者可在没有区域、证书或固定监听器的情况下通过 `transport.bond.v1` 协商 `transport.auto-direct.v1`。签名目录允许为空。临时槽和地址由已配对的加密通道交换，二维码和 STUN 都不是对端的身份证明。同网段私网 IPv4 必须先验证首个探测包；公网 IPv6 和 IPv4 双向对拨，后者先在同一套接字向 `stun.cloudflare.com:3478` 发送匿名 Binding。受限分片只还原完整的认证包，不引入第二个写者或授权新的 RPC。保留原中继。

用户可用 `DSH_REMOTE_AUTO_DIRECT=lan` 限制到局域网，或用 `off` 关闭。默认 `all` 在需要 IPv4 观测时向 STUN 服务暴露源 IP、端口与随机事务标识，不发送凭据或业务。限制观测器、端点、预算和探测时长，避免接受对端指定的任意域名或本地目标。

UDP 的探测应答不是唯一的活性证据。首次往返验证后，同一条路径上未补送包的新鲜认证收据也可续活。排除重复、过晚和归属不明的样本，避免迟到应答或其他路径的补送掩盖死链。按平滑往返时间和偏差设定有界补送时限，多次探测未得到回应后才降低 UDP 优先级；原路径健康时，小密文包可在切线前原路补一次，每个时钟周期最多四个。不会新增报文类型、凭据或业务调用。

## Testing

`packages/dsh-remote-bridge/tests/aead-reconnect-restart.spec.ts` 在临时 `DSH_HOME` 上，用真实回环 TCP、真实 `LanForwarder` 和真实 ingress gate 驱动挂载后的插件。测试先在进程 1 中配对一台设备，关闭并在同一 `DSH_HOME` 上以进程 2 重新挂载，断言在干净 URL 上用 `tokenHash(deviceToken)` 通过 `direct`、`lan` 和公网 gate 重连时，`hello` 回 `auth: "paired"` 且 `session.list` 成功。测试同时钉住：重启后 `?token=` 与 Bearer `deviceToken` 仍然可用、bootstrap secret 的 AEAD 回退到升级时的 Bearer 身份、未配对的明文请求收到 `unpaired` 拒绝且套接字不被关闭、LAN 可选 AEAD 内可完成 bootstrap 配对、confirm 加密封 hello 单 chunk 到达时恰好以名册 `deviceId` 挂载一次、以及公网未知 `rid` 即使带有效 Bearer 也回 `1008` 且无任何内层应答。

## Alternatives considered

**把 `PairingService` 的 bootstrap token 持久化到磁盘。** 否决：一次性 bootstrap token 有意只存于内存，使宿主重启能作废未扫码的配对码；而已登记手机本就持有 `deviceToken`。持久化 bootstrap 密钥只会扩大暴露面，并不能解决 `unpaired` 重连。

**在公网入口重新放开 `?token=` 或 `Authorization`。** 否决：这会推翻 [relay AEAD security](../architecture/2026-12-26-remote-bridge-relay-aead-push-approval-security.md) 的安全决策，把设备令牌暴露给终结 TLS 的中继。公网入口规则保持不动。

**在 `direct`/`lan` 上强制 AEAD，或把所有 `direct`/`lan` 挂载都推迟并加 10 秒计时器。** 否决：这会打断明文回环与 LAN 客户端、`?token=` 分享链接和明文 `pair.begin`。按首个传输形态（`aead.hi` 或首条明文帧）决定挂载时机，才能既保留明文即时挂载又保证 AEAD 身份经密钥确认。

**用临时自签名证书并把自动传输称为 QUIC。** 这会削弱系统 HTTP/3 客户端的信任校验。UDP 使用已有的 AEAD 会话，原生 QUIC 仍保留独立的 TLS 要求。

## Consequences

- 已登记手机用 `tokenHash(deviceToken)` AEAD `rid` 重连时，无论在 `direct`、`lan` 还是公网入口，`dsh-web` 重启后都能得到 `auth: "paired"`，无需 query 令牌或 `Authorization` header。
- `direct`/`lan` 明文连接上的 header/query `deviceToken` 认证行为完全不变；在 `direct`/`lan` AEAD 连接上，匹配到名册的 `tokenHash` `rid` 优先，未匹配时回退到 `handoff.auth`。
- 运行中的 `dsh web` 需要由用户重启后才会加载重编后的宿主 bundle（`lib/`）；本次改动不重启任何运行中的服务。
- 相关笔记：[dsh-remote-bridge relay AEAD 安全](../architecture/2026-12-26-remote-bridge-relay-aead-push-approval-security.md)。
