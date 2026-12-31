# Dot 持久队列与项目级并行任务

本功能涉及 Happy Control gateway、机器 Worker/CLI、Dot 宿主和 App/Web。2026-11-10 的自主推进调整已按授权发布到本机 Worker、Control、Dot 宿主/恢复服务和私网 Web，功能源为 Happy `dcb5150a`、TestLoop `389a939`；手机 App 的本次提示更新尚未发布 OTA。任务派发本身不自动修改服务或调度配置，不随任务完成自动集成、push、部署或 OTA。

## 待继续与引用

「工作 → 当前」按需要处理、待继续、推进中排列，空组隐藏。待继续默认显示 5 条，可展开或收起。标题打开原回报或「稍后跟进」的原文。「继续」保留草稿并附加引用。「⋯」里的「标记已处理」「搁置」把事项移入历史，可恢复。推进中用实心点和空心圈配合文字区分执行和排队。交付候选移到「更多 Dot 操作 → 工作区管理」，需要人工处理的交付可从当前工作打开详情。

点击待继续的工作回报时，支持按编号读取的宿主直接返回原任务的最新详情。切换或关闭后，迟到的回包不能更新当前选择。重复打开会重新读取。手动续办轮次在正文显示后补查，未查到时保留原回报。旧宿主仍使用工作台详情请求。

待继续任务详情中的「查看派发上下文」会在当前 Dot 主对话补载历史并短暂高亮本次交办的用户消息。可上下滚动，点「返回待继续」恢复筛选和位置。查看和返回均不改变条目状态。授权派发和自动恢复会标明对应的授权消息或原始指令。来源不明、对话已清空或消息缺失时显示提示。聊天摘录仍使用「查看原文」。

支持摘要的 Dot 进程会在结果消息的 `dotReport.summaries` 中随任务编号附带标题、项目、时间和可选的图片数。宿主按原发布记录重放，兼容只提供任务编号的旧消息。对话按引用预留卡片位置，工作台核对事件、任务和当前会话后才开放操作，点击「查看原报告」再读详情。普通消息不预留卡片。

快速关闭详情会取消还未发出的手动轮次补查。支持可见性检测的浏览器在聊天回报卡片接近可见区域时才首次核对该卡片，避免打开工作项时同时读取屏幕外的大量回报。

宿主首页每组只预览 2 条。工作页可见且有更多记录时，客户端按需读取原分组筛选的第一页，未变更的记录版本复用已有行。超过预览范围的工作仍可通过「查看全部」筛选和分页。

Producer 只把当前代、同一原生轮次唯一对应的 `hostedTaskInbox` 结果事件写入 `dotReport`。App 按事件 ID 和任务 ID 向原 Dot 核对，合并同一事件的重复文本块。旧消息缺少关联信息时仍能阅读，不按标题匹配。

「以此继续」在输入框附加可取消的引用，保留草稿。发送时将原项 ID 和版本写入该次加密消息的 `workReference`，引用本身不授予执行权限。宿主仅在确认新交办登记后关联前后项。单纯讨论、拒绝或未确认均保留前项，后续失败仍可在工作中跟进。

## 原轮结果与 Dot 接收契约（2026-12-14）

1. 用原 `requestID` 查 `requests.get`，校验 grant、`sessionID`、`turnID` 和输入 `seq`。以 `executionState` 及 `timing.endedAt` 记录执行终态。`submitted` 仅说明发送已受理。查询超时或连接失败时只重查原 ID。
2. 只查该轮 `sessions.result`。compact 结果若 `truncated`，从原输入 `seq` 用 `after_seq` 正向恢复，保存每页的 `nextCursor`。检查游标前进、对应终态、`hasMore=false` 和文本完整性。单条文本仍截断或证据不全时不能签收尾摘要。Worker 单独补读有收尾授权的工作区报告，最多同时两项，同任务只读一次，单次 8 秒，失败后至少隔 30 秒再试，重启从账本补齐。
3. TestLoop 结算写 `finishedAt`。工作台和活动详情支持可选 `resultCollecting`（布尔）、`observationError`、`notificationState`（pending、queued、accepted）、`notificationRetryAt`（时间字符串）。执行终态已确认且原轮未收齐时用 `resultCollecting=true`。旧宿主沿用 `statusLabel`、`executionSessionId`、`executionOutcome` 与 `recovery`。保留暂停、待验收、取消和自动收集暂停提示。客户端仅在前台对活动或待通知详情约每 5 秒刷新，较旧版本不覆盖新快照。
4. 本地 lifecycle 模块可选导出 `readHostedDotEventReceipt({directory,dotId,sessionId,epoch,eventId})`，同步返回 `{status,acceptedAt?}` 或 `undefined`。严格匹配原 Dot、会话、代次和 `task-<64位小写十六进制>` 通知 ID。仅返回热记录或精确归档的元数据。绑定不匹配或存储损坏可抛错，调用方保留未知，禁止据此重派业务或更换事件 ID。旧模块沿用当前代输入日志和归档查询 `readHostedDotEventEvidence`。
5. 原事件发布后可显示 pending。已持久接收的 queued、dispatching 等无时间记录可以防重，仍须等待原生接收。只有该事件的正整数毫秒 `acceptedAt` 才能写 `timing.deliveredAt` 和显示 accepted。不能用发布时间、`finishedAt` 或状态名称推算接收时间。拒收、未知和代次变化需保留原因，禁止把旧事件注入新代次。

## 受理契约

普通开发默认在授权原目录执行。业务环境、端口、账号或数据隔离本身不要求 Git 工作树。明确要求独立工作树时，必须使用已授权、有提交的 Git 仓库根目录，不自动改用父目录或原目录。

Worker 在创建工作区前拒绝 Git 检查失败的请求时，附带原 requestID。Control 只在签名结果对应同一 worktree 创建、单次投递、领取记录一致且没有会话时，将 `WORKTREE_REQUIRES_GIT` 或 `WORKTREE_REQUIRES_REPOSITORY_ROOT` 持久化为 `dispatch: "not_sent"`，创建和原 ID 查询均返回 HTTP 409。缺少绑定或发生重复投递时仍查原请求，不能仅凭错误码或后续查无记录推断未创建。

`happy_create_task` 只创建真实执行会话，不接收交办正文。`happy_send` 用稳定 requestID 持久受理未来轮次，先返回 `state=queued`、queueID 和真实 sessionID；有消息序号后才返回 `submitted`。二者都不表示执行完成。同会话的交办严格按受理顺序发送，等待期间不会 steer 正在执行的轮次。create 会启动空闲会话进程，项目写额度只计算活跃交办。支持原生恢复的运行器在任务完成后可进入休眠。

新任务指向未确证归档的休眠或暂时 inactive 会话时，Worker 等待旧进程退出，用原 Happy 会话 ID、原生会话和工作目录执行 resume。原会话重新就绪后，Worker 按原 requestID 发送新正文一次。恢复期间可查询到 `session_resuming`。目标无法恢复或进程未确认运行时，回执为 `session_resume_failed` 或 `session_resume_unconfirmed`，且 `executionDispatched=false`。`archiveRequested`、暂时离线、同会话前轮占用和 inactive 非归档不按确证归档处理。

显式 `lifecycleState=archived` 且尚未跨发送边界的交办不再自动 resume 或按 1/3 秒重试；Worker 在原 requestID 上以 `failed/session_archived` 收尾，保留 `executionDispatched=false`，回执明确“原会话已归档，本次未送达。”。提交前已归档、入队后派发前才归档以及升级前留下的 queued/waiting-resource 旧积压，都在新版下一轮调度按同一原 ID 终态归约，无需清库或重放。已跨发送边界或结果不确定的记录仍按原 requestID、seq/messageID/turnID 对账，不改称未送达。

原 Dot 工作卡只有在原任务和原 send 回执共同证明归档未送达时才显示“新建会话继续”。用户主动点击后，宿主以稳定的 continuation create/send requestID 创建关联新任务，冻结原项目、机器、模型、权限、执行约束和正文；重复/并发点击、丢回包及宿主重启恢复同一关联任务，新会话只交办一次。原卡保留失败证据并展示新任务状态、回执编号、执行位置和会话入口。原请求已派发或证据不足时只返回/核对原状态，不创建替代交办。

创建示例（保持用户原 permissionMode，不能因并行提高权限）：

```json
{"requestID":"task-A-create","machineID":"approved-machine","projectID":"approved-project","title":"修复会话列表标题","execution":{"mode":"worktree","resources":[]}}
```

收到 confirmed 和真实 sessionID 后，另用 `happy_send` 发送完整需求、验收条件、允许修改的文件，以及“在任务分支提交并报告 commit，集成另行授权”。回执未知时先 `happy_request_status` 查询原 requestID；禁止换 ID 重派。相同 ID/内容返回原记录，内容冲突拒绝。

create 的可选 `title` 是去空白后1–200字的初始展示标题，不代替 send 正文，也不改变权限、worktree/branch ID 或执行资源；它属于该 create 的幂等负载。Worker 只从已授权项目派生 origin root，在创建调用内将标题、root 和任务 ID 传给 CLI，写入加密会话的 `happyTask` 元数据，不改变 Worker 队列持久结构。App/Web 据此把外部 worktree 归到原项目下，以实际执行 path 区分工作区；现有 summary/change_title 重命名优先于初始标题。真实 `metadata.path` 始终是执行 cwd，resume/reconnect 保留该扩展。缺少此元数据的旧会话仍按原路径显示，不猜测或迁移其归属。该展示能力不改变下述保留和清理策略。

从 Dot 打开执行会话后，输入区的「执行配置」读取运行器通过 Relay 上报的模型与强度。缺少确认值时标记 Worker 待确认。模型与强度菜单控制下一轮，运行器接受新选择后才更新执行配置。创建回执中的空值表示由 Worker 或原生 CLI 决定，回执中的账户偏好可供后续选择。

执行阶段为 queued、waiting-resource、preparing、running、canceling、completed、failed、cancelled；blocked 表示执行/回执证据不足，不是可自动重试的失败。宿主还保留 created、awaiting_user 和历史 canceled 拼写。业务验收独立于 Agent turn 完成。

## 远端分支证据

询问某分支在指定远端的状态、文件是否已推送或提交是否已合入时，通过 `happy_remote_ref` 直接查证。每个远端调用一次：

```json
{"projectID":"approved-project","remote":"github","ref":"refs/heads/feature/oauth","path":"docs/guide.md","ancestor":"0123456789abcdef0123456789abcdef01234567"}
```

`path` 和 `ancestor` 都可省略。省略两者时仅查询远端 tip。`path` 指仓库根目录下的精确 Git 路径，返回固定 tip 的根 `tree` ID 与条目的对象 ID、类型和模式。`entry: null` 表示该路径在该树中缺失。`ancestor` 接受完整提交 SHA，`reachable` 表示该提交是否可从观察到的 tip 到达。文件存在只证明当前树含该文件。本地仓库调查与开发统一使用普通 `legacy` 会话（默认原目录），按需使用真实 `permissionMode` 限制权限。只有问题同时需要远端与本地证据时才分别查询。

结果的 `checkedAt` 为观测时间。`ref_not_found` 表示该远端当前未公布精确分支，`remote_unavailable` 表示缺少实时确认，`ref_moved` 给出初始 `tip` 与后续 `currentTip`（`null` 表示分支已消失）。`object_unavailable` 表示已观察到 tip，但缺少对象证据。发生这些情况时报告缺少的证据。

调用需要该项目的既有 `tasks.create` 授权。Worker 通过 `HAPPY_CONTROL_REMOTE_REFS_FILE` 读取自身用户拥有的私有 JSON 文件，格式为 `{"/canonical/project/root":{"github":"git@github.com:owner/repo.git","origin":"https://git.example.org/owner/repo.git"}}`。每个远端名必须与该项目当前生效的唯一 fetch URL 完全一致。受控隔离环境也可配置绝对路径的 Git 远端。路径或远端未经授权时返回 `SCOPE_DENIED` 或 `REMOTE_REF_NOT_AUTHORIZED`。取证在临时裸库进行，保留原 Git refs、索引和工作目录。该调用无需创建执行会话或加入项目写队列。

## 自主推进与资源（2026-11-10）

Worker 使用系统 Git worktree 和 Linux flock，复用既有 MetadataStore、Journal 和权限检查。明确需要相互独立且同时启动的写任务时，调用方选 `worktree`，受理 create 时冻结可独立开发的已提交 HEAD。普通写入用原目录，后续追问向原 session 发送新轮次。准备阶段禁用 Git checkout hooks 和 fsmonitor。Git 候选和 worktree 以授权的 Git 仓库顶层为项目边界。路径身份使用 canonical realpath 和 Git common-dir。

分配的分支名（`dot-task/<workspaceID>`）只是创建时的名字，不是分支锁：任务可以按自己的要求在仓库内新建、改名或切换分支并在那里提交，只要记录的 `baseCommit` 仍是 HEAD 的祖先，交付内容就仍然可达。`execution.branch` 始终报告创建时的分配名，`workspaceBranch()` 才返回实际检出的分支，避免把审阅者引到任务已经离开的分支。两种切换会被拒绝为 WORKTREE_BINDING_CHANGED：detached HEAD（没有任何可 fetch/审阅的分支），以及切到 root 检出目录当前所在的分支（只有 `checkout -f -B` 能绕过 Git 自身的占用保护，此时等于改写用户分支，不能静默继续）。改动背景见 2026-11-10 的 Console 修复会话：任务在 worktree 内 `git switch -c fix/console-tag-thumbnail-crash` 完成后，旧校验把每次观察都判为 403，任务只能停在「执行中 + 原始错误码」直到进程结束。

| mode | cwd | 默认资源 |
| --- | --- | --- |
| legacy（省略时） | 授权原目录；可接续已有未提交改动的开发、调查、测试和验收 | machine/repo 共享、协作 checkout、session 排他（另计声明资源） |
| worktree | 任务独立 worktree | machine/repo 共享、实际 checkout 排他、session 排他（另计声明资源） |

`read-only`、`inspect`、`integration`、`text` 执行模式及 `candidate`、`source`、`handoff` 参数已退役。新建请求（包括绕过界面直接调 REST / MCP / Worker / CLI）若显式携带已退役模式或参数，将在产生副作用前直接拒绝（HTTP 409），不会降级为可写派活。已有历史记录仍可通过 `storedExecutionSchema` 读取，在途或已完成的候选会话继续保留原有收尾（包括 `8f1d61015` 的进程身份核验、在途保护与已结束候选停止/清理），不自动重派或扩大旧授权。

`resources` 为机器范围的排他名字，如 `service:relay`、`database:orders`、`port:3000`。不同项目/Dot 使用相同名字会串行；资源等待不会阻塞无冲突任务。ready FIFO，并防止后到的冲突任务饿死前面的等待者。服务、迁移、部署或主干集成应显式声明实际命名资源；不声明资源的 shell 行为不受资源锁拦截。worktree 是文件隔离，不是权限沙箱。执行模式与权限相互独立，需要限制写入时继续使用真实 `permissionMode`（如 `read-only`）。

每个 worktree 拥有独立索引和目录；不复制/链接 node_modules 或共享可写 dist。Worker 给 worktree 会话提供独立 TMPDIR/TMP/TEMP、HAPPY_TASK_ID、HAPPY_TASK_PORT。任务需要自行显式使用端口变量，其他固定端口需声明资源；端口号是任务间互异的建议值，不保证不会被外部程序占用。包管理器可复用下载缓存，但应在本 worktree 安装/构建，包源遵循仓库 npmmirror 规则。

## 项目额度、可选机器上限与恢复

Worker 调度依赖 Linux/WSL 的内核 flock；其他平台未验证。生产机器账本固定在系统用户数据库所确定的 OS 用户目录 `~/.local/state/happy-control/machines/<sha256(machineID)>`，不依赖 Dot、grant、项目、工作目录、HOME 环境覆盖或 HAPPY_HOME。账本采用 AES-256-GCM；同目录 `.payload-key` 为本机0600密钥，需与密文一起协调备份。密钥丢失、密文认证失败或合法 JSON 结构损坏均拒绝启动，不能变成空队列。当前最多保留 1000 条非终态任务，热账本解密后上限 40 MiB。符合条件的终态和取消记录转入加密的 queue-archive，仍按原 ID 查询与去重。达到容量上限时拒绝受理。注册配置 `registration.projectConcurrency` 默认 5（项目写队列）；`registration.machineConcurrency` 默认 null（没有隐式全机上限），均接受正整数，不再限制最大 4。同机各进程共用账本和同一 flock，冲突配置启动失败。项目身份由可信路径的 realpath / Git common-dir 确定；同仓库的不同项目 ID、Dot、grant、Worker、授权 worktree 均共用项目额度。项目等待不占其他项目名额。`inspect` 和固定只读评审不占写额度，执行实际测试命令的独立 checkout 仍占额度。显式机器硬上限、共享资源和会话顺序仍有效。未执行任务的 owner 就绪心跳为10秒，仅用于跨 Worker 的 FIFO/资源预留；绝不用它释放 active 任务或重派未知写入。跨机器或不同 OS 用户不共享账本。本功能不统计绕过 Worker 的手工 shell/Agent。

配置示例（Worker 与 host 的对应 registration 保持一致）：

```json
{
  "projectConcurrency": 5,
  "machineConcurrency": null,
  "projectConcurrencyOverrides": { "/trusted/repo-a": 3 }
}
```

覆盖配置的路径在 Worker 启动时转成 canonical Git common-dir / 非 Git root；同仓库别名不能获得第二份名额，别名配置冲突拒绝启动。覆盖策略也持久化并跨进程核对。机器资源保护例如 machineConcurrency=6 是独立配置。不同项目普通 create/send 无需用户手写 execution 即可并行；同项目的普通写任务可使用原 checkout 的不同 session 同时推进；只有确需隔离才建 worktree。默认继续原目录，保留已有改动；legacy/integration 不再要求派发时 Git status 干净。所有已知项目以 canonical repo 统计名额，普通原目录写任务之间不再互斥；集成、候选交接与实时 checkout 快照仍检查该目录的冲突。服务、数据库、发布与维护按实际共享对象声明命名资源，不因同仓就默认阻止独立任务。锁是调度约束，不是安全沙箱。

回执/UI 分开显示 project-limit（本项目名额）、machine-limit（机器硬上限）、resource-wait（排他资源），另保留 session_turn 等顺序/恢复原因；创建空闲 session 不占执行槽。旧全局排他 turn 在缺乏归属证据时保留；取得原进程/turn强证据后可收窄自动租约。新受理普通交办按真实checkout调度。

旧会话通过 daemon 已持有的会话记录发现。本机进程所有者能确认退出的会话不参与新的执行接管，原有租约仍按历史核对其轮次结果。其他会话完整读过历史后才接管仍在运行的 turn。每个旧会话只保留一项在途读取，已经知道的 checkout 和声明资源在核对时仍受保护。任务派发与各自的回执收集独立推进。`legacy_observation` 表示当前任务等待相冲突的旧会话核对，`candidate_review` 表示在等原 checkout 的验收结束。回执的资源名称来自本任务的资源声明，会话链接按授权和 Dot 所属范围显示。

账本持久记录任务/request/session/worktree/branch/baseCommit/resource、dispatcher PID、真实会话 PID和派发状态。短同步事务持有内核 flock，无计时过期锁；claim 在启动前持久化，发送前另写不可自动重派标记。慢 checkout 先持久化 workspace preparing/baseCommit/preparationPID，再以异步 Git 和独立 workspace flock 创建；Git 继承锁fd，宿主死亡而 Git 尚活时不能启动第二次 checkout。它不占机器全局事务锁。create 回执尚未有会话时返回 pending 和真实任务入口；收敛到 confirmed 前不能 send，准备中断可查原回执后使用原ID恢复。调度器死亡后先查原 core/daemon 回执与完整分页消息；活会话重接，未知派发保留槽位与资源，不因 PID/租约超时重复执行。旧活跃 turn 以只读方式接管为 legacy 排他占用，完整读取到最新页；旧空闲 PID 和已完成 turn 不算永久占用。此迁移不重派任何旧任务。

Worker 在发送前登记原 requestID。此时 Journal 可以是 `unknown`，队列仍允许定向取消。完成最后一次授权、取得所需的工作区锁后，Worker 在队列锁内复核取消和资源冲突，持久化 `executionDispatched=true` 后立即调用 Relay 传输。提交前的临时故障沿用原请求退避重试，已撤销的授权按未发送失败处理。提交后若缺少回执，只按原请求和会话核对消息，即使游标为 0 也不自动重发。旧的已提交记录沿用同一规则。

新受理和每次真正执行都检查用户/机器/项目/grant/目录绑定；排队记录冻结原授权摘要，撤权、账号变化或权限目录变化不能继续派发。运行中失去读取授权时保留锁；本机 daemon 仍可独立证明进程停止后释放，但不会恢复远端权限。用户需从自己的机器会话入口确认/停止未知执行，不能直接改账本解锁。

回执 `executionDispatched=false` 明确证明交办尚未进入发送边界；不把“没有seq”单独当成未执行证据。completed 以所交办轮次结束且最新轮次没有正在执行为证据，允许保留空闲会话。Worker 确认原轮次失败，且同一会话的最新轮次是后续成功完成的轮次时，可以结算旧交办。会话须由当前 daemon 确认运行，或在 daemon 重启后通过已有的进程归属核验，才能将原交办记为 `failed` 并释放占用。已经排队的交办沿用原 requestID 继续。缺少这项恢复证据的失败轮次及取消轮次仍需确认进程停止。queued 取消没有进程副作用；`happy_cancel.sendRequestID` 可只取消一个未来交办。running 取消先持久化意图、请求原 daemon 停止，再经独立 status 证明停止才释放。取消回执也持久化，可用原 requestID 查询。

Codex 因模型额度限制结束后，可在原 Dot 对话要求继续。Dot 向原执行会话提交一笔新的交办。Worker 在已受理同授权、同会话的后续交办时，核对原发送序号对应的轮次起止及 Codex 原生额度失败事件，并确认会话可继续且没有待处理的输入或授权，然后以失败结算原交办，发送排队的续跑。续跑按新请求与新轮次回报。

Codex 主轮次结束后，迟到的子代理工具与文本事件仍归到对应子代理。Worker 独立确认旧会话进程退出后，以当时读到的消息边界结算旧占用，并按原请求 ID 恢复后续排队交办。轮次仍显示运行中且进程存活或状态未知时，Worker 保留占用。

旧宿主 blocked/not_sent（包括 fe79a2ee-aab6-4d40-bc60-864715a4c5c6）不会自动复活。旧记录和 memory move/Worker startup 成果均保留。新离线 create 仍可能返回 WORKER_UNAVAILABLE；第一版持久队列受理需要机器 Worker 在线，不能把未送达称为已排队。

## 保留、清理与集成

### 会话密钥过期与进程核验（2026-11-17，已部署）

会话密钥的 14 天保留期不再决定队列能否核验旧进程。daemon 启动时、持久会话写入前，将本机 daemon 启动记录的最小字段保存到 `<sessionsFile>.processes/<sha256(sessionID)>/`：sessionID、machineId、hostPid、savedAt 和原 daemon 启动标记，不保存密钥、正文或路径。复用现有私有 MetadataStore，目录 0700、文件 0600；每次启动代次独立、原子写入，旧版本会话继续重写 `sessions.json` 不会删除这些记录，迟到旧记录也不能覆盖新绑定。相同时间但不同身份、损坏或不安全权限均拒绝核验。

状态读取仍由原 `observePersistedProcess` 检查机器绑定、启动时间与当前 PID/进程组；只有启动早于本次开机，或 PID 和进程组均为 ESRCH，才确认 stopped。活 PID、残留组和权限错误保持 unknown，不新增停止或重发权限。队列在旧会话已无法解密/列出时，仍能直接向绑定机器查询原 session 的停止状态；确认后按既有 `execution_stopped` 归约，保留原任务、请求、资源和失败历史，后续任务继续原队列。

发布与回滚备份必须同时包含 `sessions.json.processes/`、原会话文件、机器队列及其密钥。进程记录不跟随会话保留期自动删除；旧可执行程序可以忽略该目录，但回滚不能删除新记录或恢复旧账本覆盖新任务。首次更新前已丢失且没有可核对备份的记录仍会 unknown，不能用猜测补造 stopped。

部署验收除 connected/ready 外，须核对所有未终态的 `machine/exclusive` 占用、原排队任务的 reason/seq/派发状态；重启 Worker 后再次核对。真正存在的目录或命名资源占用仍需等待，不能为了清除提示而取消其他工作。

### 运行中交接与定向取消

受管 Worker 收到停机信号即停止领用新任务，在发送前的最后一次队列事务前再次检查停机状态。已领到的控制请求可以在有限时间内写回回执。新进程取得同一 Happy home 的所有权并核验机器、账号、Worker 后，读取原队列和授权，执行前再次校验实时 grant。已提交发送但尚无回执的任务只核对原 requestID 和消息记录。回滚保留最新队列。

Linux 任务会话在原登记中保存 Worker、工作区与启动进程指纹。接管须匹配最新登记、当前内核启动 ID、启动时钟、用户、进程组、cgroup、工作目录和任务标识。升级前的会话还可用原创建回执中的启动随机值、实际子进程标识和原 daemon 确认运行时记录的指纹交叉验证。单独的存活 PID、导入的调度证明、会话名或远端状态不能授予停止权限。未验证的会话保留原观察路径。

定向取消查询返回 `cancel_stop_unconfirmed` 时，Worker 尚无可靠的停止确认。`cancel_target_unverified` 表示原 PID 或登记代际无法核实，停止请求不会转给新进程。只有新取得原启动实例的管理证据时，同一条已明确返回 unknown 的停止请求才可恢复一次。查询回执不触发停止。收到 `cancel_waiting_for_exit` 后仍保留原资源，直到确认原进程及进程组都已退出，或确认原启动早于本次开机。授权撤销、代际冲突或观测失败时继续保留未决状态。

### Happy Dot 服务更新指南

本机 WSL 把 `/home/dev/.happy` 交给 `happy-automation-worker.service` 管理。这个进程同时提供普通 Happy 会话和 Dot 派发。全局 CLI 与 Worker 各有固定入口，更新时须分别核对。

**准备新 Worker 的运行依赖。** 将 `NEW_RELEASE_DIR` 设为全新的 `~/.local/share/happy-automation/releases/<版本>` 绝对路径。复制构建产物、根目录和 `happy-cli`、`happy-agent`、`happy-wire` 的四份 `package.json`，以及 `pnpm-workspace.yaml` 和 `pnpm-lock.yaml`。在 TestLoop 根目录执行以下检查，详见该仓 `DEPLOY.md` 的「新版本的运行依赖」一节。

```sh
/usr/bin/python3 -I -B -c 'import yaml'
node scripts/dot-release-dependencies.mjs prepare "$NEW_RELEASE_DIR" --offline
node scripts/dot-release-dependencies.mjs check "$NEW_RELEASE_DIR"
```

检查通过后再生成发布清单。`manifest.json` 与 `stack-release.json` 的 `sourceSHA` 必须一致。`files` 需包含锁文件、四份包清单、Worker 与 CLI 的入口脚本及其加载的 `dist/daemon/automationMain.mjs` 和 `dist/index.mjs`，并保留队列读取器等原有文件的 SHA-256。

发布协调器与独立切换脚本在停服前用系统 PyYAML（Ubuntu 的 `python3-yaml`）读取 pnpm 9.0 格式的锁文件，核对依赖声明、工作区链接、必需的直接与间接依赖的包名和版本。目录含 `.git`、外部链接、断链，或 systemd 覆盖配置的 `ExecStart` 与计划不符时，预检会拒绝切换。旧版回退沿用原有校验和依赖，不在已封存的版本中重新安装。

开机清理复用系统的 `systemd-tmpfiles-setup.service`。将 `deploy/automation/happy-automation-worker.tmpfiles.conf` 安装为 `/etc/tmpfiles.d/happy-automation-worker.conf`，其中两条 `r!` 规则在早期开机阶段移除上次留下的 daemon state 和 PID 锁。安装到运行中的宿主只复制规则，真实 home 上的 `--remove --boot` 会移除当前持有者的文件。可用 `node --test deploy/automation/worker-boot.test.mjs` 在临时根目录验证两种模式。

将同目录的 `happy-automation-worker-boot.conf` 安装为该 Worker 的 `service.d/50-boot-recovery.conf`（完整目录为 `/etc/systemd/system/happy-automation-worker.service.d/`），执行 `systemctl daemon-reload`。Worker 在开机清理后即可取得 Happy home 的 PID 锁，Docker 可以同时启动。Relay 的 HTTPS 连接暂时中断或网关返回 502/503/504 时，同一 Worker 持续持锁，每 5 秒重试当前未完成的机器记录或账号读取。旧 CLI 可通过本地 `/list` 识别持有者。机器和账号均通过验证后才连接 Relay 并开放本地会话操作，等待期间会话操作返回 503。认证被拒、证书不受信任或机器记录无效时，Worker 按原流程退出，由 systemd 每 30 秒重新启动。用 `systemctl show happy-automation-worker.service -p After -p RestartUSec -p StartLimitIntervalUSec -p StartLimitBurst` 和本次启动日志核对配置与实际持有者。

开机验收包括受管 PID 与 state/lock 一致、原机器连接、签名轮询和原 Dot 授权的 `happy_options`。若实际派发仍为 `waiting-resource`，用 `scripts/check-worker-queue.mjs` 核对占用；普通 daemon 交接来的活会话可用切换前登记、冷备和当前进程身份补齐其任务归属证明。

会话恢复后，Relay 可能仍保留原 PID。调度器用它关联已登记的 turn 和队列记录。校验当前进程时，Worker 从同一会话、机器和目录的本机 daemon 启动记录读取 PID，并复核 Linux 启动标识、进程启动时间、用户、目录和进程组等身份信息。这样 Worker 交接时可以保留真实的目录占用，其他项目也能继续派发。

这次修复覆盖会话保留期、旧版本会话写入和 Worker 重启导致的停止证据丢失。它不保证所有 resource-wait 都消失：真实目录/命名资源冲突、未确认的存活进程、撤权、存储损坏和修复前已丢失的记录仍需分别处理。

1. **确定实际更新对象。** 仅改 Worker/调度时只切 Worker，不顺带停 Dot producer、宿主、Relay 或 Web。用 `systemctl show happy-automation-worker.service -p MainPID -p ExecStart -p DropInPaths -p KillMode` 核对实际 release，不能从源码目录或 CLI 版本号推断。保留 `KillMode=process`，独立业务会话继续运行。
2. **发布前保存状态。** 同一 OS 用户运行下面的只读检查，把结果存入私有发布目录。逐项核实整机排他、blocked/未知进程、原排队 requestID/sessionID/seq；已存在的真实占用应记录预期，不用改锁掩盖它。若有无法解释的整机排他，先调查，不能把它带过发布验收。

   ```bash
   node scripts/check-worker-queue.mjs \
     --config /etc/happy-control/worker.json \
     --runtime /absolute/path/to/actual-release \
     --require-no-global-holders > /private/release/queue-before.json
   ```

   检查只读机器账本，不输出任务正文或凭据；退出码 0 表示读取成功且严格模式无整机排他，2 表示仍有整机排他，1 表示读取/配置失败。0 不代表业务任务全部结束，必须阅读 waiting/uncertain 及其 blockers。
3. **准备可回退的固定产物。** 从当次 fetch 一致、干净的个人 main 构建；验证本次相关测试及 CLI 内联依赖。保存实际 argv、PID/startTicks、配置与 drop-in 哈希，以及存活业务会话的 PID/startTicks/cgroup。候选文件名必须排在现有覆盖配置之后，并在启动前检查最终生效 argv。
4. **由独立维护单元切换。** 使用经过审阅的现有 Worker 发布协调器，正常停止旧 Worker，确认 daemon owner/lock 释放。保持业务会话不被终止；停写段备份 Worker journal/receipts、机器队列和 `.payload-key`，同时保存 `sessions.json` 与 `sessions.json.processes/` 的一致快照和哈希。活跃 worktree 保留原位，不把活动目录叫冷备。快照发生变化或校验失败则停止切换并恢复原入口，不能跳过备份。用新不可变 release/drop-in 启动，保留所有原请求与当前数据。
5. **验收恢复能力。** 核对新 PID/真实入口/哈希、Control connected、原业务会话身份不变，确认最小进程档案已从原会话注册表初始化。再次执行上面的队列检查（runtime 换成新 release），逐原 ID 对比；等待至少一个实际调度/收集周期，原排队任务应开始或显示可解释的真实 blocker，不能新增不明的 machine/exclusive。观察健康日志中的 unavailable、Exception、FAILED；错误必须解释或回退。不能用新 requestID 重发来“验收恢复”。
6. **升级/重启的专项验证。** 发布回归必须覆盖旧密钥过期并被旧 CLI 写入删除、Worker 重建后 owner status 可查、PID/组仍活及权限错误时不放行、停止后原消息只发送一次。生产可以用自然排队的原任务验证；无合适任务时使用隔离实际子进程测试，不为验收发未经用户交办的付费模型任务。
7. **需要回退时只退可执行入口。** 先保存最新账本和进程档案，核对旧 reader 能读当前格式，再由独立协调器撤销本次所属 drop-in。保留新消息、回执、进程档案与 worktree，不用发布前备份覆盖上线后的数据。回退后重复状态与原任务验收。

遇到本文提示时，先看只读报告：`globalHolders=[]` 而 waiting.blockers 指向同 checkout/命名资源，通常是正常等待；有历史 legacy 整机占用时，核对原 machine/session/PID/启动时刻和当前内核证据。修复前记录已被删掉时，只能使用可验证的原备份或原 owner 状态做受限归约，并保留证据；没有证据就保持 unknown，不删锁、不伪造 completed、不取消别人的真实工作。scanner/producer 也需要更新时，另遵循 TestLoop 的 `docs/features/dot-maintenance-admission.md`：先取得各自 pause ACK，切换后只 resume 本次持有的 pause，不能把 scanner 暂停当成所有输入已冻结。

默认保留所有 worktree、分支、日志和改动。失败、取消、dirty 或停止证据不足时不清理。`cleanCompletedWorkspace` 只用于操作者明确请求的本机维护：所有关联任务 completed、Git status 完全干净、调用方提供真实进程停止证明，才允许 `git worktree remove`；不删除分支。completed 回执显示 resultCommit 和 dirty；没有新提交或仍有 dirty 不得称代码已按 commit 交付。保存目录、任务 ID 和分支即可由用户继续检查；不能重放未知副作用任务作为“恢复”。

派发不再把原目录的暂存、未暂存或未跟踪改动作为拒绝条件。`integration` 保持原请求、原会话、原 cwd，不自动 stash/reset/commit，也不替换用户文件。实际 merge/push、测试服务操作由执行 Agent 按原授权和具体文件冲突处理；派发器不通过“清空工作区”解决问题。

升级时只将精确匹配旧版自动生成格式的仓库租约收窄到 checkout。托管 workspace 校验原 Git 绑定；旧会话交办另核对原授权与目录；旧 live turn 仍需真实进程所有权和原 turn/seq 证据。保留 requestID、session、dispatch 标记及全部命名资源。显式机器维护、身份变化、未知归属和被修改的租约不被盲目放宽。原队列可原地继续，不通过取消/新建任务恢复。

回执 `recovery` 说明等待哪个工作目录/命名资源、能否自动继续；同 grant 可显示占用执行会话，其他 grant 仅显示资源原因，不泄露其会话身份。仅确认的停止或结束才释放实际执行租约；未知写入继续核对原请求，不自动重发。

宿主临时读取失败保留最后确认的 queued/running 等执行状态；尚未确认的执行显示 observing。24小时/10000次检查是滚动观察窗口，达到后续期，不将任务改为永久 blocked。仍有原回执/会话可查的历史观察到期记录可恢复只读跟踪；从未发送且没有可观察对象的历史记录保持，不凭此复活旧任务。

已保存正文的 send 若原 mutation 明确证明 not_sent，且仅因执行端/传输暂不可用而失败，宿主按原 requestID 自动重试。它重新检查原授权、原生输入身份、epoch 和权限；较新用户消息、取消、清空或撤权会拦住重试。仅创建会话的 create 不会凭空补造交办正文，unknown 写入绝不进入此重试。每轮发送持久化独立 attempt ID，只有该轮拥有者可更新结果，防止并发失败回执把另一轮正在发送的请求降成 not_sent。

资源等待、状态待确认、暂时读取失败及恢复推进通过原有 HostedTaskEvent 通知 Dot。原因未变时去重，恢复后通知一次；事件 ID 继续为 task-加64位摘要，保持现有原生消费者兼容，事件仍是只读回报，不构成创建其他任务的授权。

## 集成发布顺序

### 派发、崩溃与容量的隔离验收

Control 按授权和 requestID 登记命令摘要。Worker 领取前，Control 先持久化领取编号。超时撤回与领取共用原有独占网关。撤回后才签发含原 requestID、`safeToRetrySameRequestID`、`worker_not_reached` 的回执。已领取、旧格式记录或存储结果不确定时，重复写入转为查询原回执。撤权、越权与有效载荷冲突继续拒绝。新登记的摘要带协议前缀，旧 Control 对这些 ID 的写入会报 `REQUEST_ID_CONFLICT`，仍可读取已有回执。

Control 重启后按 grant 从已保存的创建记录恢复会话集合。即使最先收到新会话的创建结果，旧会话仍可按原授权查询、发送或定向取消。撤权、过期和其他 grant 的会话仍受原有检查约束。

`sessions.send` 在首次领取时协商 `sendFence: 1`。Control 存活时优先在原窗口内重新交接同一领取编号。若重启丢失在途交接或原窗口已过，按原 requestID 查询。Worker 已受理则返回原队列回执。若尚无受理记录，Worker 在入队用的同一把机器锁内核对热账本、冷分片、取消记录、工作区和 Journal，持久化拒绝这次迟到交接的摘要。Control 核对签名回执中的领取编号、前序编号、会话和命令摘要，并复查授权，才可返回 `pending`、`worker_not_reached` 和 `safeToRetrySameRequestID=true`。重试必须沿用原 grant、会话、请求编号和正文。查无记录、超时或证据冲突均不足以自行重发。

旧 Worker 已领取的请求只允许对账。新版领取使用 `send-v1:` 摘要前缀，旧 Control 拒绝对该 ID 重写，新版 Control 也不会把受保护的交办重新交给旧 Worker。退版期间保留现场，待支持该协议的版本恢复后继续核对。停写备份应覆盖同一代 Control 授权及 intents、Worker 机器目录（含冷分片、交接摘要及受控密钥）、Journal 和 daemon 回执。隔离恢复后按原 ID 对比 queueID、seq、messageID 和轮次，并核实创建与发送次数。

现场 Control `d5e0adc87` 的服务凭据记录早于 `lastUsedAt` 字段。它会拒绝打开含该字段的新版账本。隔离验收同时检查原样回读的结果，并在单独副本中使用切换前的测试凭据记录核验旧写入者对原 ID 的保护。

Linux 受管 Worker 在原 PID 锁旁记录本次开机、PID 命名空间、进程启动时刻和锁的设备号及 inode。同一次开机重启时，只有确认原 PID 已消失、状态属主与锁一致，启动者才可在独占 flock 内接管。PID 已复用、仍活跃或旧锁缺少身份信息时保留原文件。

机器队列最多接受 1000 条活跃任务，blocked 占名额，completed、failed、cancelled 保留在原加密账本供去重和迟到回执使用。TestLoop 宿主还有每工作区 1000 条任务、5000 条操作的独立总量限制。旧 Worker 读取超过 1000 条记录的新版账本会拒绝打开，回退前须核对账本兼容性并保留新写入。

Worker 在队列锁内写入并同步临时文件，随后回读并验证密文认证、UTF-8、JSON、账本结构、任务指纹和写入内容。校验拒绝时保留当时的正式账本，Worker 日志记录 `QUEUE_WRITE_REJECTED` 和固定阶段。已经持久化的派发标记继续约束原请求，回执校验失败后仍须用原会话证据确认结果。调度心跳最多每 5 秒单独写入一次，同机 Worker 仍按原 10 秒窗口判断调度器是否在线。

候选绑定和测试证据沿用 V2 队列的工作区扩展字段，在同一次加密落盘里保存。旧调度器把未释放的验收占用识别为现有阻塞记录，并以原 checkout 资源约束冲突写。未派发的候选回合等待支持该绑定的 Worker。新 Control 在原请求的持久回执中区分未领取与执行端已撤回，供宿主按原 ID 安全重试。

持续授权的并发名额按实际在途任务计算。原任务占满名额时，补充必须命中原发送与运行中的同一轮次。执行器不支持即时投递或轮次已结束时拒绝，不能改为排队或新一轮。新派发和补充仍检查授权和派发预算。

普通派活和持续授权都通过 sessions.status 读取原在途轮次的 Codex 表单。仅对有状态和发送权限的原派发方提供完整题干、选项、子题标识和内容指纹。过大、敏感、旧版或不完整的表单只提示打开原会话。用户可直接在会话内答题或取消。Claude 的 AskUserQuestion 使用权限通道，其他执行器的纯文本追问和权限请求不进入此答题通道。

派发 Dot 使用 happy_answer_question，先检查，再逐题提交选项或自定义内容及来源依据。只答原任务内有据可查的事项，缺少的信息和本人决定交给用户。Worker 仅对原发送校验通过的表单调用加密 communication。原生请求等待 App Server 确认，异步通知等待原轮 turn/steer 回执。回执不明时按原请求查询。工具详情区分待答、待确认、Dot 或用户已答、取消、过期及失败。

发布前在 TestLoop 执行 `pnpm test:dot-dispatch-release`，并将生成的隔离报告交给发布清单预检。脚本用隔离凭据和进程覆盖两组单边升级、双候选、掉线、领取边界、Worker 崩溃、容量及目标执行取消。运行入口和报告字段见 TestLoop 的 `E2Etest.md`。

### 集成步骤

1. 审查并集成两仓库独立提交到各自个人 main；fetch 核对远端并保留最近记忆移动、启动清理和已有发布配置。本文不授权合并/推送/发布。
2. 在隔离发布目录构建 happy-wire、happy-agent、CLI、宿主及 App/Web；准备所有候选产物，再选维护窗口。不能重启正在执行本任务的 Worker 来测试。
3. 核验机器身份与 root/grant 绑定，协调保存宿主账本、Worker journal/receipts、新机器队列及 worktree。新旧版本不可混跑。V1 → V2 的一次持久迁移将历史默认机器 2 改为项目 2、机器无默认硬上限；未知任务的保守资源保持到取得真实归属/结束证据；精确匹配的已知自动租约可按上述规则原地收窄。尚未执行的旧队列按新项目域调度。显式旧 registration.maxConcurrency（含 2）仍映射为机器硬上限；非默认持久额度 1/3/4 必须配置匹配的 machineConcurrency 才迁移，禁止无解释放宽。后续修改策略须停所有相关 Worker、确认没有未终态任务，以原策略打开 TaskQueue，调用 configureConcurrency(新策略)，再按新配置启动；禁止绕过 QUEUE_IN_USE。V2 密文和密钥须一起备份，旧 V1 reader 无法读取 V2，不可直接回退。
4. 先升级 gateway/MCP（新增 worker/authorize 与执行/取消字段），再升级已构建的 CLI/Worker，再切换宿主和 Web；手机沿既有个人 preview 流程另行授权 OTA/原生发布。旧 gateway 不支持队列权限复查时，新 Worker 保留排队而不执行，不能降级跳过授权。
5. 用新授权的专用测试项目验证 queued/submitted/运行/取消与机器总额度，检查会话实际 cwd 和组合功能。不要重新派发历史需求。
6. 回滚前停止受理、确认活任务状态并协调备份；旧宿主不能解析新状态，旧 Worker 不认识新队列和 worktree 授权，禁止直接覆盖账本或丢弃排队任务后降级。

2026-11-10 的本机发布已完成真实 MCP 独立只读任务派发、完成和测试进程停止验证；原验收任务按用户最后指示保持 failed/session_stopped、未发送，未恢复或重派。3 个 Dot 的原 session/thread、权限、输入历史与规范记忆保持，10 个既存 Happy 会话根进程的内核身份保持。源回归 201 项、固定 Worker 产物 6 项及隔离浏览器 7 组通过；生产 Web HTML/三入口 JS 与最终导出逐字节匹配，匿名浏览器通过。证据、冷备与本次边界见 [发布入口](../../DEPLOY.md#dot-自主推进派发修复2026-11-10)。既有实现验证另见 [实现验证记录](dot-parallel-tasks-validation.md)；真机、整机重启、长期稳定性与任意外部 shell 的资源遵守仍未验证。

旧 goal/delegation 入口继续采用原项目级保守 guard 和预算，本轮没有改写其 DAG 规划器；它已能持久识别 queued、按原ID恢复回执。新 queue-blocked 的只读恢复有专门 scanner 条件，绝不放开历史 blocked/not_sent。queued_canceled 与旧 not_dispatched 分开：前者有真实空闲 session、明确 executionDispatched=false，不能宣称进程已停止。

## 存量受限执行与工作区收尾

普通文本问题由当前 Dot 回复。明确授权的异步交办使用普通项目会话，在首条消息中要求仅输出文本。新建原目录会话沿用普通队列和工作区元数据，临时文件使用系统临时目录。

`inspect` / `read-only` / `integration` / `text` 已停止新建并移除 `inspect` 快照生成。历史已封存的 `inspect` 快照仍只读校验（篡改或缺失即拒绝）；历史已结束或失败的 `read-only` 候选会话仍保留 `8f1d61015` 的进程停止与身份核验（`CANCEL_TARGET_CHANGED` 不误杀、在途/排队不抢停、已停不重拉、测试 worktree 仅在干净退出后移除）。

专属 worktree 可声明 `retireAfterIntegration: true`，要求 Workspace Owner 显式提交业务验收。新工作区在项目启用 `allowApply` 且验证 Git 集成、原任务及占用后永久回收。旧登记仍按原归档策略处理。[工作区管理与回执](dots-workspace-management.md)

### 派发会话休眠与续办

原轮次中断后，`blocked / turn_interrupted_awaiting_user` 保留原请求、轮次、回执和同会话顺序。用户在会话中另发消息并完成一轮，不会据此把原请求记为完成。只要执行进程还活着，就可能直接接收输入，仍须持有执行资源。

受管会话完成后续人工轮次并正常休眠时，daemon 确认原进程组退出并持久化 `ready` 检查点。Worker 核对原发送、工作区、授权、进程身份、连续消息和检查点尾号，确认没有待处理输入或唤醒尝试后，在机器队列事务内释放声明资源、checkout 和执行名额。原请求仍可查询，`recovery` 会说明资源已释放。同会话的下一笔交办仍等待原工作项结算。缺失检查点、未知派发、活动轮次或仅有 `sleeping` 标记时不会走这条释放路径。无超时解锁。

唤醒仍由原 daemon 处理。启动前重新校验权限和目录，在同一把队列锁内检查已有等待者、旧会话核对、候选验收、资源冲突和并发上限。资源不足时保留原输入等待下一轮检查，不启动进程、不重发原交办。旧检查点不能再次释放重新获取的资源。此行为需要匹配的 Worker 和 CLI daemon，不能混跑不同版本。已有符合条件的休眠记录由正常轮询核对，无需手工改账本或取消任务。

Linux Worker 派发的原目录（`legacy`）和专属工作树（`worktree`）任务下的 Codex、Claude Code、ACP AGY 和 ACP CodeBuddy 在轮次结束且输出和终态持久化后开始计时，默认连续空闲 30 分钟时关闭 runner 和其专属后端（`worktree` 保留目录与分支）。交接前，Worker 核对完成回执、输入序号和 runner PID，审批、提问、工具、后台进程、未处理输入、尚未持久化的输出以及进行中的工作区回收/空闲关闭围栏都会阻止交接。存量 `inspect`/`integration` 与普通背景会话原有休眠兼容继续保留，`HAPPY_CODEX_IDLE_SLEEP_MS=0` 仍可关闭 Codex 自动休眠。

在会话信息的「空闲休眠」中，正常计时显示预计休眠。遇到阻塞时显示首次发现该原因的时间、已阻塞时长、最近探测及下次重试。旧客户端仍能读原有分类。只有已核实的关联进程才提供探测时的 PID 和限定类别，不展示完整命令、路径或参数。归属不明、后端缺失、身份变化和读取失败都会阻止交接。Linux 上的 Happy MCP 桥须匹配本次启动的 Node、入口、会话地址及父进程，不能带有子进程或未完成的请求。其他 MCP 不按进程名豁免。探测失败按退避策略复核，最长间隔 5 分钟。临近到期的输出回执延迟保留已确认的空闲起点，新输入或已证实的执行活动会重新计时。

长轮次会连续分页核对输出。只有已解密、序号连续且不含新输入或附件的记录才能推进检查点。后台用量上报待确认时暂缓交接，保留已确认空闲的起算时间。手动恢复受管会话时，Worker 通过原会话和目录绑定找回休眠资格。中断后明确续办产生的新输入以队列已确认的最终轮次和 Relay 起止事件核对，原请求序号保持不变。唤醒扫描进度只用于发现新消息，接收仍从原检查点开始。

同一 grant 通过 `happy_send` 续办时，Worker 重新核对账号、项目、执行器、原启动选项和目录身份。调查任务还会核验首次封存的快照。Daemon 使用持久检查点恢复同一个 Happy 会话以及 Codex 线程、Claude JSONL 会话、AGY 或 CodeBuddy 的 ACP session。原生会话通过各 CLI 现有的本机认证上下文打开。恢复确认后，Worker 按原 requestID 发送。结果或交接回执不确定时，队列保留原记录，等待可验证的结果。历史、回执和结果查询沿用原授权，休眠期间不会占用项目写名额。本节自动恢复只适用于未确证归档的休眠会话；显式归档按上述受理契约在原请求终态，并由用户从原工作卡显式新建继续。

候选评审（`candidate`）和待验收交接（`handoff`）由各自现有的工作区流程处理；已进入休眠的专属 `worktree` 仍可由 Workspace Owner 正常回收或丢弃，且回收后继续返回 `WORKSPACE_RETIRED`。原目录被替换、快照失效或工作区已永久退休时拒绝续办。旧工作区缺少目录绑定凭据时保留原行为。AGY 自动休眠要求原生 CLI 能证明已保存同一 ACP 会话并支持加载。CodeBuddy 需要 ACP `loadSession` 能力和持久化会话文件。

[本地候选验收记录](dot-session-sleep-verification.md)

更新 Worker 队列写入后，旧版严格读取器不能识别新增模式和计时字段。正式升级及回退仍需另行验收兼容产物。没有计划的旧工作区继续使用原 Owner 流程。

### 升级默认值

配置里没有显式写 `projectConcurrency` 的 Worker，首次启动时在账本锁内把旧默认 2 改为 5；只有机器限额及项目覆盖一致才允许这一步，不修改任务、进程、租约或回执。显式配置（含 2）原样保留。先停止同一账本上的旧版 Worker，再更新 Worker 与 Owner，先启动新版 Worker，最后核对账本和原回执。回到旧 Worker 时可给旧配置显式指定账本中的 `projectConcurrency: 5`，不要用旧账本覆盖新回执。

只读调查不进项目工作区列表。Codex 的受限会话仍有内部私有运行目录；`inspect` 在其中准备只读快照，不建 Git worktree，不挂项目写权限。读取固定提交不抢原 checkout 锁；必须读取当前未提交内容时，仍等正在写入的 checkout 稳定后取快照。

### 同目录并行验收

升级时先停用旧 Worker 版本，再一起更新 Worker 与 Workspace Owner；不要让旧版和新版同时调度同一本账本。已登记的旧任务保持原租约和请求号，重新发单不会提前释放它们。需要回滚时先让新版受理的任务及确认中的操作全部终态（不要重放未知任务），再切回旧版，不用旧账本覆盖回执。

1. 用临时仓库绑定测试项目，准备两个不相干的已跟踪文件、一个其他文件的暂存修改、一个未跟踪标记。从同一个 Dot 派两个独立开发任务，显式要求使用原目录，不选 worktree。确认两个原回执同时 running、路径相同，`git worktree list` 不增长。
2. 授权两个任务分别提交对应文件。核对两个提交各只含自己的文件，之前的暂存差异、未暂存和未跟踪内容仍在。
3. 在第三个已跟踪文件留一处未提交改动，再让一个任务改同一处。期望保留现场并报告冲突，不把混有他人修改的文件提交。真实 Agent 的行为需要在本地验收，派发正文的约定不构成文件写入沙箱。
4. 用同一个命名资源发两单，仍应排队；固定提交的只读调查仍不占写名额。

## 排队期间的人工核对

未派发的请求遇到入队后的独立人工轮次会暂停。同会话后单仍按序等前单处理，其他会话可以使用空出的名额。移出待办仅隐藏。工作详情重新核实原授权、请求和最新轮次后提供操作。

- 确认已人工完成仅适用于已完成人工轮次。原请求以 `cancelled / manual_completion_acknowledged` 结束，保持未派发且无结果，不表示业务验收。
- 取消未派发任务只针对选中的请求。两种结束操作均走定向 `queuedOnly`，不停止进程。
- 继续执行需要确认重复修改和部署风险。原请求保留 ID 与排队顺序，游标只跳过已核对的历史，派发前再观察。后单重新检查自己的历史。

Control v1 的定向取消请求 ID 使用 `ack_` 或 `remove_` 加证据摘要。继续沿用定向 continue 的条件校验，`queue_review_` 加摘要只作前置条件，旧 Worker 无匹配轮次会拒绝。新 Worker 不把条件写入原轮或输入，返回 pending 后只查原请求。已派发中断仍需按原轮和人工输入证据关联。
