# Agent Note: 终端标签关闭探测跨视图存活且不遗留无主 Host 会话

Status: implemented

## Problem

审计第 5 节在 PanelController 与 TerminalTab.tsx 上实测复现了三个可重现的关闭反例（C-18、C-19、C-20）：

- C-18：切面板触发 api.attachTerminal 重连时 tab.status 仍为 'connected' 且保留旧 sessionId S1。此时关闭标签进入前台绑定分支，因 tab.status !== 'connecting' 走 connection.close()；而 terminalSocket 的 close() 只在 socket.readyState 为 WebSocket.OPEN 时才 sendFrame，未 OPEN 的 attach socket 只关了本地连接，close 帧没到 Host，UI 标签却没了，Host 上 PTY S1 成孤儿。
- C-19：在途关闭防重放在 TerminalTab.tsx 组件局部的 closingRef（useRef）里，违背包规则「切面板时组件局部 state 会丢失」。切面板卸载前发起的后台关闭探测对新挂载视图不可见；切回前台再关闭时绕过防重立即删标签，随后旧探测失败时标签已不存在，无处写 closeError，Host 会话仍活着。
- C-20：迟到的失败关闭探测无条件调用 markTerminalCloseFailed，不校验尝试 token、sessionId 或标签当前状态，导致 exitTerminalTab 已清除的 closeError（或属于旧 sessionId 的 closeError）被重新写回已退出的标签。

## Decision

把 close 探测生命周期上移到 PanelController 管理，只在关闭被证明送达时移除标签：

- PanelController.requestTerminalClose(id, closeHostSession) 用 terminalCloseAttempts: Map<tabId, { token, sessionId, promise }> 记录探测；同一 tab 的并发调用 join 并返回完全相同的 promise，不启动第二次 api.closeTerminalSession；isClosingTerminalTab 暴露是否有探测在途。
- settleTerminalClose 只在 terminalCloseAttempts.get(id).token 仍是当前尝试 token 时落地；只有探测报告 gone === true 才移除标签，写 closeError 还要求标签仍存在、status === 'connected' 且 sessionId 与发起时未变。exit/ready/fail 照常清除 closeError。
- src/client/api.ts 的 terminalSocket 暴露可选 isOpen()（WebSocket readyState 为 OPEN 时为 true；设为可选使自定义 fake 和旧调用方无需修改即可编译）。TerminalTab.tsx 的 closeTab 中：未 ready 新连接保持 adoptTerminalLink(..., 'close') 加立即 closeTerminalTab；已知 socket 未 OPEN（或已有探测在途）的 connected 绑定标签先关本地 socket 再走 requestTerminalClose 调用 api.closeTerminalSession；无在途探测的普通已 OPEN 前台关闭仍同步走本地 socket close 并立即移除标签（兼容既有测试）。

## Testing

新增 packages/dsh-ssh/tests/terminal-close-invariants-pbt.spec.ts（4 个 it，均有独立预言机/模型不变量与 2 条负向变异自检）：

- 100 runs PRNG 并发关闭 join 属性：所有调用方拿到引用相等的 promise、底层探测恰好调用 1 次、探测未决期间标签一直在，结果与独立参考一致。
- 80 runs PRNG 交错 start/fail/ok/exit/newReady 序列属性，对照测试驱动独立维护的模型状态检查：closeError 绝不落在已退出标签或不同 sessionId 上。
- 真实 <TerminalTab>（jsdom）C-18 轨迹：attach 未 OPEN 时关闭，标签在探测结算前保持存在且调用 closeTerminalSession('S1-host')（旧代码同步删标签会使 pendingCountBeforeProbeSettles 断言得到 0 而非 1，必红）。
- 真实 <TerminalTab>（jsdom）C-19 轨迹（后台探测在途 -> 完整卸载根节点并用新 root 重挂 -> 切回前台再点关闭）：探测次数保持 1、探测未决前标签不消失、探测失败后留下 closeError 'undelivered'（旧代码前台关闭会直接删标签，必红）。

本地实测：vitest 跑 terminal-close-invariants-pbt、read-session-abort-refcount-pbt 与既有 panel-terminal 测试共 40/40 通过；包内 tsgo --noEmit exit 0；test-standards --check 与 oxlint exit 0。

## Alternatives considered

保留视图局部 closingRef 改用 useEffect cleanup 同步状态被否决：React 卸载清理时机与在途 promise 存在竞态，且跨视图重挂仍共享不到在途状态；放进 controller 与包 AGENTS「面板状态存 panel/controller.ts」一致。

新增 PTY 远端取消协议帧或 HTTP 关闭路由没有必要：api.closeTerminalSession 本身已是有界短暂 attach 后发 close 帧的现成探测。

## Consequences

attach 过程中或关闭探测未决期间切面板，不再把 Host PTY 留成无主孤儿或静默丢失未证明关闭的标签。探测在途时前台再点关闭会 join 同一个探测而不是另发竞争 close；用户可在失败后再次点击关闭重试。改动在浏览器客户端 bundle，重新构建客户端并刷新页面后生效。

