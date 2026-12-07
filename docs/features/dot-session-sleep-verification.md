# Dot 派发会话休眠本地验收

## 普通后台会话

普通后台会话由手机或 Web 通过 daemon 创建。在 Linux 上，Claude Code、Codex、CodeBuddy 和原生 AGY 可以在完成一轮、确认 Relay 输出收据并核对空闲后休眠，默认持续空闲 30 分钟。留在原对话发普通消息即可续办。会话与原生上下文仍保存在各自原位置。手动归档和工作区关闭继续走各自的入口。

有更晚输入、待发附件、待确认输出、审批、原生待答问题或后台工作时，运行器会保留当前进程，并在重新取得空闲证据后起算。交接先记录最后处理的输入序号，再关闭该代进程的接收。daemon 在开始下一代前核对旧 runner 和后端已退出，从 Relay 的持久消息续接。普通后台进程使用独立于派单的代际标记，Dot 交接保留原 grant 和任务绑定。

| 路径 | 续办依据 |
| --- | --- |
| Claude Code | SDK 使用原项目 JSONL 与显式原生会话 ID。续办校验原目录、权限配置和原生 ID。 |
| Codex | app-server 用原 thread ID 与持久线程。原有普通聊天、手动 `/sleep` 和托管任务交接继续使用同一个检查点。 |
| CodeBuddy | ACP `session/load` 读取原会话与本地历史。运行器核对原会话 ID，并复用已有权限与模型选项。 |
| Antigravity | 原生 stream-json 使用 `--conversation` 续办，等待原生程序回报原 ID，再开放输入。普通后台使用 Relay 唤醒，托管任务继续使用原 grant 下的 Dot 派发。SDK、legacy 和交互终端不参与休眠。 |
| Gemini、OpenClaw、dsh、通用 ACP | 当前 Happy 路径缺少通过真实启动与原 ID 回读验证的续办。 |
| 交互终端、tmux、旁聊、分叉、Hosted Dot、专有认证或启动环境 | 保留对应入口的生命周期和认证。 |

会话详情与现有授权的 `happy_status` 读取相同的休眠摘要。摘要记录适用性、有效阈值、起算和计划时间、实际探测、阻塞、进程退出确认和唤醒时间。旧记录的缺失证据显示为未知。进程代际标记、会话密钥和派发绑定留在本机。会话详情沿用账号会话访问权限，Dot 查询沿用原 grant 及会话归属。

AGY 按原生子进程跟踪未结束的工具，旧子进程收到取消信号后一直保留自己的工具状态，直至退出得到确认。成功的 `/usage` 和 `/skills` 可以用现有原生会话重新起算。`/clear` 会丢弃原上下文，下一次原生轮次完成后才有新的休眠检查点。未指定启动模型且原默认模型已从原生目录下架时，选择当次目录中的第一个模型。

托管 AGY 可接受同一个活跃 Happy runner 在中断后完成的人工续办。Worker 核对原 grant、机器、工作区和进程身份，用 Relay 的客户端输入序号、新轮次开始与完成记录证明交接。人工输入走独立取证，原有 Dot 请求仍以原请求 ID 对账。

2026-12-07 使用专用会话在已登录的原生 AGY 1.5.25 上验证了普通后台休眠、进程退出、daemon 换代后原 ID 和上下文恢复、重复发送仅完成一轮与再次休眠。托管中断后缺少工具结果的情况使用 NDJSON 夹具验证，包含 Worker 换代、人工续办及同一 Dot 请求并发重发。浏览器验收覆盖普通聊天、`/usage` 重启计时、休眠显示和归档后迟到输入保留。隔离阈值为 4 秒，30 分钟默认值由定向测试验证。

普通路径的隔离浏览器验收使用 `packages/happy-app/scripts/codex-session-sleep.e2e.mjs`。脚本支持对照旧 CLI、Claude 和 CodeBuddy 的自然探测，另外覆盖 Codex 的手动休眠路径。隔离验收使用真实执行器进程与本地模型接口，生产默认阈值及真机结果单独记录。

## 已有托管任务验收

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
