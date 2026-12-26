# Agent Note: Make mount-smoke artifact intent explicit

Status: implemented

## Problem

挂载冒烟原先的混合默认把两个不同问题混在了一起。CI 需要挂载被测 checkout 的产物，而发布必须证明消费者能从 npm 实际装到并挂载发布内容。缺省没有 `FAMILY_TGZS_DIR` 时，`scripts/e2e-mount.sh` 打包本地聚合包，`scripts/e2e-mount-rewrite` 探测 registry 版本并把它判定为未发布的家族依赖悄悄换成本地 workspace tarball。一次全绿的混合运行因此既不能证明 checkout 构建完整，也不能证明已发布家族完整，在发布管线上还会用本地 `file:` tarball 掩盖缺失的 registry 依赖。

## Decision

`scripts/e2e-mount.sh` 只保留由 `FAMILY_TGZS_DIR` 选择的两个明确意图，并在挂载前打印所选意图。`FAMILY_TGZS_DIR` 非空时选择 checkout intent：脚本把聚合包打进自己持有的 scratch 目录，对调用方 tarball 目录运行 `scripts/e2e-mount-rewrite --family-dir`，并在一个 scratch home 里挂载改写后的聚合 tarball。`FAMILY_TGZS_DIR` 为空时选择 registry intent：脚本不打包 checkout 包，也不调用改写器，而是用 `dsh plugin` 直接从 registry 安装已发布包。

`scripts/e2e-mount-rewrite` 只保留 family-directory 改写路径。它不再探测 npm 版本、不再对照已发布版本列表解析范围，也不再打包 workspace 目录。没有 `--family-dir` 时它让 `package.json` 保持逐字节不变并报告 registry intent 不改写依赖；有 `--family-dir` 时它把仓内家族依赖改写为打过补丁的 scratch 副本，让外部卫星包继续走 registry，缺少 workspace tarball 时直接报错，保持调用方 tarball 只读，并保留递归嵌套改写、缓存与环保护。

Registry intent 在两个独立 scratch home 中跑两条 lane，tarball integrity 规则与 legacy 处理归 [release registry integrity and legacy verification](../process/2026-12-26-release-registry-integrity-and-legacy-verify.md) 所有，保留的 CI checkout 分工归 [plugin-mount local tarballs](../testing/2026-09-23-plugin-mount-smoke-local-tarballs.md) 所有。CI `plugin-mount` 保留打包步骤并传 `FAMILY_TGZS_DIR`；release `verify-release` 传 `RELEASE_VERSION` 并跑 registry intent。

## Alternatives considered

保留混合 auto 回落作为默认被否决，因为它的成败取决于发布时序：缺失或滞后的 registry 依赖会被新打出来的 workspace tarball 掩盖，导致发布可以为消费者无法一起安装的包创建 GitHub Release。

把所有冒烟都改成只测 checkout 被否决，因为发布验证的意义正是证明 npm 消费者能装上已发布聚合包及其精确钉住的卫星依赖，而卫星包不属于本仓 checkout 的 workspace 打包集合。

新增第三个 strict-registry 开关同时保留 auto 模式被否决，因为这会在新路径旁边继续保留 registry 探测与 workspace 打包生命周期。删除 auto 模式让冒烟只剩单一意图分支，删掉的是含糊的选择策略本身，而不是把它搬走。

## Consequences

本地不带 `FAMILY_TGZS_DIR` 运行 `bash scripts/e2e-mount.sh` 测的是线上 registry 包（默认取线上 `dist-tags.latest`，给了 `RELEASE_VERSION` 时取该版本）。要验证未发布的 checkout 改动，需要先构建并打包出 `FAMILY_TGZS_DIR`，这正是 CI `plugin-mount` 已经遵循的显式契约。

`NPM_PUBLISH_ENABLED='false'` 暂停模式无法再通过隐式 workspace 回落让 `verify-release` 挂载未发布的 tag，因为该回落已删除；暂停 npm 发布时必须为验证显式选择 checkout tarball lane。改写器单测覆盖 registry intent 逐字节不变与 family-directory 契约，`scripts/e2e-mount.test.mjs` 钉住 registry lane 不打包、不改写的边界。
