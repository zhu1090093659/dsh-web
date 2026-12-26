#!/usr/bin/env bash
# =============================================================================
# dsh-web 挂载冒烟编排（CI plugin-mount 与 NPM_PUBLISH_ENABLED != 'true' 时的 release
# verify-release 用 checkout intent；NPM_PUBLISH_ENABLED == 'true' 的 verify-release
# 与本地缺省用 registry intent）：
#
#   registry intent（FAMILY_TGZS_DIR 为空）：
#     不 pack 本地包、不改写依赖，在两个互相隔离的 scratch DSH_HOME 下真装线上包：
#       1) current profile：dsh plugin add @linxin666/dsh-web-all@<version>，
#          核对 dependencies、bundle 行、node_modules 版本与 --dump-config，
#          启动真实 dsh web 并跑 Playwright 无头渲染与宿主日志检查；
#       2) legacy profile：先校验线上 @linxin666/dsh-web-ui-all dist-tags.latest
#          对应 tarball 的 integrity / coverage / dsh.migrate.to，再尝试官方 CLI
#          真装该线上 legacy 包；若现代运行时兼容门或旧原生依赖使官方安装拒绝，
#          按判据分类（compatibility-gate / native-lifecycle-failed / cli-exit-nonzero），
#          同时输出根因匹配行与日志尾部（不改版本、不剥离代理环境、不强绕构建/兼容门），
#          随后重建干净一次性 scratch 子 profile 安装线上目标聚合包并验证
#          --dump-config 与无头渲染。若官方真装成功，则先 dsh plugin remove legacy
#          再装线上目标包并做同样的迁移后验证。
#
#   checkout intent（FAMILY_TGZS_DIR 非空，CI plugin-mount 与未开 npm 发布的 release 使用）：
#     调用方先用 pnpm build 构建并用 pnpm pack 把家族 tarball 放入 FAMILY_TGZS_DIR；本脚本
#     只 pack checkout 聚合包并经 e2e-mount-rewrite 把 workspace 家族依赖改写为本地
#     file: tarball（卫星等外部 @linxin666 依赖仍走 registry），挂载并渲染。
#
# 环境变量（均可省略）：
#   DSH_CMD           dsh 命令；缺省 PATH 上的 dsh，回退 npx 拉官方包
#   RELEASE_VERSION   registry intent 的目标版本（X.Y.Z 或 vX.Y.Z）；缺省取线上
#                     @linxin666/dsh-web-all 的 dist-tags.latest
#   REGISTRY_URL      registry intent 的 npm registry 地址（默认官方源）
#   LEGACY_VERSION    覆盖线上 legacy 版本；缺省取 @linxin666/dsh-web-ui-all latest
#   WEB_UI_ALL_DIR    checkout intent 的聚合包目录（默认 packages/dsh-web-all）
#   FAMILY_TGZS_DIR   checkout intent 的本地家族 tarball 目录；非空时进入 checkout
#                     intent，且不会回落成线上包
#   PORT              固定端口（默认 0 = OS 分配，从日志解析带 token 的 URL）
#   DSH_HOME_BASE     自定义 scratch 父目录；拒绝 /、$HOME 与 $HOME/.dsh。脚本只在
#                     其中 mktemp 一个本次专属子目录并在退出时清理该子目录
#   KEEP_HOME         非空时保留 scratch 目录（调试用）
#
# 退出码 = 非零表示任一硬校验、启动、Playwright 或宿主日志检查失败。
# =============================================================================
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

DSH_CMD="${DSH_CMD:-dsh}"
PORT="${PORT:-0}"
WEB_UI_ALL_DIR="${WEB_UI_ALL_DIR:-$ROOT/packages/dsh-web-all}"
FAMILY_TGZS_DIR="${FAMILY_TGZS_DIR:-}"
REGISTRY_URL="${REGISTRY_URL:-https://registry.npmjs.org}"
RELEASE_VERSION="${RELEASE_VERSION:-}"
LEGACY_VERSION="${LEGACY_VERSION:-}"
CURRENT_PACKAGE="@linxin666/dsh-web-all"
LEGACY_PACKAGE="@linxin666/dsh-web-ui-all"

say()  { printf '\033[32m[e2e-mount]\033[0m %s\n' "$*"; }
warn() { printf '\033[33m[e2e-mount]\033[0m %s\n' "$*" >&2; }
die()  { printf '\033[31m[e2e-mount]\033[0m %s\n' "$*" >&2; exit 1; }

command -v node >/dev/null 2>&1 || die "未找到 node"
command -v pnpm >/dev/null 2>&1 || die "未找到 pnpm（dsh plugin 转发给 pnpm）"

if ! command -v "${DSH_CMD%% *}" >/dev/null 2>&1; then
  if command -v npx >/dev/null 2>&1; then
    say "PATH 上无 ${DSH_CMD}，回退 npx -y --package @deepseek-ai/dsh"
    DSH_CMD="npx -y --package @deepseek-ai/dsh dsh"
  else
    die "未找到 $DSH_CMD 或 npx；请先安装 DSH CLI（npm i -g @deepseek-ai/dsh）或用 DSH_CMD 指定"
  fi
fi

if [ -n "${DSH_HOME_BASE:-}" ]; then
  _base_real="$(cd "$DSH_HOME_BASE" 2>/dev/null && pwd -P || printf '%s' "$DSH_HOME_BASE")"
  _home_real="$(cd "$HOME" 2>/dev/null && pwd -P || printf '%s' "$HOME")"
  case "$_base_real" in
    "/"|"$_home_real"|"$_home_real/.dsh"|"$ROOT") die "DSH_HOME_BASE 指向真实 home 或仓库目录（$_base_real）；请用专门的 scratch 父目录" ;;
  esac
  mkdir -p "$DSH_HOME_BASE"
  SCRATCH="$DSH_HOME_BASE"
  RUN_DIR="$(mktemp -d "$SCRATCH/dsh-web-mount.XXXXXX")"
  OWNED_SCRATCH=""
else
  SCRATCH="$(mktemp -d /tmp/dsh-web-ui-e2e.XXXXXX)"
  RUN_DIR="$SCRATCH"
  OWNED_SCRATCH=1
fi
LOG_DIR="$RUN_DIR"

SERVER_PID=""
kill_server() {
  if [ -n "$SERVER_PID" ] && kill -0 "$SERVER_PID" 2>/dev/null; then
    kill "$SERVER_PID" 2>/dev/null || true
    wait "$SERVER_PID" 2>/dev/null || true
  fi
  SERVER_PID=""
}

cleanup() {
  local code=$?
  trap - EXIT
  kill_server
  if [ -z "${KEEP_HOME:-}" ]; then
    rm -rf "$RUN_DIR"
    if [ -n "$OWNED_SCRATCH" ]; then rm -rf "$SCRATCH"; fi
  else
    warn "KEEP_HOME 已设置，保留 $RUN_DIR"
  fi
  exit "$code"
}
trap cleanup EXIT

run_dsh_in_home() {
  local home="$1"
  shift
  DSH_HOME="$home" $DSH_CMD "$@"
}

dsh_step() {
  local label="$1" home="$2" logname="$3"
  shift 3
  local log="$LOG_DIR/$logname"
  if ! run_dsh_in_home "$home" "$@" > "$log" 2>&1; then
    warn "步骤失败：$label（日志尾部如下）"
    tail -n 60 "$log" >&2 || true
    die "$label 失败"
  fi
  say "步骤通过：$label"
}

seed_profile() {
  local profile_dir="$1"
  mkdir -p "$profile_dir"
  node "$ROOT/scripts/e2e-registry.mjs" seed-profile --dir "$profile_dir"
}

boot_and_render() {
  local home_dir="$1" workspace_dir="$2" label="$3"
  local log="$LOG_DIR/web-$label.log"
  local url=""
  mkdir -p "$workspace_dir"
  say "启动 dsh web（$label, port=${PORT}）..."
  DSH_HOME="$home_dir" DSH_TELEMETRY_DISABLED="${DSH_TELEMETRY_DISABLED:-1}" $DSH_CMD web --port "$PORT" > "$log" 2>&1 &
  SERVER_PID=$!
  for _ in $(seq 1 150); do
    if ! kill -0 "$SERVER_PID" 2>/dev/null; then
      warn "[$label] dsh web 提前退出，日志尾部："
      tail -n 40 "$log" >&2 || true
      die "[$label] dsh web 提前退出"
    fi
    if url="$(grep -oE 'dsh web: http://127\.0\.0\.1:[0-9]+[^ )]*' "$log" | head -1 | awk '{print $3}')" && [ -n "$url" ]; then
      break
    fi
    sleep 1
  done
  if [ -z "$url" ]; then
    tail -n 40 "$log" >&2 || true
    die "[$label] 150s 内未等到 dsh web 就绪 URL"
  fi
  say "[$label] dsh web 就绪：$url"
  say "[$label] 运行 Playwright 无头渲染 lane..."
  if ! (cd "$ROOT" && DSH_E2E_URL="$url" DSH_E2E_WORKSPACE="$workspace_dir" pnpm exec playwright test); then
    tail -n 40 "$log" >&2 || true
    die "[$label] Playwright 无头渲染失败"
  fi
  if node -e 'const fs = require("fs"); const log = fs.readFileSync(process.argv[1], "utf8"); process.exit(/entries? did not activate|failed to import|: never started/.test(log) ? 0 : 1)' "$log"; then
    tail -n 40 "$log" >&2 || true
    die "[$label] 宿主日志包含插件导入或激活失败"
  fi
  kill_server
  say "[$label] 挂载、无头渲染与宿主日志检查通过"
}

run_checkout_intent() {
  say "intent=checkout：使用 FAMILY_TGZS_DIR=$FAMILY_TGZS_DIR 与当前 checkout 打包产物"
  [ -f "$WEB_UI_ALL_DIR/package.json" ] || die "聚合包目录不存在：$WEB_UI_ALL_DIR"
  [ -f "$WEB_UI_ALL_DIR/lib/index.js" ] || die "聚合包尚未构建（缺 lib/index.js）；请先运行 pnpm build 再执行 checkout intent 冒烟"
  [ -d "$FAMILY_TGZS_DIR" ] || die "FAMILY_TGZS_DIR 不存在：$FAMILY_TGZS_DIR"

  local pack_dir="$RUN_DIR/pack"
  mkdir -p "$pack_dir"
  say "打包 checkout 聚合包（$WEB_UI_ALL_DIR）..."
  (cd "$WEB_UI_ALL_DIR" && pnpm pack --pack-destination "$pack_dir" --silent --config.ignore-scripts=true >/dev/null)
  local tarball=""
  for candidate in "$pack_dir"/*.tgz; do
    [ -f "$candidate" ] || continue
    tarball="$candidate"
    break
  done
  [ -n "$tarball" ] && [ -f "$tarball" ] || die "pnpm pack 未产出 tarball（$pack_dir）"

  local rewrite_dir="$RUN_DIR/tarball-rewrite"
  mkdir -p "$rewrite_dir"
  local tar_local=()
  case "$(uname -s)" in MINGW*|MSYS*|CYGWIN*) tar_local=(--force-local) ;; esac
  tar ${tar_local[@]+"${tar_local[@]}"} -xzf "$tarball" -C "$rewrite_dir"
  local package_json="$rewrite_dir/package/package.json"
  node "$ROOT/scripts/e2e-mount-rewrite" "$package_json" --root "$ROOT" --family-dir "$FAMILY_TGZS_DIR"
  local rewritten="$RUN_DIR/dsh-web-all-rewritten.tgz"
  tar ${tar_local[@]+"${tar_local[@]}"} -czf "$rewritten" -C "$rewrite_dir" package

  local home="$RUN_DIR/checkout-home"
  local profile="$home/profiles/web"
  mkdir -p "$profile"
  seed_profile "$profile"
  export DSH_HOME="$home"
  local cohort
  cohort="$(cd "$ROOT" && node --input-type=module -e 'import semver from "semver"; import { readFileSync } from "node:fs"; const manifest = JSON.parse(readFileSync(process.argv[1], "utf8")); const version = semver.minVersion(manifest.dsh?.engines?.dsh ?? ""); if (!version) throw new Error("dsh.engines.dsh has no minimum version"); process.stdout.write(version.version)' "$package_json")"
  say "安装官方基础包 @deepseek-ai/dsh-base / dsh-web-app@$cohort..."
  dsh_step "安装 dsh-base / dsh-web-app@$cohort" "$home" checkout-base.log plugin --profile web add "@deepseek-ai/dsh-base@$cohort" "@deepseek-ai/dsh-web-app@$cohort"
  local tarball_url
  tarball_url="$(node -e 'const { pathToFileURL } = require("node:url"); console.log(pathToFileURL(process.argv[1]).href)' "$rewritten")"
  dsh_step "挂载 checkout 聚合包 tarball" "$home" checkout-add.log plugin --profile web add "$tarball_url"
  node "$ROOT/scripts/e2e-registry.mjs" ensure-bundle --dir "$profile" --name "$CURRENT_PACKAGE"
  local expected_version
  expected_version="$(node -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).version)' "$package_json")"
  node "$ROOT/scripts/e2e-registry.mjs" assert-installed --dir "$profile" --name "$CURRENT_PACKAGE" --version "$expected_version"
  boot_and_render "$home" "$RUN_DIR/workspace-checkout" checkout
}

run_registry_intent() {
  say "intent=registry：直接从 $REGISTRY_URL 真装线上包，不 pack 本地包、不改写依赖"
  export npm_config_registry="$REGISTRY_URL" NPM_CONFIG_REGISTRY="$REGISTRY_URL"
  local target_args=(--name "$CURRENT_PACKAGE" --registry "$REGISTRY_URL")
  if [ -n "$RELEASE_VERSION" ]; then target_args+=(--version "$RELEASE_VERSION"); fi
  local version
  version="$(node "$ROOT/scripts/e2e-registry.mjs" resolve-target "${target_args[@]}")"
  [[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || die "解析到的目标版本非法：$version"

  local current_home="$RUN_DIR/current-home"
  local current_profile="$current_home/profiles/web"
  mkdir -p "$current_profile" "$RUN_DIR/workspace-current"
  seed_profile "$current_profile"
  dsh_step "[current] 真装线上聚合包 $CURRENT_PACKAGE@$version" "$current_home" current-add.log plugin --profile web add "$CURRENT_PACKAGE@$version"
  node "$ROOT/scripts/e2e-registry.mjs" ensure-bundle --dir "$current_profile" --name "$CURRENT_PACKAGE"
  node "$ROOT/scripts/e2e-registry.mjs" assert-installed --dir "$current_profile" --name "$CURRENT_PACKAGE" --version "$version"
  dsh_step "[current] --dump-config" "$current_home" dump-current.log --profile web --dump-config
  node "$ROOT/scripts/e2e-registry.mjs" check-dump --file "$LOG_DIR/dump-current.log" --present "$CURRENT_PACKAGE"
  boot_and_render "$current_home" "$RUN_DIR/workspace-current" current

  local legacy_home="$RUN_DIR/legacy-home"
  local legacy_profile="$legacy_home/profiles/web"
  mkdir -p "$legacy_profile" "$RUN_DIR/workspace-legacy"
  seed_profile "$legacy_profile"
  local legacy_version="$LEGACY_VERSION"
  if [ -z "$legacy_version" ]; then
    legacy_version="$(node "$ROOT/scripts/e2e-registry.mjs" resolve-target --name "$LEGACY_PACKAGE" --registry "$REGISTRY_URL")"
  fi
  [[ "$legacy_version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || die "解析到的 legacy 版本非法：$legacy_version"
  say "[legacy] 校验线上 legacy 包 $LEGACY_PACKAGE@$legacy_version tarball integrity / coverage / migrate.to..."
  node "$ROOT/scripts/e2e-registry.mjs" verify-legacy-artifact --name "$LEGACY_PACKAGE" --version "$legacy_version" --registry "$REGISTRY_URL" --current "$CURRENT_PACKAGE"

  local legacy_log="$LOG_DIR/legacy-install.log"
  local legacy_index=-1
  local legacy_mode=""
  say "[legacy] 尝试官方 CLI 真装线上 legacy 包 $LEGACY_PACKAGE@$legacy_version..."
  if run_dsh_in_home "$legacy_home" plugin --profile web add "$LEGACY_PACKAGE@$legacy_version" > "$legacy_log" 2>&1; then
    legacy_index="$(node "$ROOT/scripts/e2e-registry.mjs" bundle-index --dir "$legacy_profile" --name "$LEGACY_PACKAGE")"
    node "$ROOT/scripts/e2e-registry.mjs" ensure-bundle --dir "$legacy_profile" --name "$LEGACY_PACKAGE"
    node "$ROOT/scripts/e2e-registry.mjs" assert-installed --dir "$legacy_profile" --name "$LEGACY_PACKAGE" --version "$legacy_version"
    legacy_mode="official-cli-installed"
    say "[legacy] 官方 CLI 真装成功；按迁移路径 remove legacy 后安装线上 $CURRENT_PACKAGE@$version"
    dsh_step "[legacy] 移除已安装的线上 legacy 包" "$legacy_home" legacy-remove.log plugin --profile web remove "$LEGACY_PACKAGE"
    node "$ROOT/scripts/e2e-registry.mjs" assert-deps-absent --dir "$legacy_profile" --name "$LEGACY_PACKAGE"
  else
    local legacy_rc=$?
    local legacy_failure_kind
    legacy_failure_kind="$(node "$ROOT/scripts/e2e-registry.mjs" classify-legacy-failure --file "$legacy_log" 2> "$LOG_DIR/legacy-cause-lines.log")"
    [[ "$legacy_failure_kind" =~ ^[a-z-]+$ ]] || legacy_failure_kind="cli-exit-nonzero"
    legacy_mode="legacy-artifact-verified-cli-install-rejected:$legacy_failure_kind"
    warn "[legacy] 官方 CLI 安装线上 legacy $LEGACY_PACKAGE@$legacy_version 返回退出码 $legacy_rc（失败判据分类：$legacy_failure_kind）；不改版本、不剥离代理环境、不强绕构建/兼容门"
    if [ -s "$LOG_DIR/legacy-cause-lines.log" ]; then
      warn "[legacy] 根因匹配行（最多 20 行，避免被后续编译日志挤出 tail）："
      cat "$LOG_DIR/legacy-cause-lines.log" >&2
    fi
    warn "[legacy] 命令输出尾部 60 行："
    tail -n 60 "$legacy_log" >&2 || true
    warn "[legacy] 线上 legacy tarball integrity/coverage/migrate.to 已硬校验通过；为排除失败原生构建或半安装残留，重建干净一次性 scratch 子 profile 验证迁移目标安装与渲染"
    rm -rf "$legacy_profile"
    mkdir -p "$legacy_profile"
    seed_profile "$legacy_profile"
  fi

  dsh_step "[legacy profile] 安装线上目标聚合包 $CURRENT_PACKAGE@$version" "$legacy_home" legacy-target-add.log plugin --profile web add "$CURRENT_PACKAGE@$version"
  node "$ROOT/scripts/e2e-registry.mjs" finalize-migration --dir "$legacy_profile" --legacy "$LEGACY_PACKAGE" --current "$CURRENT_PACKAGE" --version "$version" --legacy-index "$legacy_index"
  dsh_step "[legacy] 迁移后 --dump-config" "$legacy_home" dump-legacy-migrated.log --profile web --dump-config
  node "$ROOT/scripts/e2e-registry.mjs" check-dump --file "$LOG_DIR/dump-legacy-migrated.log" --present "$CURRENT_PACKAGE" --absent "$LEGACY_PACKAGE"
  boot_and_render "$legacy_home" "$RUN_DIR/workspace-legacy" legacy-migrated
  say "registry intent 汇总：current $CURRENT_PACKAGE@$version 真装+渲染通过；legacy $LEGACY_PACKAGE@$legacy_version（$legacy_mode）迁移到 $CURRENT_PACKAGE@$version 后 --dump-config 与渲染通过"
}

if [ -n "$FAMILY_TGZS_DIR" ]; then
  run_checkout_intent
else
  run_registry_intent
fi
