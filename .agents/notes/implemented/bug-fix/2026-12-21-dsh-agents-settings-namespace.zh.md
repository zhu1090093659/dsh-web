# Agent Note: 通过家族设置桥开放 dsh-agents 设置

Status: implemented

## Problem

[#2151](https://github.com/zhu1090093659/dsh-web/issues/2151) 中，在 Web 设置里切换智能体小队的公告开关会提示保存失败。智能体小队卡片通过家族设置桥绑定 `dsh-agents` 命名空间，但设置桥的白名单与别名表都没有识别这个命名空间，因此已注册的 `web-ui-agents` profile 行不会生成可用的命名空间视图，写入被以 `settings-not-exposed` 拒绝。

## Decision

白名单把 `dsh-agents` 加入 `FAMILY_NAMESPACES`，并把 `dsh-agents` 包与插件身份映射到同一命名空间。当 Host 设置面报告该命名空间已注册时，默认白名单就会包含它，`servedNamespaces` 再把 `@linxin666/dsh-agents` profile 行（包括聚合包的 `web-ui-agents` 条目）追溯到行 id。读取与写入继续使用现有的白名单交集与版本校验；对 `dsh-agents` 的写入通过解析出的 profile 条目 id 持久化。

## Alternatives considered

在桥处理函数里硬编码特例被否决：包身份解析本来就属于 `src/allowlist.ts`，第二份映射会产生漂移。

默认开放所有已注册命名空间被否决：设置桥对 Host 设置服务有刻意保留的开放边界。

命名空间缺失时直接禁用智能体小队控件只是权宜之计：该设置在插件自身配置中有实际语义，插件挂载后应能正常保存。

## Consequences

默认家族白名单现在会在该行注册时开放智能体小队设置命名空间，公告开关通过 `web-ui-agents` 读写，刷新与重启 Host 后保持。显式提供 `web_settings_namespaces` 的部署需要加入 `dsh-agents` 或 `@linxin666/dsh-agents` 才会启用。白名单与设置桥测试覆盖默认回退、包名解析以及通过聚合行完成的写入。
