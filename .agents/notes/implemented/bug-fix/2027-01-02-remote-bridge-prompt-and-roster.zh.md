# Agent Note: Bounded mobile prompt decoding and restored run titles

Status: implemented

## Problem

移动端多图请求引起的桌面异常指向密封信封解码器中的 base64url 正则，同步异常会逸出套接字回调。另一个问题是已恢复的子代理在实时标题服务中可能没有名字，但名册投影中仍有创建标签。

## Decision

密封帧和[分片重组](../architecture/2027-01-01-remote-bridge-encrypted-frame-packets.zh.md)统一采用解码后精确重编码比对，不对整条大消息运行重复正则。解码异常只让当前连接按固定策略错误关闭，帧上限、鉴权和重放处理不变。

投影标题和已缓存的会话名优先。只有明确属于子代理且具备父链接的行，才允许在缺少名字时取自身描述标签或对应父目录项作为名册标题。每份名册只构建一次目录索引，不跨父会话按裸子 ID 取值。

## Alternatives considered

增大栈或更改帧上限无法消除出错的操作。只用宽松解码器则会接纳非规范输入。

为查标题逐一跟随子会话会增加订阅与流量，名册已有所需事实。

## Consequences

不增改方法与能力。中继测试覆盖同一连接多图请求后继续心跳，以及非规范编码拒绝；名册测试区分重命名、冷子会话、错误父级与普通分叉。
