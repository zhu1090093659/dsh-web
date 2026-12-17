# Agent Note: 梁神模式与 DeepSeek V4.1 Flash 1214 的工具轮次

Status: implemented

## Problem

两种调用方式共用同一套具体指令，导致原生会话可能尝试调用不存在的程序工具，独立读取也可能被拆进多个串行程序。目录规定的输出语法还与宿主 SDK 冲突。仅统计顶层调用次数，无法区分同一步批量调用与新增一轮模型请求。

## Decision

角色提示保留目标、权限边界、证据和验收要求。工具目录按实际呈现方式说明分批、结果处理和命名空间激活。SDK 语法、并发限制与权限由宿主管理。预设沿用现有模型路由，会话内保持一种呈现方式。[包使用指南](../../../../packages/dsh-liangshen/README.md) 说明相关配置。

## Evidence

[1214 公告](https://api-docs.deepseek.com/zh-cn/news/news261214/) 指出，输出长度相近时，并行调用可减少等待。[模型卡](https://huggingface.co/deepseek-ai/DeepSeek-V4.1-Flash-1214) 列出的 Terminal-Bench 4.1 成绩为 1214 版 61.1、1017 版 39.2，注明 1214 编程成绩使用 Claude Code。[Vals AI](https://www.vals.ai/benchmarks/terminal-bench-4-1) 列出的 1214 配合 Mini-SWE-agent 成绩为 44.95%。跨框架分数无法分离工具呈现方式的影响。[Artificial Analysis](https://artificialanalysis.ai/models/deepseek-v4-1-flash) 分开报告 Max 档的输出量与任务用时。梁神评测也保留这两个维度。

[V4.1 技术报告](https://arxiv.org/abs/2609.19969) 讨论长输入成本与 KV 压缩。[缓存指南](https://api-docs.deepseek.com/zh-cn/guides/kv_cache/) 要求匹配已落盘的前缀。[延迟加载能力](https://api-docs.deepseek.com/zh-cn/guides/tool_calls/) 随接口而异。更改顶层工具列表可能导致前缀失配。[DSH 用户反馈](https://github.com/deepseek-ai/deepseek-harness/discussions/15678) 记录了长会话中的此类风险。[1214 社区实测](https://linux.do/t/topic/3363540) 在一个任务上观察到的用时差异较小。两者都是个案。

## Alternatives considered

依据公开分数改成默认原生调用会混入执行框架和模型的影响。PTC 支持在一个程序里合并独立读取，[自动电脑操作指南](https://api-docs.deepseek.com/zh-cn/guides/computer_use/) 也推荐使用 PTC。桌面操作仍需授权，重试前需要重新观察状态。

在会话中自行切换呈现方式或思考强度会改变用户设置，也可能影响缓存前缀复用。[思考模式指南](https://api-docs.deepseek.com/zh-cn/guides/thinking_mode/) 还要求 API 客户端按协议管理历史推理内容。预设将该职责留给宿主。

## Consequences

评测分别记录有顶层调用的模型步骤与已结束的 PTC 内部执行。同一批操作也可能串行执行。对照时固定端点、模型版本、思考强度、任务集和预算。用 P 与 N 比较相同候选角色下的两种调用方式，用 B 与 P 比较同一 PTC 呈现下的角色差异。一起检查成功率、错误、实际耗时、工具轮次和输出量。[官方 API 别名](https://api-docs.deepseek.com/zh-cn/updates/) 会随发布更新，需记录评测日期和提供方版本。离线测试只能验证指引与计数规则。
