# Agent Note: Verify npm dist-tags, tarball integrity and online packages before release

Status: implemented

## Problem

`scripts/verify-registry.mjs` 原先只检查 `<registry>/<name>/<version>` 是否返回 HTTP 200。这会漏掉三类发布事故：`dist-tags.latest` 还停在旧版本上、tarball 字节或被上传的产物与版本元数据描述不符、以及归档内容覆盖不完整（只上传或只索引了一部分内容）。同时 release `verify-release` 打包本地聚合包并把未发布家族依赖改写到 workspace tarball，从未证明 npm 消费者真能装上已发布家族。借鉴 alma `k2_publish.go` 的契约（先验 size/sha512/blockmap 覆盖、拒旧版覆盖 feed、先产物后 feed、禁缓存下载线上文件比字节数与摘要并重试）给 dsh-web 提供了具体的 registry 侧锚点。

## Decision

`verify-registry.mjs` 在同一个 `assertPublished` 重试循环里校验每个非 private 家族包，并在 CLI 默认带上 legacy 聚合包（默认值不变：60 次尝试、间隔 30 秒、每请求 15 秒、`SWEEP_CONCURRENCY` 为 4 且结果保持输入顺序，退出码 0 通过 / 1 校验失败 / 2 用法错误）。每个请求都带 `Cache-Control: no-cache` 与 `Pragma: no-cache`，对应 alma 禁缓存回读线上产物的做法。

对每个家族包的目标版本 `X.Y.Z`，单轮扫描读取 packument 与版本文档并下载 `dist.tarball`。packument `dist-tags.latest` 必须是合法 semver 且在 semver 意义下不早于 `X.Y.Z`：并发发布的更新版本允许存在，旧版本占据 tag 时报告 `stale feed` 并在预算内按传播滞后重试。版本文档必须返回 200、`name` 与 `version` 匹配且带有 `dist.tarball` 与 `dist.integrity`。下载字节必须匹配 SRI `integrity` 对应算法的摘要（规范 base64 且摘要字节长度等于算法要求：sha512 64、sha384 48、sha256 32、sha1 20）以及存在时的 `dist.shasum`，并且在有数值 `Content-Length` 响应头时字节数与其相等。

Tarball 内容由纯 Node 的 gzip/tar 解析器检查（不起子进程），让覆盖度与身份检查与哈希校验同时进行。普通文件字节总和必须等于 `dist.unpackedSize`，且任何 tar 条目都不能越过归档末尾，即使截断字节自身的 SRI 与元数据一致也不例外。`dist.fileCount` 必须落在普通文件数与普通文件加目录项数之间：pnpm 打包算出的元数据只数文件，而对预先打好的 tgz 执行 `npm publish` 会把显式目录项也计入（冻结的 legacy `0.3.6` 由 GNU tar 以 `rewrite/` 根目录打出，含 9 个文件、2 个目录项，`fileCount: 11`、`unpackedSize: 67473`）。根 manifest 条目（任意单层顶层目录下的 `package.json`）必须与期望包名和版本一致，声明的 `dsh.bundle.patch` 目标必须存在于归档内。

Legacy `@linxin666/dsh-web-ui-all` 按它自身的 `dist-tags.latest` 校验而不是发布版本号，因为它的双发窗口已关闭（`LEGACY_DUAL_PUBLISH_WINDOW_OPEN = false`），registry 上的 `latest` 停在带 `deprecated` 提示的 `0.3.6`。校验要求它的 `dist-tags.latest` 能解析到版本文档与通过同一套 integrity 和覆盖检查的 tarball，并要求内嵌与元数据里的 `dsh.migrate.to` 等于 `@linxin666/dsh-web-all`。

Release `verify-release` 给 `bash scripts/e2e-mount.sh` 设置 `RELEASE_VERSION: ${{ github.ref_name }}`，不传 `FAMILY_TGZS_DIR` 并去掉本地 `Build` 步骤（保留 `pnpm install` 与钉版 CLI `DSH_CLI_VERSION`，因为 Playwright 从 checkout 运行）。Registry intent 在 `current-home` 中从 registry 安装 `@linxin666/dsh-web-all@<version>`，核对 `package.json` dependencies、恰好一行 `dsh.profile.bundles`、盘上 `node_modules` 版本和 `--dump-config`，再在 OS 分配端口启动 `dsh web` 并运行 Playwright 挂载 lane 与宿主日志失败检查。在 `legacy-home` 中先运行 `verify-legacy-artifact`（同一套硬 integrity/覆盖/manifest/`migrate.to` 检查），再在该隔离 scratch profile 里尝试官方 `dsh plugin --profile web add @linxin666/dsh-web-ui-all@<latest>`。

官方 legacy 安装成功时，脚本用 `dsh plugin remove` 移除 legacy，断言它已离开 `dependencies`，安装线上 `@linxin666/dsh-web-all@<version>`，并把 current 放到 legacy 原先的 bundle 下标、去掉重复或残留的 legacy bundle 行。官方 legacy 安装非零退出时，脚本打印退出码和命令输出最后 60 行，绝不改版本，也绝不传 `--ignore-scripts` 或 `allow-version` 强绕，随后丢弃这次失败尝试的一次性 scratch 子 profile（失败的原生构建状态会让后续 pnpm 运行重试这些构建），并在干净的 scratch 子 profile 里验证线上目标安装、迁移收尾、`--dump-config`（必须含 current 且不含 legacy）以及启动和 Playwright。

## Measured environment evidence

在 Linux、Node `26.13.1`、pnpm `12.6.0` 下，`node scripts/verify-registry.mjs 0.4.36 --attempts 1` 对 `https://registry.npmjs.org` 以退出码 0 通过，输出报告 `0.4.36` 的全部 25 个家族包（dist-tags.latest、tarball integrity、coverage）与 legacy `@linxin666/dsh-web-ui-all@0.3.6` 均验证通过。

在隔离 scratch `DSH_HOME` 里用官方 `dsh plugin --profile web add @linxin666/dsh-web-ui-all@0.3.6` 安装，无论本机 `dsh 0.4.0-alpha.1` 还是 scratch npm 安装的 CI 钉版 `@deepseek-ai/dsh@0.3.0-rc.4` 都以退出码 1 失败，错误为 `Error: ERR_PNPM_EXECUTOR_LIFECYCLE_SCRIPT_FAILED`，卡在 `node-pty@1.1.0 install: node scripts/prebuild.js || node-gyp rebuild`。`node-gyp` 下载 `https://nodejs.org/download/release/v26.13.1/node-v26.13.1-headers.tar.gz` 时在 `EnvHttpProxyAgent.dispatch`（undici 代理分发器）内报 `InvalidArgumentError: invalid onError method`，`cpu-features@0.0.10` 也在同一条 node-gyp 下载路径失败，`ssh2` 报可选 crypto 绑定构建失败后完成。更早的只读探测还量到两个相关的 legacy 陷阱：在同一 profile 先装 current 再叠装 legacy 会撞上原生构建状态；在 `0.4.0-alpha.1` 上加 `--ignore-scripts` 后，官方安装器会因 peer 要求 `^0.1.x-rc.x` 拒绝传递依赖 `dsh-better-sidebar@0.15.2` 与 `@morlay/session-branch@0.0.11` / `session-rdb@0.0.11` / `ui-conversation-message-actions@0.0.11`。

失败的 legacy 安装会在 scratch profile 的 pnpm 状态里留下失败的原生构建记录，紧接着对当前包执行 `pnpm add` 会重试这些构建并在任何输出检查前就以非零退出；在装目标包之前只重置这个一次性 scratch 子 profile 消除了这种残留传递。

完整 `RELEASE_VERSION=v0.4.36 bash scripts/e2e-mount.sh`（registry intent，默认 `PORT=0`）在本机 `dsh 0.4.0-alpha.1` 和 scratch 安装的 `dsh 0.3.0-rc.4` 下都以退出码 0 通过：current 线上安装、`--dump-config` 与 Playwright 通过（各 1 个用例通过），legacy `0.3.6` tarball integrity/coverage/`dsh.migrate.to` 硬校验通过，legacy 官方 CLI 失败输出带着 `ERR_PNPM_EXECUTOR_LIFECYCLE_SCRIPT_FAILED` 打印出来，失败后的干净目标安装、`finalize-migration`、`--dump-config` 不含 `@linxin666/dsh-web-ui-all` 以及第二轮 Playwright 也都通过（1 个用例通过）。所有 `/tmp/dsh-web-ui-e2e.*` scratch 根目录都由退出 trap 清理。

## Alternatives considered

把下载的 tarball 字节与本地 `pnpm pack` 出的 checkout tarball 逐字节比较被否决，因为构建会把绝对 checkout 路径嵌进客户端哈希、归档也带打包元数据，同一份源码在不同目录打出的 gzip 字节不同。registry SRI `integrity`、`shasum`、`unpackedSize`、`fileCount` 区间和内嵌 manifest 身份是随产物一起发布的可移植锚点。

要求每个家族包 `dist-tags.latest === version` 被否决，因为工作流并发按 git ref 分组，两个发布 tag 可以重叠运行，已经发出的更新 tag 合理地把 `latest` 向前推。只拒绝 `dist-tags.latest < version` 既符合 alma 拒绝用旧版覆盖新 feed 的规则，也照样抓住滞后或打错 tag 的 feed。

通过 `pnpm --ignore-scripts` 或固定一组 `allow-version` 豁免强装 legacy `0.3.6` 被否决，因为这绕过官方安装器的安全与兼容门，依赖随运行时变化的版本专属豁免，还掩盖了真实用户安装会发生什么。把 legacy 安装任何失败都判为发布硬失败也被否决，因为冻结的 `0.3.6` 已 deprecated 且过不了当前构建/运行时门，会让每次发布都被与目标版本质量无关的 legacy 状态卡死。所选规则对 legacy 产物或 feed 损坏硬失败，同时严格验证目标安装、`--dump-config` 与渲染。

## Consequences

每轮 `verify-registry` 扫描对每个家族包发 3 个 GET（packument、版本文档、tarball），外加 legacy 的 3 个，按每次 4 个包并发并带 no-cache 头拉取。坏字节、滞后 feed 指针、传错的 tarball 或短覆盖会一直记为 miss，直到传播收敛或重试预算耗尽；负测试在不用真实定时器的前提下确定性覆盖每一种形态。

`release.yml` 保持原有 job id 与名称、不新增检查；四个冻结必需 context（`CI checks`、`plugin-mount`、`Validate PR contribution evidence`、`guard-agent-notes`）完全不动。去掉 `verify-release` 里多余的 `Build` 步骤缩短发布验证墙钟时间，推进 CI 优化清单的发布 lane 运行时长目标而不改动清单任何编号 lane 变更。`docs/publish-prep.md` 与 `dsh-web-release` 技能记录同一套现行命令与门禁。
