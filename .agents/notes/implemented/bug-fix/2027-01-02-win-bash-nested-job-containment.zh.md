# Agent Note: win_bash 用嵌套 Windows Job 约束后代进程

Status: implemented

## Problem

DSH 的 subprocess provider 把普通子进程放进外层 Win32 Job，其限制标志包含 `JOB_OBJECT_LIMIT_BREAKAWAY_OK`（0x800）。随包 MSYS2 运行时（`msys-2.0.dll`）在启动原生 Windows 程序时会请求 `CREATE_BREAKAWAY_FROM_JOB`，因此 `rg.exe`、`python.exe`、`powershell.exe`、`git.exe` 等后代一出生就离开外层 Job。`win_bash` 的超时、中止、空闲回收、会话销毁、插件卸载与后台任务取消契约依赖 provider 托管的进程范围，于是直接 `bash.exe` 已死，原生后代仍作为孤儿存活。`waitForExit()` 可能报告范围已空，而那些进程仍在占用 CPU 与磁盘。

前台 shell 的启动握手只打印 bash 版本，后台任务则立即把脚本写入 stdin，两条路径都没有在用户工作开始前取得 bash 进程的 Windows pid。

## Decision

- 每个前台与后台 `bash.exe` 都由插件放进自己创建的嵌套 Win32 Job，限制标志只设 `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`（0x2000），刻意不含 `BREAKAWAY_OK`。Windows 8+ 上直接内层 Job 的规则决定 breakaway 请求能否成立，因此 MSYS2 无法把原生后代带出内层或外层 provider 范围。
- 启动握手在一帧答复里同时报告 bash 版本与 Windows pid。它只使用 shell 内置命令并读取 `/proc/$$/winpid`，所以在约束建立前不会 fork 任何子进程。前台握手在写入第一条模型命令之前把 pid 分配给内层 Job。后台路径保持 stdin 打开，完成同一握手并分配 pid 后才写入所需脚本并关闭 stdin。
- 插件在 shell 生命周期内持有 Job 句柄。直接进程退出、显式销毁、启动失败、后台取消或任务结算时关闭句柄，通过 `KILL_ON_JOB_CLOSE` 终止仍存活的成员。无法创建或分配 Job 的 shell 会以 `job-containment-failed` 和 `pwsh` 退路提示启动失败，而不是在无约束状态下运行。
- 后台输出源通过把 registry 偏移映射到已消费 stdout 字节之后来隐藏握手帧，因此该帧不会进入 job 日志。`koffi` 3.1.1 是本包执行这些 Win32 调用的运行时依赖。

## Alternatives considered

- 把等待上游 DSH 从共享外层 Job 移除 `BREAKAWAY_OK` 作为唯一修复被否决：插件可以在本地建立边界，且现有宿主仍保留宽松的外层 Job。
- 用 `taskkill /F /T /PID` 代替 Job 约束被否决：MSYS2 管道里原生子进程的父进程可能是中间 shell，父进程崩溃或退出后 `taskkill` 遍历的进程树即断裂。
- 原生 launcher 可执行文件被否决：它会给摘要校验的载荷再添一个二进制，并需要原生构建工具链；复用宿主既有 koffi 绑定的每 shell 嵌套 Job 不改变载荷。
- 让 Job 分配失败回退到旧的未约束 shell 被否决：那会静默恢复本次修复要消除的孤儿泄漏。

## Consequences

- 超时、中止、空闲回收、会话销毁、插件卸载与后台 `job_kill` 都会终止完整的 bash 后代树，包括原生 Windows 工具；`waitForExit()` 与任务结算也反映这棵树。
- 启动 shell 现在需要 koffi 与嵌套 Job 的 Win32 API。Job 创建或分配失败会拒绝该 shell 并指明 `pwsh` 退路，而不是以更弱的保证继续运行。
- 后台任务启动会等待约束握手完成后再运行脚本；stdin 是管道，而不是预先写好的批量数据。任务输出不包含握手帧。
- 每 shell 的 Job 句柄由宿主进程持有并随其关闭；宿主崩溃同样会关闭内层 Job 并终止其成员。

## Testing

- `tests/win32-job.spec.ts` 覆盖限制标志、进程访问权限、成功与失败时的句柄关闭、幂等关闭及握手解析。
- `tests/shell.spec.ts` 运行真实载荷：前台会话销毁与后台取消各启动一个记录 Windows pid 的原生 node 子进程，随后验证子进程消失且临时目录已回收。
- `tests/shell-idle.spec.ts` 与 `tests/background.spec.ts` 使用注入的 Job 工厂与帧化 stdout，覆盖空闲回收时的 pid 分配、后台握手顺序、取消、启动失败与结算；包测试和类型检查套件覆盖其余真实载荷行为。
