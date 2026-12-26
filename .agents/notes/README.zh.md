# Agent Notes

[English](README.md) | 中文

这里只放一类设计文档。**Agent Note（Agent 决策记录）**记录一个影响本仓库的决策或提案——变更背后的 *why* 与 *放弃了什么*，即代码和普通文档承载不了的部分。本文件定义 Agent Note 的存放位置、写作时机、文件内格式，以及用于 Prompt 缓存优化、CI 自愈、模型分级与规则演进的软件工厂治理底座。

## 目录布局与命名

每个 Agent Note 有两个维度，都编码在路径里——`{lifecycle}/{class}/yyyy-mm-dd-topic-title.md`：

- **生命周期**（顶层目录）是 Agent Note 的状态，状态变化时文件随之移动：
  - **`proposed/`** —— 实现前待评审的提案；尚未实现（或只部分实现）。
  - **`implemented/`** —— 决策已落地。文件记录决定了什么、否决了什么，并与实际交付保持同步：后续工作移动文件、重命名包或修改键与默认值时，在同一变更中更新记录的事实——但绝不改决策本身。见 [implemented/AGENTS.md](implemented/AGENTS.md)。
  - **`rejected/`** —— 提案经评审后被否决；结论写在 `Status:` 行上。只要其理由还能阻止一次可能犯的错误就保留；否则整组三件套一起删除。
- **类别**（嵌套目录）是决策的种类——见[分类](#分类)。

文件名中的日期是主题首次提案的日期（以 git 历史为准）。Agent Note 之间的交叉引用一律用相对 markdown 链接（`[topic](../../implemented/architecture/2026-01-01-topic.md)`）——不用裸文字或编号——保证可机械检查并在目录间移动后仍然有效。活跃的生命周期树就是工作清单：浏览 lifecycle/class 目录或搜索仓库即可，不要维护集中式索引文件。未来价值低的 implemented 记录移入冻结的 [`archived/`](archived/AGENTS.md) 树，详见[归档与删除](#归档与删除)。

## 分类

每个 Agent Note 恰好属于以下封闭集合中的一个类别目录：

| 类别 | 覆盖范围 |
| --- | --- |
| `feature` | 新的用户可见或模型可见能力。 |
| `bug-fix` | 修复缺陷或补上缺口。 |
| `simplification` | 移除代码、行为或表面面积，不新增能力。 |
| `architecture` | 关于交付源码的结构性决策——包之间如何关联、运行时词汇是什么。 |
| `process` | 围绕代码的工具、策略与工作流——门禁、脚本、发布流程、文档治理——不是运行时行为。 |
| `testing` | 测试基础设施与测试策略。 |

`architecture` / `process` 的分界线：architecture 针对我们交付的源码；process 针对周边工具、文档与工作流。刻意不设 `refactor`——它与 `simplification` 重叠，后者的判别标准「可观察行为是否变化」已经覆盖它。

## 何时写一条、修改前查阅与决策所有权（Owning Note）

### 修改前查阅流程（Pre-edit Review）
在对已有子系统、插件协议或架构契约进行非平凡修改前，必须先在 `.agents/notes/implemented/` 检索拥有该决策的既有笔记（Owning Note），重点审阅其 `Alternatives considered` 与 `Consequences`，理解既往权衡考量，避免重新引入已被否决的设计。

### 决策所有权规则（The Owning Note Rule）
每个非平凡变更必须在同一变更中新增或更新至少一条 Agent Note。非平凡指：改变行为、架构、跨文件或跨包的契约、流程或工具、测试策略、磁盘 / 传输 / 配置格式，或其他维护者可能合理重新审视的决策。面向未来的大型提案从 `proposed/` 起步；已经做出的决策从 `implemented/` 起步。

更新已拥有该决策的既有 Agent Note 即满足此规则；不要新建重复记录。当代码重构调整路径、符号或配置时，在同一变更中就地更新该 Owning Note 的事实陈述以保持与交付现实同步。只有纯机械性、局部且不改变行为、契约、结构、流程或理由的编辑才豁免。Agent Note 绝不会被原地改成另一个决策：用新记录取代它并保持两者互链，除非一次完整合并能保留所有独有的理由、备选方案、后果与必需验证，同时修复所有入链。遵循「一个事实只有一个家（One home per fact）」。

每写一条新的 Agent Note 都要做取代检查：先在活跃树中搜索覆盖同一决策或机制的旧记录。

## 文件格式

每条 Agent Note 的前三行严格为：

```markdown
# Agent Note: <title>

Status: <status>
```

`Status:` 取三种形式之一，且必须与所在生命周期目录一致：`Status: proposed`、`Status: implemented` 或 `Status: rejected — <一句话理由>`。状态行不带日期、不带括号补充：日期归文件名，其余归 git。对被否决的记录而言，否决理由正是读者要找的事实。

### 正文骨架

每条 Agent Note 以 `## Problem` 开篇——动机要写到脱离解决方案也能独立成立。重复出现的章节只用这些规范名；真正定制化的技术章节（拓扑、契约、schema）可以自由放在必选章节之间。

`proposed/` 用：`## Problem`、`## Proposal`、`## Context & Efficiency Impact`（评估 Token 开销、Schema 体积与上下文预算）、定制章节、`## Alternatives considered`、`## Acceptance criteria`、`## Risks`。提案可以用将来时——计划、迁移步骤与开放问题在工作未落地前都写在这里。验收标准说明什么可观察状态算完成；风险覆盖可能出的问题与明知要放弃的东西。

`implemented/` 用：`## Problem`、`## Decision`、定制章节、`## Alternatives considered`、`## Consequences`。决策用现在时描述已交付的现实。规格腔标题——`## Proposal`、`## Plan`、`## Migration plan`、`## Acceptance criteria`——不得出现在这里；陈述现在时事实的 `## Testing` 章节没问题。

`rejected/` 用：保留提案时期的全部章节（含 `## Acceptance criteria` 或 `## Plan`）并冻结；只有头部块、`## Problem` 开篇与备选方案的强制要求适用。

### 提案实质内容要求

凡新增或修改插件运行时行为、官方或家族槽位、宿主 HTTP 或 WebSocket 路由、设置 schema、远端或团队同步、多智能体编排或跨边界数据流的 `proposed/` note，除上述标题顺序外还必须包含以下实质内容。该范围内的新建 note 从一开始就全部写齐；既有 `proposed/` note 仅当其 `## Proposal` 范围发生实质修订时采用（旧提案不做机械重写）。纯流程提案遵循同样的位置规则，确实不适用的章节写 `None (<原因>)` 说明原因，而不是编造填充内容。完整三件套范例见 [提案实质内容范例](proposed/process/2026-12-26-proposal-principles-reuse-never-do.md)。

- **一句话原则与来源/状态。** `## Problem` 以一段 `**Source and status:**` 收尾，写明先行来源（commit 与路径，或任务卡 id/链接）、上游成熟度与本地成熟度（`draft / unimplemented`）。`## Proposal` 以一段 `**One-sentence principle:**` 开篇，用一句可检验的行为论断陈述原则。两者都不放在 `## Problem` 之前，也不写在 `Status:` 行上，保证三行头部与正文开篇保持规范。
- **`## Non-negotiable principles`（定制槽位）。** 放在 `## Context & Efficiency Impact` 之后定制槽位的第一节，每条原则是一个有序列表项，写明规则并附 `Boundary / threat model:` 说明假设的对手或故障以及该边界防不住什么（例如白名单不是沙箱）。持久的不变量链接到其归属规则，不复制 `AGENTS.md` 或 `docs/` 原文。
- **`## Reuse map`（定制槽位）。** 放在 `## Non-negotiable principles` 之后，表头严格为 `| Concept | Existing piece | Gap |`。每行写一项影响决策的概念；`Existing piece` 点名具体的 Cordis 服务或方法（如 `ctx.webServer.register`、`ctx.configForms.get(entryId)`、`ctx.slots.inject`/`register`、`ctx.tools`、`ctx.systemPrompt.section`、`sessions`、`workspaces`、`sessionProjections`），或官方槽位及其声明包、`kind`、`scope` 与键/id 规则（来自 `dsh-web-settings` 的 `web-ui.extension`、`web-ui.plugin.item` 等家族槽位必须标注为家族槽位，绝不冒充官方宿主槽位），引用 `file:line` 而不是粘贴类型定义块。`Gap` 写明具体缺失的行为或接线差异，表后用一句话结论区分哪些必须新造、哪些只是接线。目标 5–12 行决策项，绝不写「现有后端」「官方 UI」这类空泛条目。
- **`## Never do`（定制槽位）。** 放在 `## Reuse map` 之后，只列出由不变量或信任边界支撑的永久禁令（「永远不做」）。仅仅是暂缓的工作（「先不做」）属于开放问题或推进步骤，带取舍的被否方案属于 `## Alternatives considered`。`Never do` 条目只能通过显式交叉链接的 superseding Agent Note 重审，绝不原地无声改写。
- **`## Acceptance criteria` 中的 P0 验收。** 写明在隔离 `DSH_HOME` 下可观察的行为与落盘状态（scratch `/tmp/dsh-verify-<topic>` 或 `mktemp -d` 根目录、空闲或 OS 分配的 `--port`、帮助脚本使用 scratch cwd、记录探针 PID 并在会话内回收——绝不在用户的 `DSH_HOME` 或正在运行的 `dsh web` 上只靠换端口充当隔离，遵循 [shared DSH_HOME probe isolation](implemented/process/2026-10-02-shared-dsh-home-probe-isolation.md)）。正向检查必须与禁泄漏数据的负向断言配对：在私有草稿、secret 字段、未共享会话、私有路径或他人文件中植入唯一 canary 标记；先证明正对照成立且每次扫描非空；再断言所有枚举出的外泄面——HTTP/WS 外发、浏览器 DOM/槽位/store 面、模型 `systemPrompt`/工具/`sessionProjections` 负载、日志/诊断/出站请求，以及属主目录之外的文件——canary 命中次数均为零。
- **生命周期迁移。** 从 `proposed/` 迁入 `implemented/` 时，按上述迁移规则把持久的不变量与永久负面保证并入现在时的 `## Decision`，把已验证的 P0 证据并入 `## Consequences`；`## Non-negotiable principles`、`## Reuse map`、`## Never do` 与 `## Acceptance criteria` 不作为标题保留在 `implemented/` 中。

### 备选方案 — 强制

每条 Agent Note 都有 `## Alternatives considered` 章节：每个真实备选方案及其落败原因，每个方案一段。只记决策不记它打败了谁，等于邀请反复翻案。备选方案是记录下来的，不是编造的：无法从记录复原备选方案的前格式遗留记录，在章节位置放这条精确注释代替：

```markdown
<!-- agent-note-format: alternatives-not-recorded (pre-format Agent Note) -->
```

### 在生命周期之间移动

文件在生命周期目录间移动时，同一变更内必须更新 `Status:` 行并重新满足目标目录的骨架。`proposed/` 到 `implemented/` 要把 `## Proposal` 改写成现在时的 `## Decision`，把验收标准与风险并入 `## Consequences`。`proposed/` 到 `rejected/` 只需在 `Status:` 行加上理由然后冻结文件。

### 双语对应版本

`.zh.md` 对应版本按 [i18n 契约](../../docs/i18n.md)逐节镜像英文版结构；机器校验的头部标记（`# Agent Note: ` 与 `Status:` 行）保持英文原样。每条记录按标准三件套交付——`<name>.md`、`<name>.zh.md`、`<name>.i18n.yaml`——blob hash 用 `git hash-object` 记录在 sidecar 中。

## 归档与删除

当已实现的决策完成交付、其理由不太可能再指导未来工作时归档该记录；当它的备选方案、所有权边界、负面保证、持久语义、安全规则或重新引入条件仍有用时保持活跃。绝不归档 proposed 记录：过时的提案走否决。rejected 记录只在还能阻止一次可能犯的错误时保留；否则英文、中文与 sidecar 三件一起删除。

归档路径编码为 `archived/{class}/yyyy-mm-dd-topic-title.md`；不存在 `implemented` 层级，因为只有 implemented 记录能进入归档。归档变更只允许：移动完整三件套、在每个 `Status: implemented` 行下方插入相同的 `Archived: YYYY-MM-DD` 行、重录 sidecar hash、修复或删除入链。一旦封存，归档记录永久冻结：不得编辑、翻译、重排、移动或删除，也不得当作当前行为的权威。见 [archived/AGENTS.md](archived/AGENTS.md)。

## 工程流程归属

[dsh-web-agent-coding](../skills/dsh-web-agent-coding/SKILL.md) 负责上下文使用、模型选择、失败恢复与按任务验证。Agent Note 记录决策的理由；不复述现行工作流，也不授予执行、同步或发布授权。

## 演进闭环

建立从单次工程经验到仓库资产的自增强闭环：

1. **发现模式**：在日常开发与重构中形成的非平凡架构或运营决策 $\rightarrow$ 提炼为 Agent Note（`proposed` $\rightarrow$ `implemented`）。
2. **固化为 Skill**：当同类操作或工作流模式反复出现（例如发版流程或 SDK 适配） $\rightarrow$ 将最佳实践固化为 `.agents/skills/<skill-name>/SKILL.md`。
3. **固化为 Gate**：当规则可以通过脚本确定性校验 $\rightarrow$ 转化为 `scripts/` 下的校验命令或 pre-push 门禁，实现由软件工厂基础设施持续守卫治理规范。
