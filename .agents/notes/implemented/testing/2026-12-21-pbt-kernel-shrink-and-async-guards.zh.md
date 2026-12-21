# Agent Note: PBT 内核同步谓词门禁与保持分支/来源映射的 shrink

Status: implemented

## Problem

仓库属性测试微内核 `shared/testing/pbt.ts` 此前有三处缺口，会把属性测试静默削弱或无法缩小反例。第一，`forAll` 类型上声明谓词返回 `void | boolean`，但运行时把任何 Promise 返回值当作非 `false` 判为通过：误传 `async` 回调会立刻报告 `passed: runs`，真正的断言却在后台游离 Promise 里执行（失败也只变成 unhandled rejection 而不是测试失败）。第二，`arb.map` 与 `arb.oneOf` 完全没有实现 `shrink`，经映射或联合生成的反例永远缩不动。第三，若只做朴素的组合 shrink 而不记录来源/分支映射，多轮收缩会在第一层后停住（上一轮 `shrink` 现场造出的对象不是 `generate` 的产物，查不到来源表）；同时 `integer.shrink` 收到 `NaN` 时会在 `Math.trunc(NaN) !== 0` 上死循环。

## Decision

`forAll` 逐个检查谓词返回值：若是 thenable（带 `then` 方法的对象或函数），立即挂一个空 `.catch(() => undefined)` 吞掉潜在 rejection，并返回一个绕过 shrink 循环的哨兵错误同步抛出，提示改用显式 `await` 循环驱动异步代码。`arb.map` 维护最近 512 条 `{ source, mapped }` 的有界环，并在 `shrink` 内每次 `yield` 映射候选时也登记新对，跳过映射器抛错的候选，从而支持多层嵌套 `map` 递归收缩。`arb.oneOf` 用 `WeakMap`（对象值）与有界 `Map`（原始值键为 `typeof value + ':' + String(value)`，超 4096 条清空）记录每个生成值的来源分支下标，并在 `shrink` 产出的每个候选上登记同一来源分支下标，只调用该来源分支的 `shrink`。`arb.integer` 的 `shrink` 对非有限数直接返回。

## Testing

`scripts/pbt-kernel.test.mjs`（通过 `pnpm test:scripts` 走 Node 内置 `node:test` 运行，直接 import `shared/testing/pbt.ts`）覆盖：同步通过报告确定性、对已 resolve / reject / 按值返回 thenable 的谓词同步抛错且零 `unhandledRejection` 事件、`map` 源值优先收缩多轮后得到最小 `{ value: 20 }`、跳过使映射器抛错的收缩候选得到最小 `36`、`oneOf` 在 40 个 seed 下保持分支有效并缩到 `{ tag: 'num', n: 0 }` 或 `{ tag: 'str', s: '' }`、原始值分支重叠处理、非有限整数收缩安全、嵌套 `map`/`oneOf` 反例确定性。全量 `test:scripts` 通过（576 过 1 跳过 0 失败）。

## Alternatives considered

把 `forAll` 改成 async 并 await 谓词 Promise 被否决：会把返回类型从 `PropertyReport` 改成 Promise，让现有 7,700 多个不同步 await 返回值的调用方静默变成游离 Promise 断言。

给 `oneOf` 做跨分支通用收缩（拿 `value` 喂给每个分支的 `shrink`）被否决：分支 shrinker 对异构形状可能抛错或对非数死循环，而且收缩会跨类型/跨分支跑到不属于该分支的反例。

只在 `generate` 里登记来源、不登记 `shrink` 产出的值被否决（测试实证这样映射对象反例只能缩一轮就停）。

## Consequences

现有同步调用方行为不变（全仓扫描确认 0 处 `forAll` 传 `async` 回调）。误把 `async` 传给 `forAll` 的测试代码现在立即带可操作信息失败，不再产出假绿。使用 `arb.map` 与 `arb.oneOf` 的属性测试反例现在能缩到最小分支/来源值。异步不变量必须改用 `createPrng(seed)` 显式循环内 `await` 编写。相关机器门禁见 [Business test discipline as machine-enforced gates](2026-09-16-business-test-discipline-gates.md)。

后续波次记录：[2026-12-21-ssh-pbt-wave-and-coverage-strata](./2026-12-21-ssh-pbt-wave-and-coverage-strata.zh.md) 将上述内核规则应用到 K01-K20 属性测试波次。
