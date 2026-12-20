# Agent Note: 侧栏远程会话转圈跟随实时回合状态

Status: implemented

## Problem

远程会话在会话视图里实时回传（「实时回传中」）时，侧栏对应的会话行却没有转圈动画，尽管页头状态圆点已经亮起。`RemoteSessionRow` 只读取上一次设备列表快照里的 `RemoteSessionSummary.running`，但客户端得知回合开始的时间早于远端投影缓存下一次落盘（该缓存按节流写回），而新会话行来自一次强制设备同步，其摘要还可能报告空闲。于是整个回传过程中侧栏行保持空白，直到后续 60 秒刷新或回合结束才更新。

## Decision

`RemoteProjectsController` 在活跃会话的实时运行状态变化时，把它镜像进侧栏设备摘要：开始一轮 prompt 回合、收到 `turn_event`（含刚分配的会话 id）、回合失败或报错、上传失败后的草稿恢复、会话空闲时的流连接断开，以及耐久快照读取失败，都会通过现有 `syncSessionMetaInDevices` 路径上的小辅助方法 `syncRunningToDevices` 同步。当回合仍在运行时流连接断开，`RemoteProjectsController` 保持 `running: true` 而不熄灭转圈（见 [远程回合生命周期与传输解耦](2026-12-19-ssh-remote-turn-transport-decoupling.zh.md)）。`applyDevices` 在任何设备同步结果落地后，会为仍处于活跃实时回合的会话重新应用 `running: true`，因此滞后的远端摘要不会在回合中途熄掉转圈。只要 `session.running` 为真，侧栏行仍渲染原生 `StateDot state="ongoing"`；协议与线上字段不变。

## Alternatives considered

只在 `SidebarRemoteProjects` 内从 `snap.activeSession.streamingTurn` 推导转圈的做法被否决为唯一修复：它会让 `RemoteDeviceSnapshot` 摘要对其他消费方保持陈旧，并在两处重复维护运行事实；而新会话行本来仍需依赖设备同步才能生成。

在每次回合开始时调用 `syncDevices({ force: true })` 被否决：它会为每条 prompt 增加一次 SSH 探测往返，仍会撞上远端投影缓存五秒的节流写回，返回的摘要依旧可能说空闲。

完全按 `session.running` 显示转圈是既有契约，也是[侧栏远程会话行使用原生状态圆点](2026-12-18-ssh-remote-row-native-state-dot.md)所依赖的前提；缺陷在数据陈旧，而不是指示器形状。

## Consequences

开始或回传远程回合时，侧栏行现在会立即显示原生转圈，在滞后的设备同步下保持显示，并在回合失败、报错、完成（或 watch 确认已回落空闲）时清除；非当前活跃的会话仍依赖远端摘要的 running 标记。测试覆盖已有会话发送 prompt 的回合，以及新草稿首轮且设备摘要滞后时的转圈显示，并断言回合失败与完成后转圈清除。
