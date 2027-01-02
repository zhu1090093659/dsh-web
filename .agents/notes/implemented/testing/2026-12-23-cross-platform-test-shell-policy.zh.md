# Agent Note: 跨平台 shell 与 POSIX 远端测试规范

Status: implemented

## Problem

在原生 Windows 宿主上运行 `pnpm test` 时，`dsh-agents`、`dsh-ssh` 与 `dsh-task-board-ssh` 出现失败，尽管这些测试所验证的远端契约（SSH 远端脚本、POSIX shell 引号、Unix socket 宿主桥语义）本身是有意设计的。一些测试通过 Node `child_process` 直接拉起本地 `'/bin/sh'` 或裸 `'sh'`，在 Windows 上会被按字面路径解析（`C:\bin\sh` 或 PATH 上任意的 MSYS 运行时）；即便脚本传进了 MSYS `sh -c` 参数，也会被 Windows 命令行的反斜杠解析改写。另一些测试在 Windows 上比较文件权限位（`0o600`）或 POSIX 路径字符串，或者直接启动生产代码明确在 `win32` 禁用的 Unix socket 宿主桥。部分纯逻辑 PBT 参考预言机也在本地 `process.cwd()` 路径上写死 `startsWith('/')` 和 `split('/')`。与此同时，开发规范没有明确区分哪些测试必须跨平台跑、哪些可以借助 MSYS shell 真跑、哪些真正依赖 Linux 进程或权限语义。

## Decision

跨平台测试策略按被测语义分类，规范正文归属 [development.md](../../../../docs/development.md#多平台开发与测试)：

- **本地宿主行为与纯逻辑在所有宿主系统上运行。** 本地子进程夹具使用 `process.execPath`（Node）而非 `#!/bin/sh` 脚本。参考预言机处理 Windows 盘符根与两种路径分隔符（远端 POSIX 路径用 `node:path/posix`），绝不对本机路径写死 `/` 切分。`stat.mode & 0o777` 权限断言只在 `process.platform !== 'win32'` 下执行，而内容、JSON 结构与行为断言在所有平台执行。
- **POSIX shell 片段使用共享 test-only 运行器。** [shared/testing/posix-shell.ts](../../../../shared/testing/posix-shell.ts) 由测试直接相对导入（与 `testing/pbt.ts` 相同，不进运行时 bundle，也不进 `sync-shared` 清单）。`runPosixSh` 与 `spawnPosixSh` 从临时 `.sh` 文件或 stdin 执行脚本，不走 `sh -c` argv，从而避免 Windows argv 反斜杠吞噬与 32 KiB 命令行上限，同时把子进程 stdin 留给业务数据。`posixShellEnv` 把 Git `usr/bin`/`bin` 放到环境 PATH 前面（调用方显式传入 fixture `PATH` 时，fixture `PATH` 保持最前以便假工具不被遮蔽），并在 Windows 把 `HOME` 规范为正斜杠；`posixPathForShell` 转换嵌在单引号 POSIX 字符串里的本机路径。POSIX 宿主上运行器调用 `/bin/sh` 且不改动 PATH，使 Linux CI 行为完全一致。
- **显式能力跳过，不用 MSYS 伪造 Linux。** 仅依赖 POSIX shell 内建、重定向、引号与 GNU `find` 的测试在 `posixShellAvailable` 为真时通过 `runPosixSh` 真跑，没有 POSIX shell 时用 `describe.skipIf(!posixShellAvailable)` 显式跳过；一旦可用，脚本执行失败一律判测试失败而不是转成跳过。生产在 Windows 关闭的特性（如 `startHostTurnServer` 在 `win32` 返回 `undefined`）只守卫依赖 socket 的 `it`/`describe` 块，保留可跑的回退测试，并为 `win32` 补一条关闭分支断言。依赖 Linux `/proc/<pid>/stat` 启动时间、`ps -o` 格式、`setsid` 或负 PGID 进程组信号的测试以 `process.platform !== 'win32'` 守卫（Git 的 `ps` 不支持 `-o`，且 MSYS 在进程组语义上不等同 Linux）。
- **限制 `pnpm -r test` 与分片运行器下相乘放大的 worker 并发。** `pnpm -r` 或 `test-shard.mjs` 的包/套件并发与各包 vitest `forks` worker 数相乘，在 16 核机器上会同时拉起数十个 Node worker 及 shell 子进程，把进程创建密集的探活拖过超时。所有测试包在 `vitest.config.ts`（或所复用/转发的共享 `shared/vitest.config.ts`）中显式设置有界 `maxWorkers`（`process.env.CI ? 2 : 4`）与有界 `testTimeout`（`30_000`，`dsh-task-board-team` 保留 `20_000`），而不是放宽断言或增加跳过；CI 分片传入 `--concurrency 2 --timeout 300` 约束并发套件数并对超时套件强杀整个进程组。
- **测试绝不向未核验的 PID 数字发信号。** 对从 MSYS `$!`、pid 文件或 stdout 解析出的 PID 直接调原生 `process.kill(pid, SIGKILL)`，在 Windows 上可能因伪 PID 或过期整数与真实 Win32 PID 重合而终止无关存活进程（硬终止不会产生崩溃事件日志）。清理优先使用测试持有的 `ChildProcess` 句柄；确需按 PID 清理时使用 `shared/testing/posix-shell.ts` 的 `killVerifiedTestProcess(pid, uniqueMarker)`，先核验存活进程命令行包含本测试唯一标记再 `taskkill /T /F`，不符不杀、绝不自杀。测试先等子进程通过 IPC 回传参数中的标记，再验证命令行；仅收到 `spawn` 事件并不能确认子进程已读到参数。由已退出 MSYS shell 拉起的脱离子进程也无法被新 MSYS shell 按伪 PID 可靠回收，因此依赖跨 shell 探活/终止的测试守卫在 `process.platform !== 'win32'`，不在 MSYS 上运行。
- **无窗口子进程执行与 NTFS/CR 陷阱。** 测试直接 `spawn`/`spawnSync` 在 Windows 传 `windowsHide: true`，`posixShellEnv` 默认设置 `MSYS=disable_pcon`，避免 MSYS shell 分配 ConPTY 窗口（控制台窗口弹出让用户桌面受干扰，关闭窗口发出的控制事件还会让子进程以 `0xC000013A` / `STATUS_CONTROL_C_EXIT` 提前退出造成偶发失败）。模拟外部改盘的测试用 `utimesSync` 显式推进 `mtime`（NTFS 惰性更新目录项时间戳）；POSIX 脚本需要的回车数据字节在运行时经 `$(printf '\\r')` 生成（MSYS 文本模式读脚本会吞掉字面 CR 字符）。
- **机械门禁与文档各守一个归属。** `scripts/test-standards.mjs` 新增第 7 条规则 `no-hardcoded-sh-spawn`，在代码视图（注释抹除、字符串保留）上拦截直接以字面量 `sh`/`bash`/`/bin/sh`/`/bin/bash` 拉起子进程或 `exec('/bin/sh ...')` 的写法，沿用按文件棘轮基线与 `test-standards-allow` 豁免。[development.md](../../../../docs/development.md) 拥有工作流规范正文，[packages/AGENTS.md](../../../../packages/AGENTS.md) 与根 `AGENTS.md` 索引链接该节而不重复其细则。

## Alternatives considered

**在 Windows 上把所有 shell 或 SSH 相关测试一刀切跳过。** 这样只需很少改动就能让 `pnpm test` 退出码为 0，但会在 Windows 开发机上丢掉大量真实的引号、转义与脚本文本回归检查，并把路径预言机错误藏进 skip 里。真正在原生 Windows 上不可用的只有 Unix socket 服务、权限位与 Linux 进程身份这几类用例。

**为迁就测试宿主把生产远端脚本或本地拉起逻辑改成 `cmd` 或 PowerShell。** 生产 SSH 远端是 POSIX 机器；为了本地测试宿主去改远端命令字符串会破坏产品边界。测试侧共享传输层（`runPosixSh`/`spawnPosixSh`）让生产远端脚本保持不变。

**只把 `sh -c` 的 argv 可执行路径换成 MSYS `sh.exe`。** 只把字面量 `/bin/sh` 换成 `C:\Program Files\Git\usr\bin\sh.exe` 仍然会失败：Windows/MSYS 命令行解析会吃掉紧邻引号的反斜杠（实测 `shellQuote` 输出触发 `unexpected EOF while looking for matching`），长生成脚本还会超出 32 KiB `CreateProcess` 上限。改用 stdin 与临时脚本文件执行后，在含恶意引号的输入上通过了逐字节往返测试。

## Consequences

Windows 开发者无需改动生产远端 shell 代码即可跑通全量单测，同时语义忠实的 POSIX 引号与远端脚本逻辑在本地得到真实执行。平台专属跳过显式且收窄到 `it` 或最小 `describe` 块，Linux CI 保留完整测试面与覆盖率基线。测试里任何新出现的字面量 `sh`/`/bin/sh` 拉起都会被 `test-standards` 拒绝，除非写明理由豁免；按 PID 清理不会盲杀未经核验的 shell PID；工作流理由归属 `docs/development.md` 与 [business-test-discipline-gates](2026-09-16-business-test-discipline-gates.md)。
