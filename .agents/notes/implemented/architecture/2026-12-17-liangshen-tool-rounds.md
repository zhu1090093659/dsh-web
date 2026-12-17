# Agent Note: LiangShen tool rounds on DeepSeek V4.1 Flash 1214

Status: implemented

## Problem

A shared persona gave both transports the same instructions. It could direct a native session to call an unavailable program tool or split independent reads across serial programs. The catalog also prescribed output syntax that conflicted with the host SDK. A count of wire calls hides the difference between a batch and an extra model round.

## Decision

The persona describes the goal, scope, evidence and verification. The catalog uses the effective presentation to describe batching, result handling and namespace activation. The host supplies the SDK syntax, concurrency limits and permissions. Deployment keeps the existing model route and one presentation per session. The [package guide](../../../../packages/dsh-liangshen/README.md) documents the settings.

## Evidence

The [1214 release](https://api-docs.deepseek.com/zh-cn/news/news261214/) attributes shorter waits to parallel calls with comparable output length. The [model card](https://huggingface.co/deepseek-ai/DeepSeek-V4.1-Flash-1214) lists 61.1 for 1214 and 39.2 for 1017 on Terminal-Bench 4.1 and specifies Claude Code for the 1214 coding results. [Vals AI](https://www.vals.ai/benchmarks/terminal-bench-4-1) lists 44.95% for 1214 with Mini-SWE-agent. Scores across harnesses do not isolate a transport effect. [Artificial Analysis](https://artificialanalysis.ai/models/deepseek-v4-1-flash) measures output volume and task time separately for Max. We keep both metrics.

The [V4.1 technical report](https://arxiv.org/abs/2609.19969) covers long-input costs and KV compression. The [cache guide](https://api-docs.deepseek.com/zh-cn/guides/kv_cache/) requires matching a stored prefix. [Tool loading](https://api-docs.deepseek.com/zh-cn/guides/tool_calls/) varies by API. Changing the top-level tool list can invalidate that prefix. A [DSH user report](https://github.com/deepseek-ai/deepseek-harness/discussions/15678) describes this risk in long sessions. A [1214 field test](https://linux.do/t/topic/3363540) reports a modest timing difference on one task. Both observations are anecdotal.

## Alternatives considered

Switching the default to native based on a public score mixes harness and model effects. PTC supports one program for independent reads and is recommended in the [computer use guide](https://api-docs.deepseek.com/zh-cn/guides/computer_use/). Desktop actions still need authorization and a fresh observation before retries.

Changing presentation or reasoning effort during a session would alter caller settings and could disrupt prefix reuse. The [thinking mode guide](https://api-docs.deepseek.com/zh-cn/guides/thinking_mode/) also gives the API client responsibility for reasoning history. The preset leaves it with the host.

## Consequences

The benchmark counts steps with wire calls and tracks completed PTC actions separately. A batch can execute serially. For a controlled comparison, keep the endpoint, checkpoint, effort, task set and budget fixed. Compare P and N for the same candidate persona, B and P for the same PTC transport. Track success, errors, wall time, tool rounds and output tokens. The [API alias](https://api-docs.deepseek.com/zh-cn/updates/) moves with releases, so record the evaluation date and provider version. Offline tests verify the instructions and counting rules only.
