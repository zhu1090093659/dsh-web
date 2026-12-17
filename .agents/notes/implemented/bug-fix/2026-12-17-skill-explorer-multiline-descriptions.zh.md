# Agent Note: 技能中心的普通多行描述

Status: implemented

## Problem

[#2134](https://github.com/zhu1090093659/dsh-web/issues/2134) 中的技能从下一行缩进处开始写 YAML 描述，技能中心漏列了该技能。扫描和导入都要求描述非空。只读取键所在行还会截断从该行开始、在后续行续写的文本。

## Decision

共用的 frontmatter 解析器将 `description` 和 `whenToUse` 的缩进续行与键所在行的文本折叠为一行，遇到下一个顶层字段就停止。显式 `|` 和 `>` 块沿用原有的文本处理方式。

## Alternatives considered

放宽扫描过滤条件会展示信息不完整的条目，导入校验也会与扫描结果不一致。

完整的 YAML 解析器会增加运行时依赖，还可能改变其他字段的解释方式。插件只需要处理技能元数据用到的少量 YAML 语法。

## Consequences

扫描和导入共用这项修复。解析测试覆盖字段边界和空值，文件系统测试验证即使注册表为空，`user-dsh` 分组也会列出该技能，保留完整描述和可编辑状态。
