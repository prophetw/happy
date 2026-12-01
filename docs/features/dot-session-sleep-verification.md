# Dot 派发会话休眠本地验收

2026-12-02，使用独立目录、Happy HOME、Relay、Worker、Dot grant 和回环模型服务。串行通过真实 HTTP MCP `happy_create_task`、`happy_send`、`happy_request_status`、`happy_status`、`happy_result` 验证。测试为休眠设置 4 秒阈值，生产默认 30 分钟。

## 执行器与认证

- Codex 使用本机 `0.172.0` app-server 和回环 Responses provider。原目录、`inspect` 和 `text` 三种模式都核对了原线程和上下文。原目录首轮执行中超过休眠阈值时 runner 保持运行，交接中到达的交办仍由原 runner 执行一次。另覆盖旧 Worker 退出后唤醒、并发重复 requestID、其他 grant、替换原目录、失效调查快照和唤醒启动失败后的安全重试。
- Claude Code 使用本机 `2.1.333`，隔离测试指定 Happy Agent SDK 调用该可执行文件。认证使用回环 Anthropic 接口的夹具 token，原 JSONL 会话通过 SDK `resume` 打开。模型请求包含前一轮的标记。 [Claude 会话持久化](https://platform.claude.com/cookbook/claude-agent-sdk-05-building-a-session-browser)
- CodeBuddy 使用本机 `2.185.0` 的 ACP 服务。隔离 HOME 未配置认证时，实测 `session/new` 和 `session/load` 返回 `Authentication required`。使用隔离环境的 `CODEBUDDY_API_KEY` 与回环 `CODEBUDDY_BASE_URL`，验证写入本地 JSONL、加载原 ACP ID 和恢复模型上下文。CLI 在加载后发出可选的 `_codebuddy.ai/modResidentInvalidate` 扩展请求，通用 ACP 客户端返回 `-32601`。随后的配置、轮次和结果均有成功记录。 [CodeBuddy ACP](https://www.codebuddy.ai/docs/cli/acp)
- AGY 本机为 `1.5.21`。隔离 HOME 的原生 stream-json 启动提示 Google OAuth；使用不存在的显式 `--conversation` 得到 `not found` 和退出码 1。文件访问记录确认 CLI 查询 `~/.gemini/antigravity-cli/conversations/<id>.db` 和 `<id>.pb`。隔离目录的合成存储条目用于验证 `conversations list` 的 ID 格式。实际派发闭环采用持久 NDJSON 夹具，已登录的原生 CLI 续办和 PSS 未验证。 [AGY 会话文档](https://antigravity.google/docs/cli-conversations)
- AGY Python SDK 实际为 `google-antigravity 0.1.13`，依赖为 `websockets 13.1`。隔离探测中，创建和 `RESUME` 连接都在 WebSocket 初始化阶段因 `additional_headers` 参数触发 `TypeError`。现有 Happy SDK bridge 使用 SDK 分配的临时会话位置，自动休眠在此模式下保持关闭。legacy 引擎的原派发入口不支持显式恢复语义。 [Antigravity SDK 持久化示例](https://github.com/google-antigravity/antigravity-sdk-python/blob/main/examples/getting_started/persistence.py)

## 进程证据

PSS 取自 Linux `/proc/<pid>/smaps_rollup`，单位为 KiB。后端列包含运行器所属的 Happy MCP 桥接进程，进程组退出后复查存活成员。

| 执行器和模式 | 旧 runner PID（PSS） | 旧后端 PID（各自 PSS） | 旧组 PSS 休眠前 → 后 | 续办 runner PID |
| --- | ---: | --- | ---: | ---: |
| Codex legacy | 1282760（110,663） | 1282885（11,522）、1282893（41,739） | 163,924 → 0 | 1287259 |
| Codex inspect | 1284565（160,236） | 1284692（11,864）、1284702（38,100） | 210,200 → 0 | 1287839 |
| Codex text | 1285008（150,816） | 1285149（11,346）、1285158（34,632） | 196,794 → 0 | 1288779 |
| Claude Code | 1250717（159,935） | 1251580（157,087） | 317,022 → 0 | 1257083 |
| CodeBuddy | 1264237（163,052） | 1264310（398,590）、1264906（35,612） | 597,254 → 0 | 1274726 |
| AGY NDJSON 夹具 | 1277753（155,606） | 1277838（13,057） | 168,663 → 0 | 1279787 |

每行都在 Worker 重启后核对原生会话 ID、前一轮上下文和唯一一次续办。Claude、CodeBuddy 和 AGY 夹具还核对了续办后的第二次休眠。Codex 专属 worktree 单独走 Owner 永久回收，回收后目录及临时目录消失，`happy_send` 返回 `WORKSPACE_RETIRED`，原轮次结果仍可读取。

CLI 229 项定向测试、Worker 102 项定向测试及两个包的类型检查通过。覆盖完成回执、未送达输入、Relay 元数据回滚应答丢失、daemon 交接应答丢失和原生会话不匹配。

本地原始报告及隔离脚本位于 `.e2e-artifacts/dot-agent-sleep-20261202.Kh12Hs/`。各执行器的 `*-candidate/report.json` 保留独立的 PID、会话 ID、队列和结果证据。Codex 两组报告见 `codex-candidate-candidate/report.json` 和 `codex-owner-candidate/report.json`。
