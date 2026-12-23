# 自定义 Relay 地址

默认服务仍为 `https://api.cluster-fluster.com`，协议与原有根路径连接方式保持兼容。用户可以通过现有配置入口指定自建 Happy server 的 API 基址，例如 `https://xxx.xxx.com:8193/relay`。

## 客户端配置

- App：进入“设置”，点击页面上方的“服务器配置”，填写完整 HTTP/HTTPS URL，点击保存即可切换，无需二次确认。独立设置页和 Web 设置标签页均显示此入口。保存前检查新服务器和账号访问权限；检查通过后保留账户密钥、设备配对、草稿和本地偏好，App 重载并连接新服务器。在线 CLI / daemon 和运行中会话在后台分别迁移，暂时失联的参与者不阻塞 App，无需手动结束旧会话。
- CLI / daemon：首次连接可设置 `HAPPY_SERVER_URL`，或使用 `settings.json` 的 `serverUrl`。设备完成后台迁移后，CLI 将目标 URL 和新令牌原子写入 `access.key`，保留原有加密密钥与机器 ID。后续进程优先使用此明确选定的地址，再回退到环境变量 → settings → 默认值，避免旧环境变量搭配新令牌。只有手工修改环境变量而没有通过 App 切换时，已有进程仍需重启。
- 受管 Worker：App 切换成功后，会话请求与后续重启都跟随 Happy home 保存的 Relay。目标需为同一登记账号可用的 HTTPS 地址。`worker.json.relayURL` 为无地址绑定的旧凭据提供启动默认值，Worker 连接和重启无需同步该字段或 systemd 环境。签名请求使用固定的 `worker.json.endpoint`。
- happy-agent：设置 `HAPPY_SERVER_URL`；未设置时使用原默认地址。

例如，在自己的运行环境中：

```sh
export HAPPY_SERVER_URL='https://xxx.xxx.com:8193/relay'
```

URL 必须包含 `http://` 或 `https://`，可包含自定义端口和多级路径前缀。首尾空白及结尾斜杠会规范化；不接受 URL 内的用户名/密码、查询参数或 fragment。清除 App 的覆盖配置会恢复原配置优先级，通常回到默认服务；如果构建环境或 Web 注入指定了服务器，则恢复那个地址。

## 同机回环与 Web 在线状态

4090Wsl2 的受管 Worker、daemon 和新 CLI 会话可在当前 Happy home 单独启用 `relay-local.json`（权限 0600）。只对已核实由本机管理的回环网关配置。先用同一账号分别读取外部和回环的 `GET /v1/relay`，要求版本 1、实例 ID、公钥和账号全部相同。不要把令牌写入配置或日志。

- `localUrl` 为规范化的回环基址，本机为 `http://127.0.0.1:18194/home-relay`。
- `binding` 为 `JSON.stringify([machineId, serverUrl, token, localUrl])` 的 SHA-256 十六进制摘要。这里的 machineId 取 Linux 的 `/etc/machine-id` 并去掉首尾空白。
- `identity` 为 `JSON.stringify([relayId, publicKey, accountId])` 的同格式摘要。

启动时先校验绑定，再向指定回环地址核对身份，失败沿用外部地址。更换账号、令牌、主机或 Relay 后须重新核验。移走配置即可让后续进程恢复外部连接。已有进程、休眠记录、签名控制端和外部配对地址保持原绑定。

个人 Web 构建在已核实的 Tailscale 与本机 18194 入口默认走各自同源的 `/home-relay`，保留显式配置及手机连接地址。Web 在断线时短暂保留本机操作，通过已有加密机器 RPC `machine-presence` 校准，在线响应为 `{ online: true }`。旧版客户端仍可通过心跳和机器列表恢复。重连、回到前台或重新聚焦时重新读取机器列表。

## 在线切换，无需重新配对

目标 Relay、App 和在线 CLI 均需包含此功能。App 使用已有账户密钥向目标 Relay
完成签名认证并获取新的令牌；目标必须允许该账号访问。`GET /v1/relay` 在鉴权后
返回 `{ liveSwitch: 1 }` 标识协议支持，旧服务器不支持时会提示失败并保留原连接。

App 先用账户密钥加密并保存迁移队列，再保存新登录和地址并重载。不向旧设备发送
RPC 来决定能否保存新地址；新地址的健康检查、认证或本地持久化失败才会阻止保存。
旧服务器的 push 注册清理也不阻塞切换。登录保存或重载失败时恢复原登录、地址和原迁移队列。

同步初始化后启动独立迁移 worker，使用独立的 user-scoped WebSocket，通过原 Relay
的加密 `relay-switch` RPC 为每台在线机器和每个活跃会话分别执行 `prepare`、`commit`、
`finish`。准备阶段登记机器与活跃会话、检查目标 WebSocket；确认阶段在原进程内
重建连接，保留 RPC 处理器、编码进程、会话 ID、加密密钥及待批准权限。单个设备
失败只保留它的未完成任务，不回退已经成功切换的设备，不阻塞 App，也不结束会话。

迁移进度、原服务器令牌、目标令牌和设备数据密钥保存在单独的 `relay-migrations`
MMKV 实例中，整体由账户密钥加密，不写入明文令牌或明文设备密钥。每个阶段收到
有效确认后保存进度；App 重载或再次启动后继续执行，运行期间失败会自动退避重试，
回到前台也会触发重试。确认丢失时可通过目标 Relay 继续完成；CLI 事务已过期时
重新准备。连续从 A 切到 B 再到 C 时，尚留在 A 的设备任务会改为迁往 C。退出登录
时清除队列并断开 worker 连接，避免继续发送旧命令。若 App 在保存队列后、应用新
地址前退出，队列不会擅自迁移仍属于旧地址的设备。

会话迁移尚未完成时，新消息先保留在现有加密发件箱中，完成迁移后自动提交。
这样可以避免 CLI 切换时建立历史序号基线，把迁移窗口内的新提示词当作旧消息跳过。
等待期间退出登录或再次切服会取消原连接的发送等待，防止向错误的服务器提交。

服务器设置页显示尚未完成的电脑/会话数量及最近错误。显示“App 已切换”不代表
全部设备已重连。重试只在 App 运行时执行；旧 Relay 仍需可达，实际无法联系的电脑
无法由 App 远程修复。不支持 `relay-switch` 的旧 CLI 仍需升级，但不会再阻止手机
保存新地址；接口恢复可用后队列自动继续，不要求通过结束旧会话来解锁切换。

结束 CLI 会话不会自动删除 App / Web 已保存的迁移任务。对于已放弃迁移的电脑或
会话，可在服务器配置页的“自动重连任务”中点按对应项并确认“停止重连”。该操作
只删除选中的本地重连任务，其他任务继续重试；当前服务器、登录、配对和会话数据
保持不变。取消会关闭原迁移连接，防止迟到的确认响应或持久化恢复已取消的任务，
刷新后也不会恢复。若设备仍在使用原服务器，需要手动重新连接；仅凭
`RPC method not available` 无法判断设备是否已退出，因此不会自动丢弃任务。

`PUT /v1/relay/sessions/:sessionId` 只登记当前加密 metadata、agentState 和包装后的
会话密钥，不复制历史消息或附件。已有同 ID 会话必须属于当前账号，更新时保留历史
和消息序号。切回曾使用过的 Relay 时不向编码进程重放旧提示词。

设备迁移依赖旧 Relay 仍可达，并仅为切换时标记在线的机器与活跃会话建立任务。离线设备、其他
App 以及独立的 happy-agent 不会自动发现新地址；旧 Relay 宕机后的备用发现通道
不在本次范围。切服不迁移历史消息、项目或附件，原数据继续保存在原 Relay。

## 请求地址与代理

这里的 `/relay` 是 API **基址前缀**，不是 Socket.IO namespace：

| 用途 | 对外请求 | 服务端原路径 |
| --- | --- | --- |
| 认证 | `/relay/v1/auth` | `/v1/auth` |
| REST API | `/relay/v1/...`、`/relay/v2/...`、`/relay/v3/...` | `/v1/...`、`/v2/...`、`/v3/...` |
| Socket.IO transport | `/relay/v1/updates/`，保留 Engine.IO 查询参数 | `/v1/updates/` |
| 检查服务 | `/relay/health` | `/health` |
| 本地公共文件 | `/relay/files/...` | `/files/...` |

客户端使用 `@slopus/happy-wire/serverUrl` 共享入口统一规范化地址。HTTP 保留完整基址；Socket.IO 用 origin 连接根 namespace，并将前缀加入 transport path。默认空前缀仍对应原来的 `/v1/updates`。

原有路由的挂载方式不变；在线切换新增能力探测和当前会话登记入口。反向代理需要剥离基址前缀并转发 HTTP 和 WebSocket Upgrade，同时保留认证头及查询参数。前缀改为其他名称或多级路径时，代理的匹配和剥离规则也要对应调整。

App 优先检查 `{baseUrl}/health`，要求 `service: 'happy-server'` 和 `status: 'ok'`。如果该接口返回 404/405，继续使用旧版首页 `Welcome to Happy Server!` 校验。其他健康检查失败不会被欢迎页掩盖；检查请求有 10 秒超时。

## 服务端与独立 Web 配置

服务器测试可直接使用根目录 `docker-compose.yml` 和 `.env.relay.example`。
它复用 standalone 后端，由 Nginx 剥离可配置的前缀并转发 WebSocket，数据保存
在命名卷中；完整操作见 [部署文档](../deployment.md#自建-relaydocker-compose-测试部署)。
已有外部网关或只需 API 直连时，改用 `docker-compose.relay-only.yml`，直连基址
不带路径前缀。

使用本地附件和头像存储时，将服务器 `PUBLIC_URL` 设为完整公网基址，不带尾斜杠：

```sh
export PUBLIC_URL='https://xxx.xxx.com:8193/relay'
```

这会让文件上传/下载地址包含代理前缀。S3 的公共或签名 URL 继续使用独立存储配置，不能靠 `PUBLIC_URL` 更改签名地址。

Web App 地址与 API 地址可以不同。CLI Web 登录继续由 `HAPPY_WEBAPP_URL` / `settings.webappUrl` 配置；Web 页面继续由现有注入配置或 `EXPO_PUBLIC_HAPPY_SERVER_URL` 指定 API。手机扫描 CLI 登录时，两端必须先配置到同一个实例。

本次没有改变 `happy server` 本地启动命令的地址生成规则，也没有新增服务端原生 basePath。经公网代理运行 standalone 时，可以使用现有 `HAPPY_INJECT_HTML_CONFIG` 指定对外 API 地址；若把整个 Web App 也部署到子路径，还需单独处理静态资源与 SPA 路由。

语音默认仍沿用原有服务选择规则，GitHub OAuth 的 Web 跳转规则也没有改变。独立实例的数据和密钥不因修改地址而自动迁移。

## 验证与维护

URL 纯函数、各客户端配置、旧版健康检查回退及切换清理顺序有相关回归测试。自动迁移的
传输集成测试使用真实 loopback Socket.IO、真实 CLI 事务控制器及 AES-GCM 加密，
覆盖设备独立迁移、App 重开续传、确认丢失、连续切换、事务过期、退出取消和存储写入失败。
OS 密钥存储和原生加密桥在测试边界替换；它不是浏览器或真实手机 E2E。

```sh
cd packages/happy-app
pnpm exec vitest run sources/sync/relayMigrations.test.ts sources/sync/switchServer.test.ts sources/auth/AuthContext.test.ts sources/sync/encryption/encryption.resume.test.ts sources/sync/serverConfig.test.ts sources/sync/checkServerConnection.test.ts
```

可复用的本地流程脚本位于 [relay-custom-url.e2e.mjs](../../packages/happy-app/scripts/relay-custom-url.e2e.mjs)：

```sh
pnpm --filter @slopus/happy-wire build
pnpm --filter happy build
pnpm exec tsx packages/happy-app/scripts/relay-custom-url.e2e.mjs
```

脚本需要本机 Playwright Chromium。它使用临时 PGlite 数据、loopback 服务和前缀代理，验证真实认证、加密消息、机器 RPC、附件以及 App 保存/切换/恢复。RPC 路由测试的 provider 启动回调使用本地 fixture，不启动外部编码服务。结束后关闭服务并删除临时数据库；关键截图和结果保存在 `.e2e-artifacts/<run-id>/`。

公网 HTTPS、真实手机及外部集成需要按实际部署另行验收。合并上游时，主要维护共享 URL 模块、六处 Socket.IO 接入点及在线切换接口；原有服务端业务路由保持兼容。

在线切换验收脚本（两套独立临时 PGlite 数据与服务端密钥、独立 CLI 测试进程、真实 Web App）：

```sh
pnpm --filter @slopus/happy-wire build
pnpm --filter happy build
pnpm exec tsx packages/happy-app/scripts/relay-live-switch.e2e.mjs
```

脚本覆盖现代 dataKey 配对、进程不重启、草稿保留、不迁移历史、切换后消息收发及
原有权限请求的批准。仅 provider 启动/回复由本地 fixture 替代，不调用外部模型。
执行前需正常完成 `pnpm install` 的仓库补丁与 Prisma 生成步骤，并安装 Playwright Chromium。

当前自动迁移实现的本地验证（2026-10-18）：App 82 项针对性测试（含现有消息收发、
历史加载）和 CLI 切换控制器 6 项测试通过；App 类型检查通过。两套 E2E 脚本已更新
并通过语法检查，本次遵守不启动浏览器的约定，未执行浏览器或真实手机验收。

旧版全员确认流程的本地验收（2026-10-17，不能作为当前自动重试流程的验收结果）：CLI 75 项、App 16 项、服务端 21 项针对性测试通过，
相关类型检查通过；原有前缀流程 9 项及双 Relay 在线切换流程 6 项真实浏览器检查通过，
最终两组浏览器报告均无非预期 HTTP、Console 或页面错误。双 Relay 流程另外覆盖
切回原服不重放提示词，以及设备提交失败时回退并批准切换期间新产生的权限请求。
真实手机、真实外部模型及公网网络环境尚未验证。

| 验收节点 | 截图 |
| --- | --- |
| 新 Relay 收发消息并显示原有权限请求 | [查看](https://szsp.suitbim.com.cn:7100/img-bed/images/043ebac8-e21c-451c-af62-d4fee5914e7d.png) |
| 失败回退后继续处理权限请求 | [查看](https://szsp.suitbim.com.cn:7100/img-bed/images/10f0c8a4-c234-4aaf-befe-4ff4efef29e8.png) |
