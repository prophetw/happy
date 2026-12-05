# Antigravity (agy) StatusLine Hook & Quota Channel

Feature document for Antigravity (`agy`) StatusLine Hook integration and real-time quota telemetry in Happy Agy Adapter.

## 功能目标

将 Happy Agy Adapter 升级为**解耦双通道架构**：
1. **`stream-json` 对话通道**：处理 Agent 对话生命周期，并将原生 `token-count` 事件转换为标准会话用量信封。
2. **`statusLine hook` 配额通道**：接收 Agy 进程下发的 `statusLine.quota` JSON 数据，支持：
   - **Gemini 模型池**：5 小时滚动额度 (5h %) 与每周额度 (Weekly %)，包含精确重置倒计时。
   - **Claude / GPT 模型池**：5 小时滚动额度 (5h %) 与每周额度 (Weekly %)，包含精确重置倒计时。
3. `AgyQuotaStore` 在收到 statusLine 快照后更新会话额度。手动 [`/usage`](agy-usage.md) 通过 AGY CLI 查询，失败时可显示同账号的已知额度和时间。

## 核心入口

| 组件 | 文件 | 角色 |
|---|---|---|
| StatusLine 解析与配额缓存 | `packages/happy-cli/src/agyStream/statusLine.ts` | 解析 `statusLine.quota` JSON，维护 `AgyQuotaStore` 单例与订阅通知 |
| 手动额度查询 | `packages/happy-cli/src/agyStream/usage.ts` | 运行 `agy usage --json`，处理查询结果与失败回退 |
| 用量协议桥接 | `packages/happy-cli/src/agyStream/usageBridge.ts` | 生成会话用量信封和 `agentState.usageLimits`，校验上下文快照的会话身份 |
| 会话运行与交互 | `packages/happy-cli/src/agyStream/runStreamJsonAgy.ts` | 订阅配额更新、轮询已有 statusline 文件，拦截 `/usage` 并下发报表 |
| 单元测试 | `packages/happy-cli/src/agyStream/statusLine.test.ts` | 验证多级窗口解析、分组格式、`AgyQuotaStore` 状态机 |

## 架构关系与数据流

```
Agy 常驻进程
    │
    ├── [Channel 1] stream-json (Stdout)
    │     │
    │     └── 正常 Agent 对话
    │           ├── init
    │           ├── step_update (agent_response / tool / reasoning)
    │           └── result (SUCCESS / ERROR)
    │
    └── [Channel 2] statusLine hook (Stdin/IPC Payload)
          │
          └── quota JSON
                ├── Gemini
                │    ├── 5h % (Remaining & Reset In)
                │    └── Weekly % (Remaining & Reset In)
                │
                └── Claude / GPT
                     ├── 5h % (Remaining & Reset In)
                     └── Weekly % (Remaining & Reset In)
                          │
                          ▼
                  AgyQuotaStore
                          │
                          ▼
            usageBridge
                          │
                  Happy App & Terminal UI
```

手动查询失败时，`/usage` 只使用可以和当前账号匹配的本地快照，并显示文件时间。

上下文快照仅在 `conversation_id` / `session_id` 与当前会话匹配时上报。常规文件读取限制为 5 分钟内，`/usage` 离线回退最多接受 24 小时；倒计时根据绝对重置时间重新计算。

## 关键数据结构

```typescript
export interface AgyQuotaWindow {
  percentage?: number;         // 0 ~ 100
  remainingFraction?: number;  // 0.0 ~ 1.0
  usedPercentage?: number;     // 0 ~ 100
  resetTime?: string;          // ISO 时间戳
  resetInSeconds?: number;
  resetsInMinutes?: number;
  resetsInFormatted?: string;  // 例如 "3h 45m", "Now"
}

export interface AgyQuotaGroup {
  name: string;
  fiveHour?: AgyQuotaWindow;
  weekly?: AgyQuotaWindow;
}

export interface AgyStatusLineQuota {
  gemini?: AgyQuotaGroup;
  claude?: AgyQuotaGroup;
  models?: ModelQuotaInfo[];
  raw?: Record<string, unknown>;
  updatedAt: number;
}
```

## 外部依赖与 API

- **Agy statusLine hook Payload 协议**：
  - 输入：JSON 对象或 JSON 字符串。
  - 核心字段：`payload.quota.gemini`、`payload.quota.claude`、`payload.model`、`payload.context_window`。

## 测试验证方式

1. **单元测试**：
   - `pnpm --filter happy test src/agyStream/statusLine.test.ts`
   - `pnpm --filter happy test src/agyStream/usage.test.ts`
2. **全量编译与回归测试**：
   - `pnpm --filter happy test src/agy`

## 变更记录

- `2026-08-25`:
  - 初始设计与实现：创建 `packages/happy-cli/src/agyStream/statusLine.ts`。
  - 实现双通道解耦架构与实时 `AgyQuotaStore`。
  - 集成至 `usage.ts` 并完成全量自动化测试。
