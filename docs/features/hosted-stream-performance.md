# Hosted Dot 流式投递

Hosted 路径将一个原生 JSONL 通知产生的 raw、计时、文本和终态回调作为一个同步事务。
只有显式改变 journal 的回调才标记需要提交；不通过重新序列化整个 journal 来判断变化。
输入接纳、dispatching/accepted 绑定、控制和恢复仍有独立持久边界。
普通 Happy 客户端的通知处理和 latest-first/backfill 队列行为保持原样。

## 交互轮次的模型重试等待

Hosted Dot 不再设置 30 秒的模型连接重试中断预算：只要 Codex App Server 仍在自行重试
（例如 429 限流退避、模型满载退避、连接断开重连或切换 HTTP 回退），Hosted Dot 会保持该轮
继续等待直到连上并完成，或由 Codex 自身终止、用户手动停止，不会强行中断原轮次。

- 以 Codex 0.172 结构化重试记录上的原生 turn ID 关联等待，同时解析
  `codex_core::responses_retry` WARN（含 WebSocket 流内 `429`、模型过载 `at capacity`、
  流断开、`retries`/`max_retries` 与退避时长）、`codex_otel.trace_safe`（`codex.retry`、
  `codex.api_request`、`codex.websocket_connect`、`codex.websocket_request`）及
  `codex_core::client`（`falling back to HTTP`）。
- 收到原生进展（请求返回 2xx、WS 请求成功、`handle_response_stream_error` 关闭、首条回复
  事件或轮次结束）后立即清除重试提示；取消强行中断后，不再写入 `hosted_model_retry_budget_exhausted`
  或以 `modelRetryNotBefore` 拦截后续轮次（旧账本字段仍可兼容读取）。
- Web 与移动端通过现有加密 `AgentState.hostedInputStatus`（含可选 `retry` 明细：`reason`、
  `attempt`、`maxAttempts`、`delayMs`、`retryAt`）同步重试状态：
  - 输入框上方在重试期间显示高对比度红色横幅提示（`HostedRetryBanner`），展示具体原因、
    重试次数、预计重试倒计时与队列等待数量；
  - 对应用户消息与排队消息下方以红底红框高亮标签展示明细，会话状态指示同步切为红色；
  - 刷新页面从 Relay 恢复最新快照；模型恢复或轮次结束后自动清除红色提示。
  诊断开关 `HAPPY_HOSTED_RETRY_TRACE=1` 记录 seq、turn、原因与时间，不保存提示词、凭据或原生错误正文。

隔离回放入口为 `packages/happy-app/scripts/hosted-dot-chat.e2e.mjs`。
`HAPPY_E2E_RETRY_CASE=baseline|candidate|coverage` 选择断言，`HAPPY_E2E_HOSTED_ENTRY`
选择实际 producer，`HAPPY_E2E_RETRY_AFTER=36`（或 `288`）重放长退避。脚本创建独立 Relay、
临时账号、原生 home、TLS 证书和模型出口，证据写到 `.e2e-artifacts`。

Hosted 原生输出通过 readline 的有界异步迭代器消费，在帧之间让出 I/O。
每个帧先完成 journal 提交，再开始下一帧，不等待文本拼字或定时落盘。
Node 的 readline 行迭代器高水位为 1024 行，会暂停上游读取；当前原生读取缓冲区仍可能包含额外行。
它提供背压，不是一个无限 Promise 队列；单条原生消息的既有大小限制没有在此改动。

`HostedOutputDelivery` 只合并已持久化记录的运输和确认事务，不拼接正文、不改变 localId、
Unicode/UTF-16 offset、snapshot 替换或跨 epoch 恢复语义。首段、item/turn/channel/epoch
变化、snapshot、工具与终态立即触发投递；后续相邻文本最多等待 20ms 的调度窗口。
事件循环繁忙或网络在途时，实际延迟可能超过这个窗口，不能把它当成端到端延迟承诺。
每批最多 50 条、64KiB envelope（单条超过 64KiB 时单独发送，仍受 journal 总大小限制）。
只有一个 flush 在途；历史队列继续保留在 journal 中，没有额外未持久化文本缓冲。

API 通过既有 v3 多消息 POST 投递，并以 POST receipt 的 localId/seq 和 GET 解密正文匹配
逐条确认。一页通常可验证整批；稀疏 seq 每次最多读四页。部分确认只提交确认子集，
其余仍保持相同 ID 等待核对。POST 成功但响应未知、读回不符、relay generation 改变、
12 秒确认等待超时都不视为发送成功。Relay 必须继续按 localId 幂等；不能换 ID 重放。
ACK 提交失败沿用宿主 fail-stop，重启读取原 journal 并核对相同 ID。
已核实 ACK 可以并入下一个原生帧/输入/控制事务；没有事务时用 20ms 定时提交。
运输 pump 等这次提交成功后才推进下一批，因此不会在内存确认后无界积累未落盘 ACK。

## SQLite 增量提交

原生帧仍同步持久化。运行中的 authority publisher 使用 `createHostedStorageWriter`，
只编码新增输出与发送状态改变的记录；inputs、controls 和小型 header 仍按当前状态编码。
输出正文及 localId 在接纳后冻结，发送状态通过受跟踪的 setter 更新，避免修改绕过缓存。
缓存只在完整事务提交和文件身份核对成功后推进；失败保留 dirty 记录，不能把未落盘 ACK
当作已确认。另一写者改变 generation、数据库被替换或 backend 改变时拒绝继续覆盖。

活跃records继续使用原有UTF-8字节上限和逐行摘要格式；已送达正文回收使用SQLite v2的独立`output_receipts`表。
receipt count/root与活跃records一起受metadata摘要认证，精确localId只追加、不覆盖。writer在receipts未变化的
ACK事务中复用提交后缓存，不重算或回读全部receipts；append时才验证旧前缀并写入新增位置。
历史输出的SHA-256前缀每256条缓存一次；追加与靠近尾部的ACK从最近前缀继续计算，
不重新编码已确认正文，也不查询全部历史行摘要。较早记录的ACK仍需重算其后的摘要，
但不重新编码这些正文。首次提交及重启重新建立缓存，成本仍随历史量增长。
行、header、authority revision 和 ACK 仍在同一个 `synchronous=FULL` 事务中原子提交。

JSON 会话继续使用原有快照写入，不自动转换存储，也不执行通用已送达prefix pruning；已有receipts会完整roundtrip。
大 JSON 文件的完整写盘成本仍存在。生命周期、清空和离线 stop 继续使用完整快照边界；
空receipt的v1账本保持旧格式，真正写入receipts后只能由v2兼容reader/writer接管。

## 文本 item 持久化合批

流式 delta 仍逐条持久化并实时投递；合批不改变运输批次、正文、localId 或 ACK。只有完整 turn
已经确认、同一 epoch/turn/subagent/codexItemId/thinking 下存在唯一合法最终 snapshot，
且 canonical delta 的 offset 从零连续、拼接正文与 snapshot 完全一致时，才把已确认的中间 delta
从活跃 journal 移除。snapshot 自身及其 envelope.id/localId/sent 原样保留，其他事件和相对顺序不变。

空快照、重复/畸形快照、非 canonical ID、空洞、重叠、后缀、正文不一致、缺 turn 边界以及任何
相关行未确认都整组保留。保留的 snapshot 仍校验canonical ID、完整路由键和正文区间；
生产路径另把每个被删delta的精确localId写入同一事务的receipts。后续即使snapshot和turn边界
也被已送达prefix回收，旧delta仍不能重新入队；snapshot末尾及其后的新后缀正常追加。

冷加载在 writer 建立前执行一次合批。运行中只在成功 flush 后的 quiescent 边界原位压缩并重设
投递游标；存在 active/pending、未 ACK 行或新 durable 批次时拒绝合批。启动恢复、最终 snapshot
和 turn-end 设置一次合批提示，普通 delta 与空闲主循环不重复全扫。压缩与 ACK 一样经现有 authority
事务落盘，失败仍 fail-stop；崩溃前保留旧账本，提交后只保留紧凑账本。

这是最终正文与恢复去重无损的派生合批，不是逐 delta 字节的 lossless archive。100,000 条 output、
128 MiB journal 的临时上限继续作为异常保护，不因合批而提高或降低。

## 已送达前缀回收与队列高水位

SQLite在50,000条或32 MiB起回收最旧连续已送达前缀，遇到第一条未确认output即停止。
运行中只允许无active send时执行，pending未确认对象保持原引用，scanned减去实际移除前缀长度；
即使flush返回未确认，也可回收其前方的已确认前缀。冷启动先于native resume/reconcile执行。

90,000条或112 MiB进入`hosted_pending_delivery_queue_full`，停止新dispatch但继续flush/ACK；
80,000条和96 MiB以下才解除。高水位冷启动延迟native恢复，离线错误不覆盖queue-full原因。
这些是容量与恢复行为，不是低延迟承诺；90,000条真实ACK排空仍需要逐批SQLite事务，不能用测试超时推断已排空。

## 隔离复现

### 普通聊天文本与失败回执

Web 和手机使用同一个聊天输入，完整正文按 UTF-8 JSON 加密并以 Base64 写入 Relay。
App 以 8 MiB 为合批目标，每个 POST 最多 100 条。单条超过合批目标时单独传输，
Fastify 的 100 MiB 上限以整个请求体的字节数计算。反向代理可以有自己的上限。
Relay 按序号和 8 MiB 加密内容预算分页，越过分页预算的首条记录仍会完整返回，
前向和后向都从实际返回的序号继续。App 的解密缓存也按加密大小估算容量，达到一页后淘汰旧缓存。
Web 或手机在收到单条 413 时保留草稿，
并尝试用同一个 outbox 保存一条简短的失败提示。

Hosted Dot 将完整输入先写进 journal，再向 Codex 发出一次 `turn/start` 或 `turn/steer`。
当前 Codex 0.170.0 对单次 RPC 的文本使用 1,048,576 个 Unicode 码点上限。
运行时以 Codex 实际返回的结构化 `max_chars` 为准。
模型可用上下文以 token 计算，随模型、正文和已有历史变化。模型拒收时，聊天会说明原因，
可以缩短消息或开启新的对话。 [Codex 文本边界](https://github.com/openai/codex/blob/rust-v0.170.0/codex-rs/protocol/src/user_input.rs) · [Codex App Server 校验](https://github.com/openai/codex/blob/rust-v0.170.0/codex-rs/app-server/src/request_processors/turn_processor.rs)

明确的输入拒收和模型失败使用带 Relay 消息 ID 的回执，在对话中显示为独立的错误提示。
最新一条记录为错误时，提示固定在输入框上方，后续消息到达后回到正常的历史位置。
宿主在同一事务里保存回执和输入状态，重连及刷新读取原记录。连接异常且结果未知时，
宿主记录可见提示并保留核对所需的正文和状态，等待原轮次证据。
没有待核对的输入时，恢复只加载 native thread 元数据。
历史 12,000 码元拒收提示仍按旧事件读取。单条失败回执只含原因和消息 ID。

会话累计写入仍受既有 journal 容量（10,000 条输入、128 MiB 总大小）及 112 MiB 写入保护约束。
一次性历史导入使用已有的 8 MiB 文件校验。剩余存储不足时用简短回执告知用户，
完整正文可从 Relay 已保存的消息取回。

### 验证命令

Web 聊天回归使用 Playwright、临时 PGlite Relay、真实 Codex App Server 和本地模型夹具。
从仓库根构建共享包、生成 Relay 客户端并导出 Web 后运行。

```sh
pnpm --filter @slopus/happy-wire build
pnpm --filter happy-server generate
APP_ENV=development CI=1 EXPO_OFFLINE=1 EXPO_NO_TELEMETRY=1 pnpm --filter happy-app exec expo export --platform web --output-dir ../../.e2e-artifacts/dot-chat-web
TSX_TSCONFIG_PATH=packages/happy-cli/tsconfig.json node --import tsx packages/happy-app/scripts/hosted-dot-chat.e2e.mjs .e2e-artifacts/dot-chat-web
```

从仓库根执行（Node 22 支持 `node:sqlite`）：

```sh
node packages/happy-cli/scripts/bench-hosted-stream.mjs \
  --output=/tmp/hosted-stream-results \
  --variants=deployed,candidate \
  --deployed-root=/absolute/current-happy-release --backends=sqlite \
  --history=23000 --count=64 --interval=1 --latency=5 --repeats=3
```

`storage-source` 缺省使用当前 checkout 的 Happy-owned 存储模块，也可显式提供兼容源码。
脚本不会读取真实 journal 或向真实 Relay 发消息。比较使用真实 Main、原生客户端、
publisher、加密 API 和 HTTP；只有认证接入/socket 元数据 ACK 为 fake。
两版 Main 接到同一存储模块：基线走完整快照，候选走正式增量 writer，保持相同磁盘格式。
兼容模块 hash、配置、每轮指标和进程日志保存在 output 中。
`--variants=deployed --deployed-root=/absolute/release` 可额外比较固定旧源码。

`--variants=candidate --history=0 --repeats=1 --fault=durable`、`--fault=post`、
`--fault=ack` 在临时子进程注入三个崩溃边界，然后以同一 journal/native thread 重启。
SQLite 只在新建的合成目录通过 pending marker 初始化，不调用存储迁移接口。
其中 post 故障只杀脚本刚创建的夹具子进程；不会查询、停止任何真实 producer。
验证最终 snapshot 正文、原有稳定 ID、唯一 Relay 行、同 thread/epoch、输入只派发一次。
fixture 的 native rollout 在通知前完整保存，证明的是此恢复契约下的行为，
不是对真实模型 rollout fsync 或线上所有崩溃形态的验收。

设置 `HAPPY_HOSTED_STREAM_STATS=1` 可在退出时记录提交次数/耗时、帧计数和运输计数、
队列峰值；默认关闭，不记录正文、token、密文或认证信息。生产灰度前必须保留现有
SQLite/authority/lifecycle 兼容模块与 reader；此改动不引入存储迁移或发布在线产物。

相关回归位于 `hostedDotStorageWriter.test.ts`，覆盖不再编码已确认历史、真实 authority
调用点、旧 reader/Unicode/摘要前缀、部分 ACK、事务失败重试、外来 revision、大小上限与
只读投影。性能和三个进程崩溃边界使用上面的真实 JSONL/加密 HTTP 夹具验证；
它们不能替代生产账号、真机或真实模型的验收。

2026-11-17 隔离验证：12 文件 263 项相关回归及 CLI 类型检查通过；SQLite 三个进程崩溃
边界恢复通过。实际 Chromium、隔离 Relay 和脚本 App Server 的 7 组聊天/流式/中断/
重启/清空/删除流程通过，页面、Console、非预期 HTTP 和清理错误集合为空。
隔离 Relay 在 SIGTERM 清理后重现既有 PGlite session-timeout 关停异常，信号前未出现，
Relay 退出码 0；这项现存问题保留，不将其表述为后端全程没有错误。

同机顺序对照两次：2.3 万条历史、约 13 MiB、64 个字符片段、模拟请求延迟 5ms。
尾段生成至本地模拟 Relay 收到终态的两次中位数从 9.31s 降到 4.12s，进程 CPU 从
9.11s 降到 1.53s；原正文、全部稳定 ID、唯一 Relay 行和输入只派发一次均核验通过。
仍有逐帧同步落盘成本；以上不是生产模型、手机渲染或真实网络的端到端延迟承诺。
上述验证在部署前完成；同日随后从提交 `2b6cc7da7` 部署 5 个 Dot 宿主，未迁移用户数据。
上线核对、维护失败记录和回退边界见[部署记录](../../DEPLOY.md)。

| 隔离验收节点 | 截图 |
| --- | --- |
| SQLite 流式聊天、清空后继续对话 | [查看](http://100.116.89.36:3210/img-bed/images/3d52e60c-b741-40f1-a272-428df1d61032.png) |

### 派活授权读取

`readHostedInputAuthority` 在一次 SQLite 读事务中取得头部、校验过的输入和按键请求的归档证据。输出和 ACK 也会推进 `authority.revision`，该字段仅用于报告快照版本。每次受保护的操作都重新核验当前持有者、配置绑定、清场标记、重置代次和原输入权限。事务提交后的变化在下一次核验时生效。
