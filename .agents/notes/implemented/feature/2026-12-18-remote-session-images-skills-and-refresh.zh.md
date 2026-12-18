# Agent Note: 远程会话图片、远端 Skill 与侧边栏实时刷新

Status: implemented

## Problem

从 SSH 主机聚合的远程会话把子智能体与 side 子会话显示成了未命名侧边栏行，因为远端索引探测列出了磁盘上的全部会话。远程输入框无法粘贴图片，`/` 菜单只提供本机指令而非远端主机的 Skill。侧边栏又只在首次加载和远端回合结束后同步，因此长回合中新建的会话或流中断遗留的会话在手动刷新前不会出现。

## Decision

远端索引探测跳过持久 origin 为 `subagent` 或 `side` 的会话（依据会话头与投影缓存里的 `subagent.identity`），普通空白或未命名会话保留。

`GET /api/dsh-ssh/projects/skills` 经现有 SSH 连接池探测远端主机，按项目根 `.dsh/skills`、`.agents/skills` 优先于 `$DSH_HOME/skills`（跳过 `.system`）和 `$DSH_AGENTS_HOME/skills` 扫描；frontmatter 的 `name`、`description`、`user-invocable` 与 `disable-model-invocation` 驱动输入框 `/` 菜单与内置指令并列展示，选中 Skill 插入 `/名字 `。

`POST /api/dsh-ssh/projects/prompt-image` 接收受限的位图请求体（PNG、JPEG、WebP、GIF；单张 15 MB），以短回执 id 暂存在 manager 内存中；超过 10 分钟的条目在下一次暂存或查询时清除，待发存储上限为 24 张与 60 MB。输入框把剪贴板图片转为草稿缩略图并在发送前上传；WebSocket `send` 帧最多携带六个回执 id（合计 30 MB），有图片时允许空文本。拥有会话的 DSH 宿主不可用时，图片回合回退到 `dsh --profile headless` 并附带生成的临时插件 patch：其 `agent/pre-step` 处理函数经 `ctx.attachments.admitPromptContent` 准入暂存图片，把准入后的块追加到用户消息，纯图片消息会去掉零宽提示哨兵。普通回合与图片回合都优先走 [远端宿主回合桥与输入框排队/插话](2026-12-18-remote-host-turn-bridge-and-composer-queue.zh.md) 描述的宿主桥，宿主未运行时回退到 `--profile headless`。

客户端在流式回合报告新分配的远端会话 id 时立即强制同步该设备，文档可见期间每 60 秒刷新已启用设备，并在页面重新变为可见时刷新。

## Alternatives considered

只保留现有的回合完成同步和手动刷新，仍会漏掉在回合之外新建的会话，或流在 `turn_done` 之前结束的会话。

把远端 headless 新建的会话登记进远端工作区注册表在 SSH 客户端侧不可达，且注册表只在首次初始化时自举；探测的 cwd 匹配未分组回退已把这些会话放进对应项目。

通过远端提示文字（例如文件路径或 @ 引用）传图片会绕过附件准入，模型拿不到图片内容，因此需要 pre-step 附件插件。

按标题为空过滤会隐藏正常的未命名用户会话；持久 origin 能精确区分 subagent 与 side 子会话。

## Consequences

子智能体与 side 子会话不再成为远程侧边栏行，普通未命名会话保持可见。待发送图片只驻留有界 manager 内存并在图片回合开始时被消费；新路由继承插件既有的连接准入。

远程图片回合要求远端主机具备 headless profile 与附件服务，属于既有支持主机范围。侧边栏轮询在可见期间只增加每台已启用设备每分钟一次带指纹检查的探测。

单测覆盖探测过滤、Skill 探测、图片暂存、启动器与插件、路由以及输入框和控制器刷新；独立 scratch 主机的真实 DSH Web 运行验证了远端 Skill 菜单与粘贴图片预览。
