# Antigravity (agy) Quota & `/usage` Slash Command Support

Feature document for `/usage` slash command and Antigravity (`agy`) quota & rate limit tracking across Happy CLI, daemon, and mobile/web clients.

## 查询入口

Happy 在 AGY 的 stream-json 和 SDK 会话中处理 `/usage`，并把 Markdown 报表发回当前会话。两种模式都查询本机 AGY CLI 登录的账号。独立命令 `happy usage [--markdown | --json]` 使用同一采集入口。Legacy 模式沿用原有输入路径。

| 组件 | 文件 | 用途 |
|---|---|---|
| 指令解析 | `packages/happy-cli/src/parsers/specialCommands.ts` | 识别 `/usage` |
| 会话运行 | `packages/happy-cli/src/agyStream/runStreamJsonAgy.ts` | 单独排队执行查询并回传结果 |
| 额度采集 | `packages/happy-cli/src/agyStream/usage.ts` | 调用原生额度命令、隔离账号回退和整理报表 |
| 快照与用量 | `packages/happy-cli/src/agyStream/statusLine.ts`、`usageBridge.ts` | 解析额度和上下文、同步会话状态 |

## 查询与回退

- 每次手动执行时核验 AGY 支持 JSON 额度命令，然后运行 `agy usage --json`。命令返回 Gemini 和 Claude/GPT 额度池的 5 小时与每周窗口。查询由 AGY 自身认证和执行，无需发起模型回合。成功结果同时写回 `AgyQuotaStore`，输入框下方的额度与报表保持一致。
- 同一 Happy 进程内，能识别账号时可以共享该账号正在进行的查询。切换账号时丢弃此前仍在途的结果。新的一次查询会重新调用 AGY。收到限流信号后按 AGY 提供的重试时间等待，缺少重试提示时等待 60 秒，由用户下次查询触发。
- 查询成功后，`queriedAt` 记录 Happy 收到结果的 UTC 时间。AGY 1.5.25 的 `usage` 命令未提供上游快照采样时间或强制刷新选项。报表的查询时间表示读取时间，额度新鲜度由 AGY 和上游决定。
- 查询失败或当前版本缺少命令时，报表显示原因和该账号的上次成功查询时间。回退可以使用同账号 24 小时内的成功结果，或文件中带有匹配账号的 statusLine 快照。`statusLineAt` 记录本地文件修改时间。缺少可确认的身份时，报表只使用此次 AGY 命令返回的数据。

## 会话状态同步

`token-count` 事件仍由 `usageBridge.ts` 转成携带 `usage` 的空 service 信封。会话启动、每次回合结束以及 `/usage` 查询成功时，Happy 都调用 `agy usage --json` 刷新账号级额度，并写入 `agentState.usageLimits`；`/usage` 报表与输入框下方的额度使用同一份结果。

statusLine 文件继续实时提供上下文窗口，并作为原生命令不可用、失败或限流时的额度回退。该文件中的 `quota` 是 agy 的缓存快照：agy 可能长时间不更新数值，但会重写文件使 mtime 变化，因此 5 分钟新鲜度检查不能代表 quota 仍然准确。原生查询成功后，`AgyQuotaStore` 保留原生额度窗口，直到账号变化或 store 被清空，避免文件轮询用旧值覆盖；文件仍继续更新 context、账号和 per-model 数据。会话退出时取消订阅和文件监听。

上下文快照需携带与当前会话匹配的 `conversation_id` 或 `session_id`。`/clear` 重置会话后，旧会话 ID 失效。5 小时与每周额度经 `usageBridge.ts` 写入 `agentState.usageLimits`。

## 定向验证

- `usage.test.ts` 用隔离账号、可控时间和命令计数验证连续查询、同账号并发、切换账号、失败回退、限流和旧版兼容。
- `runStreamJsonAgy.test.ts` 验证会话的 `/usage` 路由及指令排队行为。
- `statusLine.test.ts` 和 `usageBridge.test.ts` 验证快照解析和会话状态同步。

## 变更记录

- `2026-08-25`:
  - 架构重构：引入双通道解耦设计（`stream-json` 负责对话流，`statusLine hook` 负责配额 JSON）。
  - 新增 `packages/happy-cli/src/agyStream/statusLine.ts` 实现 `parseStatusLinePayload` 与实时 `AgyQuotaStore`。
  - 在 `packages/happy-cli/src/agyStream/usage.ts` 中将 `statusLine.quota` 提升为 P0 采集源，支持 Gemini 与 Claude/GPT 5h/Weekly 滚动额度展示。
  - 编写 `statusLine.test.ts` 与更新 `usage.test.ts`，全量测试通过。
- `2026-08-24`:
  - 新增 `packages/happy-cli/src/agyStream/usage.ts` 实现本地 Language Server 与 CloudCode API 额度采集。
  - 在 `specialCommands.ts` 中注册 `/usage` 指令解析并在 `runAgy.ts` 中实现拦截。

