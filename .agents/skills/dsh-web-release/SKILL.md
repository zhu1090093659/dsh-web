---
name: dsh-web-release
description: Execute an explicitly authorized dsh-web release or satellite-first version alignment, or run release compatibility audits without publishing. Loading this skill or repairing release CI does not authorize publishing.
whenToUse: Explicit dsh-web release/publish requests, or release-pipeline, compatibility, upgrade, and published-version audits. Audit-only tasks read relevant sections and never bump, tag, push, or publish. Not routine commits or content-only satellite PRs.
user-invocable: true
disable-model-invocation: false
---

# dsh-web 发布（release / publish）

本技能只固化跨五仓发版的执行顺序、授权边界和恢复判据。具体流水线步骤归 [.github/workflows/release.yml](../../../.github/workflows/release.yml) 与各卫星仓 `release.yml`，门禁块、兼容边界与发布后 registry/挂载机制归 [docs/publish-prep.md](../../../docs/publish-prep.md)，发布说明格式归 [docs/AGENTS.md](../../../docs/AGENTS.md)「发布说明」。本文不复述会漂移的脚本内部实现清单。

## 授权与执行位置（先读）

- **区分授权范围**：加载本技能、修发布 CI、核对版本或做兼容审计**不构成发版授权**。只有用户当前明确要求实际发布（或明确授权对齐 bump/tag/push/deprecate 等子动作）时才执行对应动作；每次涉及推送、打/删/重推 tag、npm publish/deprecate、创建/修改 GitHub Release 或触发远端 workflow 的命令都必须在当前明确授权覆盖内。未指定版本号且已获发布授权时按第 0 节默认下一个 patch，不另追问版本号。
- **发版直接在主 checkout 执行，不建工作树、不建 `release/*` 分支**：全程在 `git worktree list` 的主工作目录操作，本条优先于通用 `agent-parallel-dev` 工作树隔离建议。依据见 [release-runs-in-main-checkout Note](../../notes/implemented/process/2026-12-26-release-runs-in-main-checkout.md)。
- **共享树保护**：切 `dev`/`main` 前必须 `git status --porcelain` 为空；发现其他会话的未提交改动时停下协调，不 stash、不清理、不带着未提交 bump 切分支。只按精确路径 `git add -- <paths>` 并用 `git commit -m "<msg>" -- <paths...>` 提交；禁止 `git add -A`、宽泛 `git add .agents/skills .agents/notes`、`git reset --hard`、`git checkout .`、`git clean`、`git stash -u` 和强推。
- **子模块防空目录误入父仓**：对每个 `satellites/<name>` 执行 `git -C` 前先确认 `git submodule status` 对应行无 `-` 前缀（或 `test -e satellites/<name>/.git`）。
- **运行时探针隔离**：升级/回退/挂载验证一律用独立 scratch `DSH_HOME`（`/tmp/dsh-verify-<topic>`，必要时同时隔离 scratch `HOME`）和非服务占用端口（优先 OS 分配），本会话内回收全部探针 PID 并删除临时目录；隔离 `DSH_HOME` 与在主 checkout 跑 git 是两件事。

## 仓库事实与单一事实源

- **家族包与版本契约**：家族清单由 [family-packages.mjs](../../../scripts/lib/family-packages.mjs) 的 `walkFamilyPackages` 非递归扫描 `packages/*/package.json` 决定（不会碰到 `packages/dsh-web-all/src/shells/package.json` 这类 marker 文件）；根 `package.json` 是 `private` 不发 npm，但 `version` 必须与家族包一致、`dependencies["@linxin666/dsh-web-all"]` 必须是 `^<X.Y.Z>`，由 [verify-version.mjs](../../../scripts/verify-version.mjs) 和 [root-alias-pin.mjs](../../../scripts/lib/root-alias-pin.mjs) 强制（依据 [root alias caret Note](../../notes/implemented/architecture/2026-09-29-root-alias-caret-aggregate-range.md)）。`verify-version.mjs` 与 `release-notes.mjs` 都只接受纯三段版本（`X.Y.Z` / `vX.Y.Z`，无 `-rc` 后缀）；常规发版 tag 固定为 `vX.Y.Z`，要发 prerelease tag 必须先显式改发布脚本与校验器并获授权。
- **生成产物全部不入库**：`packages/*/lib/`、`market/dist/` 和 `sync-shared` 副本均 git-ignored（`git ls-files` 为 0）；不要提交 `lib/` 或 `market/dist`，也不要假设 CI 在 Build 前比对已提交的 `market/dist`。市场产物由本地 `market:fetch && market:build && market:check` 预检和 [deploy-market.yml](../../../.github/workflows/deploy-market.yml) 在部署时重建（详见 [docs/market-and-satellites.md](../../../docs/market-and-satellites.md)）。
- **版本 tag 与分支模型**：`dev` 是集成分支，`main` 是发布分支；发布 tag 从 `main` 打。近期正式发版（如 `v0.4.45`、`v0.4.44`、`v0.4.43`）都是**在 `dev` 上提交 `chore(release): bump to X.Y.Z`，`main` 快进到同一提交后打 tag 并推送**，`dev`、`main`、tag 同指一个提交，不存在把 `main` 再 merge 回 `dev` 的额外合并提交。
- **发布通道**：npm 发布由 `release.yml` 在推送 tag 后用仓库 secret `NPM_TOKEN` 执行，不依赖本机 npm 登录态。开关是 `release.yml` 顶部的 `NPM_PUBLISH_ENABLED`（当前 `'true'`）；钉住的验证 CLI 是该文件的 `DSH_CLI_VERSION`。`release.yml` **只有 `push: tags: ['v*']` 触发器，没有 `workflow_dispatch`**；四个卫星仓的 `release.yml` 有 `workflow_dispatch`（输入 `tag`，重跑已有 tag 且跳过已发布 npm 版本）。
- **legacy 聚合包已冻结**：`@linxin666/dsh-web-ui-all` 已冻结在已弃用的 `0.3.6`；[publish-legacy-aggregate.mjs](../../../scripts/publish-legacy-aggregate.mjs) 的 `LEGACY_DUAL_PUBLISH_WINDOW_OPEN = false`（窗口硬关闭），`release.yml` 调用它只是走跳过日志。常规发版**不再双发旧包、也不执行 `npm deprecate`**；旧 profile 的迁移/验证边界按 [docs/publish-prep.md](../../../docs/publish-prep.md) 和 [release-registry-integrity-and-legacy-verify Note](../../notes/implemented/process/2026-12-26-release-registry-integrity-and-legacy-verify.md) 执行，禁止绕过兼容性门或剥离代理环境伪造 legacy 安装通过。
- **跨平台命令与路径**：本机代码根可能是 `/home/zcl/code/dsh-web`（local1）或 Mac 路径，一律在仓库根执行相对路径命令；修改 JSON 用 Node 脚本，不要用 BSD `sed -i ''`（GNU sed 下直接失败）或递归 `find packages -name package.json`（会误伤 `src/shells/package.json`、`lib/shells/package.json` marker）。

## 0. 目标版本与发版前兼容审计

1. 确定 `PREVIOUS_VERSION` 与 `TARGET_VERSION`（用户给了合法版本号就按用户的；未给时取远端最新正式 `vX.Y.Z` tag 并核对 npm 已发布后 +1 patch）：

```sh
PREVIOUS_TAG="$(
  git ls-remote --tags --refs --sort=-version:refname origin 'v*' \
    | awk '$2 ~ /^refs\/tags\/v[0-9]+\.[0-9]+\.[0-9]+$/ { sub("refs/tags/", "", $2); print $2; exit }'
)"
test -n "$PREVIOUS_TAG" || { echo "No previous release tag"; exit 1; }
PREVIOUS_VERSION="${PREVIOUS_TAG#v}"
test "$(npm view "@linxin666/dsh-web-all@$PREVIOUS_VERSION" version)" = "$PREVIOUS_VERSION" \
  || { echo "Remote tag and npm publication disagree"; exit 1; }

TARGET_VERSION="${TARGET_VERSION:-}"
if [ -z "$TARGET_VERSION" ]; then
  IFS=. read -r MAJOR MINOR PATCH <<EOF
$PREVIOUS_VERSION
EOF
  TARGET_VERSION="$MAJOR.$MINOR.$((PATCH + 1))"
fi
test "$(printf '%s' "$TARGET_VERSION" | awk -F. 'NF==3 && $1 ~ /^[0-9]+$/ && $2 ~ /^[0-9]+$/ && $3 ~ /^[0-9]+$/ {print 1}')" = "1" \
  || { echo "TARGET_VERSION must be numeric X.Y.Z"; exit 1; }
if npm view "@linxin666/dsh-web-all@$TARGET_VERSION" version >/dev/null 2>&1; then
  echo "Version $TARGET_VERSION already on npm; choose another version"; exit 1
fi
printf 'Previous: %s; target: %s\n' "$PREVIOUS_VERSION" "$TARGET_VERSION"
```

若 tag 与 npm 记录不一致或目标版本已被占用，停止并按第 4 节恢复规则处理，不猜版本号、不覆盖已发布版本。

2. 打 tag 前完成自动升级兼容审计（只读审计请求可只做本节并报告）。依据 `git diff <previousTag>..HEAD`、目标 profile 格式与实际更新代码逐项核对：
   - **真实更新入口**：仓内 plugin-manager HTTP 网关（`packages/dsh-plugin-manager/src/host/` 下的 update/migrate/updates/install/remove 路径）、官方详情页与 `pluginManager.updateBundle`、官方 `dsh plugin` CLI，以及 `dsh-usage` 侧栏内联更新（`packages/dsh-usage` 的 update/apply 与 restart 调用）。先读当前源码确认入口与行为，不照抄旧版本清单。
   - **关键现行语义**：直接 `dsh web` 只启动磁盘已装版本，不做自动升级或旧包名迁移；各更新入口在版本选择（npm `latest` vs 宿主兼容最高版）、是否写精确依赖、是否移动 `dsh.profile.bundles` 下标、失败恢复上存在差异（近期发布说明如 `docs/release-notes/v0.4.45.md` 的升级引用块可作线索，写新说明时以当前源码复核）。差异必须在 release notes 写明，验证矩阵覆盖实际改动到的入口。
   - **冻结契约与兼容面**：包名/`exports`/`dsh.bundle`/`dsh.client`、loader 行 id 与 `name`、聚合 self 行与 `tombstones:`、profile `package.json`/`pnpm-lock.yaml`/`cordis.patch.yml`/`disabled` 覆盖/bundle 顺序、设置 section id、HTTP 路径/请求头、localStorage/配置键、schema 默认值、`dsh.engines.dsh` 下限（不得高于发布验证和 CI 钉住的 `DSH_CLI_VERSION`）、跨平台路径/权限/进程重启语义，以及 tarball 内实际文件（不能只看源码）。
   - **隔离矩阵**：在 scratch `DSH_HOME`/`HOME` 下验证全新安装、上一正式版 `PREVIOUS_VERSION` 升级到目标版（以及涉及 legacy/跨版本时的真实旧 profile）、幂等重试与失败回滚，确认无新旧双挂载、无重复 loader row、无配置丢失。涉及路径/进程/桌面生命周期的改动按平台补证；未做真实平台实机验证的在 release notes 如实标注覆盖边界和人工恢复/回退命令，不能写成已验证。
   - 缺迁移测试、回滚路径或兼容映射时阻断 bump/tag；不要试图用「升 major 就豁免」跳过。

## 1. 版本 bump（本仓本地预修改，先不提交）

本节重写根 `version`、`dependencies["@linxin666/dsh-web-all"]` 与全部家族 `version` 并刷新锁文件 specifier，为生成 release notes 和本地检查做准备；**提交与推送放到第 3 节，且必须等第 2 节四个卫星版本已在 registry 可解析、gitlink 已就位后一起提交**。

```sh
: "${TARGET_VERSION:?set TARGET_VERSION first}"
node --input-type=module - <<'JS'
import { readFileSync, writeFileSync } from 'node:fs'
import { walkFamilyPackages } from './scripts/lib/family-packages.mjs'

const version = process.env.TARGET_VERSION
if (!/^\d+\.\d+\.\d+$/.test(version ?? '')) throw new Error('TARGET_VERSION must be numeric X.Y.Z')
const writeJson = (path, data) => writeFileSync(path, JSON.stringify(data, null, 2) + '\n')
for (const { pkgPath } of walkFamilyPackages(process.cwd())) {
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'))
  pkg.version = version
  writeJson(pkgPath, pkg)
}
const rootPath = 'package.json'
const root = JSON.parse(readFileSync(rootPath, 'utf8'))
root.version = version
root.dependencies['@linxin666/dsh-web-all'] = '^' + version
writeJson(rootPath, root)
JS
pnpm install --lockfile-only --ignore-scripts
node scripts/verify-version.mjs "$TARGET_VERSION"
```

- `pnpm install --lockfile-only --ignore-scripts` 只刷新 `pnpm-lock.yaml`（含根 `^X.Y.Z` specifier），不触碰本机 `node_modules/@deepseek-ai` 的宿主 pin；工作区内部包由 `linkWorkspacePackages: true` 以 `link:` 解析。后面要更新本机 `node_modules` 里的外部卫星版本时，用 `pnpm run deps:install`（在 lockfile 已更新后走 frozen 链接并恢复宿主 SDK pin，见 [docs/git-and-runtime-ops.md](../../../docs/git-and-runtime-ops.md)），不要裸跑 `pnpm install` 穿透宿主 SDK symlink。
- 若本次改动触及 `market/shell/package.json` 依赖或 `overrides`（独立于根 workspace 的 npm 工程），用 `npm install --prefix market/shell --package-lock-only --ignore-scripts --legacy-peer-deps --no-audit --no-fund` 刷新并提交 `market/shell/package-lock.json`，再用 `npm ci --prefix market/shell --legacy-peer-deps --no-audit --no-fund && npm run build --prefix market/shell` 验证；普通纯版本 bump 不需要动试穿壳锁文件。

## 2. 卫星仓同版本先发与主仓 pin 对齐

四个卫星包在聚合包中作为 `rows:` 外部 npm 行存在，本仓 [packages/dsh-web-all/tests/satellite-rows.spec.ts](../../../packages/dsh-web-all/tests/satellite-rows.spec.ts) 和 `scripts/aggregate.mjs` 强制它们的依赖是**与聚合包 `version` 完全相等的精确版本**（禁 caret，见 [packages/dsh-web-all/AGENTS.md](../../../packages/dsh-web-all/AGENTS.md)）。因此卫星必须先发布同一 `X.Y.Z` 并在 registry 可解析，本仓 tag 管线才能过 `--frozen-lockfile` 和 registry 挂载冒烟。

| 卫星仓 | npm 包名 | 本仓检出 |
| --- | --- | --- |
| dsh-skins | `@linxin666/dsh-client-ui-skin-center` | `satellites/dsh-skins` |
| dsh-pet | `@linxin666/dsh-pet` | `satellites/dsh-pet` |
| dsh-community-plugins | `@linxin666/dsh-client-ui-community-plugins` | `satellites/dsh-community-plugins` |
| dsh-presets | `@linxin666/dsh-client-ui-preset-center` | `satellites/dsh-presets` |

1. 每个卫星仓在自己的 checkout（主 checkout 已初始化的子模块目录或独立克隆，工作树干净）完成：
   - 同步到该仓最新 `origin/main`（干净工作树用 fast-forward）；把该仓根 `package.json` `version` 改为同一个 `X.Y.Z`，写 `docs/release-notes/vX.Y.Z.md`。**卫星仓 `release.yml` 硬性要求该文件存在**，缺失即失败（与主仓 `release.yml` 有兜底不同），内容按读者可感知变化写、禁 emoji。
   - 运行该仓自己的门禁（见各仓 `AGENTS.md`、`package.json` 与 `release.yml` 的 Gate 步骤，如 `pnpm typecheck`、`pnpm test`、`pnpm build` 及该仓内容校验脚本）。按精确路径暂存并提交 `package.json`、`docs/release-notes/vX.Y.Z.md`（及该卫星本次发布必需的其他精确文件），按当前发布授权推 `main`、打 `vX.Y.Z` tag 并推送 tag。卫星 `main` 有分支规则集时走该仓允许的推送/PR 方式，不强推。
   - 轮询到 registry 可解析：`npm view <包名>@<X.Y.Z> version` 输出 `<X.Y.Z>`。若该仓管线只是发布已成功、registry 传播超时或 Release 步骤失败，用卫星仓支持的 dispatch 重跑已有 tag（其 `release.yml` 会跳过已发布版本）：在该卫星仓执行 `gh workflow run release.yml -f tag=vX.Y.Z`（并用 `gh run list --workflow=release.yml` 核对对应 run），**不要删 tag 重推**。
2. 四个卫星版本都在 registry 解析到后，在主 checkout 的 `dev` 分支上对齐本仓：
   - 把 `packages/dsh-web-all/package.json` 中上表四个卫星依赖改成精确的 `<X.Y.Z>`（不带 `^`），并把 `pnpm-workspace.yaml` 的 `minimumReleaseAgeExclude` 里这四个包的四行改成对应的 `@linxin666/...@<X.Y.Z>`（只改这四个包的条目，不动其它行）。
   - 在四个已初始化的子模块里确认目标提交已存在于远端 `main`（`git -C "$d" fetch origin main` 后用 `git merge-base --is-ancestor <sha> origin/main` 核对），检出该发布提交后暂存精确 gitlink 路径（`git add -- satellites/dsh-skins satellites/dsh-pet satellites/dsh-community-plugins satellites/dsh-presets`）。
   - 刷新并安装依赖（保留宿主 SDK pin）：`pnpm install --lockfile-only --ignore-scripts` 更新 `pnpm-lock.yaml`，随后 `pnpm run deps:install` 物化新外部卫星包并保持 `@deepseek-ai` pin。
   - 验证：`pnpm aggregate:check`、`node scripts/verify-version.mjs "$TARGET_VERSION"`，并跑 `pnpm --filter @linxin666/dsh-web-all test`（覆盖 `satellite-rows.spec.ts`）。

## 3. 生成发布说明、本地门禁、提交与打 tag

以下提交仍在主 checkout 的 `dev` 分支。确认 `git status --porcelain` 里只有本次发版要提交的文件，没有他人未提交改动；有他人改动就停下协调。

1. **生成并人工改写 release notes（在本地 tag 创建之前）**：`node scripts/release-notes.mjs "v$TARGET_VERSION"` 要求 tag 参数在本地 git 已能解析（脚本把它直接传给 `git log <prev>..<tag>`），**tag 还没创建时直接跑会失败**。用模块接口对当前 `HEAD` 区间生成草稿（`chore(release)` 提交会被脚本自动跳过）：

```sh
: "${TARGET_VERSION:?set TARGET_VERSION first}"
DRAFT="/tmp/dsh-release-notes-draft-$TARGET_VERSION.md"
node --input-type=module -e "import { collectNotes } from './scripts/release-notes.mjs'; process.stdout.write(collectNotes(process.cwd(), 'HEAD'))" > "$DRAFT"
```

   该草稿只是带包名 scope 标签的提交标题清单，**不是可直接发布的 release notes**。按 [docs/AGENTS.md](../../../docs/AGENTS.md)「发布说明」改写后写入 `docs/release-notes/v$TARGET_VERSION.md`：H1 版本标题、日期与升级前提/兼容差异/回退引用块；固定分组 `新增功能`、`体验优化`、`问题修复`、`安全`、`移除`、`其他变更`（空组省略）；一句一条用户可感知结果；不写提交前缀、包名标签、文件路径、内部产物或实现过程；英文放在 `<details><summary>English</summary>` 折叠视图且分组/顺序/条数镜像。参照近期已提交文件（如 `docs/release-notes/v0.4.45.md`）的排版，写完后 `test -s "docs/release-notes/v$TARGET_VERSION.md"`，收尾时删除 `/tmp` 草稿文件。

2. **跑本地完整发布门禁**：按 [docs/publish-prep.md](../../../docs/publish-prep.md)「发布检查门禁」的现行命令块执行，覆盖 `pnpm build`、根基线（含 `test:scripts`、`lint`、`docs:check`、`i18n:check`、`emoji:check`）、`aggregate:check`、`runtime-deps:check`、`market:fetch && market:build && market:check` 和 `node scripts/verify-version.mjs "$TARGET_VERSION"`。特别注意：主仓 `release.yml` 的 `publish` job **本身不跑** `pnpm lint`、`pnpm docs:check` 和 `pnpm market:check`，这些必须在本地发版前补齐。
3. **在 `dev` 提交精确发版文件并推送 `dev`**：典型发版提交包含根 `package.json`、全部家族 `package.json`（含 `packages/dsh-web-all/package.json`）、`pnpm-lock.yaml`、`pnpm-workspace.yaml`、4 个 `satellites/*` gitlink、`docs/release-notes/v$TARGET_VERSION.md`，以及确有本次发布改动并已审阅的其它精确文件（如 `docs/publish-prep.md` 门禁/宿主 pin 行或 `market/shell/package-lock.json`）。不提交 `lib/`、`market/dist/`、`.agents/skills/` 或无关 `.agents/notes/`。用下面脚本拼精确清单并在 Bash 中执行：

```sh
: "${TARGET_VERSION:?set TARGET_VERSION first}"
mapfile -t PKG_FILES < <(node --input-type=module -e "import { walkFamilyPackages } from './scripts/lib/family-packages.mjs'; import { relative } from 'node:path'; for (const { pkgPath } of walkFamilyPackages(process.cwd())) console.log(relative(process.cwd(), pkgPath))")
RELEASE_FILES=(
  "${PKG_FILES[@]}"
  package.json
  pnpm-lock.yaml
  pnpm-workspace.yaml
  "docs/release-notes/v$TARGET_VERSION.md"
  satellites/dsh-skins
  satellites/dsh-pet
  satellites/dsh-community-plugins
  satellites/dsh-presets
)
# 仅当本次确实修改并审阅了 docs/publish-prep.md 等额外文件时，追加其精确路径。
git add -- "${RELEASE_FILES[@]}"
git diff --cached --name-only   # 逐行核对：只有本次发版文件，无他人文件
git commit -m "chore(release): bump to $TARGET_VERSION" -- "${RELEASE_FILES[@]}"
git show --name-only --format= HEAD
```

   推送前确认 `origin` 指向 `https://github.com/zhu1090093659/dsh-web` 且无 `pushurl` 覆盖，origin/gitlink pre-push 守卫已按脚本头部串联安装。执行 `git push origin dev`（推送须在当前发版授权内），并用 `gh run list --workflow=ci.yml --branch dev --commit "$(git rev-parse HEAD)"` / `gh run watch <run-id>` 确认该提交必需 CI 检查通过。

4. **快进 `main`、打 tag、推送并按序收尾**（确认 `git status --porcelain` 为空后才切分支）：

直推快进路径（本仓维护者近期正式发版路径）：

```sh
: "${TARGET_VERSION:?set TARGET_VERSION first}"
git fetch origin
git checkout main
git merge --ff-only origin/main
git merge --ff-only dev          # 非快进说明 main 有 dev 没有的提交：停下核对上报，禁止把 main merge 回 dev 或 reset
test "$(git rev-parse main)" = "$(git rev-parse dev)"
git push origin main
git tag "v$TARGET_VERSION"
test "$(git rev-parse "v$TARGET_VERSION^{commit}")" = "$(git rev-parse origin/main)"
test "$(git ls-remote --tags --refs origin "v$TARGET_VERSION" | wc -l)" = "0"
git push origin "v$TARGET_VERSION"   # 唯一发布开关：推送 tag 触发 release.yml
git checkout dev
git status --porcelain           # 必须干净；dev、main、tag 同指一个提交，无需 back-merge
```

若 `git push origin main` 被分支保护拒绝直推：不强推，改走 `dev` -> `main` PR 并在必需检查全绿后合入，然后回到主 checkout 执行 `git fetch origin && git checkout main && git merge --ff-only origin/main`，确认 `HEAD` 已包含 bump 提交（`git merge-base --is-ancestor <bump-commit> HEAD`）且 `git status --porcelain` 为空，再执行上面的 `git tag`、`ls-remote` 零占用检查、`git push origin "v$TARGET_VERSION"` 与切回 `dev` 步骤。

## 4. 发布管线行为与失败恢复

### 管线实际行为（以 `release.yml` 为准）

- `publish` job：actionlint → `pnpm install --frozen-lockfile --ignore-scripts` → `typecheck`、`build`、`test`、`test:scripts`、`aggregate:check`、`runtime-deps:check`、`emoji:check`、`test:standards`、`i18n:check` → `node scripts/verify-version.mjs` → 生成 notes 并上传 artifact。notes 规则：`docs/release-notes/<tag>.md` 已提交则直接采用；**缺失时管线调用 `release-notes.mjs` 兜底继续跑，不会中止**（兜底稿含提交标题和 scope 标签，违背 docs/AGENTS 规范，所以靠第 3 节本地 `test -s` 门禁杜绝）。随后当 `NPM_PUBLISH_ENABLED == 'true'` 时执行 `pnpm -r publish --no-git-checks --access public --registry=https://registry.npmjs.org/ --tag latest` → `node scripts/verify-registry.mjs` → `node scripts/publish-legacy-aggregate.mjs`（当前硬编码跳过）。
- `verify-release` job（`needs: publish`）：装钉住的 `DSH_CLI_VERSION` CLI；`NPM_PUBLISH_ENABLED == 'true'` 时直接走 registry intent（本地不再 Build/Pack），跑 `scripts/e2e-mount.sh` 验证线上全新安装与冻结 legacy `0.3.6` 迁移路径；`NPM_PUBLISH_ENABLED != 'true'` 时构建并打包 checkout tarball（`FAMILY_TGZS_DIR`），走 checkout intent 冒烟。两条 lane 通过后都执行 `gh release create`（只附 GitHub 自动源码归档，不附 npm tarball）。完整机制与 legacy 失败分类判据见 [docs/publish-prep.md](../../../docs/publish-prep.md)「Registry 发布后核对与挂载验证」。

### 失败恢复（先读日志确认失败发生在哪一步；涉及远端写/删 tag 的动作均需当前明确授权）

- **在 `Publish packages to npm` 之前失败**（门禁、版本不一致、安装失败）：没有任何包被本次发布上 npm。代码/manifest 修复作为新提交落到 `dev` 并快进 `main`；禁止为了修已推 `main` 提交去 amend + force-push。已推远端 tag 的删除重推属于高风险改写，只有用户明确授权该 tag 重指时才做（重推后 tag 必须仍指向 `origin/main` 可达提交）；否则直接 bump 到下一个 patch 最干净。若只是凭据/基础设施临时故障且代码未变、确认尚未产生部分发布，可用 `gh run rerun <run-id>` 重跑该 tag 的失败运行。
- **已进入部分 npm 发布或卡在 registry 传播/verify-registry**：同一版本号不可覆盖重发；`verify-registry.mjs` 失败日志明确警告 staged 未 promote 会暂时读不到，重发同版本会返回 HTTP 409，并写明 **"Do not re-push the release tag"**。处理顺序：
  1. 不要重推 tag，也不要不加区分地 `gh run rerun` 整个 `publish` job（盲目重跑 `pnpm -r publish` 会在已占用或 staged 版本上失败）。
  2. 先只读轮询确认每个家族包 `<name>@<X.Y.Z>` 的版本文档已返回 200，再运行 `node scripts/verify-registry.mjs "$TARGET_VERSION"` 确认 `dist-tags.latest`、integrity、coverage 和冻结 legacy 校验全绿；若确有包彻底未上传（非 staged 滞后）需要补发，先逐个 `npm view` 核实缺失集合，补发动作属于远端发布写，须在用户明确授权下仅对缺失版本执行，已存在的版本绝不重发。
  3. registry 全绿后，按 `verify-registry.mjs` 的指引补齐该 tag 被跳过的验证与 Release：在全新 scratch `DSH_HOME`/`HOME` 中以 `RELEASE_VERSION="v$TARGET_VERSION"`（不设 `FAMILY_TGZS_DIR`）运行 `bash scripts/e2e-mount.sh`（本地需有与 CI 相同的钉住 `dsh` CLI，用 `DSH_CMD` 指定并先核对版本），通过后执行 `gh release create "v$TARGET_VERSION" --notes-file "docs/release-notes/v$TARGET_VERSION.md" --title "dsh-web v$TARGET_VERSION"`（若 Release 已存在则改用 `gh release edit` 校正并复核）。全程回收探针进程和临时目录。
- **已发布版本是坏包**：同一版本号永不复用；发下一个 patch 修复。`npm deprecate`、撤回已发布版本说明或改 GitHub Release 只有在用户当前明确授权对应动作时才执行。

## 5. 发布后验证与收尾

全部在仓库根核对：

```sh
: "${TARGET_VERSION:?set TARGET_VERSION first}"
node scripts/verify-registry.mjs "$TARGET_VERSION"
for p in @linxin666/dsh-client-ui-skin-center @linxin666/dsh-pet \
         @linxin666/dsh-client-ui-community-plugins @linxin666/dsh-client-ui-preset-center; do
  test "$(npm view "$p@$TARGET_VERSION" version)" = "$TARGET_VERSION" || { echo "satellite mismatch: $p"; exit 1; }
done
test "$(npm view @linxin666/dsh-web-ui-all version)" != "$TARGET_VERSION"   # legacy 已冻结，不随新版 bump
npm view @linxin666/dsh-web-ui-all deprecated                              # 非空弃用提示
gh release view "v$TARGET_VERSION" --json tagName,body,url                 # 核对采用已提交的策展双语 notes
gh run list --workflow=release.yml --branch "v$TARGET_VERSION" --limit 3   # 对应 tag run 全绿
git fetch origin
test "$(git rev-parse origin/main)" = "$(git rev-parse "v$TARGET_VERSION^{commit}")"
git merge-base --is-ancestor "v$TARGET_VERSION^{commit}" origin/dev
git branch --show-current        # dev
git status --porcelain           # 干净
```

收尾确认：主 checkout 停在干净的 `dev`（`dev` 与 `main` 均包含发布提交）；所有本任务启动的探针进程、后台 watcher 已停掉，`/tmp/dsh-verify-*`、`mktemp` 与 `/tmp` notes 草稿已清理；交付报告区分「本地已提交」「已推送到远端分支/tag」「npm 已发布并验证」「GitHub Release 已创建/校验」四种状态，并如实列出未覆盖平台或未执行的人工验证。
