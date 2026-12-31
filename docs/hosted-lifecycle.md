# Hosted Dot 本地生命周期接口 v1

本接口把 hosted Dot 的私有文件协议收回 Happy。它是同机、可信配置的包导出，不新增 HTTP 服务、凭据、数据库或远端控制权限。

## 包入口

`happy/codex/hostedDotLifecycle` 同时导出 CommonJS 和 ESM。
`HOSTED_DOT_LIFECYCLE_VERSION === 1`。同步调用使用构建后的
`dist/codex/hostedDotLifecycle.cjs`，不能指向源码或 CLI 主入口。

基础 binding 为 `{ directory, dotId, sessionId }`。directory 必须是绝对、规范、非符号链接路径；配置与 journal 必须绑定同一个 Dot/会话。当前与 hosted producer 一样仅支持 Linux `/proc` 与 `flock`。

- `statusHostedDot(binding)`：同步、只读。返回 version、dotId、sessionId、running、owner、status、threadId、epoch、error、controls、pendingInputs、clearPending。不存在目录不创建文件；不返回用户输入/输出正文。
- `startHostedDot({ config, entrypoint, settings?, authFile? })`：同步提交启动，返回即时状态，不承诺已经 ready。config 使用既有 HostedDotConfig。Happy 自己验证配置、复制缺失的独占 Codex auth、发布 settings/config、启动宿主并绑定 PID/start/boot。已活跃进程不重复启动。
- `recoverHostedDot(binding)`：同步返回 `{ recovered, reason? }`。只允许既有可恢复错误 `hosted_start_or_recovery_failed` / `hosted_mcp_refresh_failed`，运行中、未确认输入、未确认 bootstrap 和未知错误不恢复。退避保留原 0/30s/120s/600s/1800s 阶梯。
- `stopHostedDot({ ...binding, requestId, action?: 'stop'|'delete', timeoutMs? })`：异步。默认 stop，默认 15s；不同未确认控制不会被覆盖，超时/锁冲突保留不确定性，不发强杀信号。
- `prepareHostedDotClear({ ...binding, requestId, epoch, codexHome })`：异步。epoch 必须为当前值加一，home 必须匹配配置。先持久化 clear fence 并撤销公开 input authority，再停止宿主并确认运行锁释放。失败保留 fence，可用同一请求重试。
- `clearHostedDot(同一个 clear request)`：同步。仅在调用方完成 Relay 会话轮换后调用。Happy 保留 epoch floor，清除自身 journal/config/control/events/recovery/bootstrap 与该独占 home 的 sessions/archived_sessions，保留认证和记忆。清理 receipt 先于 fence 解除；崩溃重试沿用原请求。
- `assertHostedDotStopped(binding)`：供配置切换使用。调用方须持有共享 launch lock 直到其配置提交；校验 producer 不活跃、无待处理 clear、runtime lock 可获得。它不负责主动停止。

### AGY 主对话

Hosted 配置用 `runner: "agy"` 选择 ACP，`executable` 指向宿主配置的隔离启动器，`agyHome` 是本 Dot 专有目录。宿主须提供有效受限角色、已授权的只读登录态和可用模型。模型和推理强度取自原生 ACP 目录，可用 `node bin/happy-hosted-dot.mjs --models <配置绝对路径>` 核对。已验证的 Linux x64 版本是 1.5.27，模型为 `claude-sonnet-5-5`、强度 `low`。

首次启动使用 `session/new`，恢复使用原生线程 ID 的 `session/load` 和原 profile。只有单条消息的原生处理证据才能推进输入账本。恢复时结果不明的输入保留待确认。角色和 Dot 职责由宿主提供，MCP 通过该 Dot 已有的授权网关执行。工作卡和结果回传沿用相同账本。

TestLoop 用工作台快照扩展 `hostedAgy` 发布 AGY 目录和已有 Dot 的模型设置。旧客户端可继续读取共享字段。未配置的宿主返回 `hostedAgentBlocks.agy = "agy_hosted_acp_unverified"`。新建对话的默认值仍为 Codex；派活执行器按用户当前策略选择。

#### 复验断线后的原生回放

在 Happy 仓库根目录运行 Node 22 的探针。它发送一条独立的测试输入，在写入管道后立即或等待 350 ms 强制断开，随后从新进程加载相同的原生会话。每次调用使用新会话，只发送一次输入。

```sh
node packages/happy-cli/scripts/probe-agy-hosted-resume.mjs /absolute/test-fixture/launch-acp 0
node packages/happy-cli/scripts/probe-agy-hosted-resume.mjs /absolute/test-fixture/launch-acp 350
```

启动器必须在临时隔离环境内运行 AGY 1.5.27，并把测试工作区映射为 `/project`。同一次调用的两个进程共用隔离 HOME。探针只传入临时 HOME、基础 PATH 和 LANG。启动器使用自己的绝对路径。工具审批一律拒绝，ACP 文件和终端能力关闭，MCP 列表为空。

Linux 上可在一次性测试目录放置经核验的 `agy`、可执行的 `launch-acp` 和已获授权、只读挂载的测试身份文件 `auth-mount`。在该目录新建 `project/.agents/agents/hosted-receipt.md`，其 YAML front matter 设置 `name: hosted-receipt`、`description: Isolated receipt probe`、`mainAgent: true`、`subagent: false`、`tools: []`、`mcpServers: []`。新建 `home/.gemini/antigravity-cli/settings.json`，内容为 `{"useG1Credits":false}`。以下启动器只读挂载授权文件，原生历史写入测试目录。

```sh
#!/bin/sh
set -eu
fixture=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
exec /usr/bin/bwrap --unshare-user --unshare-pid --unshare-ipc --unshare-uts --die-with-parent \
  --ro-bind /usr /usr --ro-bind /lib /lib --ro-bind /lib64 /lib64 --symlink usr/bin /bin \
  --proc /proc --dev /dev --tmpfs /tmp --ro-bind "$fixture/agy" /agy \
  --bind "$fixture/home" /private --bind "$fixture/project" /project \
  --ro-bind "$fixture/auth-mount" /private/.gemini/antigravity-cli/antigravity-oauth-token \
  --ro-bind /etc/resolv.conf /etc/resolv.conf --ro-bind /etc/ssl/certs /etc/ssl/certs \
  --clearenv --setenv HOME /private --setenv PATH /usr/bin:/bin --setenv LANG C.UTF-8 \
  --chdir /project /agy "$@" --agent hosted-receipt
```

输出包含是否回放了本次文本、是否出现原生消息 ID 和本次独立的客户端输入 ID。2026-12-10 的 1.5.27 实测中，两次都加载了原会话。立即断开时没有用户块，350 ms 时回放了匹配的文本，但缺少这两个 ID。两次均未收到 prompt 终态响应，工具调用均为零。单次样本的时序可能变化，收到终态或会话标识不匹配时探针返回非零。

## 所有权和安全边界

正式消费者通过本页接口访问私有账本。start/recover/clear 使用 launch 与 runtime 锁，控制遵循 control→launch 顺序。写入使用限制大小的原子文件发布并同步父目录。所有读写拒绝符号链接，冷迁旧 JSON 限制 128 MiB 并校验 inode 与字节快照。进程身份绑定 PID、启动时间和 boot ID。

公开 authority 读取在快照前后检查 clear fence，不能用 clear 前的 active 输入恢复授权。clear 不把 task-result 变成用户输入，不改变已发送副作用或执行任务的回执。

`running: false` 是可核对的宿主身份状态，不是任意原生子孙进程、远端任务或已经发送副作用全部终止的证明。stop 完成要求宿主不活跃且运行锁可取得；沿用现有 producer 的断开/终止语义，没有新增完整进程树证明。clear 是显式用户操作，不是容量压缩或自动维护手段。

## 验证

正式构建仍使用仓库既有 `pnpm --filter happy build`。包 exports 会让 pkgroll 生成新入口。本次隔离源码环境没有完整 monorepo 依赖，因此未声称该正式构建已通过。

新增的 `packages/happy-cli/scripts/build-hosted-lifecycle-test.mjs` 只为离线测试转译实际 State/Authority/Publisher/Lifecycle 模块，不替代 pkgroll/typecheck。它不调用 Happy 服务、真实 Relay 或模型：

```sh
node packages/happy-cli/scripts/build-hosted-lifecycle-test.mjs .hosted-lifecycle-test
node packages/happy-cli/scripts/hosted-lifecycle.test.mjs
```

测试涵盖重复启动、正常停止/超时、控制冲突、未知输入、退避、PID 复用、活跃 producer 与 owner 矛盾、孤立 runtime lock、clear fence、清理重试、权限边界、symlink 和保留 auth/memory。

## 账号全局指令

全局偏好、通用和本 Dot 执行要求、职责共用 Markdown 编辑弹窗。编辑时可以引用随记，点标题预览最新正文。仅本 Dot 的职责和对话允许选择私有随记。全局偏好上限为 12000 字，执行要求和职责各为 2000 字。

Happy 的「设置 → 全局偏好」保存当前认证账号的一份原文，保留换行和缩进。「本 Dot」显示账号原文和当前 Dot 的职责，并保留就地编辑职责的入口。留空保存会撤销全局默认，版本号继续递增。过期编辑会看到当前已保存的内容，可以核对后再保存草稿。

原文保存在受认证保护的 Relay 账号 KV `dots:global-instructions` 中。它独立于 Dot 账本和两层长期记忆，清空对话或删除 Dot 均不触及此记录。存储沿用 Relay KV 的访问边界，编码没有提供端到端加密。

producer 在开始每个原生轮次前使用会话绑定的 Relay 凭据读取该键。Relay 暂不可读时保留原输入排队。运行中的轮次继续使用它开始时的快照，后续编辑从下一轮生效。工作偏好依次采用本轮明确要求、本 Dot 职责、账号全局默认。工具和交办沿用现有授权。

宿主在原生线程启动时绑定当前职责和全局指令，设置不变时复用线程。修改职责、修改全局指令或清空全局指令后，下一轮在同一 Happy 会话中续接新的原生线程。宿主保留历史对话、原线程记录和先前交办，向新线程带入对话连续性所需的历史资料，当前指令由新线程的快照提供。

在 TestLoop 原目录完成构建，在 Happy 构建 CLI 和带 `/happy` 前缀的静态 Web 后，可用以下命令运行隔离验收。它通过浏览器操作真实账号 API 和 Dot 对话，并核对原生 Codex 发送给 Responses 测试端点的输入。

```sh
TESTLOOP_E2E_WEB_EXPORT=/absolute/happy-web-export node packages/happy-app/scripts/dot-global-instructions.e2e.mjs
```

验证指定的 TestLoop 构建时，可用 `TESTLOOP_E2E_DIST` 指向它的 `dist`。设置 `HAPPY_E2E_BROWSER_CDP` 可在现有 Chrome 中使用独立浏览器上下文。用例始终创建隔离 Relay、账号和宿主数据目录。


## 2026-11-12：停止回执与终态派发快照修复

本次不需要升级 Relay 或手机 App，也不改 TestLoop 账本；更新 Happy CLI 源码构建后，按维护窗口使目标 Dot 的实际 entrypoint 使用新产物。不要仅凭仓库 HEAD 判断运行中的进程已经更新。

- 对已经停止的 Dot 调用 `stopHostedDot`，在 launch/runtime 锁下复查静止后，确认该 stop 控制。返回成功不会再留下一条永远无法消费的 pending stop。无首次 journal 的情况仅移除当前 stop；delete 仍保留永久启动隔离。锁尚未释放时仍失败，不伪造停止成功。
- 持久化前，将 `completed/failed/interrupted` 输入的 `beforeTurns` 历史数组压缩为空数组。空数组仍是原 v1 格式的“曾派发”标记；原 thread、turnId、输入正文、状态、权限及回执全部保留。`queued/dispatching/accepted/unknown` 快照不变，不因此重发或推断成功。
- 该修改消除历史 turn ID 每轮累积导致的平方增长，并在正常启动的首次持久化时处理可读取的旧 journal。它不删除输出或事件，不提高 32 MiB/输入条数/事件条数限制，不声称无限期容量。已经超过读取上限的 journal 仍 fail closed，需要另行在停写冷备后的受控恢复，不能直接清空文件。

### 本地验收

1. 停写后冷备，核对实际 Happy entrypoint/module 构建；独立测试 Dot 先验证，再逐个切换。
2. 对正常停止、重复停止（同 requestId 与新 requestId）、启动前未有 journal、进程在 stop 前退出分别验证 stop/start；delete 后 start 仍必须被拒。
3. 使用有已完成历史输入的测试 Dot，记录 thread/turn/seq；更新并重启，确认原 thread 恢复、没有重派，已终态 `beforeTurns=[]`，未决快照原样。
4. 在隔离数据上验证大量已完成输入的 journal 增长趋于线性；未知结果、运行中输入和失败落盘的 fail-stop 必须继续生效。
5. 源码测试：`pnpm exec vitest run --config vitest.hosted-authority.config.ts`；生命周期离线测试按本文现有 build/test 命令运行。离线 fixture 不代表真实 Relay/模型已验收。

v1 数据格式不变。回退到旧构建仍能识别空数组派发标记，但旧代码会重新累积快照。回退前先停写并保留最新账本，不使用旧备份覆盖后续输入。

## 2026-11-23：长期会话临时容量余量

- producer、lifecycle和inputAuthority统一允许最多100,000条output，JSON与SQLite逻辑账本上限统一为128 MiB；input上限仍为10,000条。只调整校验上限，不迁移v1格式、重写ID、删除输出或修改ACK。
- 该余量用于保留完整历史并恢复已达到50,000条/接近32 MiB的旧会话，不是长期归档替代。后续无损归档和dedup/receipt索引方案见[本地只读授权快照](hosted-dot-authority.md#后续无损归档方案尚未实现)，本次不实现。
- producer、lifecycle、inputAuthority各自包含生成的state/storage校验副本，必须同步切换。账本一旦超过旧50,000条或32 MiB，旧二进制不再是兼容回退目标；不得删除记录迎合旧reader。
- 定向回归覆盖第50,001条、跨旧32 MiB、增量ACK、重启writer、三条实际读取链和100,001条拒绝；隔离fixture不等于真实Relay、浏览器或线上恢复已经验收。

## 2026-11-23：文本 item 派生合批

- 对已完成且全部确认的文本 item，只在 canonical delta 能精确重建最终 snapshot 时移除中间分片；snapshot、turn/tool/service、inputs/controls 和相对顺序不变。未确认或异常流整组保留，临时100,000条/128 MiB上限不变。
- 冷加载先于 writer 合批；运行中只在成功 flush 后且无 active/pending/未ACK行时原位合批并重建游标。保留的 snapshot 提供被删 delta 的恢复去重，不新增存储格式或receipt表。
- 该机制保留最终正文与投递去重，不保存每个 delta 的独立原文，不替代后续 lossless archive。详见[流式投递与持久化合批](features/hosted-stream-performance.md#文本-item-持久化合批)。
- 当前临时扩容 reader 可以读取合批后的 v1 账本，但旧 producer 不具备 snapshot 重放抑制，原生恢复可能重新累积 delta；回退只允许使用兼容的临时扩容构建，不能回到50,000条/32 MiB reader，也不能恢复旧大账本覆盖新状态。

## 2026-11-23：待投递队列与 SQLite v2 receipts

- 本地output journal不再永久保存全部已送达正文。50,000条或32 MiB触发最旧连续`sent=true`前缀回收；100,000条/128 MiB硬上限保持不变。所有未确认output及未决input/task-result原样保留。
- v2以独立、唯一、带认证count/root的`output_receipts`表保存精确localId。ACK、receipt追加、活跃行删除和metadata在同一SQLite事务提交；producer、lifecycle、inputAuthority必须同步支持v2。
- main上的文本delta合批也写入被删localId receipts，不再只依赖最终snapshot做永久去重。legacy JSON不执行通用prefix pruning。
- 90,000条或112 MiB进入`hosted_pending_delivery_queue_full`，新dispatch暂停而delivery继续；80,000条和96 MiB以下才自动解除。该错误不属于lifecycle自动recoverable集合，不能用反复重启代替排空。
- 高水位冷启动延迟native resume/reconcile/importHistory，先完成Relay drain和回收。真正硬溢出仍保留最后可读journal并fail-stop。
- v2写入后不能回退到v1-only hotfix。发布清单使用能读写v2、保留receipt去重的兼容构建A作为回退，完整自动回收构建为B；副本必须验证`v1→B→A`及未确认原ID补送。
- 定向验收覆盖50,000条（49,783 sent+217 unsent）、事务回滚、重放去重、90,000条离线queue-full、恢复后不清空已确认历史，以及TestLoop/Web专用恢复原因。隔离fixture不等于线上账本、Relay或浏览器已验收。

## 默认 SQLite v2 与旧账本导入

新建 Dot 在 lifecycle 启动同一目录的 producer 前保留选库标记，并用 SQLite v2 写第一份状态。配置、哨兵和恢复标记仍用 JSON。旧的活跃 JSON 账本须先导入，producer、lifecycle 和输入授权入口拒绝用它运行。已有 SQLite v1 与 v2 仍可读写，已有 v2 不需重建。标记丢失、残留文件冲突或绑定不符时，运行时拒绝推断为空账本。

在 TestLoop 维护窗口关闭自动启动，先用原 producer 的准入暂停并等当前轮次自然收尾。确认对应 producer、原生子进程和相关宿主写者已停，做好已校验冷备。用与候选 producer、lifecycle 和 authority 配套的包逐个转换：

```sh
node /absolute/happy-cli/bin/happy-hosted-storage.mjs migrate /absolute/hosted-dots/<dot-id>/config.json
```

命令在启动和运行锁下核验归属、epoch 和未确认输入，保留源 `state.json.pre-sqlite`，校验临时库再发布 DB、哨兵和选库标记。再次执行仅校验已激活的库。中断时沿用同一命令，已验证阶段可继续。损坏的未发布临时缓存可在源已验证时保留为带后缀的文件再重建。有效但内容不符的库、活跃 writer 或不完整的首次初始化须先核对证据。报告只含时点、摘要、游标和计数。

回退优先换回已验证能读取当前 SQLite v2 和回执的旧产物，保留**最新**数据库。只可在确认从未启动新写者、源字节仍与冷备一致时用原 JSON 恢复原版本。启动过的实例不能从迁移前副本覆盖新输入或回执。

### 持续使用与回收

Hosted Dot 默认对已确定且有 native thread 锚点的用户输入做检查点。输入仍在途、输出未获 Relay ACK 或无法确认原线程时，保留原记录和游标。终态通知输入保留最近的线程锚点，其余经检查点写入绑定 epoch 的历史回执。输出沿用已确认前缀回收，新版将已回收的精确 ID 索引分批搬到同目录的独立 SQLite 历史库，避免热主库的 512 MiB 文件防线被仅供去重的行逐渐吃满。

宿主通知文件在匹配 Dot 和 epoch、内容进入 SQLite 事务后才移出目录。重启遇到同 ID 同内容只核对既有接收记录。错误归属、异内容重复、未来 epoch 和没有热配额的事件保留，使用有界目录扫描处理。回收目录与 Relay 交付是两个不同阶段。

需要暂停进一步输入检查点可设置 `HAPPY_HOSTED_INPUT_CHECKPOINT=0`。暂停新增历史搬迁可设置 `HAPPY_HOSTED_COLD_HISTORY=0`，它仍识别旧的历史库和精确回执。出现历史读写标记之后，维护和回退必须使用支持此标记的版本，并且把 `state-history.sqlite` 连同主库、标记和原生会话一起冷备。数据卷空间有限，停止运行后应先保全未确认数据。队列拥塞不授权清理历史或重派。

## Codex Dot 项目 MCP 刷新

Codex App Server 对已加载的线程可能确认 `thread/resume`，同时继续使用旧的 MCP 子进程。项目网关配置变化后，producer 等已接收的轮次结束，再连接使用新配置的 App Server。已有历史的线程需要先确认旧进程退出、释放写锁，再按原线程 ID 恢复。没有历史的空线程沿用新建流程。整个过程保留 Dot 会话、输入队列和历史，网关每次调用仍按当前授权校验。

刷新期间新输入和插话排队。恢复失败后同一配置退避 30 秒，配置再次变化时立即重试，包括改回原配置。若旧进程退出未确认，禁止接手写入。派发前再次检查配置，覆盖准备附件期间的变更。

使用本地 Codex 验证实际工具目录、调用回执和撤权（回环模型和模拟 Relay），在 Happy 仓库根目录执行

```sh
HAPPY_TEST_CODEX_APP_SERVER="$(command -v codex)" pnpm exec vitest run --config vitest.hosted-authority.config.ts packages/happy-cli/src/codex/hostedDotMcpRefresh.test.ts
```

## Claude Dot 项目 MCP 刷新

TestLoop 将项目授权的工具名称随 gateway 启动参数发布到 `task-gateway.json`。目录包括宿主提供的工具和当前白名单允许的 Control 工具。部分 Control 版本提供的 `happy_remote_ref` 在有权限时标为可选。只变更项目选择但工具目录相同的更新仍由网关的逐次调用鉴权处理。

项目网关的有效配置改变后，Claude producer 在空闲边界用当前 MCP 配置重建 SDK Query。已有对话按原 native thread ID 恢复。派发前通过 SDK 的 `mcpServerStatus()` 检查连接和 SDK 当前提供的工具名称。旧版 TestLoop 的网关启动参数没有预期目录时，仍要求新 Query 读到非空工具目录。初始化失败或目录不符时，原输入维持排队并沿用 30 秒退避。撤权后的工具调用仍由网关校验当前授权。

完整目录校验由 Happy CLI hosted producer 和 TestLoop 的目录发布器及网关共同提供。隔离验证使用仓库锁定的 Claude SDK 与 CLI、回环 SSE 模型和临时 MCP。测试覆盖首轮无项目、只新增授权后的请求 `tools[].name`、一次只读回执、目录陈旧、503、同线程续接与运行中撤权。Happy 仓库根目录执行以下命令。

```sh
pnpm --filter @slopus/happy-wire run build
pnpm --filter happy-agent run build
TMPDIR=/tmp pnpm exec vitest run --config vitest.hosted-authority.config.ts \
  packages/happy-cli/src/claude/hostedClaudeRunner.test.ts
```

在 TestLoop 候选根目录编译宿主并核对授权发布与实际 stdio 网关目录、白名单和撤权回执。

```sh
pnpm exec tsc -p tsconfig.json
node --test --test-name-pattern='project binding publishes' test/assistant-hosted-tasks.test.mjs
```
