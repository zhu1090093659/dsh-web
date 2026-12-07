# Agent Note: SSH 凭据静态加密

Status: implemented

## Problem

`dsh-ssh` 曾把密码、密钥口令以及导入后的私钥正文以明文保存在 `$DSH_HOME/dsh-ssh.json`。0600 文件权限只能阻止其他本机用户读取，无法防止备份被复制、主目录被同步、同用户权限的恶意程序，或误把文件粘贴出去。存储层是同步接口并在建立连接时读取，若每次连接都要求交互式解锁，会同时破坏 exec、PTY、SFTP、隧道和集群入口。

## Decision

- 机密在序列化前用 AES-256-GCM 加密。32 字节随机主密钥经 `@napi-rs/keyring` 存入操作系统钥匙串（Windows 凭据管理器、macOS 钥匙串、Linux Secret Service），服务名 `dsh-ssh`、账户 `master-key-v1`。配置文件只保存 `{ version: 1, algorithm: 'aes-256-gcm', iv, tag, ciphertext }` 信封。
- 每次加密使用新的 12 字节 IV。附加认证数据把机密绑定到所属对象和字段（`host:<alias>:password`、`host:<alias>:passphrase`、`host:<alias>:private-key`、`key:<id>:passphrase`、`key:<id>:private-key`），因此交换两个密文会认证失败。
- `HostStore` 保持同步 API 并接收 `SecretVault`；生产使用 `KeyringSecretVault`，测试注入内存钥匙串。存储格式升级到版本 2。首次读取旧文档时，字符串机密会被读出、加密并原子重写。迁移、解密或钥匙串失败会直接抛出，既不继续提供明文，也不覆盖原文件。
- 已有密文时绝不生成替代主密钥。钥匙串缺失或锁定会让涉及凭据的操作失败。Linux 入口强制使用 Secret Service，因为内核 keyutils 重启后失效。
- 受管密钥现在可以是本机路径或导入的 PEM / OpenSSH 私钥正文（最大 48 KiB）。只有导入正文和口令会加密；路径型密钥仍只 stat 文件，不复制内容。浏览器投影只暴露来源和存在性，不返回口令或正文。`managedKeyId` 在宿主侧解析为 `auth.keyPath` 或 `auth.privateKey` 后再校验。
- 建立连接时优先使用导入的 `auth.privateKey`；否则按原逻辑读取本机路径。解密后的密码和口令进入原有 ssh2 字段。Agent 与跨插件服务投影仍不含任何机密。

## Testing

- `tests/secret-vault.test.ts` 覆盖明文迁移、导入后不出现明文、密文按上下文绑定、钥匙串不可用时不重写也不生成密钥、钥匙串写入失败时不产生配置文件。
- 存储与受管密钥测试覆盖加密往返、导入密钥解析、无机密摘要、旧文件与口令保留。
- dsh-ssh 全量测试在所有存储构造处注入内存 vault，避免 CI 访问真实操作系统钥匙串。

## Alternatives considered

- 把主密钥放在配置文件旁边的另一个文件：拒绝。复制主目录会同时复制两半，相比明文没有增加保护。
- 每次 DSH 重启都要求输入主密码：拒绝。插件没有适合后台 exec、PTY、SFTP 与隧道重连的交互式解锁界面；钥匙串锁定时已有明确的恢复错误。
- 把每个密码和私钥直接放进一条钥匙串记录：拒绝。Windows 凭据管理器单条凭据约 2.5 KiB，放不下典型私钥；按字段加密一个 blob 可以绕开该限制。
- 只加密密码、继续明文保存口令：拒绝。口令能解锁私钥，属于同等价值的凭据材料。

## Consequences

- 复制 `dsh-ssh.json` 后，没有操作系统钥匙串记录就无法还原 SSH 凭据。
- 用户把存储迁移到另一台机器时必须同时迁移 `dsh-ssh/master-key-v1` 钥匙串记录，或在解密失败后重新输入凭据；插件不会静默重置存储。
- 涉及凭据的操作要求钥匙串可用且已解锁。主机列表仍可读取，但加密读取会返回明确的钥匙串错误。
- 钥匙串记录与配置文件必须成对备份；丢失任意一半都会让已加密的机密不可恢复。

## Related

- [SSH 受管本机密钥引用](../feature/2026-11-20-ssh-managed-keys.md) 拥有受管密钥选择与引用语义；本记录在其存储形态上增加导入正文和加密口令。
