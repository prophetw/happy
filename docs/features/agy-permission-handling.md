# Antigravity (AGY) 权限

## 原生 ACP

AGY 1.5.27 的 `session/new` 公布四档原生模式。Happy 用
`session/set_config_option` 应用选择并检查返回值，收到 ACP
`session/request_permission` 后才通过现有 Happy 审批 RPC 回复。
原生 CLI 的设置也会影响哪些工具进入审批。参见 [AGY 官方权限文档](https://antigravity.google/docs/permissions/?tab=cli)。

| Happy 选择 | 原生模式 | 隔离 OAuth 试验 |
| --- | --- | --- |
| `default` | `default` | 读取测试文件成功。拒绝越界写和 shell 后，两个标记都没有出现。一次允许只执行一次，重启加载后同命令再次询问。 |
| `acceptEdits` | `accept-edits` | 工作区写入成功，未发送审批请求。 |
| `auto` | `auto` | 工作区写入成功，未发送审批请求。 |
| `plan` | `plan` | 可读。批准后可编辑工作区文件，也可运行带越界写入副作用的 shell。 |
| `yolo` / `bypassPermissions` | `agy acp --dangerously-skip-permissions` | 原生 shell 写入隔离标记，ACP 客户端收到 0 次审批请求。拒绝同一 `default` 测试的审批后未写入。 |
| `read-only` / `safe-yolo` | 无 | `session/set_config_option` 与 `session/set_mode` 都返回 `-32602 Unknown mode`。 |

`--sandbox` 下仍观察到批准后的原生文件编辑。隔离 profile 的
`permissions.deny` 夹具也未挡住 ACP 中批准后的写入和 shell，不能用作
本版本的严格会话隔离。Happy 启动或收到带 `read-only` / `safe-yolo`
的模型请求时会直接拒绝，且该输入不会投递给 AGY。

原生 `session/load` 曾将已确认的 `plan` 恢复为 `default`。
Happy 保存最后确认的权限，续接同一个原生 session 时先重新应用再接收输入。
原生绕过审批参数在进程启动时生效。进入或退出该档时，Happy 等待工具
结束，并用相应参数重新加载同一原生 session。退出后，ACP 客户端恢复接收审批。
Happy 的会话级同意在 ACP 中按本次工具请求回复，避免新增原生持久规则。

## 历史 stream-json

持久子进程使用 `--dangerously-skip-permissions`，工具事件到达后
Happy 才更新 `agentState.requests`。在此协议下，旧
`read-only` 和 `safe-yolo` 使用同一个基于工具名称的提示规则，
审批卡片无法阻止原生执行。实际使用同一子进程配置时，测试 shell
在没有审批应答的情况下仍写入工作区外的隔离标记。
在本机普通登录下移除跳过审批参数后，工作区内的隔离标记仍被写入。
新 stream-json 会话仅接受明确的 `bypassPermissions` 或 `yolo`。
历史会话保留原有协议和权限行为。要求严格模式或切换到该协议
无法执行的新审批档时，Happy 拒绝投递模型输入。

## 6. 异常路径与容错
- **用户中止（Abort）**：调用 `handler.abortAll()`，将未决审批标记为取消，并以 `{ decision: 'abort' }` 释放等待。
- **CLI 重启 / 会话重置**：调用 `handler.reset()`，清除历史残留的待审批状态，避免界面出现假死或孤立审批卡片。
- **掉线重连（Session Swap）**：通过 `updateSession(newSession)` 无缝重新绑定 RPC Handler 与 Session 句柄。

## 7. 测试验证方式
- `packages/happy-cli/src/agyStream/permissionHandler.test.ts` 覆盖 Happy 手势与审批状态。`AgyAcpBackend.test.ts` 覆盖 ACP 审批和续接时重设模式。
- `pnpm --filter happy typecheck`：验证 TypeScript 类型完整性。

## 8. 变更记录
- **2026-08-27**：修复 YOLO / auto-approve 模式下错误向 `completedRequests` 写入记录导致 iOS 客户端渲染审批选项的问题；客户端 `ToolView` 与 `PermissionFooter` 适配决策型审批并增加 YOLO 模式下对已批准工具确认 UI 的隐藏保护。
- **2026-08-26**：初版创建。引入 `AgyPermissionHandler` 并打通 `runAgy.ts` 中的工具权限审批上报与客户端 RPC 闭环。
