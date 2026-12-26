# Agent Note: 技能关闭时移除 Skill 工具与白名单执行门禁

Status: implemented

## Problem

用户在技能中心把所有技能关掉（或技能默认选择为 none）时，预期模型在该轮没有任何技能能力。DSH 官方已把 `disable-model-invocation: true` 的文件系统技能从 `<available_skills>` 排除并在官方 `skill` 工具内拒绝，但仍有三处缺口：第一，即使模型可调用技能已为零，`skill` 工具 schema 仍留在每一步的 `ToolStep` 与 `assembly.tools` 线协议工具目录里，也仍在梁神 PTC `run_code` 的 SDK 绑定里；第二，技能中心里插件提供的文件技能（provider-file）关闭时只改了面板 `collectSkills` 视图里的 `modelInvocable`，`provider-toggles.json` 完全不作用于 `ctx.skills`，模型仍能在 `<available_skills>` 看到并按名加载这些技能；第三，用户在轮次中途关闭技能时，已声明工具面的当轮调用仍可在后续边界前按旧目录加载技能。这正是上游 Alma 的教训（`~/.agents/knowledge/alma.md` 总结的 `turn-skill-gate.ts` 与 `activeToolSet.ts`）：只隐藏清单不删工具、不按当轮白名单执行，导致清空全部技能后 `image-gen` 仍被调起。

## Decision

模型技能门禁由两层单调拒绝（monotonically denying）机制组成，按交集生效，绝不改写宿主或 provider 文件。在 `@linxin666/dsh-client-ui-skill-explorer` 中，`src/skill-gate.ts` 注册一个针对 `skill` 的全局 `ctx.tools.guard` 检查、按 agent 安装 `agent.ctx.tools.restrict({ deny: ['skill'] })` 掩码，并注册 `{ prepend: true }` 的 `agent/pre-step` 过滤器。`provider-toggles.ts` 保持磁盘 v1 格式（`{ version, disabled: [{ name, provider }] }`）不变，新增基于 mtime/size/inode stat 缓存的 `readProviderTogglesSync`，`setProviderSkillEnabled` 原子写后同步更新内存缓存。会话白名单取该 agent 作用域与工作区下 `ctx.skills.snapshot({ scope: agent, cwd })` 中模型可调用的技能，减去 provider 开关停用的组合；调用方提供 `selection` 数组时再与之取交集（已停用技能不会被白名单强行复活），或被插件配置 `defaultSkillSelection: 'none'`（默认 `'auto'`）置空。白名单为空时持有 `restrict` 掩码，把继承来的 `skill` 从下一步的 `ToolStep`、`assembly.tools` 与 PTC SDK 绑定中移除；非空时解除掩码保留 `skill` 声明，由 `guard` 对每次按名加载做白名单校验：provider 开关停用的返回 `SKILL_DISABLED`，其余不在白名单的返回 `SKILL_NOT_IN_WHITELIST`。写路由（`set-enabled`、`set-provider-enabled`、创建、导入、更新、删除）在返回响应前 `await` 门禁刷新，已落盘的写入不因刷新异常而向面板报失败；同步执行的 `guard` 直接读最新存储，因此 provider 开关在异步快照刷新完成前就拒绝加载。手动 `/name` 用户调用走 `isUserInvocable`，不在 `skill` 工具内，完全不受影响。

目录与前缀缓存稳定性是显式不变量。`restrict` 掩码只在 `removeSkillTool` 从 false 翻成 true 时安装、在 true 翻成 false 时解除；状态不变的重复刷新发出零次 `restrict` 调用。门禁的 `restrict` 只点名 `skill`，从不触碰 `tool-catalog.mjs` 的分页限制或 `tool_activate` 的活跃命名空间。由于 DSH 的限制层按交集生效且各掩码独立存放在作用域层里，`tool_activate` 释放并重挂它自己的分页限制不会解除技能门禁的 `restrict`；同时 `guard` 在 `ToolExecutionPipeline` 内执行，无论原生直接调用、已声明 `skill` 的旧 `toolStep` 调用，还是 `run_code` 内层 `tools.skill(...)` 调用都会经过它。`agent/pre-step` 过滤只改 `skill-catalog` 消息的 `content` 文本块，完全不动 `source.entries`（与 `source`），因此官方 `dsh-tool-skill` 的 `digestCatalogEntries` 比对不会出现失配，不会每轮重发目录。

在 `@linxin666/dsh-liangshen` 中，`presets/liangshen/skill-gate.mjs`（`agent.cordis.yml` 的 `skill-gate` 行，行配置 `enabled` 与 `defaultSkillSelection`，默认开启且为 `'auto'`）对本预设的 agent 应用同样的「空则 `restrict`、非空按 `guard` 白名单」模式，技能来源为 `ctx.skills` 的模型可调用摘要。与 `dsh-skill-explorer` 更严格的门禁同时挂载时，两层单调组合：`restrict` 拒绝取交集、第一个 `guard` 拒绝胜出，explorer 更严的一层不会把 explorer 允许的技能挡掉。两处的掩码都在 `agent/created` 安装（异步监听器由宿主 `ctx.serial` 等待完成后才启动 agent 循环，与官方 `dsh-exec-host-policy/src/switching.ts` 和 `dsh-timeline/src/guidance.ts` 的掩码模式一致），并在 `agent/disposed` 或 fiber 释放时解除。

## Host capability gaps and degradation

DSH 宿主（已在 `0.4.0-alpha.1` 宿主 SDK 包上核对）没有对应 Alma `threadSkillIds` 的会话级技能选择字段：`SessionHeader`、`AgentOptions`、`SkillRegistry` 与 `@deepseek-ai/dsh-client-ui-skill` 均不提供 `skillIds` 或会话级白名单 API。白名单契约本身（`skillsChosenOff`、`resolveSkillGatePolicy` / `resolveTurnSkillAllow`、`selectionFor` 与纯函数 `selection` 交集）已在门禁内完整实现并强制执行；运行时来源降级为该作用域与工作区下 `ctx.skills` 当前启用的技能集减去 explorer provider 开关，外加运维配置的 `defaultSkillSelection: 'none'`（`dsh-skill-explorer` 插件配置与梁神 `skill-gate` 行配置均支持）。未来宿主或预设选择器若提供会话级列表，只需经 `selection` / `selectionFor` 接入，无需改动执行管线。

DSH 宿主也没有 `ToolSearch` 工具（`dsh-llm-pi-ai` 里的 `supportsToolSearch` 只是模型能力标记，用来给 OpenAI Responses 路由选择 `toolUpdate: 'addition-only'`）。DSH 的动态工具扩展对应物是梁神 `tool_activate` 命名空间分页与 PTC `run_code` 程序绑定。门禁不重新实现 `activeTools` 合并，而是复用宿主可交集的 `restrict` 层与单调 `tools.guard`，使命名空间扩展无法扩大技能权限、也不会驱逐已激活命名空间。在默认 `idleReclaimSteps: 0` 且未超 `maxActiveNamespaces` 时，`tool_activate` 扩展保持只增不减。

第三个宿主边界是步进时序：`dsh-agent-loop` 的 `preStep` 在派发 `agent/pre-step` 之前就捕获了 `ToolStep`（`tools.getAll(agent)`）并执行完 `systemPrompt.assemble`，随后展开 `{ ...decision, assembly, selection, toolStep }`，因此任何 `agent/pre-step` 监听器都无法替换已经组装好这一步的 `toolStep` 或 `assembly.tools`。把 `restrict` 放在 `agent/created`、写路由响应前与 `skills/change` 时安装，保证新会话第一步以及每次开关写完成后的每一步都在目录层移除 `skill`；而落在一个已声明工具面的在途步中途的开关，先由 `guard` 立即拦截执行，到下一步边界进入线协议声明。快照发现失败时门禁按 fail-closed 降级到最近一次已知技能列表（从未成功过则为空白名单并记录警告），绝不放大权限。

## Testing

`packages/dsh-skill-explorer/tests/skill-gate.spec.ts` 覆盖 `skillsChosenOff` 与 `resolveSkillGatePolicy` 纯函数真值表（清空列表、默认 `none`、显式列表、provider 停用交集、白名单不能强开已停用技能）、幂等文本过滤，以及基于真实临时 `SKILL.md` frontmatter 改写与 `provider-toggles.json` 原子写的路由集成：关闭 provider-file 技能后按名加载被拦而其余技能存在时 `skill` 留在目录，关掉最后一个技能后 `skill` 从目录消失并拒绝所有技能名，状态不变刷新不新增 `restrict` 安装，重新启用恢复 `skill`，`defaultSkillSelection: 'none'` 与 `selectionFor` 白名单生效，`readProviderTogglesSync` 写入即刻可见。`packages/dsh-liangshen/tests/skill-gate.test.ts` 挂载真实 Cordis `Context`、`ToolsService`、`SystemPrompt`、native 根注册表、`ToolStep.capture` 以及真实的 `tool-catalog.mjs` / `tool-activate.mjs` 行，通过 `systemPrompt.assemble`（`assembly.tools`）与 `tools.execute` 验证：清空技能移除 `skill` 并拦截直接调用与旧 `toolStep` 调用且不影响 `read` 工具；部分启用保留 `skill` 声明并以 `SKILL_NOT_IN_WHITELIST` 拒绝 `modelInvocable: false` 技能；`defaultSkillSelection: 'none'` 移除 `skill`；自定义 pattern 把 `skill` 分页到命名空间 `s` 时先激活 `demo` 再激活 `s`，两命名空间都保持活跃不被驱逐，清空技能后即使 `s` 仍活跃 `skill` 也不可达，释放门禁 fiber 后 `skill` 恢复且活跃命名空间仍在。两个包与 `dsh-i18n` 的包级 Vitest 与 `tsgo --noEmit` 均通过，作用域内 `test-standards`、`oxlint --deny-warnings`、`i18n:check`、`emoji:check` 也通过。

## Alternatives considered

改写 `ctx.skills.snapshot` / `get` 或原地篡改 `SkillSummary.invocation.modelInvocable` 被否决：面板 `collectSkills` 依赖不带 scope 的 `snapshot` 继续列出被停用的 provider 技能供用户重新开启，全局改写注册表摘要要么让停用技能从面板永久消失，要么破坏 provider 所有权边界。

只用 `tools.restrict` 做白名单（不配 `guard`）被否决，因为 `restrict` 过滤的是工具名而非 `skill` 的 `args.name`：两个技能启用时保留 `skill` 在 wire 上就仍能按名调用另一个。反过来只用 `guard` 不配 `restrict` 则重蹈原缺陷——技能全关后 `skill` schema 仍留在 wire 目录与 PTC SDK。对非空白名单也按技能逐个 `restrict` 同样被否决，因为那改变了声明工具集并引发前缀缓存重建；把 `restrict` 严格绑在空/非空边界、文本层只做过滤，避免了逐技能抖动。

只把门禁放进 `dsh-liangshen` 被否决，因为技能中心的开关跨预设生效（包括 Standard 预设）；只放进 `dsh-skill-explorer` 又会让未装 explorer 的梁神会话在 `ctx.skills` 文件技能全关时缺少目录移除。两个预设无关的单调层组合无顺序隐患。维持 provider 开关仅面板生效的旧取舍（旧文案所写）被本决策取代，因为技能中心清空全部行必须真正停止模型技能调用，这正是 alma `image-gen` 事故的结论。

## Consequences

在技能中心关掉所有技能后，下一次步边界起 `skill` 工具从原生与 PTC 两种模式的目录中移除，当前残留的或嵌套程序内的 `skill` 调用立即被拒绝。provider 开关停用的技能不再进入 `<available_skills>`，也无法按名加载，而 `userInvocable` 技能的手动 `/skill` 调用仍可用，provider 插件自身文件不受影响。运维可通过 `defaultSkillSelection: 'none'` 让未显式选过技能的会话默认无技能。一个可接受的边界来自宿主步进时序：轮次中途关闭技能无法回溯改写已发给模型的在途步工具列表，该窗口内的执行拦截由 `guard` 承担直到下一步边界。由于运行中的 `dsh web` 进程加载插件 host 半区 bundle 且已开始的会话缓存预设声明，运行中的 DSH 服务需重启（或重载插件）后新的预设行与宿主门禁代码才生效；已开始会话的预设组合要到新的预设 generation 才带上 `skill-gate` 行。
