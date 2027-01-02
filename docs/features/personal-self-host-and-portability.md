# 个人自建单主机部署、数据归属与完整个人可移植性（V1.0 & V1.1）

本文档记录 `happy` 仓在 V1.0（单主机自建、账号身份解耦、端到端加密配置与附件本人解密、纯 Worker 默认接入与五层解绑）及 V1.1（免命令行电脑 Web 全量个人导出、零联网离线阅读器）中的核心协议、入口与安全约束。

## V1.0 核心能力

1. **客户端身份证明初始化（不上传、不长期保存恢复密钥）**
   - `GET /v1/account/profile` 返回经验证账号的 `publicKey`（Ed25519 公钥 hex）。
   - 单主机初始化页面 [dot-setup.tsx](file:///home/dev/code/happy/packages/happy-app/sources/app/(app)/dot-setup.tsx) 与 [runtime.mjs](file:///home/dev/code/happy/deploy/dot-single-host/runtime.mjs) 通过 `POST /dot-setup/api/setup-challenge` + 本地 Ed25519 签名完成身份绑定，禁止向安装服务发送或持久化 32 字节账号 `secret`。
   - 初始化页支持配置统一外部 HTTPS 入口（`DOT_PUBLIC_ORIGIN`）、可选内置 Worker 开关，并引导保存恢复密钥与验证恢复登录。

2. **指令与派活偏好端到端加密（`HKE1`）**
   - 编解码位于 [dotKvEncryption.ts](file:///home/dev/code/happy/packages/happy-wire/src/dotKvEncryption.ts)，覆盖 `dots:global-instructions`、`dots:worker-instructions`、`dots:dispatch-models`、`dots:dispatch-defaults` 与 `dots:dispatch-machine:*`。
   - 采用多接收方信封：本人 X25519 公钥槽（绑定 `kvKey`）+ 最多 64 个已授权工作台/机器/Dot 会话密钥槽 + `secretbox` 密文体。
   - 客户端离线时，已授权的 Dot 宿主与 Worker 仍可通过本地会话/机器密钥解密并按授权派活；解密失败或在严格模式（`DOT_STRICT_KV_E2EE=1`）下遇到明文时 fail-closed 拒绝。

3. **附件本人独立解密（`happy-file:` v2）**
   - 客户端上传（[sync.ts](file:///home/dev/code/happy/packages/happy-app/sources/sync/sync.ts)）与宿主补录（TestLoop `assistant-dot-file-backfill.ts`）统一写入 v2 信封：`[2, machineCount (0..32), ...72B*machineCount, 136B ownerBox, secretbox payload]`。
   - 支持无在线机器（`machineCount = 0`）上传；账号本人仅凭恢复密钥即可独立解密全部附件，已授权机器仍通过对应机器槽解密。

4. **随记保留 UUID、独立原文摘录与附件引用**
   - [dotClip.ts](file:///home/dev/code/happy/packages/happy-app/sources/sync/dotClip.ts)、[DotSessionContent.tsx](file:///home/dev/code/happy/packages/happy-app/sources/components/dots/DotSessionContent.tsx) 与 [DotPlanPanel.tsx](file:///home/dev/code/happy/packages/happy-app/sources/components/dots/DotPlanPanel.tsx) 为摘录随记保留独立 `excerpt`、`attachments` 与 `archiveHint`，在断源或导入后展示独立原文摘录、关联附件与“原文见离线备份”提示。

5. **新电脑默认纯 Worker 与五层停用解绑**
   - Windows/桌面客户端启动器（[server.mjs](file:///home/dev/code/happy/deploy/win-client-worker/launcher/server.mjs)、[worker-bootstrap.mjs](file:///home/dev/code/happy/deploy/win-client-worker/worker/worker-bootstrap.mjs)）默认以纯 Worker 接入已有站点；创建本地工作台必须显式确认（`explicitCreateWorkbench: true`）。
   - `happy worker unbind`（[workerUnbind.ts](file:///home/dev/code/happy/packages/happy-cli/src/commands/workerUnbind.ts)）按五层核对并清理：在途任务/子进程检查 → 停止守护进程并等待退出 → 关闭开机自启 → 先经 Control 服务端确认撤销动态注册（`DELETE /workers/registrations/:id` 并回读核验）或在静态 Worker 不可变时删除 Control 与 host-read 授权 → 核对旧站 Relay 后再清理本地配对。服务器失败或失联未确认时默认保留本地配对便于重试并标为 `unconfirmed`（退出码非 0），仅在显式传 `--force-local` 时强制清理本地配对并输出凭据轮换清单，不自动重试未知任务。

## V1.1 个人完整导出与离线阅读

1. **Relay 只读分页枚举接口**
   - `GET /v1/kv?cursor=&limit=`（[kvList.ts](file:///home/dev/code/happy/packages/happy-server/sources/app/kv/kvList.ts)、[kvRoutes.ts](file:///home/dev/code/happy/packages/happy-server/sources/app/api/routes/kvRoutes.ts)）打破原 1000 条截断。
   - `GET /v2/artifacts?cursor=&limit=&includeBody=`（[artifactsRoutes.ts](file:///home/dev/code/happy/packages/happy-server/sources/app/api/routes/artifactsRoutes.ts)）打破原 200 条截断。
   - `GET /v1/sessions/:sessionId/attachments?cursor=&limit=`（[attachmentRoutes.ts](file:///home/dev/code/happy/packages/happy-server/sources/app/api/routes/attachmentRoutes.ts)）按会话所有权只读分页枚举附件（兼容本地与 S3，防路径穿越）。

2. **流式认证加密归档（`HPA1`）与免命令行 Web 导出**
   - 格式实现位于 [personalArchive.ts](file:///home/dev/code/happy/packages/happy-wire/src/personalArchive.ts)：64 字节头（`HPA1` + PBKDF2-HMAC-SHA256 参数 + 盐 + nonce 前缀）+ 分块 AES-256-GCM（AAD 绑定块号与明文长度）+ 认证 EOF 块 + POSIX ustar TAR + 末尾逐文件 SHA-256 `manifest.json`。
   - Web 导出逻辑 [personalExport.ts](file:///home/dev/code/happy/packages/happy-app/sources/sync/personalExport.ts) 与页面 [export.tsx](file:///home/dev/code/happy/packages/happy-app/sources/app/(app)/settings/export.tsx)（入口位于「设置 → 导出我的全部数据」）仅需普通用户登录态，无需管理员或服务器主密钥；支持 `showSaveFilePicker` 磁盘流式写出（回退 Blob 下载）、附件顺序流式解密（`concurrency=1`）、静态引用索引 `archive-index.json` 与遗漏/本地代码风险清单 `omissions.json`。

3. **零联网单文件离线阅读器**
   - [offlineArchiveReader.ts](file:///home/dev/code/happy/packages/happy-app/sources/sync/offlineArchiveReader.ts) 生成 `happy-archive-reader.html`：严格 CSP（`connect-src 'none'`）、零外部请求、全量 DOM 节点安全构造（禁止 `innerHTML`/`eval`），支持口令解锁、SHA-256 校验、随记原文跳转、关联附件保存、两层记忆有效/过期/删除墓碑展示及只读任务/遗漏审查。
