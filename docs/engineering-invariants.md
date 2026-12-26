# 工程不变量与优化规范（engineering-invariants）

本文沉淀 dsh-web 与四个卫星仓在性能、安全边界、并发状态机、资源上限、生成产物与属性测试方面的长期工程规范；全局红线见根 [AGENTS.md](../AGENTS.md)，包级规则见 [packages/AGENTS.md](../packages/AGENTS.md)，测试纪律见 [development.md](development.md)。

## 1. 性能与复杂度纪律

- **消除热路径二次复杂度**：流式分片缓冲使用 chunk 队列或游标（禁止每块 `Buffer.concat`）；轮询输出仅在有新字节到达时从 `Math.max(0, prevLen - marker.length)` 增量扫描并增量维护 UTF-8 字节计数（跨分片结束标记需保留 `sawEnd` 状态）；源码/样式位置映射预建行偏移表（`lineStarts` + 二分），避免逐规则重扫。
- **单次解析与结果缓存**：同一 YAML / manifest / AST 在一次请求内只解析一次（如合并 `inspectBundlePatch`）；热点样式变换与静态读盘按 `mtime` 做有界 LRU 缓存；高频 `Intl.DateTimeFormat` 等构造器按 locale/option 缓存；双键热查找优先两层 `Map` 避免字符串拼接分配。
- **静态资源与元数据直返**：大文件伺服支持 HTTP `Range` 分片直读；`HEAD` 请求仅 `stat` 返回元数据不读文件体，且必须校验 `stat.isFile()`（目录返回 `404`）。
- **冷启动避免同步重型子进程**：进程自身启动时间在 Linux 读 `/proc/self/stat`；Windows/macOS 仅在 `process.uptime() < 60` 时用 `Date.now() - uptime * 1000` 估算，长运行进程回退 OS 探针以防休眠或 NTP 校时漂移。
- **有界并发与在途去重**：多文件安装、多 manifest 读取与批量 registry 查询使用有界并发池（如 6–12）并将网络 IO 移出互斥锁外；冷启动共享探测/清单拉取必须先复用在途 `Promise`（置于冷却时间判断之前）。
- **构建与检查工具链**：包声明编译统一使用 `tsgo`（含 `package.json` 的 `build` 与 `prepare`）；文件哈希、扫描与 `--check` 优先纯 JS 流式/零拷贝实现并按需缓存，避免循环 `spawnSync`。

## 2. 安全边界与输入校验

- **匿名回环路由围栏**：显式声明 `auth: 'anonymous'` 的 host 路由必须同时拒绝代理头（`forwarded`、`x-forwarded-for`、`cf-connecting-ip`、`x-real-ip`、`true-client-ip`）、校验 `Host` 为规范 loopback（含 `::ffff:127.x` 小写化），并验证同源 `Origin` 或 `Sec-Fetch-Site: same-origin`；禁止凭未验签 cookie 前缀放行，认证页注入前必须校验 `isSameLoopbackOrigin`。
- **重定向与外部 URL**：HTTP 代理与请求仅允许 `http:` / `https:`，禁止 `https -> http` 协议降级；跨源重定向必须剥离 `authorization`、`cookie`、`proxy-authorization`（大小写无关）；客户端外链渲染前经过安全协议白名单校验；代理诊断与错误文案脱敏 `user:pass@` 凭据。
- **写接口与路径隔离**：边缘与 host JSON 写接口按**真实 UTF-8 字节数**限制请求体（不轻信 `Content-Length`），并拒绝 `null` 与数组等非 plain-object JSON；路由参数逐段 `decodeURIComponent` 后拒绝 `.` / `..` / 反斜杠 / 空字节 / 控制字符；目录遍历与删除使用 `lstatSync` 跳过 symlink 并拒绝删除根目录自身。
- **CLI、包名与路径展开**：传给 CLI 的 spec/id 必须拒绝 `-` 开头（防选项注入）与 shell 元字符；拼入 npm registry URL 的包名必须通过严格白名单校验（长度 `<= 214`、无 `..`/分隔符、不以 `.`/`_`/`-` 开头）并 URL 编码；`~` 展开仅匹配 `~`、`~/`、`~\`，不将 `~otheruser` 拼到当前用户家目录；shell `cd` 拼接使用 `cd -- <dir> || exit/return $?`。
- **词法感知的安全扫描**：CSS、YAML 等安全消毒器禁止用不感知引号字符串的正则剥离注释或扫描函数（如 `content: "/*"` 可吞掉后续规则）；必须使用感知单/双引号、反斜杠与 hex 转义的词法扫描，并拒绝解析器不支持的 flow 语法以免回退正则误报普通文本。
- **原型与数值安全**：查表映射使用 `Object.hasOwn` 或 `Map` 防命中 `toString` 等原型属性；所有来自配置、持久化或外部输入的数值在参与预算、冷却、切片或 `setTimeout` 前必须做 `Number.isFinite` 与上下界 `clamp` 校验。

## 3. 并发、锁与状态机不变量

- **单写锁与原子落盘**：跨进程文件锁必须先持锁再清理 `.tmp-*`；`renewLock` 失锁立即置位并拒绝后续写入；`commit` 失败同步回滚内存版本号；过期锁回收使用独立 `.reclaim` 互斥锁并做 `observedRaw` / `mtimeMs` CAS 复核，避免双进程 `unlinkSync` TOCTOU。
- **进程内串行互斥**：涉及「读盘/同步外部变更 -> 改内存 -> 落盘」或同一资源 `declare`/`undeclare`、同一 `owner` 持久 shell 的操作，必须经统一串行队列互斥（可重入内部路径拆分为 `*Locked` 私有方法防死锁）。
- **数据库条件写入**：多端并发首注册或租约写入使用条件 UPSERT（`ON CONFLICT(id) DO UPDATE ... WHERE secret_hash = excluded.secret_hash`），绝不覆盖已有密钥哈希，并依据 `changes === 0` 返回 `403`。
- **并发失败先排空再清理**：并发 worker 池遇错时记录首错、置位 `failed` 并在每个 `await` 后复查，使用 `Promise.allSettled` 等待全部 worker 退出后再 `rmSync` 临时目录，避免在途写操作重建目录或触发 Windows `EBUSY`。
- **异步生命周期守卫**：插件单例挂载统一复用 [shared/host/mount-once.ts](../shared/host/mount-once.ts)（禁止各包手写永不释放的全局标志）；`stop()` 后所有异步续体（bootstrap、heartbeat、reconnect、socket connect、sweep）在每个 `await` 后检查 `#started`；租约/同步清理按本次 token 或 `cancel` 引用比对，防旧 attempt 误清活跃状态；`AbortSignal` 注册前先检 `signal.aborted`。
- **关联元数据同结构存放**：幂等重放缓存与动作指纹等强关联字段合并存入同一条目（`ReplayEntry`），避免双 `Map` 淘汰或 `forget` 时产生同步缺口。
- **Loader 行 id、`name` 与层级顺序**：loader 把含 `group` 子项在内的所有 entry 按 `id` 扁平建索引，同 `id` 后写覆盖先写且不报错；独立行 `id` 不得与官方 bundle 行重叠，聚合行使用 `web-ui-*` 命名空间并以 `familyIds:` 映射解耦；行 `name` 必须等于提供浏览器半区的包名，官方 `updateBundle` 等 remove-then-install 改写 `dsh.profile.bundles` 顺序后必须恢复原索引（`restoreBundleIndex`）。
- **补丁目标寻址只认 entry 树**：判断行是否存在或读取声明 `id` 时只遍历顶层行、`insert` 列表与 `group: true` 的 `config` 递归；普通行的 `config` 内的 `id` 字段是业务配置数据而非 loader entry id（#2091）。
- **Profile 覆盖写回先证权属与存活下限**：清理或修复 `cordis.patch.yml` 前先把可证明的陈旧行 `name` 对齐 bundle 声明，再取「组合快照 ∪ 所有可读 bundle 层声明」作存活下限；快照为空/被截断或任一层声明不可读时 fail-closed 不写盘，绝不把单点 `--dump-config` 缺席当作退役证据。清理只作用于键限于 `id`/`name`/`disabled` 且 `disabled` 为布尔的 bare override，行名修复只改已证明陈旧的 `name` 字段，保留 `config`、非本包形状行与注释，经备份 + 临时文件 + rename 原子落盘；家族根因、禁止模式、防线与信号见 [Owning Note](../.agents/notes/implemented/bug-fix/2026-12-26-cordis-patch-row-identity-family.md)。

## 4. 资源上限、协议与跨平台边界

- **解压与下载上限**：`zlib.inflateRawSync` 必须传 `{ maxOutputLength: Math.max(1, cap) }`（`cap = 0` 时传 `1` 避免 0 字节 deflate 空文件抛 `ERR_OUT_OF_RANGE`，随后再校验 `data.length <= uncompressedSize` 与剩余配额）；SFTP 等下载超限抛出带专用错误码的异常并映射为 HTTP `413`。
- **网络、子进程与 WebSocket 边界**：所有默认 `fetch`、tunnel、子进程探测与 `waitForLoad` 均设显式超时并在 abort/失败时销毁连接、解绑 listener 与清理临时目录；WSS 显式配置 `maxPayload`；RFC 6455 控制帧负载 `<= 125` 字节且禁分片；WS 关闭码限定 `1000` 或 `3000..4999`，reason 按 UTF-8 边界截断至 `<= 123` 字节并带无参 `close()` 兜底。
- **截断保护与中继编码**：命令输出（如 `--dump-config`）被截断（`trimmed()`）时跳过孤立项清理等破坏性操作；HTTP 中继对 `204`/`205`/`304` 走无 body 响应，二进制帧先校验头长度，控制帧校验 plain object 与 `connector` 归属；解压规范化保留原 `cache-control` 并去重追加 `no-transform`，对无 `Content-Encoding: gzip` 的二进制/附件下载跳过魔数解压，已剥离传输层 `gzip` 后同步移除 `content-encoding` 与 `content-length`，首块为单字节 `0x1f` 时再读一块判定。
- **跨平台文件与日期**：原子写临时文件使用 `${path}.${pid}.${uuid8}.tmp` 并在失败时 `unlink`（敏感文件用 `'wx'` 与 `0o600`）；文档内容 SHA-1 计算前将 `\r\n` 归一化为 `\n`；日期分窗循环使用闭区间 `start <= end` 避免边界日遗漏；多字节 UTF-8 截断/切片注意避开代理对并剥离首部 `\uFFFD`。

## 5. 生成产物与仓库瘦身纪律

- **可重建产物不入库**：`packages/*/lib/`、卫星仓 `lib/`、`market/dist/` 与 `sync-shared.mjs` 消费副本均 git-ignored，在构建/CI/部署流程中确定性物化；部署 workflow 在跑 `pnpm test:scripts` 前必须先执行 `pnpm sync-shared`。
- **共享源最小化与门禁 fail-closed**：仅被单一包消费的模块归还该包，不放进 `shared/`；新增或移除 `sync-shared.mjs` 目标时同步更新 `.gitignore` 与 `scripts/sync-shared.test.mjs` 的副本计数；扫描型门禁（如 `runtime-deps-check.mjs`）在 `scanned === 0` 时必须失败退出；确认全仓零引用的死导出与冗余文档及时删除。

## 6. 属性测试（PBT）与形式化验证

- **修复即补属性**：每修复一类解析器、编码、状态机、锁协议、安全围栏或数值边界 bug，优先复用零外部依赖的 [shared/testing/pbt.ts](../shared/testing/pbt.ts)（固定 seed + 自动 shrinking）编写或扩充 `*-pbt.spec.ts` / `*-pbt.test.mjs`，避免仅写单点示例断言。
- **严守测试纪律**：主仓新增 `.spec.ts` 为零基线，必须同时满足 `scripts/test-standards.mjs` 的 7 项规则（角色开头标题、`// Given` / `// When` / `// Then`、无任意 `sleep`、无 `vi.mock`/`vi.spyOn`、无纯调用次数断言、无 `toBeDefined()` 同义反复断言、不直接 spawn 本地 `sh`/`/bin/sh`，多平台细则见 [development.md](development.md#多平台开发与测试)）及 `oxlint` 规则（如 `unicorn/prefer-set-has`、`unicorn/no-new-array`、`no-control-regex`）。
- **有限域优先穷举证明**：对小域真值表（如 loopback 判定、RFC 6455 帧头、重定向凭据剥离）、小图/树结构（如 DAG 环与深度）、双宿主锁交错协议与日历分窗，优先编写确定性穷举/BFS 模型检查或符号证明，先复现旧实现反例，再验证新实现零反例。
- **跨语言共享 fixtures 防呆空表**：跨 TS/Go 共读的测试向量统一放 `shared/testing/fixtures/*.cases.json`，信封带 `minCases` 与唯一 `id`，TS 与 Go 测试各自断言非空与至少 N 条并由门禁保证双侧共读；命名、信封与迁移规则见 [development.md](development.md#测试与门禁)。
- **golden 只作差分补充**：提交入库的 golden 不替代独立 oracle 与 PBT，默认逐字节比对，只允许显式环境变量在本地更新并审 diff（CI 拒绝更新），禁用 vitest `-u` 快照；规则正文见 [development.md](development.md#测试与门禁)。
