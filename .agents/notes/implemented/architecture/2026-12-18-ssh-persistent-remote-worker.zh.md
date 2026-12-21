# Agent Note: 常驻 SSH 远端探测 worker

Status: implemented

## Problem

远程项目聚合此前为每次索引探测和会话读取都启动一个新的远端 `node -` 进程；探测为了读取 zstd 会话首行头信息会完整解压每个日志，活跃会话监视每 1.5 秒轮询一次。在包含 48 个 zstd 会话（38 MB）的真实 `~/.dsh` 上，本地单次探测约 230 ms，其中远端 Node 启动是脚本内部优化无法消除的固定成本。

## Decision

`RemoteProbeWorker` 经 `SshEngine.openExecChannel`（由 `src/engine/stream-exec.ts` 的 `openExecChannelCommand` 实现）为每台 SSH 主机保留一个常驻 `node` 进程；通道在生命周期内持有一个连接池在途槽位，防止空闲回收关闭其传输。worker 脚本按内容寻址缓存：对 `buildRemoteWorkerScript()` 的自删语句用 `.replace` 加 `process.env.DSH_SSH_WORKER_CACHE !== '1'` 守卫，并以其 sha256 前 32 hex 作为文件名落在远端 `"${DSH_HOME:-$HOME/.dsh}/.dsh-ssh-worker-<hash32>.js"`（0600，经 `umask 077` + tmp + 原子 `mv -f` 安装，并 best-effort 清理非当前哈希且超 24h 的旧 `.dsh-ssh-worker-*.js`）。按 `engine` 的 WeakMap 记录本宿主进程已成功安装过的 `alias -> hash`，因此只有本进程装过的哈希才先试缓存快路径：一次 `openExecChannel` 跑 `sh -c` 校验 `-f` 与 `wc -c` 字节数后 export `DSH_SSH_WORKER_CACHE=1`（不退出自删）并 `exec node <缓存文件>`。打开失败、提前 close/error 或 4 秒未收到 ready 即关闭该尝试通道并干净回落原 `mktemp` + `execStream('cat > ...')` + `openExecChannel` 路径（ready 超时仍为 10 秒，自删行为不变），回落上传完成后顺带原子安装缓存。监听回调均带 `this.channel === channel` 守卫，已关闭旧尝试通道的迟到事件不会串扰回落新通道。请求与响应是按请求 id 关联的换行分隔 JSON 封包，`decodeWorkerEnvelope` 解析 raw 或 gzip 载荷。宿主侧行缓冲用 `StringDecoder` 解码分片后只在当次新解码出的子串中查找换行，并用字符串数组暂存未完结行片段、每行只 join 一次，多 MiB 级响应行耗时为线性 O(N)，不再因反复拼接全量字符串产生 O(N²) 复制而卡死宿主事件循环。`MAX_LINE_CHARS`（64 MiB）仍按未消费缓冲总长度（含未处理换行）封顶，超限即关闭通道。在途请求上限为 64，除 await 前快速预检外，还在 `await ensureChannel()` 之后分配请求 id 并写入 `pending` 的同一同步代码段内复查，冷启动并发调用无法突破上限。

远端 worker 缓存会话头读取（只流式解压 zstd 首行）、projcache JSON 解析与同版本会话投影。探测时会为远端 `sessions`、`storages`、`profiles` 根目录及 DSH home 根目录安装递归 `fs.watch` 监听；当上次指纹与请求一致、自上次扫描以来无变更事件且在基于单调时钟 `process.hrtime.bigint()`（`__lastProbeMonoNs`，不受系统墙钟回拨影响，原 `__lastProbe.at` 墙钟字段保留）的 30 秒 TTL 内时立即短路返回。`RemoteProjectsManager` 在 `syncDevice` 与 `readSession` 中优先使用 worker，遇到 worker 启动、传输或请求失败则回退到现有一次性 `execStream` 脚本，并在 `invalidateAlias`、`dropAlias` 与 `dispose` 中释放按别名持有的 worker。 没有存活 worker 的冷启动由远端持久化快照兜底：每次完整索引探测（一次性或 worker）原子写入 `$DSH_HOME/dsh-ssh-index-cache-v1.json`（$C，0600、按 UTF-8 `Buffer.byteLength` 上限 1 MiB，超限时连同旧 $C 与 $S 一并删除；$C 临时文件 rename 前用 utimes 把 mtime 回拨到 `Math.floor((scanStartMs - 2000) / 1000)`），内含探测结果、缓存输入键与五个被观察根的存性掩码（sessions、storages、profiles、settings.yaml、dsh-ssh-host-turn.sock）。每次写快照还紧随写入伴随文件 `$C.stamp`（$S，0600、原子写内容 `scanStartMs`，随后用 `fs.utimesSync` 设精确 mtime 为 `scanStartMs / 1000`）。没有存活 worker 时，`syncDevice` 先跑一条 POSIX shell 戳检查（要求 $C 与 $S 均存在——旧版无 `.stamp` 的快照报 `miss` 并重建一次——再用 `find -H` 跟随符号链接检查存在的根与解析出的 `dsh` 二进制目标，做分组 `(-newer "$S" -o -cnewer "$S")` 判断以同时捕捉 mtime、utimes 回拨 mtime 后的 ctime 变化与软链目标更新，因 $S 未回拨而扫描前刚写入的文件不会误判过期，再比对同一掩码），在无更新、掩码一致且输入键、版本、`ok`、`dshPath` 全部匹配时直接返回快照；`miss` 会丢弃 previousFingerprint，让下一次完整扫描重写缓存，而 `stale`、信封不可读与 shell 失败回退到 worker 或一次性路径。强制刷新与 Windows 远端跳过 shell 检查。位于 DSH 安装目录（`$DSH_HOME` 之外）的内置 preset 文件不在戳覆盖范围，由下一次完整探测刷新；宿主回合套接字因宿主崩溃留下死套接字时，首次回合尝试会把桥标记为不可用并回退到启动器，从而自愈。

## Alternatives considered

使用带 Unix 套接字的常驻远端守护进程被否决：它会引入监听产物、自有鉴权与生命周期面，并增加每台远端主机的兼容工作；限定在一条 SSH exec 通道内的 worker 随通道消亡，且不需要监听端点。

通过 `node -e` 传 worker 脚本被否决：探测与会话读取脚本合起来接近 Linux 单参数上限，`sh -c` 引号不可靠，而且 `node -` 会把整个 stdin 当源码读取，无法同时承载请求。

只做本机缓存被否决：昂贵部分发生在远端主机上（进程启动、文件扫描、zstd 解压、JSONL 投影）；远端状态变化或未知时本机缓存无法避免这些成本。

## Consequences

在基准夹具上，一次性索引探测改造前中位数 95.62 ms；常驻 worker 在本地管道上的稳态探测中位数约 0.04 ms，对真实 `~/.dsh` 的手工测量为 107 ms 冷启动后 0.10-0.22 ms（此前一次性探测约 230 ms）。每台主机首次请求或空闲关闭后的首次请求需要三次 SSH 往返完成上传与启动；失败时回退到一次性路径，旧版或受限远端仍可用。远端临时文件正常退出时删除，被强杀时可能在远端临时目录留下一个小文件。`tests/remote-worker.spec.ts`、`tests/exec-channel.spec.ts` 与解析器属性测试覆盖短路、监听失效、回退、通道生命周期与解析等价性。
