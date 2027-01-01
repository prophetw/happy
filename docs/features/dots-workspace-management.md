# Dots 工作区管理

Happy 设置和 Dots 工作台有 **项目工作区** 入口。Dot 的原工作项也可以按同一个 send requestID 打开工作区。
日常先看原 Dot 的「工作」列表：原工作项显示「待合并」「正在自动收尾」「需处理」或「已回收」。
这些状态来自原回执，不在列表逐个扫描 Git。仅在需要处理时点开原工作项即可查看原因。
自动回收遇到 `WORKSPACE_NOT_IN_MAIN` 时保留工作区和引用。首次等 30 秒，原因相同时等待时间逐次翻倍，上限 30 分钟。新的收尾唤醒可以提前复查。外部合入没有唤醒时，到期后重新验证目标、授权及占用，原因变化后重新计时。
“待合并 / 待处理”使用持久队列、Workspace Owner 记录和本机 Git 登记，每页最多核对 5 个工作区。支持新清单的客户端把目录和 Git 登记均缺失的历史放到“缺失记录”，单边缺失留待核对。
即使关联执行会话已退出，列表仍能显示工作区及原任务或会话。每张卡分别标明目录、Git 登记、归属、脏状态与下一步。
测试记录显示实际对应的提交和结果。选配远端可查询分支 SHA 和目标 SHA，无法读取远端或相关历史时显示未知。

如果目录缺失，保留原工作项、分支、候选及已有保留引用。新建的托管工作区在准备完成时保存一份仅含创建身份的独立记录。
队列映射缺失时，服务用项目、grant、工作区 ID 和 Git 登记或剩余任务核对归属，提供只读恢复入口。
老目录仅在项目根或策略显式批准的 `inventoryDirectories` 下盘点，缺乏托管证据时显示“待认领”。
如果缺失的资料不足以确认账号、项目或目录，保持未知，不新增可写归属。

以下手动计划和恢复入口用于旧登记。新建专属工作区使用下文的永久回收。

1. 打开“详情与证据”，核对提交、结果来源和占用。
2. 旧登记可明确“核对并纳管”；服务端仍验证机器/UID、管理根、Git登记、分支/base等。不会自动纳管。
3. “核验已合入 main”或“核验无代码改动”由服务端核查历史/patch等价和当前目录，记录保留引用。
   这不是提交、合并、推送、停止任务或放弃成果。“保留 Git 归档”只有原策略明确允许时出现；不会代存未提交文件。
4. 生成计划，核对具体单个目录、阻拦条件、60秒期限与保留资料。只有无阻拦的计划才允许明确确认并回收。
5. 查看实际回执。未知结果应“核对原请求回执”，必要时沿原编号重试，不换编号重复发送。
6. “回收记录”提供持久操作记录、保留提交/ref和重建目标资料。当前没有自动重建API，不显示假恢复按钮；旧任务不会重放。

账号、工作台或项目变化会清除当前选中计划；未决编号仅按账号/机器/项目/工作台本地保存，刷新后可恢复。
界面不会将“已受理”、task completed、进程消失或未知返回当成目录回收成功。

## 已授权候选的交付

在项目私有 Owner 策略配置 `remote`、目标 `mainRef` 和 `delivery` 后，候选详情出现“交付当前候选”。
`delivery.remoteURL` 固定实际读写远端，`delivery.test` 是管理员批准的自测命令参数数组，在该候选的隔离目录执行。
授权绑定项目、原请求、候选 SHA 和当时的策略。已知脏内容需先保全，待交付候选来自原任务的已提交结果。
如同时提供业务验收证据且原任务选了收尾，Owner 核验授权、主干与占用后回收新工作区。

- `strategy: "direct"` 先锁定同仓实际检出目标分支的已授权工作树，读取两侧主干。仅落后时可安全快进到可信远端基线。本单候选在隔离目录集成并验收后，Owner 在原检出快进到验收通过的提交，再从该本地分支普通推送。推送前核对原检出 HEAD、本地分支引用、验收提交及远端基线。
- `strategy: "pr"` 可配置 `github`，其中含 `repository`（`owner/repo`）、`mergeMethod`、`requiredChecks`、`minimumApprovals`。
  使用宿主已配置的 GitHub CLI 和匹配的 github.com Git 远端，按同仓分支及精确 SHA 对账 PR。
  自动合入需要读到严格且适用于管理员的分支保护，通过必需 CI 和审批。缺证据、需要其他平台的 PR 或检查失败时显示具体阶段。
- 远端回读确认祖先、从同一可达基线计算的精确内容，或已验证 PR 的合入 SHA。合入后继续使用原交付回执确认测试、远端结果与验收。
- 直交回执在原编号下记录本地 ref、检出 HEAD、远端实读 SHA 和两侧独有提交。只有候选合入证据及本地、远端回读匹配才确认交付并按策略释放。拒推时保留本地合入和候选检出。原编号先对账，已推送的提交无需重推。历史远端回执可用「核对并同步本地主干」单独处理，核对旧回执无需重放原交付。
- 在私有 `workspace-owner.json` 的对应 `projects[]` 条目中，`localMainCheckout` 指定直交使用的已授权检出绝对路径。无此登记时直交停在推送前。使用 socket 占用探针时，在该探针的 systemd 单元环境中设置 `HAPPY_WORKSPACE_PROBE_OWNER_CONFIG` 指向同一份私有 Owner 配置。探针从配置读取项目和检出，核对路径指纹后扫描。项目授权、检出登记、队列或进程占用、索引或工作区变更、进行中的 Git 操作以及本地独有提交均会影响本地快进。Owner 在实际检出中执行 `git merge --ff-only`，回读本地 ref 和检出 HEAD。正在进行的 Git 操作、未确认的占用、文件覆盖风险或无关本地独有提交都会阻止推送。
- 同一操作的自测、推送、合入意图及回执持久化。重开授权账号的工作区页时核对可继续的操作，明确阻塞的操作可用“对账并继续交付”。
  长期关闭页面期间尚无独立 CI 唤醒。掉线和状态变化后先读远端及原回执，再考虑执行下一步。

## 专属任务的后台回收

派发专属检出时可在用户指令首行选择去向。新 Worker 对未指定去向的普通专属检出采用保留。原有工作区按原始登记继续处理。

| 用户指令 | 创建与收尾 |
| --- | --- |
| `/dispatch workspace=keep` | 创建并保留。工作区去向保存在原创建请求和机器队列中。 |
| `/dispatch workspace=reclaim` | 建 Git 检出前核实原账号、机器、项目、grant、规范根、固定远端与后台 Owner。原轮次报告经独立读取，且没有独有文件或其他使用者时安全回收。 |
| `/dispatch workspace=deliver` | 在工作区中验收并只提交本单文件。项目策略须显式设置 `delivery.automatic` 为 `true`，并配置实际远端、验收命令与 direct 或 PR 合入规则。Owner 用最新目标和候选组成隔离检出运行验收。直交在原检出合入后推送并独立回读，PR 按已授权的托管规则处理。 |

创建卡显示拒绝原因。执行机 Owner 可登记当前项目及派发授权，再按原请求核对。无远端交付授权时也可选「创建并保留」。已创建的卡凭原创建、会话、发送与唯一队列绑定接管。卡上分别保留执行结果、远端合入提交与真实释放回执。重试复用对应操作编号。目标主干和候选都必须包含原创建基线。创建时本地已有未推送提交、候选含未核实的合并历史、集成验收失败或远端拒推时，原卡说明原因并保留本单现场。执行者可在项目既有合入流程中处理冲突，Owner 可在原卡重试当前步骤。

多个 Dot 共享项目时，在 Owner 的同一条 `projects[]` 中将其他已批准的派发授权填入 `automaticReclaimGrants`。后台按授权分别核对和补扫。项目策略中的 `grantID` 继续用于原有管理操作。对于只能通过 HTTP 访问的 Git 远端，项目管理员可在固定 `reclaimRemoteURL` 的策略中显式设置 `allowHttpWithLocalMain: true`。此时每次核实都要求远端分支、本地主分支及其远端跟踪分支指向相同提交。出现差异时保留工作区。

Worker 在 Git 创建专属 worktree 前先登记收尾。任务完成、失败或取消后，Workspace Owner
沿已有账户和项目授权核对当前工作区、同会话的其他任务以及远端主干。普通派活无需设置
`retireAfterIntegration`。仍在其他任务、审阅或恢复中使用的工作区继续保留。
使用交付策略中的固定 URL，或 Owner 进程环境中按项目 ID 配置的 `HAPPY_WORKSPACE_RECLAIM_REMOTE_PINS`。当前 Git 远端必须仍与该 URL 一致。
当远端对象尚不在本机时，Owner 在独立的临时对象库只读获取证明。Squash 或 rebase 可以由
已绑定候选与目标的已合并 PR，或从可信共同基线精确匹配的内容变更证明。

已选择回收的专属工作区在创建时登记永久回收。工作区没有代码改动或当前候选已经合入时，Owner 核对实际 Git 状态、任务流程、活动进程和挂载。待合入的候选在原卡显示“待合并”，合入证明满足后继续收尾。暂存、受跟踪文件的变更、普通未跟踪文件以及未交付的独立 Git 历史都会阻止回收。报告类任务的忽略文件或临时目录有内容时会保留现场。代码已交付的专属任务按原策略清理临时生成物。硬链接项只释放该目录内的链接。

支持协作退出的专属会话在最后一轮结束后检查输出回执、后续输入、工具与原生历史，再正常退出。Worker 请执行者在本轮最终回复里用简短纯文本记录结果、可取得的仓库与提交、必要输入或生成方法、环境与命令、预期或实测结果。输入缺失、执行取消或尚未验证时应如实写明。Dot 原卡沿用原轮次回报，现有卡片最多显示前 1200 字。任务中断、输出尚未同步或执行者未提供步骤时，单看回收回执无法建立可复现性。

Owner 核对操作编号，永久删除检出和任务临时目录，移除 Git 工作树登记，再核对并清除专属的本地任务分支。项目主干及正常交付记录继续可用。回执保存原操作编号、回收状态和可取得的仓库/提交。后台可在页面关闭和服务重启后继续。同一编号只在路径和登记均已确认消失时显示完成。Git 共享对象库继续由项目管理。

Owner 启动时及每五分钟按原授权补查。仍在审阅、占用或恢复中的工作区继续等待。旧创建登记和在途归档按原语义处理，补查不会把历史登记升级为永久删除。已有归档的独立永久清理需要另行授权。

## 对受管工作区的一键回收

列表、详情与 Dot 原任务卡的「永久回收」使用同一个 Owner 回执，可从「回收记录」查看。来自聊天的 Owner MCP 工具使用同一后台检查。新请求获准后会永久删除任务专属检出和临时目录。任务历史、原回报和正常交付代码保留；旧回执仍可查看此前保留的文件。显式请求也会等待无占用、已合入或无改动，以及适用的业务验收。

## 账号所有者主动删除

项目策略同时允许 `allowApply` 和 `allowDiscard` 时，已纳管且现场可确认的专属工作区在项目列表和详情提供“删除工作区”。确认页列出项目、检出路径和实际本地任务分支。一次确认会丢弃当前检出、暂存与未提交内容、专属临时文件和该分支，原任务回报、原回执、主仓及远端分支保留。此入口适合用户明确选择放弃未合并实验的场景。

「移出待办并删除工作区」在 Web 和原生 App 均使用执行电脑的加密机器 RPC。第一次点按读取 Dot 原派发绑定和 Owner 授权目录，只有权限与策略满足时才生成确认票据。确认提交结果未知时，只读取原操作回执。

原卡可在 Owner 和 Control 已批准的目录内登记项目及安全回收授权。新登记项目的主动删除权限默认关闭。执行机 Workspace Owner 管理员通过服务 `--config` 对应项目的 `policyFile` 单独审批和维护 `allowApply`、`allowDiscard` 及交付策略。

Owner 复核本机账号权限、确认票据和同一对象，检查任务/恢复引用、进程、挂载及在途处置。旧归档已进入待处理且没有归档步骤在途时，可以对同一工作区单独确认删除。执行中断后通过原操作编号续查或重试。检出、临时目录、Git 登记和该本地分支均核对消失后才记为永久删除。

终态任务详情中的「移出待办并删除工作区」或「放弃本单成果并释放」会先核对该 Dot 的原派发回执，再由 Owner 按执行会话、原请求和队列编号查找唯一专属工作区。此入口使用同一项目删除策略。Owner 回读确认四项实际消失后，才提交原任务的待办显示处置。释放后移出失败可以单独补办。历史中的恢复待办仅恢复显示。


## 授权与责任

`WorkspaceLifecycle`与Worker `TaskQueue`仍是唯一成果/目录权威。新增本机owner管理API，浏览器不拼shell或调用CLI。
使用与 Control 相同的 Happy 账号验证。读列表时核对 Control 持久注册的机器与项目范围，可在 Worker 离线时查询。写操作还核验当前 Worker 能力与授权。
不会创建或扩大真实grant，不接受HappyProof/HappyService作为页面owner授权，不新增MCP或模型工具。
配置的project/policy白名单进一步收窄到本机批准范围。合法目录选择使用原 `directoryAllowed/directoryProjectID` 规则，
不需改真实Worker registration。原CLI静态项目验证规则保持原样。

检查通过固定可信子进程执行，最多2个；每页5项，不在HTTP请求主线程同步扫描Git/proc。
账号Bearer仅用于服务器内存、固定后台进程的私有IPC及Control的最终核验，不写入状态、日志、argv/env或交给模型。
写操作在起始和最后检查前复核Control授权；网络检查之后再复核文件/占用、本地注册/policy和原计划期限。
TaskQueue 的 retiring 标记阻止新的派发，保留性回收使用 Git 的非强制删除。永久回收只删除经过绑定和精确 SHA 核验的任务分支；旧手动回收保留已有的恢复引用。

计划ticket和owner操作意图是有界UI协议元数据；实际处置、回收与重建证据仍存于既有lifecycle。
相同操作编号/参数幂等，不同参数冲突；旧未知操作的重试被拒绝不能结清原操作。已提交后撤权导致回执被隐藏，
API明确返回dispatch=unknown，页面保留原编号。正常前置拒绝才会标not_started，允许重新检查。
策略、HEAD、revision、任务/会话/恢复引用、进程/挂载及计划期限由 Owner 复核。保留性回收还校验脏文件、忽略文件策略和保留 ref。

## 本地服务接入

本机8989 Web使用同源 `/api/workspace-owner/v1/` 代理。原生 Happy 使用已配对机器的加密 Relay RPC。设置和 Dots 工作台可选择启用 Workspace Owner 的电脑；从原任务进入时，若关联执行会话已确认机器，则使用该机器及原项目、请求编号。
在同一台机器的 Happy daemon 服务配置 `HAPPY_WORKSPACE_OWNER_RPC_URL`（Owner 的 HTTP 回环监听地址）和 `HAPPY_WORKSPACE_OWNER_RPC_ORIGIN`（Owner 已允许的本机 Web origin）。仅在两者有效时登记 `workspace-owner-v1`。App 无需输入宿主地址。
daemon 只接收既有 Owner 路径与协议，使用它当前 Relay 账号的凭据调用本地服务。Owner 继续核验账号、机器、项目、策略与每次操作。换账号或机器后重新读取清单；手机端的长操作超过 Relay 等待窗口时可能显示结果未知，可通过原工作区与回执续查。
管理服务的私有配置包括已核验worker配置、批准的policy文件、机器项目显示名、精确Origin、loopback监听与独立协议元数据目录。
每次请求重新读取项目策略。归档、主动永久删除分别按对应策略授权，主动删除只接受界面单项确认。
服务入口为 `happy-agent/bin/happy-workspace-owner.mjs --config <private config>`，它是运维入口，用户正常流程无需终端。
该服务复用兼容队列读写格式。新工作区的独立创建身份记录由 Worker 写入。Control 无法确认项目、或写操作无法验明 Worker 授权时，显示错误并保留目录。

8989的Metro只有在配置合法loopback `HAPPY_WORKSPACE_OWNER_URL` 时转发API；缺少配置明确报不可用，不伪装空列表。
配置代理需重启8989，但不清浏览器storage/认证或修改Relay目标。HMR仍由原Metro处理。

### Linux 占用核验权限

`workspace-owner.json` 可配置 `processProbeSocket`。管理服务验证已有会话进程凭据，再将工作区 ID 和进程范围交给本机探针。探针与 CLI 共用 `/proc` 扫描，单独检查当前目录、进程组、打开文件和挂载。连接、协议或扫描失败会使计划保留阻塞。

通过 `deploy/automation/workspace-probe/` 的系统级 socket 单元按请求启动探针。填入管理服务的 Linux 用户、`/run` 下的专用 socket，以及该机器的固定 `worktrees` 根路径。将 `packages/happy-agent/src/automation/production/workspaceProcessProbeMain.ts` 用 `esbuild --bundle --platform=node --target=node22 --format=esm` 打包为单个 `.mjs` 文件。单元引用的 Node 运行时与探针产物由 root 持有，socket 只允许该管理用户连接。只有扫描子进程具备 `CAP_SYS_PTRACE` 和 `CAP_DAC_READ_SEARCH`，并禁止代码调用进程内存读写接口。

启动并核对 socket 后，将路径写入上述可选字段并重启 `happy-workspace-owner.service`。原来的 8989 页面沿用同源代理。回退时恢复旧服务入口与配置，并停止对应 socket 单元。

隔离浏览器回归脚本是 `packages/happy-app/scripts/test-workspace-manager-browser.mjs <private output>`：
使用实际Dots Home和管理组件，注入虚构账号/theme/locale/storage适配；HTTP、队列、Git删除、持久回执和重建真实执行，
与真实账号/业务模型验收分开。临时夹具仅监听20082，截图不包含真实机器目录或用户内容。
设置 `HAPPY_WORKSPACE_FIXTURE_ROOT` 与 `HAPPY_WORKSPACE_FIXTURE_SOCKET` 可通过仅指向该夹具的独立 socket 验证真实进程核验。夹具根为新建的 `/tmp/happy-owner-ui-*`，单元的工作区根对应夹具内的 `fixture-machine`。

设置 `HAPPY_WORKSPACE_DISCARD_FIXTURE=1` 测试桌面、390px 单项删除和响应丢失后的回执查询。已有隔离 Chromium 时，可用 `HAPPY_WORKSPACE_CDP` 连接该浏览器。

设置 `HAPPY_WORKSPACE_RESTART_FIXTURE=1` 测试恢复列表。专用浏览器入口、Owner 服务进程和 SQLite 之外的队列文件都在隔离目录中，远端为本地 bare Git。脚本强制重启 Owner，验证未提交、已推、已合入待收尾、目录和归属缺失，再执行一次实际自测、推送、合入、归档释放和回执丢失后的读取。

### 临时区与恢复归档

在 Happy 仓执行，使用机器目录名和完整工作区编号。命令使用已构建的本仓 TaskQueue 和现有锁。它不申请回收，也不会写入队列或修改资料。

```sh
node scripts/dot-storage-review.mjs "$machine_hash" "$workspace_id"
node scripts/dot-storage-review.mjs archives
```

任务临时区来自 Worker 下发的 `temporary/<工作区编号>`。同一会话可连续使用它。先核实工作区绑定、终态、报告、休眠租约、交接、共享目录和永久回收登记。满足前置条件才核对 Git 检出、忽略文件、未跟踪文件和 main 以外的提交。锁忙、状态变化或缺少证据一律保留。只有原 Owner 在已有授权和策略范围内完成最终远端、占用和恢复引用检查后，才能按原流程永久回收。五分钟补扫沿用原授权。

旧操作移到 `requested-reclamation/<操作编号>/`，同分区移动的释放量为零。逐项核查 `RECOVERY.txt`、`checkout` 和 `temporary`。分配块在同一归档内按硬链接去重，跨行不能直接求和当作可收回量。空目录、仅元数据、缺少恢复说明等单独提示。旧授权、保留引用、恢复期限和未合并成果都不变，期限届满也不自动授予永久删除权限。

在产生端分离缓存和恢复数据。保留 daemon 原来的 Node 和 tsx 缓存限制。在带 `HAPPY_TASK_ID` 的任务及 `CI=1 EXPO_NO_DOTENV=1` 的隔离构建里关闭 Metro 变换及文件映射磁盘缓存。TestLoop 测试在本轮成功退出并保存验收证据后自行收尾，失败、中断和未识别输出留待复核。

### Owner 任务缓存和归档到期

配置 `HAPPY_DERIVED_ROOTS` 后，Owner 在原后台任务中观察终态和报告落盘唤醒，每 5 分钟补查一次。只处理已授权项目、原 grant 下的受管专属检出，要求 `allowApply` 和 `allowDiscard`。任务成功以完整报告摘要为准，失败和取消自各自的 finishedAt 保留 24 小时。同工作区按最晚时间计算。保留休眠、共享、交接、复核、未决及占用中的现场。工作区锁内复验绑定、授权、Git 登记、进程、挂载和文件身份。仅清理符合实际文件结构的 Metro、Node、tsx、V8 缓存。其余输出和检出仍走原永久回收流程。可通过 `journalctl --user -u happy-workspace-owner.service -g owner-storage` 查看原因计数和实际释放字节。

恢复归档默认没有自动过期授权。只有原策略另外允许 `allowArchive` 且在归档前已配置 `archiveRetentionDays`（整数 1 至 3650 天），才可为已合入、无额外文件的干净检出同时写入期限证明。按原 released 回执时间起算。复核项目、Owner、策略指纹、合入与索引树、活动引用、内容和期限均通过后物理清除 checkout 和空临时区，保留回执、恢复说明和 Git 引用。检查过期结果时以同一操作目录的 expired 元数据为准。未知旧授权、手工归档、独有成果、非空临时区和策略改变都保留。不能修改旧策略来追溯缩短期限。

### 有明确新授权的历史归档

用户授权后才可逐项复核。HAPPY_BACKGROUND_ROOTS 可将后台任务限定到指定项目绝对路径，用冒号分隔。核对 Owner 专用 workerConfig 的 relayURL 与登录凭据地址相同，并分别验证账号、Worker 注册、机器及 Control 项目范围。保留凭据地址和所有原始回执。

原期限缺失时，维护员在 Owner 状态目录建立仅本人可读的 archive-review.json。owner 为已验证账号标识的 SHA256，operations 按原操作编号索引，每项绑定工作区 id、原请求 policy 及 prepared 的 work 摘要。将该批次文件原始 SHA256 固定为 Owner 服务的 HAPPY_ARCHIVE_REVIEW_SHA256。只有登记的已合入检出通过原授权、冷账本、会话、Git 逐文件及活动探针校验后，Owner 才以首次成功授权时间写入 expiry-grant。策略使用 archiveRetentionDays，本站两仓为 1 天。重复执行保持同一到期时间。到期后再次复核，通过才释放检出及空临时目录，非空临时资料仍保留。原 Git 引用、恢复说明和操作审计不动。检查本机 Owner 的 StandardOutput 指向的日志中 owner-storage 的 scheduled、retained 和 releasedBytes。

### 通过 Agent 盘点和安全回收，不打开 UI

Workspace Owner 的回环地址提供独立的 Streamable HTTP MCP：
`http://127.0.0.1:<Owner 配置中的 listen.port>/api/workspace-owner/v1/mcp`。
在同机 MCP 客户端的凭据配置中提供已授权的 Happy 账号 Owner Bearer，
不要把它放进 Agent 的对话、任务正文或普通派活的 service token。原 Web 和机器 RPC 不变。
MCP 不需要浏览器 Origin；如果客户端发送 Origin，仍必须在 Owner 的允许列表内。
不要把此 Owner 端口公开到网络。

- `happy_workspaces(machineID, projectID)`：按项目盘点，每页最多 5 项，
  用 `after=next` 继续；可设 `view=released` 查已回收回执，或设 `view=missing` 查目录及 Git 登记均缺失的历史。传 `workspaceID` 追踪单项。
- `happy_reclaim_workspace(machineID, projectID, workspaceID)`：提交原工作区回收请求。新工作区永久清除专属检出及临时文件，使用同一回收操作 ID。Owner 后台实际执行时会重新检查，
  只有无未提交改动、没改过或已确认合入、且没有未决任务或进程占用才会回收。
  已收到 `waiting` 只代表受理；通过 `happy_workspaces` 读同一 `reclaimRequest.operationID`，
  以 `state=released` 为完成。已有其他回收操作时先检查其回执，不重复提交。
  此工具需要 Owner 原有的自动回收凭据及项目策略，不提供强删、合并或强制停止。
