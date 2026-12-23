# Agent Note: dsh-usage 仅在可见时轮询概览

Status: implemented

部分取代以下记录中的轮询周期事实：[使用统计插件](../feature/2026-08-29-usage-statistics-plugin.md)、[侧栏底部速览卡](../feature/2026-09-23-usage-sidebar-foot-card.md)、[按日用量选择器](../feature/2026-10-03-usage-per-day-usage-picker.md)、[用量与宠物解耦](../simplification/2026-09-17-usage-pet-decoupling-collapsed-summary.md)以及[移除侧栏用量面板](../simplification/2026-09-18-usage-sidebar-surface-removed.md)；这些记录中的其他决定继续有效。

## Problem

在文档可见期间，dsh-usage 的设置分区与侧栏底部速览卡分别每 10 秒和 30 秒刷新一次概览，即使已挂载的卡片离屏、被 CSS 隐藏或处于折叠栏轨中也是如此。每次定时触发都会进入宿主 overview 路由，解析提供方路由并读取 profile 命名空间，因此空闲界面也会持续产生 RPC 与宿主 CPU 工作，而宿主本来已有独立的提供方探测周期（#2153）。

原有的轮询 effect 只监听 `visibilitychange`，无法识别已挂载但不与视口相交的元素；两张卡片又各自调用同一个 overview 端点，因此首次挂载或恢复可见时可能发出内容相同的重复 GET。仅靠定时器还意味着每次短暂恢复可见都会多一次 RPC。

## Decision

- 可见状态下的默认周期改为 `UsageSectionCard.tsx` 中的 `SECTION_POLL_MS = 60_000` 与 `UsageFootCard.tsx` 中的 `FOOT_CARD_POLL_MS = 300_000`，两个常量均导出。现有 `pollIntervalSec` 仍只表示宿主提供方探测周期，不新增配置字段；设置页的手动刷新按钮仍立即发送 POST。
- `src/client/visible-polling.ts` 中的共享 `useVisiblePolling` hook 返回 callback ref，分别挂到两张卡片的根元素。仅当 `enabled` 为真、`document.visibilityState` 为 `visible` 且被观察元素与视口相交（`IntersectionObserver`，threshold 为 0）时才轮询。禁用、文档隐藏、元素离开视口或卸载时都会清除定时器并断开观察。缺少 `IntersectionObserver` 时回落到仅按文档可见性控制。
- hook 在跨 effect 重跑的 ref 中记录上次定时轮询时间。首次活跃立即轮询；重新可见时仅当已过至少一个周期才立即轮询，否则按剩余时间续接。每次触发后再安排下一个周期。这样连续可见时保持周期，长时间隐藏后能补刷，短暂滚动或切换页签不会额外发 RPC，同时避免 React StrictMode 的 effect 重放重复首次读取。
- `singleFlight` 只包裹客户端的 overview GET。并发调用拿到同一个 Promise，在成功和失败时都会释放在飞槽位，已完成的响应绝不缓存。显式 POST 刷新位于包装之外，因此强制刷新提供方时永远不会复用较旧的 GET。

## Alternatives considered

- 为两张卡片各增加独立可配置周期被否决：提高默认值已满足 issue，无需为两个展示周期增加 schema、设置 UI、翻译和迁移面。现有 `pollIntervalSec` 继续只描述宿主探测。
- 仅降低定时器频率被否决：已挂载但隐藏的卡片与折叠栏轨仍会永久轮询。观察元素本身才能让开销跟随真实可见性。
- 把宿主设置描述符 TTL 调长或缓存完整 overview 响应不能作为主要修复：两者都不消除无用 RPC，缓存已完成答案还会展示过期用量或漏掉设置与货币变化。现有描述符快照仍保留有界有效期，并由设置更新事件失效。
- 每次恢复可见都重置完整周期或无条件轮询被否决：前者会让长时间隐藏后的速览卡再等接近五分钟，后者会把快速滚动或切页签变成额外 RPC。按剩余时间调度同时覆盖两种情况。

## Consequences

- 持续可见的设置分区每分钟刷新一次，持续可见的速览卡每五分钟刷新一次，相比原来的每分钟十次与两次定时读取明显减少。短暂隐藏再出现不增加读取；隐藏超过一个周期后再出现只补刷一次。隐藏、禁用、卸载和离屏卡片不进行定时读取。
- 速览卡持续可见时展示的数据最多可能有五分钟延迟；设置页刷新按钮仍立即调用宿主刷新，回到已过期的速览卡会补刷。合并只覆盖重叠的相同 GET，因此设置分区与速览卡不重叠的定时触发仍各自请求。
- 浏览器半区及其测试拥有该行为。原先写明 10 秒或 30 秒周期的现有记录改为指向本记录，以本记录作为当前契约；它们的其他决定不变。
- 不支持 `IntersectionObserver` 的浏览器失去元素级门禁，只保留文档可见性暂停。宿主服务、路由契约、持久化状态以及 `pollIntervalSec` 的含义均不变。

## Testing

- `packages/dsh-usage/tests/visible-polling.spec.tsx` 覆盖并发请求共享、成功与失败后释放、首次立即轮询、定时周期、初始离屏不轮询、离开与重新进入视口、短暂隐藏按剩余时间续接、长时间隐藏后补刷、初始隐藏文档、禁用与卸载清理，以及 StrictMode effect 重放。
- `packages/dsh-usage/tests/section-card.spec.tsx` 与 `packages/dsh-usage/tests/foot-card.spec.tsx` 钉住各自的默认常量，并用假时钟推进一个真实组件的调度周期，断言实际发出的轮询时间戳。
- `pnpm --filter @linxin666/dsh-usage test` 与包类型检查会连同既有宿主、路由、台账和 UI 套件运行新增覆盖；README 三件套由仓库文档门禁校验。
