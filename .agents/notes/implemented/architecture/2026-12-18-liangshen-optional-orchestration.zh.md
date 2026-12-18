# Agent Note: 梁神可选编排组件跟随宿主安装树

Status: implemented

## Problem

0.3.0-rc.4 之后的 Harness master 删除了 Workflow 与 Ralph 的包清单，但磁盘上可能仍保留旧构建产物。梁神内置组合声明了这两类行，因此这些包无法解析时，预设挂载会拒绝新建会话。若从本仓库解析这些包，还会错误选中 rc.4 开发依赖，使失效声明继续保留。

## Decision

声明过程按实际运行的宿主递归整理可选编排组件。分别通过宿主基础 URL 与入口脚本解析每个包，存在时保留 Workflow 与 Ralph，不存在时省略。委派、`run_code`、呈现选择和 persona 保持不变。

包 README 说明用户可见规则：workflow 工具保持私有，Workflow 与 Ralph 按宿主能力条件挂载，新建会话不依赖这些可选引擎。

## Alternatives considered

无条件禁用 Workflow 与 Ralph 会让仍提供这些包的 rc.4 安装失去可用能力。仅从本包通过 `import.meta.resolve` 解析会选中开发依赖闭包并重复失败的挂载。让注册表报告预设无效虽然能暴露上游移除，却会使所有梁神新会话无法创建。

## Consequences

当前源码检出在 Workflow 与 Ralph 被移除后仍能创建梁神会话。仍提供这些包的宿主保留原有行和行为。组合解析器与随包 YAML 继续作为基础声明的事实源，过滤在注册时完成，不改写预设文件。

## Testing

组合测试覆盖所有可选包存在时保留完整行，以及三类编排包全部缺失时递归省略。包类型检查与构建通过，27 个测试文件、512 个测试全部通过。真实 Headless profile 成功创建会话 `session-94ec7539-fba7-4d60-81df-cef049cfc6c6`，未出现 Workflow、Ralph 或预设无效错误。
