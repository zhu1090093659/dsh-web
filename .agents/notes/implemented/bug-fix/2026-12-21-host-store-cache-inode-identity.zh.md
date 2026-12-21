# Agent Note: HostStore 缓存身份加入 inode

Status: implemented

## Problem

HostStore.load() 虽然注释写的是按文件身份缓存解析结果，实际只用 mtimeMs 和 size 判断缓存命中。外部写入方通过原子 rename 替换 dsh-ssh.json 时（如编辑器原子保存或外部进程），新文件有新的 inode；如果外部写入又恰好保持相同字节数和 mtime（例如等长 JSON 编辑后用 utimesSync 固定 mtime，或同秒精度下同尺寸改写），mtimeMs 与 size 都与缓存一致，store.list() 会直接返回替换前的旧数据。

PBT 波次的属性测试（K20 缓存一致性根）同时用确定性复现（utimesSync 固定 mtime、补齐空格的等长 port 修改 JSON、renameSync 覆盖后调 list()）和未改写的随机操作序列第 51 步抓到了该问题。

## Decision

给 HostStore 私有 cache 记录和 statSync 的 stats 类型补 ino: number，缓存命中条件增加 stats.ino 与缓存 ino 相等，写入缓存时记录 ino: stats.ino。原子 rename 必然产生新 inode，因此任何 rename 替换都会未命中缓存重新读盘。内部 save 已经把缓存置为 undefined 失效处理，逻辑不变。

## Testing

packages/dsh-ssh/tests/pbt-store-and-summarize-wave.spec.ts 第 5 条用例保留等尺寸同 mtime rename 的确定性反例与 createPrng 随机外部写入/本地修改序列，全部带负向变异自检断言。本地实测：

- vitest run tests/store.test.ts tests/pbt-store-and-summarize-wave.spec.ts：57/57 通过（store.test.ts 42 条 + 波次文件 15 条）；作者复跑波次文件单独 15/15 通过。
- test-standards --check、docs:check、emoji:check 与 store.ts 的 oxlint 均 exit 0。

## Alternatives considered

没有直接删掉 HostStore 缓存：保留缓存并同时比较 inode+mtimeMs+size 既保住未变化文件的读缓存收益，又修掉 rename 替换的身份漏判。

只用更细的墙钟时间戳或每次 list() 算内容哈希被否决：mtime 精度仍可能相同，每次读盘哈希则失去了缓存意义。

## Consequences

外部对主机配置文件的原子替换即使尺寸和 mtime 不变，下一次 list()/find() 也能立即读到新内容，与注释声明的文件身份契约一致。属宿主侧改动：需重启 DSH 后生效（未触碰 8099 运行中的服务）。
