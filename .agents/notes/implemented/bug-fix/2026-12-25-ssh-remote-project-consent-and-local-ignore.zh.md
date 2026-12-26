# Agent Note: SSH 远程项目先授权再同步与本机隐藏

Status: implemented

## Problem

浏览器控制器把上次查看的设备保存在 localStorage，并把该选择当作通过 SSH 读取主机的授权。因此即使设备未开启聚合，或只是在 Hero 中选择设备，也会触发远端工作区与会话发现。自动发现的项目行没有移除入口，已聚合设备每 60 秒轮询且无法关闭，在途同步也不能取消，侧栏设备选择器始终注入。

## Decision

只有用户明确为设备开启左侧聚合或执行明确刷新，才授权远程项目同步。设备范围选择与记忆、Hero 选择、打开应用及页面可见性变化都不会同步未聚合设备；首次过期同步与后台定时器只针对已聚合设备。`remoteProjectsAutoRefresh` 是可热更新、默认关闭的插件设置，控制页面可见时每 60 秒的轮询。`showSidebarDeviceSelector` 是可热更新、默认开启的插件设置；关闭时仅注销 `sidebar.session.action` 注入，Hero 选择器、SSH 面板与远程项目树继续可用。

每台设备的配置在 `~/.dsh/dsh-ssh-projects.json` 中保存可选的本地 `ignoredProjects` 数组，元素为清洗后的 `{ path, title? }`。Host 投影管线从列表与同步结果中过滤忽略项目的路径及工作目录匹配的未分组会话，同时保留未过滤的暖快照，因此恢复项目后不必再次 SSH 往返即可看到缓存元数据。SSH 面板为每个项目 chip 提供移除按钮，并设「已隐藏的项目」区域与恢复按钮。移除自动发现项目只更新这份本机列表；移除手动固定项目只删除该本机固定项；明确固定已隐藏路径会将其移出忽略列表。远端 DSH 文件与工作区始终不被修改。

浏览器为每个同步请求持有 AbortController。其信号经 fetch 传至同步路由的响应关闭中止控制器，再到达 `syncDevice`、`syncAll` 与远端探测传输。SSH 面板及侧栏设备菜单的取消按钮会清除可见进行状态；被中止的工作不记为设备失败，也不写入熔断退避。

## Alternatives considered

每次连接前弹确认被否决：逐设备开启聚合与明确刷新已经表达授权，额外确认只会增加已授权操作的摩擦，并不能保护未聚合设备。

只在 SSH 面板过滤忽略项目被否决：侧栏投影及其他设备消费方仍会显示隐藏项目及其会话。

删除或归档远端工作区被否决：移除是本机可见性偏好，不得修改远端 DSH 数据。

完全移除定时刷新被否决：需要自动收敛的用户应当能够明确开启。

## Consequences

选择远程设备或恢复其已保存范围不会再拉取缺失项目；用户先刷新或开启左侧聚合，开启一台已有快照的设备会立即重新读取。忽略列表为可选字段且为空时省略，旧配置文件保持兼容。隐藏项目仍留在本机暖缓存中，但恢复前不会进入投影。取消批量同步会中止整个在途请求，包括与所取消别名同批的其他设备。

## Testing

`packages/dsh-ssh/tests/remote-projects-ui.spec.tsx` 覆盖记住未聚合设备但不触发同步、显式开启轮询与设置热切换、侧栏选择器注销与恢复、传输中止且无错误，以及 SSH 面板隐藏、重载、恢复。`packages/dsh-ssh/tests/remote-projects-manager.spec.ts` 覆盖跨缓存重载的 Host 过滤、缓存恢复以及中止不写失败或退避。`packages/dsh-ssh/tests/remote-projects-routes.spec.ts` 覆盖浏览器中止经同步 HTTP 路由传到 manager。`packages/dsh-ssh/tests/remote-project-privacy-store.spec.ts` 覆盖本机持久化、清洗、无关补丁保留与固定优先。`packages/dsh-ssh/tests/announce-default.spec.ts` 与 `packages/dsh-ssh/tests/settings-surfaces.spec.ts` 固定新设置的默认值和热更新语义。
