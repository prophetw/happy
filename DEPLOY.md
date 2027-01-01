# 个人 Fork 部署入口（prophetw/happy）

**当前个人发布以 [中文部署指南](docs/release.md) 为准**，单目标精细控制从仓库根调用 `scripts/happy-release --help`。日常 4090Wsl2 跨仓增量发布可在 `/home/dev/code/happy` 或 `/home/dev/code/testLoop` 任意一仓手动执行同一条命令 `pnpm run dot:release`（无必填参数，只读预览加 `--dry-run` / `--json`，不装 Git 钩子），由 `scripts/dot-quick-release.mjs` 统一委派至 TestLoop `scripts/dot-quick-release.mjs`，按线上基线增量发布 Relay、Control、Worker/CLI、Owner、Host/Producer、正式 Web（本机/公网/Tailscale）、8989、iOS preview OTA、Android internal OTA 与 `testloop-lifecycle`（OTA 严格限预览/内部渠道并标记待真机验收，原生包与 TestFlight 仍走 `scripts/happy-release`）。见[补丁、事故与入口审计](docs/release-audit.md)。以下日期记录仅供追溯。Web 使用同一个本机网关的公网和 Tailscale 两个入口，8989 单独发布。不得从历史记录复制切换命令。

客户端发布遵循 docs/release.md 的受管流程。复用干净检出，build 使用唯一 --request，保存原 seal。发布、live 和独立验收后执行同一请求的 accept，自动尝试按目标回收。保留当前和至少两个可恢复前版。只读盘点使用 scripts/happy-release disk 和按目标 gc。未授权不得执行 --apply、启用定时任务或删除历史目录。分别记录发布、验收、回收、空间变化和跳过原因。

## 自动回收（2026-12-16）

- 单机镜像在 `~/.local/state/happy-dot-builds` 使用四个独立槽。构建 shell 全程持锁，阶段与进程退出时按记录清理，交付镜像留在原位置。下一次构建和 TestLoop 用户定时任务调用 `python3 -I -B deploy/dot-single-host/stage-lifecycle.py sweep` 补偿异常退出。仅处理身份相符的私有暂存。锁忙、占用、挂载、身份改变、Git 或不确定输出保留。旧 TMPDIR 槽没有创建凭据，继续单独复核。
- Owner 的 `HAPPY_DERIVED_ROOTS` 是用冒号分隔的项目绝对路径，在原 Control 授权、项目策略和恢复约束内生效。详见 [工作区管理](docs/features/dots-workspace-management.md)。更新独立 Owner 用户服务时检查现行任务、占用探针、授权和旧版本校验，依次持 Web、Owner/8989 和宿主发布锁，只增加本次覆盖配置。验证健康、版本及后台回收后保留上一版入口以供回退。
- Worker 系统维护沿用专有锁及 root 入口。只读 `--recovery-plan` 保持重复内容预览语义。维护端在独立验收及恢复演练完成后执行已封存版本的 `python3 -I -B worker-release.py --recovery-apply --keep 2`，可由同权限的维护调度调用。最新切换不在服、未满 5 分钟、缺少证明或回退中均停止。按队列至少保留指定数量的不同快照和读取器版本，在用版本额外保护。允许轮换内容不同的超额旧快照。只删除清单核验通过的队列冷备文件，保留原清单、验证记录、密钥和 `retired.json`，退役中及已退役的尝试禁止回退。旧制品不会自动获得新入口，用户级定时任务无权代替系统维护。执行中断保留现场核查，不重置回执。

### Worker 系统定时维护

看到 `LATEST_SWITCH_UNCONFIRMED` 和 `deletedBytes=0` 时先区分两个维护目录。系统定时器只审核 `/var/lib/happy-automation-maintenance` 内按 status.json 修改时间选出的最新切换。Linux 受限套接字发布的 quick-worker 记录在 `~/.local/state/happy-worker-maintenance`。两边的状态、验收和回退凭据不可互认。

1. 以 dev 执行 `python3 -I -B deploy/automation/worker-release.py --live`。核对系统单元 PID、在服目录、全局 CLI、连接、对应发布的 summary.json 和最新成功 attempt 的 status.json。锁忙时等发布结束重查。
2. 在已校验的系统工具目录只读运行 `python3 -I -B worker-release.py --recovery-plan --keep 2`，另核对系统侧最新计划是否在服、是否已稳定 300 秒、是否有绑定本次切换的独立验收、冷备及可用的原版和候选读取器。缺一项即保留。预览的 review 仅列重复快照，不能据此推算轮换量。
3. 演练使用隔离的私有副本。逐项核对 manifest.json 的文件集和摘要，使用该队列单独保管的密钥和计划绑定的两个读取器运行原包 queue-check.mjs 的 cold-baseline，对比 queue-validation.json 及 queue-after.json 的任务和工作区保留数。不得向快照写入密钥、用当前版本代替缺失的读取器，或把在线健康检查当成恢复证明。用户态版本另在 TestLoop 固定维护包运行 `node scripts/dot-lifecycle.mjs preview --worker-releases` 核对在服、两个回退版本及引用阻塞。

仅系统维护员安装。持原四把发布锁，将经主干摘要复核的 worker-release.py 和 site-99-55/worker-release-switch.py 固定为 /usr/local/lib/happy-worker-recovery 下同级文件，与 SHA256SUMS 一起由 root 独占写入。不得从用户仓、用户虚拟环境或可写链接启动系统任务。将 deploy/automation/happy-worker-recovery.service 和同名 timer 安装为系统单元，复核后启用 timer。每小时 07 和 37 分检查，持锁冲突时记录 RELEASE_LOCK_BUSY，后续自动重试。

先核对实际 Worker 进程、CLI 及重启路径。独立验收与隔离恢复演练均通过后，由维护员在对应 attempt 目录保存 recovery-acceptance.json。acceptance 和 restore 均为 passed，planSHA256、statusSHA256、manifestSHA256 分别对应计划、切换结果和冷备清单的原始字节。只读演练须在隔离副本中使用原读取器和候选读取器，以普通用户执行。检查 journalctl -u happy-worker-recovery.service、timer 的 LastTriggerUSec 和未受影响的进程。未确认材料保持原状，禁止用本流程清理旧镜像、仓库、Relay 业务备份或未绑定的历史目录。

### 整栈快照只留最近两个有效点

2026-11-20 的七份快照来自一次性维护包，分别由 checkpoint 的 cold-window.py 和两阶段或输入升级的 driver.py 在停写后调用 cold.py。旧包只供查证。Worker 的 worker-release.py、TestLoop 的 dot-release-host.mjs 和普通 Web 发布继续自己的局部冷备，不调用整栈采集。

将 stack-snapshots.py 与 history-rotation.py、Worker 工具同时安装到上述 root 专用目录并核入 SHA256SUMS。系统维护员在此目录执行，先核验摘要。普通更新走默认发布流程，显式 `/usr/bin/python3 -I -B stack-snapshots.py --before code` 也只跳过。只有数据库迁移和重大架构升级才使用以下流程。

1. 协调器暂停准入、排空并停止写者后，迁移前执行 `/usr/bin/python3 -I -B stack-snapshots.py --before database-migration --id 操作号`，重大升级用 `major-upgrade`。操作号使用唯一小写英文数字及短横线。由该命令取得四把发布锁，禁止嵌套持锁。未确认冷态、锁忙、复制或源比对失败均不得继续升级。
2. 维护根下的 `.stack-rotation/操作号/request.json` 由 root 独占创建，kind 与命令一致，writersStopped 必须为 true。sources 将脚本 REQUIRED 中各项映射到已核实的绝对路径。按现场补齐所有运行依赖、真实机器账本、私有配置、入口、单元和镜像材料，排除在用工作区和 Git 检出。勿将用户脚本交给 root 执行。输出 stack-操作号/snapshot，capture.json 只代表复制并复核成功。
3. 在隔离副本中重新核对清单、SQLite、Relay、Hindsight、队列和入口。核实无外部依赖缺失及生产或回退引用。部署验收通过后，维护员原子写入同操作号的 restore.json。captureSHA256 对应 capture.json 原字节，manifest 对应 manifest.json 摘要，restore、dependencies、control、acceptance、references 均为 passed，sqliteIntegrity、relayTables、hindsightDumpTables、queue 为演练实测正整数。不能只凭复制成功登记。未验收和失败现场保留。
4. 已安装的 `stack-snapshots.py --plan` 只预览，验收后可用 `--apply` 立即轮换，原系统 timer 每小时 07 和 37 分自动执行。按创建时间保留最新两个有效点，允许淘汰旧点独有数据。每点按原始身份、目录清单、链接计数和挂载占用复核。只有 retiring.json 而没有 retired.json 时保留现场，逐项复核。历史迁移卷、独立镜像、局部 Worker 冷备和维护脚本不参与。

旧绝对链接只在隔离恢复环境映射。两阶段 r4 使用点内 old-producer-root-dependencies 和 old-producer-local-dependencies，输入升级 r2 使用点内 recovery-dependencies 下的对应副本。按旧链接挂到 codex-defaults 和 memory-visibility 的依赖位置，宿主依赖使用本点 old-host-runtime-deps。原 Control 镜像不可用时可在隔离 Node 22 环境用本点 old-worker 的 happy-agent、gateway-config 和 control 副本检查就绪。严禁用旧数据覆盖生产。

### 整栈导出暂存轮换

沿用同一系统 timer。先持四把发布锁备份原单元和维护工具，核对个人 main，在上述受保护目录同时安装 history-rotation.py 并加入 SHA256SUMS。更新 service 后执行 daemon-reload，先核对摘要、实际单元、服务健康和只读预览。用户级任务不得写系统验收凭据。

1. 在系统工具目录执行 `/usr/bin/python3 -I -B history-rotation.py --preview <最近两次成功整栈目录名> [同版已恢复的重试目录名]`，只传目录名。核对输出里每个文件、原清单、占用和回退脚本。仅识别 cold.py 产生且已复制到 web-commit-* 的 web-git-*.tar。保留镜像、依赖、数据库、密钥和正式归档。新备份格式另行复核。
2. 在私有副本核验清单、独立依赖、队列读取、SQLite 完整性、Relay 数据覆盖和 Hindsight 导出。检查原始镜像和生产、回退引用。验收员在维护根下 root 独占的 `.history-rotation/` 留存预览原文 plan.json 和演练证据 restore.json。后者的 copies 数组逐点记录 manifest 的 SHA256、roots、sqliteIntegrity、relayTables、hindsightDumpTables，四项计数均来自隔离演练。实际部署验收和演练通过后才原子放入 history-acceptance.json，其中 planSHA256、evidenceSHA256 分别对应两份文件的原文字节，acceptance、restore、references、dependencies、database、images 均须为 passed。新一批保留前批原始证据，先撤下旧凭据再换计划。禁止用 Worker 验收代签。
3. 每小时 07 和 37 分由 ExecStartPost 复查，也可在验收后直接执行已核验的 `/usr/bin/python3 -I -B history-rotation.py --apply`。锁忙自动等待下轮。按计划摘要保存 pending 和 done，只有 pending 时停止并逐项复查。已完成的计划不会再次删除。回退维护工具时持相同锁恢复原单元及配套摘要并重新加载。需要复原暂存时从同点校验通过的 web-commit-* 复制，原账本不变。

## Web「连接手机」的 Android 安装包

页面和下载码共用 `packages/happy-app/sources/sync/mobileConnect.ts` 的 `ANDROID_APK`。自维护版使用公网 HTTPS 的 `/happy/assets/android/Happy-<版本>-<versionCode>-<SHA256 前 12 位>.apk`，沿用现有网关访问范围。iOS 仅指引已受邀用户使用 TestFlight。

换包时核对来源提交、默认服务、包名 `com.prophetwayen.happy.internal`、版本、字节数、文件 SHA-256 和正式签名证书（SHA-256 为 `580792cdc66992c989bc2a8f0aa5646928df9f372c0665231b277f61f28129a2`），检查包内无私密配置。仅将核验过的 APK 复制到 Web 候选制品的 `assets/android/`，生成发布清单时包含该文件。不要提交 APK 或挂载发行目录。静态发布按文件增量写入，保留已有下载文件，换包使用新路径。发布后从按钮和扫码地址完整下载并复验哈希、签名。

## Web 历史列表发布检查

正式 Web 导出和 8989 使用同一份 App Metro 配置。保留仓库根目录的两个 `patches/fix-flash-list-web-*.cjs`。即使安装用了 `--ignore-scripts`，Metro 也会在 Web 转换前补齐 App 解析到的 FlashList 测量与自动滚动修复，入口 JS 序列化后再核验。缺少文件、补丁不完整或产物未包含修复时停止。

从仓库根目录执行 `node packages/happy-app/scripts/flashListWeb.cjs` 可在封存 8989 固定目录前显式准备依赖。发布前在各自候选目录执行 `node packages/happy-app/scripts/flashListWeb.cjs --check <入口 JS 路径...>`，只传本次 HTML 引用的本地 JS 或候选端口实际返回的 bundle。检查只读，不传路径时仅检查依赖。验收需在长报告上方慢滚到历史，确认工作组与提问实际可见。

## 发布容量、恢复与 8989 固定入口（2026-12-15 历史记录）

- 单机包构建在 TMPDIR 预留 `DOT_STORAGE_RESERVE_MIB`（默认 4096），另计 Web 1024 MiB 或其他构建 4096 MiB。还应在构建前单独检查 Docker 数据分区和回退余量。pnpm 按冻结锁文件复用校验过的存储，依次准备运行镜像和 Relay 的专用副本。仅允许使用 npmmirror。构建退出时移除自身暂存，强杀会留下 `happy-dot-build-<uid>-<1 至 4>`，占满后停止接收。逐个核对目录身份、挂载、活动引用和失败日志，禁止通配清理。
- 系统 Worker 发布在停写前和冷备锁内核查分配块、可用 inode 与队列边界。正向预算两份独立快照和额外 4 GiB，回退需能写入一份。容量不足停止切换。原始队列哈希、双读取器核对和停写流程保留。当前与必要回退、独有、未验收、未演练和不确定的备份保持原保护。历史回执与时间不能单独授权删除。工作区检查见 [临时区与恢复归档](docs/features/dots-workspace-management.md#临时区与恢复归档)。
- 本机 `happy-dev-8989.service` 从 `~/.local/share/happy-dev-8989/releases/<完整提交>/` 启动。以同一已发布提交导出应用、wire、必要的 CLI 类型与锁文件，不含 Git 检出。按锁离线准备隔离依赖，检查全部链接留在固定目录内，校验 `fixed-entry.sha256` 和原回退清单。单独端口验证首页与实际加载的提交。
- 切换时按已有顺序持有 Web、Owner/8989 和 TestLoop 发布锁。旧配置、进程或在用连接有变化则停。只新增该次用户单元覆盖文件。重载后核对有效路径再重启该用户单元。检查 PID、工作目录、监听、`/status`、浏览器加载和版本号。回退时持相同锁核实原配置及 `rollback.sha256`，确认没有后续发布，撤下本次覆盖文件，重载并重启该单元，重复入口验证。保留旧目录直至解除回退职责。

### Worker 冷备轮换复核

在已核验的维护入口执行 `python3 -I -B worker-release.py --recovery-plan --keep 2`，需要原系统维护权限。该命令只读，复用发布锁。按队列核对当前 Worker、全局 CLI、旧版与候选运行依赖、切换后任务和工作区绑定、冷备清单及文件哈希。按创建时的清单时间保留至少 2 个不同内容和回退读取器版本，`--keep` 范围 2 至 99。所有独有内容保留，只有多余且相同的副本才列入 `review`。

仅对新版 `attempts/attempt-N` 生效。业务验收和独立恢复演练通过后，由原维护人在该尝试目录保存私有 `recovery-acceptance.json`，包含 `acceptance` 和 `restore`（均为 `passed`），以及对应 `plan.json`、`status.json`、`after-stop-<原PID>/manifest.json` 原始字节的 `planSHA256`、`statusSHA256`、`manifestSHA256`。另存原演练证据。历史目录、失败采样、未确认资料和当前回退链保护不变，未纳入尝试清单的路径默认保留。实际处置前仍须复核独立副本、其他服务及进程占用、挂载、恢复期限和授权，不允许据此清单自动删除。

## 本机 Codex 空闲自动休眠（2026-11-29）

本机系统 Worker 与全局 `happy` 已切换到 `ff7319d25`，固定发布包为 `~/.local/share/happy-automation/releases/codex-idle-sleep-ff7319d25/`。实际 Worker PID `3578912` 与 daemon 的状态文件和锁一致，已连接 Relay。Worker 环境使用默认的 30 分钟超时，新版普通后台会话从轮次完成且输出收到回执后开始计时。运行中的旧进程继续使用其启动版本。[适用范围、配置与手动休眠](docs/features/codex-interactive-input.md#sleep-and-continue-a-background-chat)

切换时核对了 37 个既有会话和后端进程的 PID、启动标识及 cgroup。停写冷备共 2,277 个文件，新旧读取器均读回原有 1,348 项任务和 241 个工作区，原在途任务的派发记录仍在。`/var/lib/happy-automation-maintenance/codex-idle-sleep-ff7319d25/` 下的 `live-readback.json` 记录发布回读，`after-stop-2964829/` 保存冷备，`worker-ops.py --rollback-launch` 可切回 `8a7855ea1` 入口并保留当前数据。

正式 Web 验收使用一条普通后台会话和原生 Codex `0.172.0`。只有首个 runner 使用 45 秒阈值。首轮完成后 50.923 秒触发自动休眠，交接原因为 `idle`，此时聊天里只有一条普通用户消息。重新打开历史时没有 runner。发送第二条消息后在原工作目录启动了新 runner，Happy 会话和 Codex 线程 ID 均相同。

首轮浏览器沿用了自动批准权限。第二轮在聊天内显式选择 `Default`，唤醒的 runner 使用正式的 30 分钟阈值。一次只写标准输出的原生命令挂起审批 30 分 6.627 秒，期间审批 ID 以及 runner、Codex app-server、MCP 的 PID 和启动标识均保持一致。验收浏览器中途关闭过一次，重开后在同一审批上点击一次批准。两条普通输入对应两轮原生启动与完成，第二条的回复恰好一次。验收结束后用 `/sleep` 收尾并归档这条测试聊天，随后复核其工作目录内的 Happy 与 Codex 进程数为零。

本机验收记录在 `.e2e-artifacts/happy-codex-idle-live.QFaG4u/held-recovery-report.json`，其中列有审批采样时间、原生轮次及归档结果。收尾时 Worker 仍为 PID `3578912`，重启计数为零。`testloop dot status` 显示聊天、派活、回传皆可用，`testloop dot doctor` 显示 7 个 Dot 就绪。

## Happy iOS Preview 休眠与唤醒热更新（2026-11-29）

13:02（UTC+8），个人 `@prophetwayen/happy` 已从干净的 `main` 提交 `84fcb03d3` 发布 iOS OTA。现有 `Happy (preview)` 安装包通过 `preview` 渠道接收 `preview-prophet` 分支的 runtime `21` 更新。普通后台 Codex 聊天休眠后仍在列表中，打开可查看历史，发消息会唤醒原线程。可在手机「设置 → 关于 → 版本」核对提交短号 `84fcb03`。[Expo 更新组](https://expo.dev/accounts/prophetwayen/projects/happy/updates/ae50ba3f-9448-4690-a38a-f04c0deead62)

全新启动请求和携带上一版更新 ID 的请求均返回 `01a225ae-a8ea-762d-b38a-06a918d6a44d`。从 Expo CDN 下载的 Hermes 启动包与本地导出逐字节相同，SHA-256 为 `f644b35eed5f8aab30c399a6546613060ab524be503ddc500d12cb502835492a`，清单中 605 个资源的哈希均与本地一致。production iOS、Preview Android 及渠道映射已与发布前比对一致。App 类型检查和 30 项定向测试通过。本机未连接 iPhone，真机加载与收发未验证。

上一版 iOS Preview 更新组为 `08c33000-50dc-41eb-a53e-9f1f5263e239`，来源 `d7b160d96`。本地发布与回读记录保存在 `~/.local/state/happy-ios-codex-sleep-20261129.SYAgxzlK/verification.json`。

## 本机后台 Codex 对话休眠与唤醒（2026-11-29）

本机 Relay、系统 Worker、全局 `happy`、正式 Web `/happy/` 和开发入口 `8989` 已切换到 `8a7855ea1`。普通后台 Codex 对话可在一轮结束后单独发送 `/sleep`，再在同一聊天中发消息继续。升级前已运行的会话沿用其原进程版本。[休眠条件与恢复行为](docs/features/codex-interactive-input.md#sleep-and-continue-a-background-chat)

- Relay 使用 `happy-relay:main-8a7855ea1` 和原数据卷。停写冷备 3,680,563,200 字节，校验了 1,963 个归档条目。直连与网关健康检查均为 200。备份及 `activate-relay.py --rollback` 位于 `~/.local/state/happy-sleep-relay-8a7855ea1.AFRzw3xO/`，回退脚本保留最新数据卷。
- Worker 和全局 CLI 使用固定包 `~/.local/share/happy-automation/releases/codex-sleep-8a7855ea1/`。切换核对了 37 个既有会话及后端进程的身份。新旧读取器均读回原有 1,342 项任务和 241 个工作区，两项在途任务保有派发记录。独立维护目录 `/var/lib/happy-automation-maintenance/codex-sleep-8a7855ea1/` 包含停写冷备、`live-readback.json` 和 `worker-ops.py --rollback-launch`。
- 本机网关、Tailscale 和公网三个 `/happy/` 入口提供相同首页，SHA-256 为 `04240307faa260038109d743b6f57fc7715d581f46ef96686ed7ee87be887487`。8989 的监听进程和持久启动配置均指向已更新的工作树。两处 Web 的备份与回退脚本在 `~/.local/state/happy-codex-sleep-web-8a7855ea1.ikeO7o/`，分别使用 `publish.py rollback` 和 `web8989.py rollback`。

真实 Chromium 从正式 Web 发送两轮消息，原生 Codex 为 `0.172.0`。首轮结束后发送 `/sleep`，原进程树退出。休眠前该会话的 runner、Codex app-server 和 Happy MCP 共采到 273,422 KiB PSS（约 267 MiB）。从默认列表重开聊天后仍显示休眠，原生轮数仍为一。发送下一条普通消息后，新进程接回同一个 Happy 会话与原生线程，两条输入各执行一次。再次休眠并从 Web 归档后，该聊天退出默认列表，两批测试进程均已退出。`testloop dot status` 与 `testloop dot doctor` 检查均通过，7 个托管 Dot 就绪。

首次浏览器脚本拦住了正式 Web 配置的 Relay 地址，产生的空测试聊天经两入口核实后已归档。默认列表按项目分组，续测点击组内聊天后完成核验。最终浏览器记录有一条该测试聊天已读状态的 HTTP 409 版本冲突，已核对响应，没有未解释的页面或网络错误。本机脱敏截图与报告在 `.e2e-artifacts/happy-codex-sleep-local-20261129/`。真实回退与手机真机未验证。

## Worker 队列写入保护上线（2026-11-27）

14:53（UTC+8），系统 Worker 切换到固定产物 `queue-verify-7c6dbd872`。独立维护单元退出 0，新进程 PID 3656527，自动重启 0 次，持续收到签名轮询。12 个既有会话进程的 PID、启动标识和 cgroup 通过核对。

停写冷备的 2,251 个文件通过摘要验证。候选从队列副本写入后，旧版继续读回全部记录。生产回读核对了 1,265 条任务、227 个工作区和 1,242 条既有派发证据，确认新版已写入调度心跳，原执行中任务有 1 条进入终态。生产采样新增派发标记为 0。隔离 Chromium 验证派活和完成结果回传各一次。

系统维护和备份位于 `/var/lib/happy-automation-maintenance/queue-verify-7c6dbd872/`，独立回读摘要位于 `~/.local/state/happy-queue-verify-7c6dbd872/worker-read-after.json`。原入口 `06974a134` 保留，维护目录中的 `rollback-release.py --launch` 撤销本次入口并保留最新账本。真实回退未执行。

## Worker 队列原地恢复（2026-11-27）

13:00（UTC+8），队列密文通过 AES-GCM 认证，解密后的非法 UTF-8 导致 Worker 读取失败。两份历史副本对一条已完成任务正文中的 96 个受损字节给出一致内容。两版 Worker 校验了原地修复的 1,260 条任务与 227 个工作区，包含上午恢复后新增的 23 条任务。受损数据产生的环节尚未确认。

14:30，在原队列的独占 flock 内逐字节核验损坏密文和密钥备份，并原子替换为已校验副本。原 Worker 进程随即恢复签名轮询，TestLoop 的派活与回传探针均通过。后续两版 Worker 回读到 1,262 条任务，核对了原有请求、指纹与派发状态。私有验证与冷备位于 `~/.local/state/dot-worker-queue-check-20261127-dwdg0i9p/`。

## Worker 队列恢复与异常退出修复（2026-11-26 晚）

19:53:24（UTC+8），系统级 `happy-automation-worker.service` 报出 `QUEUE_CORRUPT`。运行中的发送任务回写队列时产生未处理的 Promise 拒绝，受管 daemon 清理后以 0 退出，systemd 的 `Restart=on-failure` 因此未触发。Control 的 Worker 在线窗口随后到期，原请求及结果查询返回 503。现场日志使用 `journalctl -u happy-automation-worker.service` 查询。

- 已保全原密文与密钥。在隔离副本定位到一位差异并以原 AES-GCM 标签认证，再用 15:42 冷备核对唯一未通过任务指纹的旧终态记录，仅恢复其正文。恢复后的 1,213 条任务、201 个工作区通过新旧两版 Worker 的全量校验。20:57:11 原服务重新连接，A、B 由原队列继续执行，C 由原回执收齐结果。差异产生在哪一层仍未确定。
- 已发布 Worker `06974a134`。调度器从异步工作启动时起处理拒绝，受管 daemon 遇到未处理异常时清理并以失败码退出。生产切换后 26 个会话进程身份通过核对，1,214 条原回执均可读，Control 连续收到签名轮询。独立维护目录为 `/var/lib/happy-automation-maintenance/queue-exit-06974a134/`，运行证据在 `~/.local/state/happy-worker-queue-exit-06974a134.5D8wGfPv/`，故障脱敏日志及恢复比对在 `~/.local/state/dot-worker-incident-20261126-cKQGeK/`。

## Dot 创建回执与 Worker 交接（2026-11-26）

Control 镜像和 WSL Worker 专用 CLI 均已发布个人 main 的 `c1cd16351`，配套 TestLoop 宿主为 `e8aa300`。本次升级增加转交耗时审计、子进程启动证明与迟到注册回执。手机沿用现有协议，iOS 无需 OTA。已从 Expo 回读 Preview 的 runtime `21`，更新组为 `e6dce192-767b-4fe2-949d-f673dfe4bc46`。真机加载未验证。

- Control 实际镜像为 `sha256:973a3e1b8dee8271aac4232705e6acb7a7b9964523bd9957f72880af462f9388`。冷备核对 776 个文件。回环 readyz 与代理兼容性入口均返回 200，匿名 MCP 返回 401。切换后收到签名 Worker 轮询。Nginx 和 Relay 的容器身份及启动时间保持一致。
- Worker 固定包为 `~/.local/share/happy-automation/releases/bound-create-c1cd16351`，新主进程 `3821320`、进程启动标识 `1856088`。在保留 20 个会话进程的维护模式下切换，独立维护单元退出 0，Worker 连接到新 Control。原两项作业的请求、会话与已发送证据一致，其中一项在切换前已完成。核查了 2,050 个冷备文件及原版读取器的兼容性。
- Control 切换证明和回退入口在 `~/.local/state/happy-control-release-c1cd16351.idYMsr/`。Worker 验证记录在 `~/.local/state/happy-worker-evidence-c1cd16351.d8lGgx7N/`，系统维护和回退脚本在 `/var/lib/happy-automation-maintenance/bound-create-c1cd16351/`。业务验收与宿主记录见 [TestLoop 发布说明](https://github.com/prophetw/testLoop/blob/main/DEPLOY.md)。
- 实际测试 Dot 在已授权项目上完成一次创建、发送和结果回收。按原 ID 查询到 confirmed 创建和同会话的 completed 执行，执行会话有一条匹配输入和一个结束轮次，仓库状态指纹一致。Worker 接单和有效回报的阶段耗时可在生产 Control 审计中查到。

## Codex 模型与推理强度同步（2026-11-19，Preview prophet iOS 热更）

19:38（UTC+8）将个人 `@prophetwayen/happy` 的 `preview` channel 切到独立分支 `preview-prophet`，分支 ID 为 `01a1f396-f844-7e92-a6d4-5820de520bd9`。`Happy (preview)` 的 iOS bundle ID 为 `com.prophetwayen.happy.preview`，已核验内部构建为 `1.8.0 (4)` 和 `1.7.0 (1、3)`，使用 runtime `21`。`production` 保持指向原 `preview` 分支，分支 ID 为 `01a032d2-3992-7a93-8b29-055bacb97671`。

在 iOS 在服基线 `40e907bdc` 上合入 `853f592b4` 的四个 App 文件，复用候选 `0cf0f2d0f7d52a2aef3f763bd43c4b58b62c9e6c` 的 Hermes 包，仅发布 iOS runtime `21`。切换前按更新 ID 下载验证，切换后以 `preview` 和 `production` 原生请求参数回读。Preview iOS 启动包 SHA-256 为 `7ab7bb6aebb5adce5c8c6e8cad9ab2106e5b525c57b06ab12a20ff0046f602ac`。曾加载前一更新的 Preview 请求也返回新 manifest。真机加载未验证。[iOS 更新组](https://expo.dev/accounts/prophetwayen/projects/happy/updates/455216e6-839e-4f49-a2d0-71fa45437224)

| 渠道与平台（runtime `21`） | 切换后实际更新 ID | 版本 |
| --- | --- | --- |
| `preview` iOS | `01a1f399-37f7-7c10-9644-8387e0145413` | `0cf0f2d0f` |
| `production` iOS | `01a1f14d-1850-70e3-b627-9c861cd3f8d0` | 原组 `b4498665-755c-46b8-91f1-723cf665f3af` |
| `preview` Android | `01a1f397-614d-7e31-8b0c-01c73419a05b` | `8ca54cde9` 的现有包，启动包及 612 项资源哈希相同 |
| `production` Android | `01a1d2da-e9d5-7bab-ab61-2ff5aede7b44` | 原组 `fd277973-51d7-40e4-aaa4-a76334af1fcb` |

原分支的 92 个更新组均为 runtime `21`。两渠道的 iOS 和 Android 对抽查的 runtime `20`、`22` 在切换前后均返回 HTTP `204`。原 iOS 更新另复制在专用分支的 `832bcd7f-bcdb-4b9b-a109-e6fae965c51c` 组，启动包及 605 项资源哈希相同。

需要恢复服务端原路由时，可将 `preview` channel 指回 `preview` 分支。需要替换已经缓存候选的 iOS 客户端时，保持 Preview 在专用分支，从 `832bcd7f-bcdb-4b9b-a109-e6fae965c51c` 组向 `preview-prophet` 重发 iOS 更新并回读两个渠道。发布和回退证据保存在 `~/.local/state/happy-ios-codex-mode-853f592b4.0VB1nwOV/preview-release.bEluWUI8/release-verification.json`。

## Codex 派活模型与推理强度同步（2026-11-19，Worker 和 8989 已更新）

Worker 使用个人 `fork/main` 提交 `853f592b4d16d78bcedfd40bcaace35f55fb0461` 的固定产物 `codex-session-mode-853f592b4`。独立维护单元 `happy-automation-maintenance-codex-session-mode-853f592b4.service` 成功退出，新 Worker PID 为 `3056137`，签名轮询和原授权的 `happy_options` 均成功。26 个原会话进程根身份保持，1231 个停写冷备文件和 682 个发布文件通过摘要校验。发布后排队、整机独占和未确认占用均为零。

8989 在原工作树 `/home/dev/code/happy-dev-8989-20261113` 保留现场基线 `4cf1ec2c7`，应用目标提交的 4 个 Web 文件后切换到 `27247be1132afc52f43b8088f27cc45b5644f11d`。实际监听进程 PID 为 `3065747`，浏览器与服务端回读的入口 bundle SHA-256 均为 `1fd1e4609bbe66c989a0808c96d0b2764a3e1e084173ce3232e7c9ce0e61d04c`。既有 Dot 回执恢复模块仍在产物中。

使用现有授权通过 `happy_create_task` 创建一份独立只读测试会话。显式目标 `gpt-6.2-sol / max` 与 Worker、daemon 记录、新 CLI argv、Relay `modelMode` / `effortLevel` 和 8989 首屏一致。从网页发送一次最小测试消息，Codex `0.170.0` 的原生 `turn_context` 记为 `gpt-6.2-sol / max`，该轮完成且回显匹配。浏览器页面、Console 和非预期 HTTP 错误均为零。测试进程随后经原授权入口停止。

前版 Worker 产物 `codex-defaults-da90be0aa` 保留。Worker 冷备与回退入口位于 `/var/lib/happy-automation-maintenance/codex-session-mode-853f592b4/`，其中 `rollback-release.py --launch` 由独立单元只撤销本次入口。8989 的旧 bundle、启动配置哈希和核验记录保存在私有证据目录 `~/.local/state/happy-codex-mode-release-853f592b4.sb3ODdZL/`。同目录的 `host/launch.py --web-rollback-launch` 通过已核验的 WSL 宿主入口恢复前版。两项回退入口均已准备，本次上线无需执行回退。

## Dot 自动核对连接状态修正（2026-11-19，8989 已更新）

用户验收发现「E2E 独立测试 Dot」仍显示等待回执。现场只读核对最新清空编号 `301be5c9-86c0-488f-a85a-8d6686127d08` 为 applied，App 快照校验通过。恢复逻辑误用了语音通话的 `realtimeStatus`，没有开启语音时不会自动核对。Happy `364e4bcf6` 改用现有 Relay `socketStatus`，重连、返回页面和定时核对均使用该连接状态。

8989 现有发布工作树已应用该提交，当前为 `4cf1ec2c7`。Metro 自动加载新文件，实际返回的 hook 模块包含 `useSocketStatus`，源码逐字节与 main 修复一致。原 8989 进程 PID 3133125 持续提供服务。此前 Web 回退脚本绑定 `fc1e053d7`，执行它之前须先在干净的发布工作树撤回本次提交至该基线。

65 项定向测试和 App 类型检查通过，新增两个回归在修复前失败。8989 实际页面与临时账号、Relay 的 10 项 Chromium 验收通过，未开启语音时丢清空回包、返回工作台，原加密请求自动结算，清空写 RPC 仍为一次。报告为 `~/.local/state/dot-receipts-8989-20261119/candidate-test/.e2e-artifacts/dots-workspace-read/2026-11-19T06-00-00-376Z/report.json`，页面、Console 和非预期请求错误为空。第一次夹具因发布工作树缺 CLI 测试产物失败，复用主仓 CLI 后通过。PGlite 空响应仅发生于夹具清理信号后。用户已打开标签页的实际恢复仍待验收。

## Dot 清空回执恢复（2026-11-19，Happy Web 8989 已发布）

12:17（UTC+8）切换实际监听 8989 的 `happy-dev-8989.service`。它从 `/home/dev/code/happy-dev-8989-20261113` 提供 Expo Web。在该工作树原基线 `c2fd2e715` 上只应用个人 main 的 `beb4b254e`，得到 `fc1e053d7`，12 个变更文件逐一与修复提交比对一致。配套 TestLoop 宿主版本为 `6f7eeb9`。本次发布范围为该宿主与 8989。

8989 实际页面连接隔离的临时账号、加密 Relay 与测试 Dot，9 项浏览器验收通过。故意丢弃清空回包后，页面通过原请求编号查得回执并打开新会话，清空只执行一次。另有 10 项候选版浏览器检查通过，覆盖 A 等待回执时仍可编辑、保存、清空 B，以及刷新后恢复旧请求。

| 验收场景 | 截图 |
| --- | --- |
| 8989 恢复到测试 Dot 的新会话 | [查看截图](http://100.116.89.36:3210/img-bed/images/e5a5333e-b31c-48b6-9625-4880af47514c.png) |

本机证据根为 `~/.local/state/dot-receipts-8989-20261119/`。Web 版本与模块核验见 `web/activation.json`，浏览器报告在 `candidate-test/.e2e-artifacts/dots-workspace-read/2026-11-19T04-18-35-127Z/report.json`。回退 8989 使用证据根的 `host/launch.py --web-rollback-launch`，通过已核验的 WSL 宿主入口执行。

## Codex 派活默认模型与强度（2026-11-19，Worker 已部署）

10:28:25（UTC+8）独立维护单元将 `happy-automation-worker.service` 切换到 `~/.local/share/happy-automation/releases/codex-defaults-da90be0aa`，来源为当次 fetch 一致、工作树干净的个人 `main` 提交 `da90be0aa6232a0f19f9affb98fd16a526f11fa4`。MainPID、daemon state 与锁均为 2021337，维护单元退出 0，Worker 签名轮询返回 connected，`NRestarts=0`。

经 TestLoop 原「Dot 自研」授权入口只读回查，`happy_options` 返回 Codex `defaultModel=gpt-6.2-sol`、`defaultEffort=max`、`defaultPermissionMode=default`，目标模型和强度均在支持列表中。新建执行会话逐项采用默认值，显式选择继续优先；已创建的 Codex 会话在后续派发复核时沿用创建时的模型与强度。CLI 和共享包构建、CLI 产物依赖内联检查及 88 项定向测试通过，隔离测试捕获四种传参组合的实际启动参数。本次真实模型测试任务数为 0。

切换时核验 11 个既有会话根进程，原 PID、启动标识与 cgroup 一致。682 个产物文件和停写冷备的 1154 个文件均通过摘要检查。后续队列快照为 running 1、completed 612、cancelled 16、failed 11，较切换前一项运行任务完成；整机排他、等待和归属不明均为 0，原权限配置与并发策略通过核对。

构建出现 MCP 依赖内联与未使用导入提示，产物身份预检和在线加载通过。私有验证记录位于 `~/.local/state/happy-codex-defaults-20261119/`，冷备与切换记录位于 `/var/lib/happy-automation-maintenance/codex-defaults-da90be0aa/`，其中 `rollback-release.py --launch` 可通过独立维护单元撤回本次 Worker 入口。

## 最近项目任务工作区清理（2026-11-19，Web / iOS Preview 已发布）

修复提交 `7ccc329db` 由干净、与当次 `fork/main` 一致的 `40e907bdc76be0158bc948927e76b1862e600d7d` 发布。最近项目会过滤已保存和由旧会话回填的 Happy Control 任务工作树路径。可识别来源项目的会话仍使用来源路径。App 类型检查、changelog 一致性和 100 项定向测试通过。

- 线上 Web 原地切换静态入口。本机、Tailscale 和公网回读的首页 SHA256 均为 `5036d0f730d0c732504c012b6aec62df42b1840cfe8e0fc1ba77cf9a946907d4`，引用的三个启动 JS 逐字节与导出一致。真实账号的项目搜索可找到普通项目，搜索历史任务编号返回空，页面、Console 和请求错误数为零。
- 个人 `@prophetwayen/happy` 的 iOS Preview OTA 使用 runtime 21，更新 ID 为 `01a1f14d-1850-70e3-b627-9c861cd3f8d0`。现有 `preview` 与 `production` 映射同一分支，两边实际 manifest 和启动包均核对通过。启动包 SHA256 为 `eb0a6d2c5e606cb99632df8028b8a9eb2ef24599fe1dc4baebc55e2e517b0d69`。iPhone 真机加载未验证。[EAS 更新组](https://expo.dev/accounts/prophetwayen/projects/happy/updates/b4498665-755c-46b8-91f1-723cf665f3af)
- 两端发布核验后，通过版本校验更新账号的 `recentProjects`。从 81 条中移除 37 条任务工作树历史，保留其余 44 条。写入后逐字段核对通过，延迟回读版本 2888 仍为 44 条，其中任务工作树历史为 0。清理前加密备份保存在 `~/.local/state/happy-recent-projects-backups/20261119T005945689793Z-settings-v2887.json`。

私有证据在 `~/.local/state/happy-recent-projects-release-20261119.Y7Q6qis7`。Web 旧版保存在 `previous-web/`，回退预检通过。Web 候选包曾因 Metro 缓存携带旧提交标记被预检拒绝，隔离缓存重建后才切换。EAS 上传连接中断后自动重试成功。匿名浏览器等待渲染后复验通过，首次检查结果另存。

## Happy Dot 重启后派发恢复（2026-11-19，WSL Worker 已部署）

11 月 19 日 07:20（UTC+8）WSL 启动。07:21:54 至 07:26:07，受管 Worker 连续 9 次在认证读取 Relay 机器记录时遇到 `ECONNRESET`，每次退出都释放了 Happy home。07:26:33，旧版普通 daemon（PID 82549）在重试间隙取得该目录，已授权的 Dot 随即无法找到执行端。07:43:03 受管 Worker 重新连接时，systemd 已累计重启 41 次。

部署了个人 `fork/main` 的三个修复。提交 `9534c0724` 调整开机顺序，原子发布兼容旧 CLI 的 PID 锁，并让受管 Worker 在 Relay 暂不可达时持锁等待。`e9e537b50` 将账号核验纳入同一启动阶段，两项认证都成功后才开放本地会话操作并连接 Relay。隔离测试还复现了原版在账号读取断线后留下失效 PID 锁的情况。`c540d3ed9` 修正了会话恢复后的调度检查，既有队列记录继续使用原 turn 和请求 ID，本机进程归属通过当前 daemon 的启动记录与 Linux 进程身份核验。

08:47:23 最终切换到 `~/.local/share/happy-automation/releases/boot-identity-e9e537b50`。独立维护单元退出 0，Worker 已启用开机启动。MainPID、daemon state 与锁均为 938262，`NRestarts=0`，签名轮询持续返回 connected。最终切换保留 7 个在线会话根进程，冷备 1137 个文件通过摘要校验。340 份原会话密钥、630 条原任务的请求、会话、指纹和派发证据均通过核对。第一次交接后曾出现 4 个误占整机的历史任务，其中 2 个在修复前自然完成，仍保留完成时的资源快照。08:48 线上快照为整机排他 0、等待 0、归属不明 0，项目并发上限仍为 2。

原「Dot 自研」连接的 `happy_options` 与全部 4 个已授权连接都已验证。使用原 `testLoop` 授权新建独立只读验收任务，工作项 `55b92feb13f1c07af5324ddaf4bed587e13a8dec977685dabb0f5a07e56d4f39` 经过正常排队后派发一次，Codex 返回指定标记，结果为 completed。第一次验收脚本因密集轮询收到 HTTP 429，随后按原请求 ID 回查。最终版本再次读到同一条创建回执、结果和已停止的进程。验收工作树已登记为无变更，常规操作员因进程可见性不足保留工作树。原先登记前被拒绝的业务请求未重发。[验收会话](https://desktop-8ut4p0p.taild92624.ts.net/happy/session/cmwmt3jap02kwuf16he3iirah)

最终发布包在隔离环境中经过开机竞态验收。真实旧 CLI 在机器读取断线时尝试启动，随后账号读取断线并返回 503。原 Worker 保持同一 PID 和锁，Relay 恢复后其 Ed25519 签名轮询通过校验，停止后释放本地状态。另有机器与账号拒绝认证的隔离验收、29 项 CLI 定向测试、47 项调度与进程证明测试、1 项系统启动规则测试及 CLI 构建通过。宿主有在线会话，本次未实际重启整台 WSL。

宿主证据在 `~/.local/state/happy-worker-boot-20261119/`。最终切换和冷备在 `/var/lib/happy-automation-maintenance/boot-identity-e9e537b50/`。该目录的 `rollback-release.py --launch` 可独立撤回最后一次 Worker 入口。前两次切换分别保留在同级的 `boot-sessions-c540d3ed9` 和 `boot-owner-9534c0724`。

## Claude 模式切换与恢复修复（2026-11-18，全局 CLI / Worker 已切换）

修复提交 `205d92842d81b316f53a975ee9f6abd8f8324603` 已普通推送个人 `fork/main`。两处行为为：模式切换时显式关闭旧 Claude Query，避免 `pending` 消息卡住；按“已实际投递给 Claude”的本地游标恢复未执行输入，旧版本无游标会话仍跳过历史，避免重放旧指令。

从当次 fetch 一致、工作树干净的个人 `main` 复用已通过构建和定向测试的产物，两个不可变 release 各 681 个文件：

- 全局 CLI：`/home/dev/.local/share/happy-releases/stack-20261118-205d92842-claude-resume`，`~/.local/bin/happy` 已指向该栈。
- Worker：`/home/dev/.local/share/happy-automation/releases/claude-resume-205d92842`，实际 `ExecStart` 与进程参数已核对。新 Worker PID `3808946`，active/running、`NRestarts=0`，本地 `/status` 为 `connected=true`，机器 ID 保持。

切换使用既有发布协调器和独立维护单元 `happy-automation-maintenance-claude-resume-205d92842.service`，dry-run 核验 28 个现有 drop-in、注册配置、当前 InvocationID 和固定产物后执行。维护单元 `Result=success`、`ExecMainStatus=0`；停写冷备 1106 个文件逐项校验通过，注册配置未改，6 个原会话进程根全部保持，`changedOriginalSessionPIDs=[]`。旧全局栈 `stack-20261118-c2fd2e715-attachment-download` 与原 Worker release 保留；显式 Worker 回退入口为 `/var/lib/happy-automation-maintenance/claude-resume-205d92842/rollback-release.py --launch`，只撤销本次入口并保留当前数据。

验证：核心 6 文件 120 项测试、相关插件/resume/daemon 环境 26 项测试通过，CLI 构建和 TypeScript 检查通过。额外 `run.resume.test.ts` 整组初始化失败已在修改前 `HEAD` 的隔离副本复现，属于既有问题，未计入本次通过项。发布前后队列均有同一个真实存活的全局运行任务，未停止或重派；`waiting=[]`、`uncertain=[]`，没有新增不明占用。未新派付费模型任务，未做真实新消息、手机或真机 E2E。已有会话进程继续运行原 release，新启动会话才使用新代码。未切换 Dot producer、Control、Relay、Web 或 OTA。

`happy --version` 打印 1.2.5 后因继承句柄未退出，未把该命令记作验收；已清理本次产生的孙进程，实际版本入口改由符号链接、进程参数、daemon state 和新代码标记核验。

## Dot 派发恢复与 Worker 开机修复（2026-11-18，宿主已部署）

09:34（UTC+8）WSL 启动后，Worker 连续三次启动失败，触发 systemd 启动限流。09:35 普通 CLI 检出已退出的 daemon PID，清理旧状态后启动普通 daemon。用线上同版本 Worker 和隔离的旧 state、PID 锁可复现 `AUTOMATION_DAEMON_ALREADY_PRESENT`。恢复前，4 个已授权执行连接均返回 `WORKER_UNAVAILABLE / not_sent`。19:15:31 独立维护单元 `happy-automation-maintenance-dot-worker-20261118.service` 完成交接，接回原机器和已有授权。Worker PID 1363474，运行包为 `attachment-relay-631baefe9`。下方 16:23 条目的普通 daemon 已于本次交接退出。

切换时 8 个原会话进程的 PID、启动标记和 cgroup 一致。冷备 1077 个文件逐项通过摘要校验。用密钥与账本对照确认，原 336 份会话密钥和原 593 个任务的请求、会话、指纹及派发证据均保持。第一次只读派发验收因两份交接会话被调度器判为整机独占而超时，已停止该测试会话。用切换前的启动档案、冷备与当前进程身份复核两份会话，通过部署版 `happy-session-process-proof.mjs --record-verified` 登记后，调度器恢复按工作目录分配资源。

19:21 使用「Dot 自研」现有授权创建独立只读 Codex 会话并派发一轮。回执为 `executionDispatched=true`，模型返回预期随机校验串，结果为 `completed`，随后确认测试进程已停止。19:28 从「Dot 自研」的托管工具入口回查 `happy_options` 成功，4 个执行连接各返回 3 个可用 agent，队列回查为 0 个整机独占、0 个等待、0 个未确认阻塞。原业务请求重放数为 0。两个验收 worktree 已通过正式工作区入口登记为无改动。该入口无法核验所有进程的占用，目录仍保留。

开机修复源为 `bc5d46c5c`。宿主已安装 `/etc/tmpfiles.d/happy-automation-worker.conf` 和 `/etc/systemd/system/happy-automation-worker.service.d/50-boot-recovery.conf`。早期开机清理旧 state 和锁，Worker 在 tmpfiles 和 Docker 之后启动，依赖未就绪时每 30 秒重试。加载配置前后的 Worker PID、调用实例与锁 inode 一致。临时根目录验证了日常清理保留活锁、开机清理保留会话数据。独立 systemd 验收单元前三次模拟依赖未就绪，第四次成功，验收后已停止该单元。生产 WSL 整机重启未验证。

维护冷备、配置安装记录和配置回退脚本保存在 `/var/lib/happy-automation-maintenance/dot-worker-boot-20261118/`。同目录 `boot-policy.py --rollback` 逐项校验并撤下本次两份启动配置。派发回执与系统演练记录位于 TestLoop `.e2e-artifacts/dot-worker-boot-20261118/`。常规部署与回查步骤见[服务更新指南](docs/features/dot-parallel-tasks.md#happy-dot-服务更新指南)。

## 附件下载修复部署（2026-11-18，全局 CLI / daemon 已切换）

`631baefe9 fix(cli): download local attachments through the active relay` 修复的是 CLI 侧附件下载：Relay 通过 `PUBLIC_URL` 宣告 `https://szsp.suitbim.com.cn:7100/home-relay`，旧 CLI 只在 `downloadUrl.startsWith(serverUrl)` 时附带 Bearer，实际 GET 返回 401，用户图片消息只剩文字。8989 开发 Web 已是 `c2fd2e715`，上传成功且 Relay 已落盘，不是 Web 部署旧。

从当次 fetch 与 `fork/main` 一致、工作树干净的个人 `main` `c2fd2e7153186db9d48179650cc56281cb7f1499` 构建 happy-cli / happy-agent / happy-wire，产物位于 `/home/dev/.local/share/happy-releases/stack-20261118-c2fd2e715-attachment-download`（manifest 674 个文件，依赖经符号链接复用 `/home/dev/code/happy/node_modules`）。`~/.local/bin/happy` 已指向新栈；旧栈 `stack-20261117-cb11f3ba-sqlite-receipts` 原样保留，回退只需重指链接并显式重启 daemon。

16:23:25（UTC+8）由独立进程 `setsid` 脚本执行显式停启：新 daemon PID 3901966，实际入口为新栈 `dist/index.mjs`，启动时间晚于构建 mtime；machine-alive 已连接并发布 dsh 模型目录。验证：`apiSession.test.ts` 47 项通过；同一附件 `request-download` 200，无 Bearer 的 GET 401（复现原失败），带 Bearer 的 GET 200 并返回 24543 字节原文。

现有会话进程不会因 daemon 重启更换代码，本会话仍运行旧栈；新会话由新 daemon 从新栈 spawn。新会话图片发送、手机与 Web 双端仍未做真实 E2E。

## Dot 模型目录刷新（2026-11-18，宿主已部署）

Happy `5fb154905957ac2964d9063a6f0dde5d41129247` 与 TestLoop `8344dcd21d63717f5b26e0bee1c3af8e8b1faaa7` 从当次 fetch 一致的个人 `main` 构建。5 个 Dot 的实际 producer 已切换到 `/home/dev/.local/share/happy-releases/model-catalog-20261118-5fb154905/packages/happy-cli/bin/stream-hosted-dot.mjs`。现有 lifecycle 与 inputAuthority 模块仍由 `bc558206` 提供。

08:45:58（UTC+8）独立维护单元 `dot-model-catalog-20261118-attempt3.service` 完成并退出 0。宿主自动刷新目录后，线上加密工作台 RPC 返回 10 个模型，包含 `gpt-6.2-sol` 与 `gpt-6.2-astra`。定向测试 55 项及隔离 Chromium 4 项通过，隔离 Codex 完成一轮 `gpt-6.2-sol / high` 真实推理。线上验收为只读回查，正式账号上的模型切换未验证。

本次范围为 TestLoop 和 Happy Dot producer。配套冷备、回退预检、前两次维护失败及恢复记录见 TestLoop `DEPLOY.md` 和私有证据 `~/.local/state/dot-model-catalog-release-20261118/`。

## Dot 对话内记忆提示（2026-11-17，producer / Web 已部署，部分验证）

固定发布源 `e10927bb754afb2a036be627b3890a382e2a0802` 已普通推送个人 `fork/main`，从干净 release 构建；后续 `bc558206` 未纳入。5 个 Dot producer 实际进程均运行 `/home/dev/.local/share/happy-releases/memory-visibility-20261117-e10927bb/packages/happy-cli/bin/stream-hosted-dot.mjs`，全局 CLI/daemon、Control、Relay、Worker 和既有 lifecycle/inputAuthority 未切换。宿主为 TestLoop `b87c3af`，最终 activation verified，原输入输出、权限、记忆和 13 个 gateway 保持。

`/home/dev/code/happy-local/web` 已更新同源的对话内记忆提示：召回默认折叠，显示真实命中/空结果/失败，详情复用现有观察、编辑和忘记。新首页 SHA256 `565e4d8c55295f6b74e8be43a0f155204db11235f6853cdd50dd8c5b84e55961`；本机、Tailscale、公网三入口及 6 个入口 JS 一致，匿名手机尺寸浏览器 `errors=[]`。完整旧 Web 保存在 `~/.local/state/dot-memory-visibility-release-20261117/app/previous-web`，旧 hash 资源和回退入口保留。未发布 OTA、Android、新原生包或 8989。

发布源 App 类型检查、changelog 一致性及 8 文件 189 项测试通过；待发布静态产物的隔离记忆闭环 8/8 通过。实际加密 Relay RPC、生产现有记忆只读召回及宿主/Web 回退预检均通过，业务写入、消息发送、模型调用均为 0。真实模型语义、真实账号业务写入、手机原生端和长期运行未验证。维护失败与恢复、最终 activation、冷备及 Web 证据见 TestLoop `DEPLOY.md` 和私有根 `~/.local/state/dot-memory-visibility-release-20261117/`。

## Dot 更新后共享排他资源阻塞（2026-11-17，已恢复并部署）

本次查到会话 `cmw03esy5548zmy1dufoiyb8s` 的历史 turn 被当作整机排他占用；会话记录已超过 14 天并被清理，CLI 返回 unknown，队列一直保留资源。原 11-07 迁移备份中可核对其 daemon 启动记录、machineID、PID 3765695；savedAt 早于本次开机，当前 PID 与进程组均 ESRCH。14:44（UTC+8）通过正式 TaskQueue 事务重新核验原身份，将该历史占用归约为 failed/execution_stopped；未删除记录、修改资源或重发请求。随后“Dot 自研”原请求进入 running，seq=27215、原 session 保持；“三维图形开发源码”仍有真实同目录占用，回执已变为“同一工作目录正在被其他任务使用”。

源码修复独立保留最小进程核验记录，支持旧 CLI 继续写入，并让 Worker 在旧密钥不可用时仍可向绑定机器核验停止，见[运行契约与更新指南](docs/features/dot-parallel-tasks.md#happy-dot-服务更新指南)。未改调度并发配置、放宽 unknown 或执行取消。

功能源 `226a87621307d9a5e20315d6f81a66e3eeaf4343` 已推送个人 `fork/main`，当次 fetch 与干净 main clone 一致，复用逐文件核验过的相同源码构建产物。15:08:14（UTC+8）由独立维护单元 `happy-automation-maintenance-session-process-20261117-226a8762.service` 切换 Worker 至 `/home/dev/.local/share/happy-automation/releases/session-process-20261117-226a8762`；新 PID 2098979，active/running、NRestarts=0、Control connected，维护单元 success/0。42 个原会话根的 PID/startTicks/cgroup 不变；注册配置、308 份会话密钥和 512 条原任务/request/session/派发证据均保持，305 份进程档案用部署版 reader 逐项核验。更新前后只读队列检查均无整机排他、排队或不明阻塞，原 2 个运行任务继续；没有为验收新派模型任务。

仅切 Worker；TestLoop scanner/recovery PID 1274229/1281972 保持，producer、Control、Relay、Web/OTA 未发布或重启。全局共享规则和本仓 AGENTS.md 已改为允许仅本任务文件的 commit 与普通 push，部署/商店等额外权限不随之扩大。

冷备位于 `/var/lib/happy-automation-maintenance/session-process-20261117-226a8762/after-stop-1024255/`，685 个文件摘要复核通过，包含机器密文/密钥、Worker journal/receipts 和会话注册表。本次进程档案是在新 Worker 首次启动后生成，后续维护必须一并备份 `sessions.json.processes/`。显式回退入口为同根的 `rollback-release.py --launch`，通过已核验的 PowerShell→Ubuntu-22.04 root 入口启动；它核对当前 owner/入口、保存最新备份、验证旧 V2 reader，再只撤销本次 drop-in，保留当前账本、档案和 worktree。回退脚本已准备，实际回退未执行。

验证：新增两处回归先红后绿；CLI 四文件 55 项、agent proof/restart 两文件 18 项通过，另有 parallel/project 两文件 35 项通过（不重复累计 proof 套件）。两包类型检查、agent/CLI pkgroll 和 CLI 内联依赖检查通过；最终 CLI bundle 在两个全新 Node 进程间验证旧格式覆写后仍能读取进程证据且不保留密钥。构建有既有 bin/空声明 chunk 与依赖内联警告；构建产物探针最初两次错误使用内部导出名，按实际 bundle namespace 修正后通过，不把探针失败记作产品通过。

TestLoop 隔离 Chromium 的原等待→恢复→完成七组检查通过，页面/Console/非预期 HTTP 错误为空，真实付费模型调用为 0。该浏览器使用执行端夹具，不代替真实账号页面或 Worker 新版上线验收。

| 隔离验收节点 | 截图 |
| --- | --- |
| 资源恢复后原任务完成 | [查看](http://100.116.89.36:3210/img-bed/images/11f330be-09cd-432f-b0f7-d3d7cd87c4d9.png) |

私有证据 `/home/dev/.local/state/happy-dot-resource-repair-20261117/` 包含修复前快照、身份与开机证据、受限事务脚本、回归/构建日志、产物清单、`deploy/activation.json`、备份/档案复核及更新前后队列报告；浏览器在 TestLoop `.e2e-artifacts/dot-autonomous/2026-11-17T06-44-17-942Z/`。前轮宿主通道曾返回 `0x8007274c`，本轮重试恢复并核对 machine-id 后完成部署；没有重启 WSL，原失败记录保留。已验证一次真实更新重启；长期运行、真实账号页面/真机和所有未知进程故障均未验证，不能据此保证所有 resource-wait 都消失。

## Happy Dot 交互减法（2026-11-17，Web / iOS OTA 已发布）

功能提交 `5f384e3dd45f0c33342dd547751110fd2a0ca07f` 已普通推送个人 `fork/main`，发布前已保留当前主线的图片输入与流式存储等增量。Web / OTA 从当次 fetch 一致、干净的独立 main clone 构建，源目录为 `~/.local/state/dot-interaction-release-20261117/app/source`。本版常用入口收为对话／工作／记忆，记忆表单直接调用已认证工作台加密 RPC，托管工具预览提供一次确认按钮；原授权及未知写入不重放的边界保持。

- Web 已更新 `/home/dev/code/happy-local/web`。本机、[Tailscale](https://desktop-8ut4p0p.taild92624.ts.net/happy/)和[公网](https://szsp.suitbim.com.cn:7100/happy/)首页 SHA256 均为 `ff59eb93ef6b431d6433878d0232d55119fbfee293a896077d6c186b0cb47747`；三个入口 JS 经实际网关逐字节核对，完整发布文件及 gzip 校验通过。保留旧 hash 资源与原挂载目录，没有重启 Relay / gateway。手机尺寸正式匿名首页和 Dots 账号／服务器提示浏览器 errors=[]；开发端口 8989 未更新。
- 个人 `@prophetwayen/happy` preview iOS OTA：[更新组 `77596586-c8c6-4aa3-ab51-9cc972b7c13f`](https://expo.dev/accounts/prophetwayen/projects/happy/updates/77596586-c8c6-4aa3-ab51-9cc972b7c13f)，update `01a1e81d-8572-70a7-b708-abc074347cbd`，14:06:51（UTC+8）创建，runtime 21，environment preview，源 `5f384e3dd`。update:list/view 和 preview / production 实际 manifest 均指向该版本；实际下载启动包 10,320,284 字节、SHA256 `30c93198bd9905ce41a380981d81dbcbdb32703fb9bca43d678b1dc9d223012d` 与本地 iOS 导出一致。保留两个 channel 同指 preview branch 的现有映射。未发布 Android、npm 或新原生安装包，真机加载未验证。
- 配套 TestLoop 源 `975264ac1cf5e662125abe01b511f7c1c1d2f891` 已推送并部署至 `interaction-20261117-975264a`。14:05（UTC+8）只读核验 5 个 Dot 均 ready/error=null、pending/未 ACK 输出为 0，原 session/thread/epoch、486 条输入、77,493 条原输出、记忆与授权保持；维护后新增 5 条输出。scanner / recovery PID 1274229 / 1281972，NRestarts=0，13 个网关使用新宿主，62 个受保护进程身份不变。此前 stream producer、生命周期与授权 reader 沿用原版；没有迁移存储或重派业务。health 仅保留原三项 attention。

验证：最终 App 源类型检查及 8 文件 169 项定向测试通过；配套宿主类型、记忆及工具回归通过。真实 Chromium 隔离交互 11 组通过，覆盖直接保存、作用域、未知回包原 ID 重试、冲突草稿恢复、切 Dot 隔离、三入口和单次工具确认。发布后实际账号绑定的加密 Relay RPC 可读取工作台和 5 个 Dot，新增记忆接口对无效请求正常拒绝；线上没有合法记忆写入、测试业务消息或真实模型调用。真实账号浏览器写入、iOS 真机和长期运行仍未验证。

证据根 `~/.local/state/dot-interaction-release-20261117/`，包含 `web-verified.json`、`live-rpc.json`、`app/web-publication.json`、App 导出／OTA 日志和 `host/activation.json`。Web 完整旧版本在 `app/previous-web/`；回退保持原挂载目录，原子恢复备份首页及 gzip，保留旧 hash 资源。宿主已完成官方停写冷备及 5 个 native home / 2354 文件、3 个共享记忆文件核验；回退走 `host/rollback.py` 的预检、停写、最新冷备与仅退入口流程，不用旧账本覆盖上线后数据。OTA 回退使用个人项目既有重发流程，并核对两个共享渠道。

发布期间故障如实保留：准备时磁盘满导致 clone / scanner ENOSPC，六个过期零字节 Control proof 被逐文件核验后隔离，Control 恢复 healthy，原 5 个 Dot 按原退避自然恢复；没有删业务数据或绕过认证。首次 Web 导出因隔离 clone 的 workspace 链接失败，修正 clone 本地链接后通过。首次宿主维护在生产修改前因 status 多传 epoch 被严格 schema 拒绝，修正维护脚本后 attempt2 成功；首轮记录保留在 `host/attempt-1/`。详见 TestLoop `DEPLOY.md` 同日期条目，私有冷备与原始证据不上传。

## Hosted Dot 流式存储增量提交（2026-11-17，已部署）

功能提交 `2b6cc7da782ca37067c8311cc7456d62df8c4435` 已普通推送个人 `fork/main`。
从当次 fetch 一致、干净的独立 main clone 构建，保留此前已在线使用的 SQLite 兼容层和原轮次回执修复。
运行包 `/home/dev/.local/share/happy-releases/stream-storage-20261117-2b6cc7da7`，producer Main SHA256
为 `e86a2cae81fa3fb072b54577e993c9c63b6d992798a333858151f0ce9f962e35`；happy-wire 及 serverUrl 子入口均内联。

仅更新 5 个 Dot 及新建默认的宿主 entrypoint，生命周期和输入授权 reader 保持原兼容模块。
SQLite 仍为 v1 格式，改为增量编码/写入输出及 ACK。实际为 4 个 SQLite、1 个 JSON；JSON 保留
完整快照路径，没有迁移用户数据。普通 CLI、执行 Worker、workspace owner、Control、Relay、
Hindsight、Web 和 OTA 未切换版本。接口与性能边界见[流式投递说明](docs/features/hosted-stream-performance.md)。

独立维护单元 `happy-dot-stream-storage-20261117-2b6cc7da7-attempt2.service` 成功退出 0。
输入准入暂停、写者停止后，官方冷备 API 创建并校验
`~/.local/state/happy-dot-stream-release-20261117/attempt2/cold-backup`；配套 native 冷备核验 5 个 home
的 2358 个文件，另保存当前账号 3 个共享记忆文件。通过官方 store 事务只更新代码入口，
新宿主在输入仍暂停时逐项核对通过后才恢复派发，没有用备份覆盖源数据。

11:25（UTC+8）核验：5 个 producer 均 ready/error=null，加载的源码标记及 Main 摘要匹配；
原 session/thread/epoch、478 条输入、74,103 条输出及其已确认状态逐 ID/摘要保持，无新增或重派
用户输入。各 Dot 仅新增 1 条启动期空 service 协议记录，pending/unsent 均为 0，新进程日志无新增错误。
scanner/recovery PID 为 3427195/3434735，均 active、NRestarts=0；Worker 和 workspace owner 的
PID/start/boot 保持。整体 health 仍 degraded，保留既有 `assistant_runs_need_attention`、
`assistant_conversation_needs_attention`、`assistant_happy_push_needs_attention`，不报告全局健康全绿。

复用源码一致的 263 项相关回归、CLI 类型检查和 3 个进程崩溃恢复场景；固定正式包再通过
真实 Chromium、隔离 Relay、脚本 App Server 的 7 组流程，页面/Console/非预期 HTTP/清理错误集合为空，
真实模型调用 0。隔离 Relay 在 SIGTERM 后重现既有 PGlite 关停异常，信号前无此错；边界已记录。
真实账号新模型回复、手机实际体验与长期运行未验证。

失败记录保留：首次在入口切换前因生命周期 status 误传 admission 的 epoch 字段被拒绝；接续又被
新建默认仍指向旧 P0 入口的保护检查拒绝，并自动恢复原 5 个宿主。修正操作脚本并把全部真实入口
纳入停写前预检后，attempt2 重新冷备并完成切换。原失败 unit、activation 和命令日志均保留于
`~/.local/state/happy-dot-stream-release-20261117/`，未将失败改记为成功。

回退须沿用准入暂停和停写流程，仅按 attempt2 的 `runtime-bindings-before.json` 恢复 5 个 Dot 和
新建默认的旧 entrypoint，核对旧宿主及当前最新数据后再恢复派发；旧包保留。
不得用冷备覆盖上线后的消息、任务、记忆或回执。此次更新无需客户端发版。

## 助手连接命名、原地续期与同 key 编辑（2026-11-16，已部署；本条 11-17 补记）

功能提交 `9be118dac`（连接自定义名称与重命名）、`d5e0adc87`（已批准服务授权原地续期/改范围且令牌不变、worker 队列身份租约）、`0296a2719`（范围未变时免目录重新核实，修复只改名字无法保存）。发布期间另一流程把 workspace UI `563a906a` 合入并推送 `0957e596`；最终 Web/OTA 均从当次 `fork/main` 的干净 checkout 构建，未丢弃该并发功能。并发切换期间导出的首个 OTA 组 `4c614b75-0c0b-45bb-9d73-9fda30fa9a97` 已被后续组取代，以最终组为准。

- Control：镜像 `sha256:c899e8bc90330dd14dd1b3eee38e9579f535e10ffe98bde0a83563a3f103ff06` 已切换且 healthy，`POST /connections/{id}/edit` 生效；state 停写备份在 `~/.local/state/happy-inplace-release-20261116T120338Z/control-state.tar.gz`。回滚用旧镜像 `sha256:68a6f9c138bccd5ef7140c5d43d233fed28d204c2cd9dd7cca94f28ecfbb9c4f` force-recreate，保留当前 state。
- 受信 Worker：受管切换到 `/home/dev/.local/share/happy-automation/releases/inplace-grant-edit-20261116-d5e0adc87`，PID 3798258；3 个原会话保持（`changedOriginalSessionPIDs=[]`）。冷备与计划在 `/var/lib/happy-automation-maintenance/inplace-grant-edit-20261116/`。回滚删除新增 drop-in 后 daemon-reload 并重启，即回到 `workspace-lifecycle-20261115-fad9c1c5e`；不用冷备覆盖新回执。
- Web：最终 `0296a2719` 产物已发布；本机网关、Tailscale、公网三处 index 与入口 JS 逐字节一致，gzip 正常，手机尺寸匿名页与助手连接页浏览器 errors=[]。最新发布前备份为 `web.bak-scopefix-20261116T122619Z`。
- iOS preview OTA：最终组 `301583a5-cf6c-4f11-88c1-106c248ca108`，update `01a1e454-24e1-7b95-8935-427ad6ff2e46`，runtime 21、源 `0296a2719`；preview/production 实际 manifest 均指向该组。真机下载/加载未验证；未发布 Android、原生包或 npm。
- 验证：两端类型检查、automation/rest 套件与 desktop+mobile 服务授权 E2E（含同 key 续期/缩范围/只改名保存）通过；全量套件出现的 `preparing/queued` 时序失败单独复跑通过，上一轮 CORS 断言已同步修正。目录 E2E 的 esbuild JSX loader 失败在改动前 HEAD 同样存在，未因此宣称全仓全绿。
- 未验证：未对真实授权执行续期/扩权，真机加载与真实账号页面交互未验收。

## 99.57 公网双前门（2026-11-14，已部署）

> 本节为 2026-11-14 的部署与验收记录；不代表之后的源码集成已重新部署或复验服务。

在私网 Tailscale 之上新增 99.57 公网反向代理，99.57 不运行 Happy 服务；两条前门均到本机同一 gateway / Relay：

- Tailscale：`https://desktop-8ut4p0p.taild92624.ts.net/...` → `127.0.0.1:18194`
- 公网：`https://szsp.suitbim.com.cn:7100/...` → `10.240.30.32:18194`

本机 gateway 同时监听 `127.0.0.1:18194` 与 `10.240.30.32:18194`；99.57 nginx 保留 `/home-relay/`、`/happy/`、`/happy-control/` 路径反代；Relay `RELAY_PUBLIC_URL` 改为公网；Web 切换为保留的 `bdb246abeaf6` 公网构建；Control `additionalBrowserOrigins` 增加公网 origin，并保留 Tailscale origin 进 CORS 列表。Tailscale Serve 未改。

已验证：两边 `/home-relay/health` 200、WSS 101 + Engine.IO open；`/happy/` 与 Control compatibility 200；公网 TLS / gzip；Playwright 手机尺寸首屏无 Console / Page / 失败请求；99.57 BIM 根 200；Relay 窗口内 0 4xx / 5xx；收紧白名单后用本机 CLI token 对公网与 Tailscale `/v1/account/profile` 均 200。

待办 / 限制：`10.240.30.32` 为 DHCP，需保留地址；`HAPPY_ALLOWED_ACCOUNT_IDS` 已收紧到当前账号；本机 gateway nginx 已加来源 allowlist（仅 `127.0.0.1`、`10.240.30.32`、`100.116.89.36`、`192.168.99.57`）；Windows 防火墙 99.57 专用规则仍待管理员补，命令见部署手册；手机 App 需手动切公网地址，Tailscale 可手动回退，无自动 failover；`RELAY_PUBLIC_URL` 与 Web 构建为单值；公网仍暴露 Relay / Control，Control 建议按需收回 tailnet-only。备份与回滚见 `docs/deployment.md#9957-公网双前门2026-11-14`。

## Dot 任务命名与项目分组 P0（2026-11-13，已部署）

功能提交 `8ca54cde97d3fa2917bc403dbb78fba701fa21a3` 已推送个人 `fork/main`，从最新远端 main 独立提交，未带入其他工作区改动。Control、Worker/CLI、宿主和私网 Web 已切换；固定 Worker 包 `/home/dev/.local/share/happy-automation/releases/p0-task-title-20261113`，Control 镜像 `sha256:e5532ee3e2b281e079a88a799be546aac4699e3049b0cf9d334fb743c669abbf`。真实只读任务验证标题、可信 origin、完成回执和测试会话停止；固定 Web 手机分组与线上资源核验通过。健康仅保留原三项 attention。

preview OTA 更新组 `fd277973-51d7-40e4-aaa4-a76334af1fcb`，iOS/Android 均 runtime 21；preview/production manifest 与启动包 SHA256 `2662320e09bb09ae89d07afb55273ab5de3702642e73f81c0e6157e3cf73437b` 已核对，真机加载未验证。初次项目权限及 environment 参数失败未产生更新。宿主三次失败/回退、Web base path 修正、备份和最终验收证据统一保存在 `/home/dev/.local/state/happy-dot-p0-20261113/`。详见 TestLoop DEPLOY.md 同日期条目。

桌面 Web 最终在同一项目卡内呈现主目录及从属 worktree，worktree 于主干下缩进并可独立折叠/展开，主目录不折叠；折叠标题使用 worktree 原名，任务标题仅保留在任务行，不再重复。折叠偏好保存在本机。8989 和私网 Web 均已更新，实际折叠/展开与 mobile 浏览器验收通过，未为桌面调整重新发布 OTA。

## Hosted Dot 无变化持久化跳过（2026-11-13，已部署）

功能源 `e3f67eb2a9c9735e432657a800242484d5ede10b` 已普通推送个人 main。
未改变 journal 的通知和重复输出不再触发持久化；输入接收、输出、ACK、结束与错误状态的
必要落盘保留。构建来自当次核验干净且与 fork/main 一致的独立 main clone。
沿用线上 Happy SQLite 兼容补丁，补丁 SHA256
`677d405cee63f28a8d4c6fbff17305abaa04c1c952e3c9a39097f71d277a5eb3`；
该补丁尚未合入 main，本次没有切换 storage marker、迁移或压缩数据库。

正式产物位于 `/home/dev/.local/share/happy-releases/dot-noop-20261113-e3f67eb2a`。
原受信入口 `/home/dev/.local/share/happy-releases/full-chain-20261112-e2327a617/packages/happy-cli/bin/happy-hosted-dot.mjs`
通过原子替换包装文件加载新目录的 `dist/codex/hostedDotMain.mjs`，Main SHA256 为
`fa4fdf23711d63a3bd2b8b287dc50fb831798f0837040ed04e9464045ebdd720`。
旧目录其他正式模块保持原样；本次只滚动更新四个空闲 hosted producer。

09:04（UTC+8）只读验收：四个 producer 的 PID、启动标记与新产物摘要匹配，均 ready、
pending=0、unsent=0、error=null。四个原 thread、epoch、绑定、222 条输入及 32,217 条原输出
按原 ID 逐行摘要保持，控制回执保留、游标不回退；每个 Dot 另有一条已确认的新输出。
旧 producer 及其直属原生子进程退出已核验。TestLoop assistant/recovery 与执行 Worker
维持原 PID，含业务执行根在内的 45 个受保护进程身份不变。

CLI 正式类型检查、pkgroll 构建及 68 文件 bundle 验证通过；本轮定向测试 72 项通过，
SQLite 补丁环境覆盖 90 项、生命周期测试 29 项通过。补丁环境首轮的一项失败由测试启动
目录缺少 tsx 依赖造成，正确目录复验相关 7 项通过；原失败日志保留。未发送测试业务输入、
调用真实模型或进行浏览器、整机重启与长期运行验证。

独立维护单元 `happy-dot-noop-release-20261113-attempt2.service` 已成功完成，
`RemainAfterExit=yes`、`KillMode=process`。其中仍承载三个 producer，须保留，不能作为
已结束临时任务整组清理；后续自动拉起仍由现有 TestLoop scanner 负责。
首次激活因 `hosted_storage_file_invalid` 失败并恢复旧入口，首个停止请求随后正常完成，
旧版本已重新启动后才进行第二次激活。该错误具体触发文件未确定。
第二次另遇一次 `hosted_lifecycle_stop_unconfirmed`，通过同一停止请求回执、旧进程退出
及新版本启动证据确认接管，没有重发该停止请求。两次诊断均保留。

私有证据根 `/home/dev/.local/state/dot-journal-noop-release-20261113/` 保存构建清单、
激活状态、最终逐行回查、原入口及 `attempt-1/` 失败记录。`backup/` 是经校验的四库
一致性在线备份；配置等旁文件是逐文件快照，不宣称跨文件原子冷备。回退仅在核验当前
状态与旧 reader 兼容后恢复入口并受控重启，不得用备份覆盖上线后的账本。
原两仓其他暂存/未提交改动保持，真实样本与基准报告不入 Git；全局 CLI/daemon、
执行 Worker、Control、Relay、Web 和手机版本未更新。

## 宿主授权快照竞争修复（2026-11-11，已部署）

功能源 Happy `ab205e624dbe76a24328b111bc541f0633e812f3`、TestLoop
`066cd313b59ccf9e556fce65717b1349116d6e78` 已普通推送各自个人 main。
发布来自当次 fetch 一致、干净的独立 main clone；保留最新 clear fence 和项目内部派发边界。
Happy 仅替换原受信路径的正式 authority 模块及其新 hash chunk，原 hosted producer、
全局 CLI/daemon、执行 Worker、Control、Relay、Web/OTA 保持；没有修改 Dot 配置或执行 SQLite 迁移。

宿主和恢复服务使用 `/home/dev/.local/share/testloop-releases/hosted-authority-race-20261111-066cd31`，
PID 1184793 / 1184812，均 active、NRestarts=0；九个原生网关均来自新宿主。
三 Dot ready/error=null，两个有输入历史的 thread、所有原 Relay session、epoch、
75 条输入值/状态、权限和规范记忆保持。空 inputs 的 Dot 按原 CLI 规则轮换空 thread。
14 个原执行根和 Worker（合计 15 个）PID/startTicks/cgroup 保持；125 条操作和 65 个工作项
无新增、没有换 ID 重派或取消原业务。事故 Dot 原有 hosted_relay_unavailable 在重连后清除，
这不等于原业务已经恢复或重新派发。

正式 Happy CLI 构建及内联 agent 检查通过；Happy 定向 78 项、生命周期边界 22 项，
TestLoop 合并主线后 164 项及固定构建同字节套件 148 项通过（两组有重叠，不累加）。
两仓相关类型检查通过。线上正式 authority 模块 60 次新鲜只读校验、文件哈希、服务、
原请求和受保护进程核验通过。health 仍 degraded，仅原三项 attention。未用真实任务取消/重派验收，
未验证手机、浏览器或长期负载下竞争耗尽率。

冷备 `/home/dev/.local/state/testloop-backups/hosted-authority-race-20261111` 已校验，`-extras`
保存 native homes、用户记忆与原服务文件。旧宿主和旧 authority 文件保留，回退须先停写、
验证旧 reader 可读当前状态，恢复模块和原 unit；不得用冷备覆盖上线后的新账本。
证据 `/home/dev/.local/state/hosted-authority-release-20261111/` 中保留 manifest、
cold-backup、preflight、activation、input-order-proof 和 final-verification。

首次独立激活单元因两个验收断言失败退出 1，新服务本身已成功运行，未再次停启：
断言使用对键序敏感的 JSON.stringify 哈希，重启解析重排了 18 行对象键序；
已验证冷备每行匹配原 preflight 哈希，当前输入逐字段/状态完全一致，最终只读验收通过。
原 failed 单元与 activation-failure.json 保留，没有覆盖为成功。TestLoop 首次构建的本地
.pnpm 链接缺失也保留失败日志，补齐既有依赖链接后正式构建与类型检查通过。


## Dots 打开速度修复（2026-11-10，宿主 / Web / preview iOS 已发布）

已提交并普通推送个人 main。宿主功能源 `5dc3852e9912017773e5a145e93f0f6a88896bf7`；Happy 修复在保留远端主线后合入 `8a21f0c4`，App/Web发布源 `e6076e5104cc3bc98d644d5c75264d2482778db4`（包含手机更新说明）。原工作区其他任务的暂存 DEPLOY.md、CLI 和 Worker 改动保持，发布来自独立干净 checkout。

- 宿主运行 `/home/dev/.local/share/testloop-releases/dots-read-20261110`。相对原 workbuddy-wait 版仅5个运行JS变化：daemon、dots-presence、dots、store、workspace-rpc。scanner PID `1615922`、recovery PID `1618294` 均 active、NRestarts=0，7个原生工具/记忆网关使用新宿主。
- 冷备 `/home/dev/.local/state/testloop-backups/dots-read-20261110` 验证1412文件；`-extras` 保存三个Dot原生home、Happy profile、用户级记忆及旧服务文件。13个原执行会话的PID/startTicks/cgroup与执行Worker身份保持。原3个Happy session、输入历史、设置、权限和规范记忆保持；两个有历史的原生thread不变，已清空且无本轮输入的空thread按既有CLI启动规则重建，未重放旧输入。
- 私网 Web `https://desktop-8ut4p0p.taild92624.ts.net/happy/` 已发布；HTML、三个入口JS及WASM逐字节回读一致，并核对gzip首页。旧hash资产保留，完整旧Web在证据根 `previous-web/`，没有重启Relay或执行Worker。
- 个人 `@prophetwayen/happy`、preview环境/分支、iOS runtime21、bundle `com.prophetwayen.happy.preview`：[OTA更新组](https://expo.dev/accounts/prophetwayen/projects/happy/updates/ddaae9c9-750b-4b94-b1a0-dd778bf939dd)，update `01a1c4d5-c716-705c-8ed6-67f5900b751f`。preview/production原有共同preview映射保持；两渠道实际manifest的项目、bundle、runtime、源码和更新ID一致。实际启动包10,239,684字节，SHA256 `84ccf2d3223fc81ecb6dd4188b8e5682d2843035b58c64bbd1e3906c9497448c`，下载哈希与本地最终iOS导出一致。手机是否已下载/加载未验证。

线上真实加密RPC五次只读验证通过：列表263/498毫秒，三Dot详情1281/2483/658毫秒，commands/requests/outbox数量保持，真实模型0次。该样本经过本机访问实际私网Relay，不等于手机外部网络耗时。合入最新个人main后，App48项及类型/changelog检查通过；宿主此前同源码48项定向验证复用。最终固定Web导出包8组真实隔离浏览器检查通过，线上匿名登录及未认证Dots guard浏览器errors=[]、三个实际入口JS匹配。整体health保持degraded，仅原三项attention，scanner error=null；真机、整机重启和长期稳定性未验证。

发布准备的首次Web构建因workspace依赖链接解析失败而拒绝，修正发布副本的本地链接后重新导出成功；失败日志保留 `web-build.log`，成功日志为 `web-build-fixed.log`，未将失败写成通过。发布期间没有清理历史回执或旧业务数据。回退须协调宿主与App/Web查询协议，并保存发布后的消息与任务；不能直接用旧冷备覆盖当前账本。

证据根 `/home/dev/code/testLoop/.e2e-artifacts/dots-read-release-20261110/`：`host-manifest.json`、`cold-backup.json`、`host-activation.json`、`live-read.json`、`web-deployed.json`、`online-browser/report.json`、`ota-published.json`、`ota-served.json`、`final-readback.json`。固定导出包浏览器证据 `/home/dev/.local/share/testloop-releases/dots-read-20261110/.e2e-artifacts/dots-workspace-read/2026-11-10T09-35-40-376Z/`。

| 验收节点 | 截图 |
| --- | --- |
| 固定发布产物的隔离工作台（非私人账号） | [查看](http://100.116.89.36:3210/img-bed/images/fdcae1de-1f3e-42ed-a156-50c8746435ee.png) |
| 线上匿名手机尺寸登录页 | [查看](http://100.116.89.36:3210/img-bed/images/a952d407-85d2-48da-b738-ea5a475586d5.png) |


## Automation Worker 持久会话查询 CPU 修复（2026-11-10）

CPU 修复源 `6c9128cbf612fb641d34cbccca52087a35073275`、部署入口保护源 `e43a3604d85b174590abef7a8332106db6d77c79` 已推送个人 `fork/main`。固定包从当次 fetch 一致且干净的独立 `main` 准备。线上采样定位到 `observeLegacy → automationControl.observe → readPersistedSessions`：高频单会话查询反复读取约 1.13 MB、263 条记录的全表，并逐条计算系统启动时间。现在按文件代际复用解析索引，只重查目标会话的保留期限和进程存活；启动/写入的全量读取继续保留，启动时间每次全量读取只计算一次。没有新增依赖。

用户在普通 WSL 终端激活第二版维护包，独立维护单元 `happy-automation-maintenance-20261110T055951Z-worker-cpu-fix-e43a3604d85b.service` 为 success/0。系统 Worker PID `3008770`、active/running、NRestarts=0，实际入口为 `/home/dev/.local/share/happy-automation/releases/worker-cpu-fix-v2-20261110-e43a3604/packages/happy-cli/bin/happy-control-worker.mjs`。16 个受保护原会话根 PID/startTicks/cgroup 回查保持，注册配置 SHA256 不变；65 秒健康观察得到 3 条 connected、间隔约 30.0 秒，无 unavailable 或非预期 journal 错误。

切换前后各 3 次约 6 秒的主进程采样：CPU 单核均值 **56.01% → 31.14%**，下降 **44.40%**；`/proc/<pid>/io` 的逻辑读取量 `rchar` 均值 **68,608,307 → 8,243,551 B/s**，下降 **87.98%**。两侧物理磁盘读取均为 0，不能将逻辑读取下降称为磁盘吞吐下降。线上并发负载未受控，剩余 CPU 及长期性能未验证。

135 项定向回归（含 14 项新查询测试）、CLI 类型检查/构建及 18 项维护安全测试通过；固定包哈希、实际模块加载和激活预检通过。生产 MCP 独立只读会话 `cmwaahdhz1zyymm16nd96fwht`、turn `01a1c412-9b93-7ed3-8fa6-233835173d62` 返回精确标记 `WORKER_CPU_FIXED_V2_09da1113e0c7` 并 completed，随后只取消自有测试会话并确认 process=stopped。1 次真实模型输入，费用未测量；浏览器/手机、整机重启与长期稳定性未验证。

首次激活失败记录保留：候选 drop-in 文件名排在旧覆盖配置之前，reload 后仍启用了旧包，维护单元 `happy-automation-maintenance-20261110T054543Z-worker-cpu-fix-6c9128cbf612.service` 为 exit-code/1；旧包重启为 PID `2775734`，再次执行旧激活脚本因 PID/invocation 已变化报 `LIVE_WORKER_CHANGED`。该次 CPU 修复没有生效，原 15 个受保护根保持，未发送派工验收。修正后在停止前拒绝排序冲突，在 reload 后启动前核对完整生效 argv，回退也核对旧入口；第二版覆盖文件名排在所有现有覆盖配置之后。未清除首次失败单元或将其记为成功。

既有维护器在停止段执行冷备，私有维护目录 `/var/lib/happy-automation-maintenance/20261110T055951Z-worker-cpu-fix-e43a3604d85b`。旧包保留；普通终端的显式回退入口为 `sudo /usr/bin/python3 /var/lib/happy-automation-maintenance/20261110T055951Z-worker-cpu-fix-e43a3604d85b/rollback-release.py --launch`，核验旧 reader 可读取当前账本后仅撤回本次覆盖配置，不恢复旧账本覆盖新状态。本次未实际执行回退，也未绕过 Agent 的 NoNewPrivileges 读取 root 私有状态。

证据根 `/home/dev/code/happy-worker-optimization-release-20261110/.e2e-artifacts/worker-cpu-fix-v2-20261110/`：`deployment-validation.json.status=passed`，后台 `happy-worker-cpu-fix-v2-acceptance-20261110.service` 为 success/0，包含 CPU/读取量样本、原进程保持、真实派工清理和 `first-attempt-failure.json`。诊断采样保留在同级 `worker-cpu-diagnosis-20261110/`。本次仅替换受管 Worker 固定入口。

## Automation Worker 观察与健康日志优化（2026-11-10）

功能源 `608d9352d586c1f14ea97857d6bb0e073ab64dac` 已正常推送个人 `fork/main`，固定包从当次 fetch 核对一致、干净的独立 `main` 准备。增量观察普通会话历史，每页复用一次队列快照，减少任务分页中的重复进程标识更新；稳定健康日志改为每 30 秒一次，调度故障保留到实际恢复。依赖锁文件、注册配置、项目/权限、账本格式与 systemd 重试策略保持。

用户在普通 WSL 终端执行已校验的 root 激活，独立维护单元 `happy-automation-maintenance-20261110T045611Z-worker-optimization-608d9352d586.service` 为 success/0。系统 Worker PID `2247195`、active/running、NRestarts=0，入口 `/home/dev/.local/share/happy-automation/releases/worker-optimization-20261110-608d9352/packages/happy-cli/bin/happy-control-worker.mjs`；12 个受保护原会话根 PID/startTicks/cgroup 在切换后回查保持，注册文件 SHA256 不变。既有维护器在停止段冷备机器账本/密钥与 journal，私有维护目录 `/var/lib/happy-automation-maintenance/20261110T045611Z-worker-optimization-608d9352d586`；原包保留，回退入口在该目录 `rollback-release.py --launch`，会核验原 reader 可读取当前账本，不恢复旧状态覆盖新回执。

89 项功能定向回归、happy-agent 类型检查/打包和 16 项维护安全测试通过；文件哈希与固定包实际模块加载通过。已部署 Worker 的 65 秒观察得到 3 条 connected，间隔约 30.2 秒，无 unavailable 或非预期 journal 错误。生产 MCP 独立只读测试会话 `cmwa8agvf1sa9mm16pfnr4bng`，turn `01a1c3da-6b36-76d0-b02e-4a68df3155a6` 返回精确标记 `WORKER_OPT_OK_a7f44e254a55` 并 completed；随后只取消自有测试会话，独立确认 process=stopped。1 次真实模型输入，费用未测量；没有向用户已有会话发送验收消息。

性能边界：隔离的 24 会话 × 5 轮基准中，列表查询 125→5、消息读取 72,000→14,400、队列事务 140→25。线上两次 8.01 秒样本的主进程 CPU 为单核 44.59%→45.20%，没有观察到下降；样本负载未受控，不能声称 CPU 瓶颈已解决。浏览器/手机真机、整机重启及长期性能未验证。本轮没有发布 Web、OTA、宿主、Control 镜像或全局 CLI。

证据根 `/home/dev/code/happy-worker-optimization-release-20261110/.e2e-artifacts/worker-optimization-release-20261110/`，`deployment-validation.json.status=passed`，含真实派工与清理、日志时序、CPU 样本及原会话保持结果；后台验收单元 `happy-worker-optimization-acceptance-20261110.service` 为 success/0。首轮跨包测试缺少 CLI 依赖链接和 happy-agent 本地产物，补齐后受影响的两组 38 项通过，原失败记录保留。当前 Agent 的 sudo 被 NoNewPrivileges 拒绝，激活由用户普通终端完成，未绕过该边界。

## Dot 自主推进派发修复（2026-11-10）

功能源 Happy `dcb5150ae25d38e1d5a40218010f3b8422fb365c`、TestLoop `389a9399525983a7cf96bf0065bc42ba54f017da`，已普通推送个人 main，并从当次 fetch 核对一致的干净独立 main 发布。取消原目录脏状态派发闸门，按实际 checkout 收窄自动资源锁，原请求持续跟踪并自动重试明确未发送的暂时故障；等待原因和恢复通过活动记录、工作详情及只读事件通知 Dot。没有新增依赖或修改项目额度，机器策略仍为项目默认 2、无隐式全机上限。

用户在普通 WSL 终端执行已校验的 root 激活；维护单元 success/0，系统 Worker PID `1542929`、NRestarts=0、connected，入口 `/home/dev/.local/share/happy-automation/releases/dot-autonomous-20261110-dcb5150a`。10 个既存 Happy 会话根 PID/startTicks/cgroup 直接回查保持。机器密文/密钥、journal 与进程证明由既有独立维护器在停止段冷备，私有目录 `/var/lib/happy-automation-maintenance/20261110T033541Z-dot-autonomous-dcb5150ae25d`；未绕过当前 Agent 的 NoNewPrivs 限制。

Control 镜像 `sha256:3a413943d3b17b81dca6b12dd2fea745f200871a9960b8e15cde3502fc03e42b` healthy。宿主、恢复服务和 3 个实际 MCP 挂载网关切至 `/home/dev/.local/share/testloop-releases/dot-autonomous-20261110-389a939`；scanner PID `1554856`、recovery PID `1567062`，均 active、NRestarts=0。3 个 Dot 原 session/thread、输入历史、授权、规范记忆保持；health 保留原三项 attention，scanner error=null。冷备 `/home/dev/.local/state/testloop-backups/dot-autonomous-host-20261110-389a939` 及 `-extras` 已验证，旧严格 reader 不再混读新宿主账本。

私网 `/happy/` 已发布，HTML 和三入口 JS 与最终导出逐字节匹配，手机尺寸匿名登录页/未认证 Dot guard 浏览器 errors=[]。最终源回归 201 项、固定发布 Worker 6 项、隔离关键流程 7 组通过；固定 Control 镜像以实际 uid1000 通过真实 stdio MCP tools/list。生产独立只读测试会话 `cmwa65ui81lgdmm16mcfta187` 已派发，turn `01a1c3a4-4e7b-7792-a868-9a16c05aa87a` 返回精确标记并 completed，随后仅停止测试会话并独立确认 stopped；1 次真实模型调用，费用未测量。

用户最后指示为“原任务保持停止”。原验收工作项 `91e4f9fa-90ba-459d-b0a1-70c4b84fb4ba` 仍为 failed/session_stopped、executionDispatched=false、sentSeq=null；原 session `cmwa0ees01dkymm16usdgxdj1` 未恢复，未取消/重派该工作项。本轮没有写 bim-server 的已有文件，也未触碰原 TestLoop 主工作区预先暂存的 DEPLOY.md。

后续回查补充：切换验收后，12:10 的明确 clear 回执 `5d37c953-0988-4309-af13-d24e8f4d16f3` 将一个 Dot 轮换到新会话；本轮部署未调用清空入口，保留该后续操作。另外一个空闲 Dot 在13244条输出均已确认送达后仍残留旧托管 CLI 的 hosted_relay_unavailable 标记。未手改错误字段，通过既有运行时控制重连后，原thread、epoch及76条输入历史保持，错误清除；证据 idle-dot-reconnect.json。不能将回查前的异常记录称为从未发生，也不能将后续清空后的现状称为3个原会话始终未变。

总证据 `/home/dev/code/happy-dot-autonomous-release-20261110/.e2e-artifacts/dot-autonomous-release-20261110/`，`coordination-status.json.status=deployed`；包含原任务回查、实际 MCP 挂载/生产派发、Web 字节/浏览器、进程保持及最终报告。发布前 Control 首候选文件模式造成 EACCES，已在隔离容器预检拦截并修正；另保留入口文本断言和测试 SDK 依赖定位的夹具失败，最终改用镜像真实 stdio 握手通过。线上未启用这些失败候选。手机本次 OTA、原生包、真机加载、整机重启和长期稳定性未验证。

## Dot 派发与重启会话强证明修复（2026-11-10）

最终 Worker 功能源为 Happy `5ca49e93956b166189a65628a54289e80b3e5f10`，已正常推送个人 main。此前 `92599a0d` 的 legacy 锁缩域修复已实际部署，但线上仍被整机排他锁阻塞：真实 CLI 对重启后恢复的活进程返回 `unknown`，先前仅接受 `running` 的调度守卫无法缩域；该次上线不能作为问题已解决的证明。

本次在机器私有子目录保存会话与 canonical 仓库、UID、boot ID、PID/startTicks、cwd/cgroup 绑定的进程证明。恢复会话仅在既存强证明与当前内核身份完全匹配时获得调度内部的 `sessionOwnerVerified/dispatchable`；CLI 的 `unknown`、停止和取消权限契约保持原样。已知仓库普通活轮次使用 `machine/shared` 与 canonical repo 排他资源；未知身份、失效证明及显式整机维护继续保守，命名资源仍是字面合作锁。本机管理员根据成功维护前后及当前身份核验，由原 dev 身份为三个既存会话写入证明；没有改队列资源、清锁或重发未知写入。

真实 CLI 恢复接口回归 **10/10**、队列/项目调度与证明回归 **41/41**、管理员 bootstrap 安全回归 **3/3**，happy-agent 类型检查及子系统构建通过。未重建 CLI 或发布 App/OTA。新候选上线前经真实只读 RPC 验证，三个会话的进程态仍为 `unknown`，而强证明及调度标记有效；没有将 saved PID 直接视为 `running`。

系统 Worker 已切至 `/home/dev/.local/share/happy-automation/releases/dot-process-proofs-20261110`，PID `1920200`，active/running、NRestarts=0；切换前采集的 **12 个活会话根进程**身份保持。独立 root 维护目录为 `/var/lib/happy-automation-maintenance/20261109T223231Z-session-process-proofs-5ca49e93956b`；机器密文、密钥、journal 与私有证明目录在 Worker 停止后的静止段冷备，活跃 worktree 保留原位。注册配置、项目默认额度 2 与无全机并发上限均保持，没有恢复旧账本覆盖新状态。

真实生产 MCP 独立只读会话 `cmw9ueqe318ummm16yv2mzogf` 已受理并派发，turn `01a1c277-1d28-7701-9b97-6939545a8050` 返回精确标记 `DISPATCH_PROOF_OK_0d01e2e31a64` 并完成，测试会话进程已停止。此项证明真实 turn 完成，不将测试清理后的队列状态称为 completed，也不冒称向两个现有 Dot 主会话发过验收消息。

原 `5069415d…` 任务在本次部署前已完成，不计为本次修复成果。Bim `737e0c1c…` 当前仍为 `waiting-resource / integration_worktree_dirty`、`executionDispatched=false`，原因是 integration 目录中四个用户已暂存的 Java 文件；这些改动及原 requestID 均保留，已无 `machine/exclusive` 阻塞。两个 testLoop legacy 当前均为 `machine/shared` 加 repo 排他。原三项未知写入保持原证据且未重放；宿主已先行修复 receipt 查询失败不能推翻原写入未知结果的边界。

上线证据在 TestLoop `.e2e-artifacts/dot-dispatch-fix-20261110/` 的 `final-worker-maintenance-status.json`、`proof-before-worker.json`、`proof-after-worker.json`、`production-dispatch-smoke.json`；定向测试及构建证据在本发布 checkout `.e2e-artifacts/dot-process-proofs-20261110/`，真实 CLI 回归日志另保留在前述 TestLoop 证据目录。手机真机操作与整机重启恢复仍未验证；未将本次后端真实派发验收扩展为全仓或所有客户端全绿。

## Dot 按项目调度修正发布（2026-11-10）

功能源 Happy `b5e508c1e7323609c3fb956c6c3261899103695a`、TestLoop `505276e50204d8da5860cefe7d53b308d5671323`，已普通推送两仓个人 main；从当次 fetch、干净且与远端一致的 main checkout 准备并发布。未回写原主工作区已有修改，未扩展真实项目授权。

旧策略将默认2设在全机并让legacy整机排他，跨项目被压制。现已在线回读机器账本 V2：`projectConcurrency=2`、`machineConcurrency=null`、项目覆盖为空。项目按可信canonical路径/Git common-dir计数，同repo不同ID/Dot/grant/Worker共用额度；普通legacy仅repo排他，同项目代码并行使用独立worktree/session，跨项目无需额外execution参数。显式机器限制和命名服务/数据库资源继续生效。**回读仍有1个旧全局排他执行受保护，未提前释放；它真正结束前仍可能让新任务等待。** 不把资源锁称安全沙箱。

用户在普通WSL终端执行已审阅root激活，独立oneshot结果success/0；新系统Worker PID `1564545`、NRestarts=0、connected通过，运行 `/home/dev/.local/share/happy-automation/releases/project-concurrency-20261109-b5e508c1`。原执行session根PID `186256`、`4126455`的startTicks/cgroup在切换后保持。Control镜像 `sha256:1bd7dc28cc87a61e2734727cda99d5cdd32a06ffe43aa2a45fc7581b42923824` healthy。没有绕过NoNewPrivileges或通过当前会话前台停启Worker，未替换全局CLI、未重启Relay。

宿主与四个实际MCP/记忆网关使用 `/home/dev/.local/share/testloop-releases/project-concurrency-20261109-505276e`。scanner PID `1580549`、recovery PID `1582146`，原Dot session/thread、输入历史、权限与两层规范记忆均通过切换校验；两个挂载MCP入口用同参数独立tools/list核对了项目默认2/跨项目并行/legacy范围的新描述。health仍degraded，仅保留原三项attention，scanner error=null。旧工作项 `72f58408-16e7-4007-adc2-7aa71c64ccce` 仍blocked/delegation_message_limit，未取消、解锁、复活或重派；没有重启旧发布协调器。

私网 `/happy/` 已发布，HTML和三入口JS线上回读逐字节匹配；手机尺寸匿名页面/未认证Dot guard真实浏览器errors=[]。功能界面另由隔离Relay、实际Codex/MCP和脚本模型验证三类队列原因、branch与取消入口；不是生产真实用户五项目并发或原生手机验收。固定发布包的28项实际Git/子进程/HTTP回归通过，五独立项目真实子进程同刻running、原HEAD/暂存索引保持；同项目第三项等待而其他项目可启动。CLI97/97、宿主相关85/85及追加交办39/39、App组件5/5与相关类型/构建通过，计数有重叠不累计。冻结V1既有断言仍实际12155/预期12154，未改断言或报告全仓全绿。

个人 `@prophetwayen/happy`、preview环境/分支、iOS runtime21、bundle `com.prophetwayen.happy.preview`：[OTA更新组](https://expo.dev/accounts/prophetwayen/projects/happy/updates/ef3ca2da-217f-480d-b5bf-d3422febaa5d)，update ID `01a1c110-4e7d-7ccf-8fbc-731ef53eea49`，源码 `b5e508c1`。preview/production原有共同preview分支映射保持，两渠道实际manifest的项目/bundle/runtime/源码均匹配；preview启动包10,003,656字节、SHA256 `6d97a916b586b317f3fa19593e9125fdf90b22d0ddfcec471d35b919b8d345ad` 回读通过。手机是否接收/加载仍未验证；未发布新原生包、Android包或npm包。

协调器10个阶段完成，`coordination-status.json.status=deployed`。Happy证据根 `/home/dev/code/happy-project-scheduling-release-20261109/.e2e-artifacts/project-concurrency-release-20261109/`，包含fixed-artifact-tests.log、fixed-five-projects.jsonl、actual-ledger-migration.json、mounted-tools.json、web-deployed.json、ota-published.json、ota-served.json、live-policy.json；宿主activation.json/cold-backup.json在新宿主发布目录同名证据子目录。当前Dot只选中testLoop/happy两项目，另一个MCP连接配置五项目；本轮五项目测试均为隔离fixtures，没有扩大此Dot授权或派真实付费任务。

宿主冷备已验证1377文件，并保存7个native home、Happy profile、用户namespace/ledger及Hindsight冷归档：`/home/dev/.local/state/testloop-backups/project-concurrency-20261109-505276e` 及 `-extras`。系统Worker私有维护目录 `/var/lib/happy-automation-maintenance/20261109T143902Z-project-concurrency-b5e508c1e732` 由root保管；当前Agent未绕过权限读取其中私有状态。机器密文/密钥/journal由独立停机段备份，活跃worktree/temporary保留原位并记录，不伪称活动文件是冷快照。旧V1不能读取V2，禁止恢复旧账本覆盖新任务或直接降级；需保留新状态并采用兼容前向恢复。旧Web完整备份及旧产物保留。

## Dot 持久队列与 worktree 并行配套发布（2026-11-09）

两仓已正常合入并推送 main：Happy 功能发布源 `1361131889ddd756444181f0e99ee74af031d3fb`（合入 `8bd56c94`），TestLoop 源 `16a10047c769d8bdea0ceb459b3a186b23603142`（合入 `a0afac75`，追加有界长结果采集修复）。源码与依赖相同的最终合并版本通过 Control 156/156、CLI 97/97、RN/UI 65/65、宿主队列61/61，以及固定发布包17项真实 Git/子进程/HTTP隔离场景。相关类型检查、构建与changelog一致性通过。扩展goal仍47/48，冻结V1前缀12155 !=12154的既有基线断言保留，不称全仓全绿。

Control镜像 `sha256:dca89350a372f69eef58c91ff6b3ced71bcb17afca4a765cc839180f07cda75c` healthy；固定CLI/系统Worker `/home/dev/.local/share/happy-automation/releases/dot-parallel-20261109-13611318`，PID3486604、NRestarts=0、connected=true、state/lock已核验。系统切换由用户在独立WSL终端执行已审阅的新root协调器，没有绕过NoNewPrivileges；9个旧会话根进程的PID/startTicks/cgroup保持。机器账本实测maxConcurrency=2，同OS用户+machineID共享；配置范围1–4，修改额度须按功能文档的idle检查流程执行。

宿主与四个实际Dot MCP/记忆网关均在 `/home/dev/.local/share/testloop-releases/dot-parallel-20261109-16a1004`；scanner PID3498788、recovery PID3500307、心跳更新且error=null。原两Dot session/thread/输入历史、两层记忆与授权通过切换校验，health保留原三项attention。两个实际MCP挂载进程的入口/参数已核对，以同一入口独立tools/list握手验证create.execution、cancel.sendRequestID和worktree/queued提示；这不冒称真实Dot模型已选择新模式。代码任务显式传 `execution:{mode:"worktree",resources:[]}`，再对confirmed会话执行独立send；旧调用保守串行。

私网Web `/happy/` 已发布，HTML和三入口JS逐字节一致，手机尺寸线上匿名路由无页面/Console/HTTP错误。相同最终产物的隔离浏览器验证queued/资源等待/running/canceled、cwd/branch、取消入口和原编辑流程；任务行是隔离契约夹具，不是生产双任务执行。localhost:8989未更新。

个人 `@prophetwayen/happy`、preview环境/分支、iOS runtime21的[OTA更新组](https://expo.dev/accounts/prophetwayen/projects/happy/updates/62960448-e270-4cae-92b9-e2a5e7bd350d)，update ID `01a1c05c-0d99-71b1-a46b-f68ded84e948`。preview/production原有共同preview分支映射未改；两渠道实际manifest均匹配源码 `13611318`、项目、bundle和runtime。启动包10002516字节的SHA256已验证，手机实际接收/加载及原生操作仍未验证。

生产签名MCP→gateway→新Worker真实probe创建独立worktree/branch，send返回queued及queueID `a79dbb8b4cb7229b14441723c0c08e64ffb1d1c58c6be81cbc8cc40ac920064a`，原因execution_slot、executionDispatched=false；定向取消变为cancelled，原空闲会话进程另行停止并独立证明stopped，付费模型0次。授权原testLoop目录的旧HEAD及暂存DEPLOY.md保持，probe的baseCommit为该原目录的ebbd284，未把它当作最终源码验证。

**生产双任务真实并发、第三自动启动及付费模型验收仍待现有legacy活轮次空闲。** 独立用户协调器 `dot-parallel-release-20261109.service` 的自动验收只等待，不停止真实用户工作，不重派历史blocked/not_sent。状态见发布checkout `.e2e-artifacts/dot-parallel-release-20261109/coordination-status.json`、`live-parallel.json`，受理/取消见 `live-queued-cancel.json`，挂载契约见 `mounted-tools.json`。独立产物夹具已验证并发/顺序/资源互斥/取消/SIGKILL及丢ACK恢复，不能替代上述待完成的生产并发证据。

宿主协调冷备1375文件及native home、用户namespace/ledger、Happy profile、Hindsight冷归档在 `/home/dev/.local/state/testloop-backups/dot-parallel-20261109-16a1004` 及 `-extras`，已核验；旧产物和Web完整备份保留。系统Worker私密维护目录为 `/var/lib/happy-automation-maintenance/20261109T122544Z-dot-parallel-1361131889dd`，root状态/备份在普通会话不可读取，此项权限限制未绕过。当前已产生新队列/worktree，受限回滚入口会拒绝直接降级旧Worker，需兼容前向恢复；没有恢复旧账本或实际执行回滚。原失败恢复单元未重跑。

| 隔离最终Web产物验收 | 截图 |
| --- | --- |
| queued原因、独立目录与分支 | [查看](http://100.116.89.36:3210/img-bed/images/2a6647d0-743a-4313-86c2-e9315878e1c8.png) |
| running任务详情 | [查看](http://100.116.89.36:3210/img-bed/images/d1b85614-af1f-40fa-abe2-dd882e0d1995.png) |


## Dot ↔ 用户级记忆移动配套发布（2026-11-09）

功能来源 Happy `0d16e04d38c348822885e5d75010c9242700bab9`、TestLoop `6d3fc66bef9da2c99e16f9fc6fa37c070d524a73`，均在当次 fetch、干净个人 main、正常推送及最终验证后发布。隔离提交 `cf1d9e36`、`40a4e419`、`8a8a37d` 的历史均保留。原主工作区的未跟踪文件与已暂存 `DEPLOY.md` 未纳入提交。

宿主及四个 gateway 已更新；托管 CLI 和系统 Worker 均使用 `/home/dev/.local/share/happy-automation/releases/memory-move-20261109`，Worker PID `3309144`、连接/心跳/state/lock 核验通过，原五个会话根进程保持。Web `/happy/` 已更新，HTML/三入口 JS 字节及手机尺寸真实浏览器回读通过。

个人 `@prophetwayen/happy`、preview 环境/分支、iOS runtime `21`：[OTA 更新组](https://expo.dev/accounts/prophetwayen/projects/happy/updates/131cc65a-3538-4204-a2dc-e4a27ceb7490)，update ID `01a1bdb5-180f-79e6-8b28-53f24a210ca2`。preview/production 原有同分支映射保持，两渠道实际 manifest 的项目、bundle、runtime、提交及 update ID 均匹配。**桌面直接下载 CDN 主包返回 HTTP 403，主包下载字节与手机接收尚未验证，不能据此称手机已经更新。** 手机应用更新后核对提交 `0d16e04d`。

冷备、严格 schema 回滚限制、最终测试和验收边界见 [完整发布记录](docs/research/memory-move-validation-20261109.md#配套发布验收2026-11-09)。真实 Hindsight 使用独立 bank 验证后已清理，真实用户记忆/聊天未被测试写入。宿主仅保留原三项 attention；历史 `dot-recovery-upgrade-20261108.service` 仍 failed，本次没有重跑或清除它。

## Dot 重启后一键恢复发布（2026-11-08）

按用户授权提交推送个人main，私网Web/OTA源`825090126c860fcc5dbf4876ccda27fc9724e6e6`，托管CLI/Control源`aafcd3df42be577b67717e5a9edc801833abea51`（后续差异仅App原生超时修复），宿主源`28eb43a721dda20ecd0d43020616ba2c80ac0216`。发布checkout `/home/dev/code/happy-native-dot-release`为干净独立clone，已当次fetch核对main==fork/main，并确认包含上一OTA的82af9001；无原生接口/依赖变更。

私网`/happy/`的index和3个入口JS与产物字节一致；`/home-relay/v1/dots/recover`通过精确反代连接回环18196独立用户服务。`testloop-assistant.service`、`testloop-dot-recovery.service`均enabled/active，使用`/home/dev/.local/share/testloop-releases/dot-recovery-20261108`；固定托管CLI在`/home/dev/.local/share/happy-releases/dot-recovery-20261108`。Control镜像`sha256:861f025e9ba6c24e2b578fb69d488c98a3e44a1b7587ce2977690bade672c29a` healthy，旧锁停机留档、授权目录保持，依赖锁文件与原镜像一致。全局Happy/daemon未替换，Relay和执行Worker未重启。

个人`@prophetwayen/happy` preview环境/分支、iOS runtime21、bundle`com.prophetwayen.happy.preview`：[更新组3ba69aa4](https://expo.dev/accounts/prophetwayen/projects/happy/updates/3ba69aa4-47b2-40d7-9346-21a85595fd06)，update ID `01a1bba0-13be-7404-bf85-0f4a70c6239a`。preview/production原有映射均指向preview，本次未改；两渠道manifest及主包9,984,688字节SHA256回读通过。EAS可选assetmap上传socket hang up，已查CLI源码按warning返回null；实际bundle/manifest/下载哈希通过，不将辅助上传称为成功。未做真机接收或整机重启验收。

已部署产物的隔离手机尺寸浏览器恢复、原session/thread/聊天和刷新保持通过，errors=[]、付费模型0；真实账号停宿主后经私网接口并发恢复双Dot，202及原thread保持；未登录401、旧绑定409。原三项attention仍保留、scanner error=null。原生AbortSignal.timeout不支持已先红后绿修为AbortController；定向回归共60项及对应编译/类型通过，未跑全仓测试。

冷备与回退证据在 TestLoop `.e2e-artifacts/dot-recovery-release-20261108/`，完整冷备`/home/dev/.local/state/testloop-backups/dot-recovery-20261108T1444`及-extras。首轮激活因并发指标快照告警自动回滚，使用状态锁一致快照后第二轮通过；工作区链接、Docker本地镜像名称、Nginx reload瞬时旧worker、可选上传及未经授权的资产探针失败均保留原记录并说明。旧Control回退前必须停唯一实例并留档v2 marker，不能抢占运行中锁或删除`.gateway-lock` inode。详细操作、错误与验证边界见 TestLoop `DEPLOY.md` 本次发布章节。

本文件提供当前部署入口；个人项目身份、Git 发布线、授权范围与最低充分验证规则以
[AGENTS.md](AGENTS.md) 为准。历史发布结果只证明当时状态，每次发布仍需核对线上版本。

## 手机编辑按钮与 App 版本核查（2026-11-08）

用户反馈手机 Happy App 的 Dot 管理编辑按钮无法点击。当前 preview iOS OTA 回读仍为 `bdb246abeaf6`（group `78d1ee75-9a8c-47dc-948a-33395e04ddfa`，runtime 21），未包含后续模型/effort 编辑功能；真机实际加载版本未验证。此前整合发布未发 OTA。

Web 修复源码 `dc9379fbae3746e54038c3834cc0686e7109922e`：等待 list/inspect 回执时允许打开缓存配置，写操作仍等待确认；编辑表单显示等待状态和超时重试。隔离手机触屏在旧产物上复现按钮 disabled，修复产物验证创建默认 codex/gpt-6.1-sol/xhigh、编辑保存、延迟回执、恢复保存和刷新保持。脚本模型请求的 model/effort 与保存配置一致，付费模型 0；模型派发使用桌面键盘发送路径，不代表真机发送验证。组件7项、App类型与changelog一致性检查、干净个人main导出通过。

私网 Web 已部署，HTML及3个入口JS回读逐字节一致，手机尺寸线上登录页无页面/Console/失败请求。真实现有Dot仅认证只读核对绑定、名称/职责和8项模型目录，未改配置、记忆或任务。证据在 TestLoop `.e2e-artifacts/dot-edit-20261108/`，完整旧Web在其中 `previous-web/`；旧hash资源保留，无服务重启。Tailscale与用户故障的因果未证实。手机App尚未发布本次OTA，需要另行个人preview iOS OTA发布和真机复核。

## 本机 / Tailscale 私网部署（2026-11-07）

**基础设施与在线客户端已切流；已补充浏览器首屏及用户手机登录页验证，登录后业务未验收。** 当前入口为
<https://desktop-8ut4p0p.taild92624.ts.net/happy/>，Relay 为同源 `/home-relay`，
Control REST / MCP 为 `/happy-control/v1`、`/happy-control/mcp`。仅 tailnet 可达，
没有启用 Funnel。Windows Serve 持久代理 `http://127.0.0.1:18194`，后端都绑定回环。

本机 Relay 配置在 `/home/dev/code/happy-relay`，新卷为
`happy-relay_relay-data-tailscale-20261107`；Web / Control / 网关配置在
`/home/dev/code/happy-local`。旧本机 Relay 卷与两端冷备均保留。
Web 复用已发布的 `bdb246abeaf6` 产物，仅注入私网 Relay 地址，未重建 CLI 或发布 OTA。

最终同步核对 23 张表、707 个会话、225907 条消息与 132 个附件；两台电脑和 29 个
在线会话通过已有协议切服，Worker 以独立 systemd 维护单元重启。
3 个 MCP 连接地址更新后授权 scope 保持；两个 Dot ready、原 thread 保持，scanner error
为空。退役后回读 32 个活跃会话、2 台机器的 90 秒内心跳通过。

99.57 的 Happy Web、Relay、Control 和旧静态版本路径现在返回 410，其他项目配置未改；
99.55 的旧服务与临时桥均停止，Control 开机启用已取消、旧 Relay restart policy 为 no。
21 项 HTTPS / 公网退役 / WSS 检查、3 组 MCP 到 Worker 的只读目录检查，以及已有附件
的认证下载与文件哈希检查通过。原三项历史 attention 告警仍在，整体 health 仍 degraded。

手机需先连接同一 Tailscale 网络，在 Happy 服务器配置中填写
`https://desktop-8ut4p0p.taild92624.ts.net/home-relay`；新 Web 域名需登录原账号。
备份、迁移边界、运行命令和回退约束见 [部署手册](docs/deployment.md#本机与-tailscale-迁移2026-11-07)。
手机 / 桌面客户端配置、直连判断和日志命令见
[Tailscale、Shadowrocket 与 Clash Verge 使用说明](docs/features/tailscale-access.md)。

## 私网 Web 首屏缓慢修复（2026-11-07）

本机 Nginx 迁移配置漏掉了旧网关已有的 gzip，主 JS、common JS 与 WASM 合计约
20.82 MB 均以原始大小传输，叠加手机经美国 DERP 中继、未直连，使首次加载很慢。
已为现有静态文件生成 gzip sidecar，开启协商压缩，并为哈希 JS / 字体设置长期缓存；
HTML 保持 no-cache，固定名 WASM 仍以 ETag 校验。三个主要资源降至约 6.46 MB，
解压后与原文件逐字节一致。只热重载本机 Nginx，未改 App / CLI、发布 OTA 或重启 Relay。

经用户授权的隔离 Chromium 验证，桌面及手机布局均能显示登录页，未发现页面 JS 错误
或失败请求；模拟 1 Mbps、400 ms 延迟时首次手机布局约 40.6 秒。用户随后确认 Safari
已出现登录页。后续宿主 `status` 与 `ping` 确认手机已建立 direct，延迟约 49 ms，用户反馈
速度很快；这是当次链路结果，登录后收发仍未验证。证据及剩余边界见
[首屏修复记录](docs/deployment.md#web-首屏加载缓慢修复2026-11-07)。

## Dot 删除提示误报与空 thread MCP 刷新修复（2026-11-07）

源码提交 `bdb246abeaf6e44f65f406048b5ed67bfda64149`（`fork/main`）。工作台不再在每次挂载时播报历史删除回执，仅当前视图发起的删除提示一次；本地会话归档仍按回执静默核对。托管运行时在 MCP 集合变化时区分 thread 状态：已派发过输入的 thread 继续 `thread/resume`，从未派发输入的空 thread 因 Codex 没有 rollout 而改为重建；单次刷新失败保留原 MCP 并每 30 秒重试，不再把会话置为 blocked。

发布目标：托管入口 `/home/dev/.local/share/happy-releases/dots-refresh-recovery-20261107T102059Z/packages/happy-cli/bin/happy-hosted-dot.mjs`；Web `.happy-releases/20261107T102059Z-dots-refresh-recovery-bdb246abeaf6`；iOS preview OTA update group `78d1ee75-9a8c-47dc-948a-33395e04ddfa`、iOS update ID `01a1b596-35ab-7548-903f-58a3fad81461`（runtime 21）。宿主切换与冷备记录见 TestLoop `DEPLOY.md` 同日条目。

验证：`hostedDotMain` 14/14、dots 组件 31/31、App `tsc --noEmit` 通过；Web 构建产物与公网回读字节一致。手机真机是否已加载本次 OTA 未验证，不能由发布成功推定。

## Dot Yolo 权限传递修复（2026-11-07）

托管CLI `25641588332c16c0f20380086248b27c3392ae20` 在接收和恢复原生用户输入时保留permissionMode。TestLoop `1d1fea23de50d72ed8ce8968fb3830fd16d68857`将当前用户模式传入Happy MCP任务启动，Yolo在Claude目录中对应bypassPermissions；模型default不再覆盖选择，普通模式不被模型升级，授权未开放时明确拒绝。已启动会话的冻结模式与新用户模式校验，旧回执保持幂等。主Dot沙盒和项目/Token授权不变。

仅切换Dot宿主与隔离托管入口 `/home/dev/.local/share/happy-releases/dots-yolo-20261107T042334Z/packages/happy-cli/bin/happy-hosted-dot.mjs`，未更新全局CLI/daemon，未改App/Web/OTA或Relay。原Dot/session/thread、历史和记忆保持。Happy hosted/state14项、宿主45项及相关编译通过；公网真实浏览器9组（脚本模型）通过。真实Claude/Ali DeepSeek v4.1 Flash/max以bypassPermissions执行最小Python只读命令，人工授权0次，结果回原Dot、重启不重派通过。真机发送未验证，原三项历史attention未新增。

详细策略及权限边界见[TestLoop功能文档](https://github.com/prophetw/testLoop/blob/main/docs/features/dots-mcp-migration.md)，证据位于TestLoop `.e2e-artifacts/dots-yolo-20261107T042334Z/`，备份和验证范围见其DEPLOY.md、E2Etest.md。

## Dot 原生会话与 Happy MCP 收敛（2026-11-07）

源码 `f7b8d29d1e583b667b7029f4f6a18381ed0f8511`，从干净隔离个人main、与fork/main一致发布。App删除Dot的REST管理/迁移入口，仅保留MCP连接和显式项目选择；托管CLI支持一次性导入旧user/assistant历史、处理水位接续、原thread冷恢复和未知注入阻塞。宿主负责权限、回执与后台任务恢复，临时调查直接通过Happy MCP派工，不需要delegate模板。旧历史审计、冻结目标及Happy内部HTTP保留。

- Web：[入口](https://szsp.suitbim.com.cn:7100/happy/)，版本 `20261107T024306Z-mcp-converge-f7b8d29d1e58`，包SHA256 `c314d1fe2e2c9e6f99143dabd280ee7661c0834c4027a69527f27585ace4039b`。旧资源187项保留，nginx/Relay未重启。
- iOS：[OTA更新组](https://expo.dev/accounts/prophetwayen/projects/happy/updates/d5a1c688-d2bd-4281-b6e2-5864adb1fad4)，updateID `01a1b410-aba7-76f4-ad83-a75e749b7a5d`；个人@prophetwayen/happy、preview环境/分支、runtime21、bundle com.prophetwayen.happy.preview。preview与production保持原有的同一preview映射；两渠道manifest身份、源码和环境回读一致。真机加载未验证。
- 托管CLI仅从 `/home/dev/.local/share/happy-releases/dots-mcp-converge-20261107T024306Z/packages/happy-cli/bin/happy-hosted-dot.mjs`运行，不替换全局CLI/daemon。TestLoop `982a1d2625d5eb239e731a025e685f1fe79c3aed`将现有Agent开发Dot原地迁移，保留原Happy session、16条历史与规范记忆；其他活跃native thread保持。

Happy hosted/state13项、App面板16项及类型/changelog检查通过。公网Web/Relay隔离浏览器7组通过，覆盖MCP选择、旧历史交接/新请求不丢、派工/前台续聊、重启不重派、结果回原thread和实际执行链接；脚本模型7次、付费模型0次，页面/Console/非预期HTTP及清理错误为空。真实账号原Dot的bim-server调查完成并汇总回传，工作项 `d48b2d00-8e36-480d-959d-acf7ec1fd98e`、执行会话 `cmw5ul7nk1t7xms1d7fdqao1s`；前台续聊、同thread重启和不重派通过。实际执行使用Claude/Ali DeepSeek v4.1 Flash/max/default，35项只读权限单次放行；未扩权，不将其描述为无人值守。业务验收状态仍unverified，结果保留，自有执行进程停止已确认。

详细架构见[TestLoop功能文档](https://github.com/prophetw/testLoop/blob/main/docs/features/dots-mcp-migration.md)，验证边界及失败记录见[TestLoop E2Etest.md](https://github.com/prophetw/testLoop/blob/main/E2Etest.md)。证据位于TestLoop工作区 `.e2e-artifacts/dots-mcp-converge-20261107T024306Z/`；宿主备份和恢复记录见其DEPLOY.md。硬件断电恢复未验证。


最终线上回读7组通过：MCP管理、所有活跃Dot、已删除Dot拒绝、完成工作/执行链接、跨Dot工作拒绝、原thread在线、规范记忆与无新旧解释轮次均核对。原三项attention未增加，旧记忆revision1已indexed。已退役REST RPC回读得到`RPC method not available`；初次12秒观察超时因Relay对缺失方法先等待15秒重连宽限，改为25秒取得结构化拒绝，未调整生产超时策略。

## 发布来源与准备

- 常规发布使用已提交的个人 `main`。当次执行 `git fetch fork main`，确认
  `HEAD == fork/main`，发布 checkout 干净，包括未跟踪文件。
- `fork` 指向 `git@github.com:prophetw/happy.git`；`origin` 是上游
  `git@github.com:slopus/happy.git`，仅按用户要求吸收更新，不向上游推送。
- 开发工作区有其他改动时，使用独立、干净的发布 clone；不依赖固定 worktree 路径，
  不擅自 stash、清理或提交其他改动。提交、推送与实际发布分别按用户授权执行。
- 使用根 `package.json` 指定的 pnpm（当前 `10.11.0`）；安装使用仓库 `.npmrc`
  中的阿里云 npmmirror。仅在依赖变化或缺失时安装。
- 新 checkout 缺少共享包产物时，先在仓库根执行
  `pnpm --filter @slopus/happy-wire run build`，再检查 App。
- 验证范围按变更选择。发布 App / Web 时检查类型与 changelog 一致性；不因修改文档
  自动执行完整构建、全量测试、部署或 daemon 重启。测试失败必须调查，不能套用旧失败名单。

## 受控组件独立发布与 Worker 切换指南

个人项目没有“双人审批”或 `approvalOwner` 强制流程；按受影响组件分别执行，封存制品直接从已验证目录发布，不在原仓共享主干工作树里强制合入或切分支。

### 1. 受影响组件范围判定

先按在服基准提交到候选提交核对变更路径（示例以 `fork/main` 为远端）：

```bash
git fetch fork main
git diff --name-only <live_happy_sha>..<candidate_happy_sha>
```

| 变更范围 | 发布路径 | 是否跑 11/11 派发矩阵 |
| --- | --- | --- |
| 仅 `packages/happy-app/**` 且现有协议/存储/Worker 兼容 | 走 TestLoop `dot-deploy` **纯 Web 静态快路径**（见 TestLoop `DEPLOY.md`） | 否（只检隔离浏览器、配置与前后首页哈希） |
| 仅 `packages/happy-cli/**`、`packages/happy-agent/**` 或 `deploy/automation/**` | 使用本节 **Happy Worker / 全局 CLI 清单切换** | 若未改调度账本契约可按 Worker 独立校验；改及调度/控制协议/TestLoop 时必须走 TestLoop 矩阵 |
| 同时包含 Web 与协议/Worker 变更，或跨 TestLoop/Happy 协同变更 | 按组件顺序分别预检：先建/切兼容 Worker 与宿主，再切 Web | 是（且 `TESTLOOP_E2E_HAPPY_REPO` 须指向干净的 `peerSourceSHA` 检出，避免在测工作树提交引发 `acceptance_inputs_changed`） |

### 2. Happy Worker 与全局 CLI 制品绑定与只读预检

- **受支持的安装目录**：所有候选与基线发布包必须位于 `/home/dev/.local/share/happy-automation/releases/<release-name>`（非符号链接、规范绝对路径）；放在 `~/.local/state/` 下会被 `worker-release-switch.py` 与 `worker-release.py` 直接以 `UNSAFE_RELEASE` 拒绝。
- **清单绑定（`schemaVersion: 1`）**：在发布清单 JSON 中显式绑定 `requestId`、`machineID`、`allowedReleaseRoot`、`git`（`repo` / `remote` / `branch` / `expectedRemoteUrl`）及 1 或 2 个 `stages`（每段含 `stageId`、`unitBase`、`role`、`baseline` 与 `target` 的 `release` / `sourceSHA` / `manifestSHA256`）。
  - 两阶段切换时，`stage[0]`（`role: "establish-compat-baseline"`）的 `target` 必须与 `stage[1]`（`role: "final-target"`）的 `baseline`（含 `release`、`sourceSHA`、`globalCliRelease`、`globalCliSourceSHA`）完全一致。
  - 若在服基线已有 AGY 会话且缺少回放能力（例如历史 `b9da6e064`），`role` 为 `final-target` 或 `direct` 时会要求回退目标自身通过 `deploy/automation/resume-compat-probe.mjs`，避免切入后无法安全回退。
  - AGY 探针只在临时副本调用构建包的参数生成器，不启动会话。ACP 必须匹配原 ID、权限、模型和思考档位。新版对旧引擎记录必须返回 `AGY_ACP_REQUIRED`，旧回退包仍按原协议核验参数。其他异常均阻止切换。
- **最少真实预检（无需 root，不写生产）**：

```bash
# 1) 隔离单测与逻辑回归（含 python3 -I、Stage A/B 连续性、git 祖先可达、SIGTERM 恢复、同 ID 重试与 drop-in 排序）
python3 -I -B deploy/automation/site-99-55/worker-release-switch.test.py -v
python3 -I -B deploy/automation/worker-release.test.py -v

# 2) 对实际发布清单执行只读全量验证（核对全部文件 SHA-256、git merge-base --is-ancestor、AGY 恢复策略与 drop-in 名称）
python3 -I -B deploy/automation/worker-release.py \
  --verify-manifest /absolute/worker-release-manifest.json \
  --sessions /home/dev/.happy/sessions.json \
  --processes-dir /home/dev/.happy/sessions.json.processes \
  --existing-dropins /etc/systemd/system/happy-automation-worker.service.d
```

- `git` 校验使用 `git merge-base --is-ancestor <target_sha> <remote_tip>`：只要目标提交仍在 `fork/main` 历史可达（例如后续又有纯 Web 提交推上 `fork/main`），不会再误报 `REMOTE_MAIN_CHANGED`；未合并分支或被改写历史仍会被拒绝。
- drop-in 文件名由 `next_dropin_name` 生成 `~NNNNNN-<stageId>.conf`（ASCII `~` 排序严格高于既有 `z*` 前缀且上限 180 字节），无需删除既有 drop-in。

### 3. 受控切换、失败续办、实际版本读回与回退

所有维护指令始终用 `python3 -I` 显式路径加载并保留原请求目录与既往尝试记录（`attempts/attempt-<N>/`）。

<a id="linux-worker-maintenance"></a>
#### 3.1 Linux 用户维护

维护通道通过根属 `config.json`（`/usr/local/lib/happy-worker-maintenance/config.json`，`0644`）驱动，安装时自动从真实账号（`User`/UID/GID/home）、运行中的 Worker 进程与 systemd 参数（`Group`、`KillMode`、`NoNewPrivileges`、`SendSIGKILL`、`/proc/<MainPID>/exe`、`worker.json`、`globalCli` 模式）检测，不按机器名分支、不开放全局免密 sudo。

- 运行前检查：`systemctl is-active happy-worker-maintenance.socket`、`loginctl show-user <user> -p Linger` 及 `/run/user/<uid>/bus`。
- 4090Wsl2（UID `1000`、`Group=dev`、`SendSIGKILL=no`、全局 CLI 为软链）与 MiniNeo（UID `1001`、GID `1002`、`Group=`、`SendSIGKILL=yes`、全局 CLI 为 wrapper 脚本需 `preserve`）共用同一套脚本。
- 若尚未安装 `config.json`（如升级前已跑的 4090Wsl2），`worker-release.py` 继续兼容既有 4090Wsl2 默认值与在服 socket；安装后统一读取 `config.json` 并在 `gate.py`、`worker-release.py` 和 `worker-release-switch.py` 中严格校验相同边界。

系统套接字由 Worker 用户独占（`SocketMode=0600`）。每个连接按需启动 `gate.py`，持有根属 Worker 发布锁直至连接关闭。只读接口提供 `hashes` 与 `validate`；变更接口仅接收来自 `user-<uid>.slice/user@<uid>.service/app.slice/happy-automation-maintenance-*.service` 的独立用户单元，停机后仅允许写入固定 drop-in 模板或按摘要和 inode 撤销该模板，再 `daemon-reload` 并启动原单元。缺失用户总线、套接字、权限或边界漂移时直接拒绝，不调用 sudo、PowerShell、wsl.exe 或 `/mnt/c`。

##### 通用安装、更新与回滚

将仓库 `deploy/automation/install-worker-maintenance.py` 与 `worker-maintenance-gate.py` 复制到 **root 独占目录**（如 `/root/happy-maint-stage`，目录 `0700`、文件 `0644`、`root:root`）并核验 SHA-256 后再以 root 执行（禁止 root 直接执行用户可改目录脚本）：

```bash
# 1) 只读预览检测结果（普通用户或 root 均可）
python3 -I -B deploy/automation/install-worker-maintenance.py --detect

# 2) 安装或更新（在 root 独占暂存目录执行；单锁宿主无需 --extra-lock）
/usr/bin/python3 -I -B /root/happy-maint-stage/install-worker-maintenance.py --install
# 若宿主有额外跨仓发布锁（如 4090Wsl2 的 Web / Owner / TestLoop 锁），显式传入：
#   --extra-lock /home/dev/.local/state/happy-web-static-publish.lock:1000 \
#   --extra-lock /home/dev/.local/state/workspace-gray-6a73b2c.cVn0BpAS/happy-workspace-owner-8989-release.lock:1000 \
#   --extra-lock /run/user/1000/testloop-release-switch.lock:1000:create

# 3) 只读状态核验（普通用户或 root 均可）
python3 -I -B deploy/automation/install-worker-maintenance.py --status

# 4) 回滚维护通道（需先确认无在途维护连接；不影响 Worker 进程、drop-in、锁与释放目录）
/usr/bin/python3 -I -B /root/happy-maint-stage/install-worker-maintenance.py --rollback
```

| 安装文件 | root 独占写入路径 |
| --- | --- |
| `worker-maintenance-gate.py` | `/usr/local/lib/happy-worker-maintenance/gate.py`（`0644`） |
| 自动生成的宿主配置 | `/usr/local/lib/happy-worker-maintenance/config.json`（`0644`） |
| 渲染后的 socket 单元 | `/etc/systemd/system/happy-worker-maintenance.socket`（`0644`） |
| 渲染后的服务单元 | `/etc/systemd/system/happy-worker-maintenance@.service`（`0644`） |

安装或更新时自动备份旧文件到 `/var/lib/happy-automation-maintenance/.maintenance-channel-backups/<时间戳>/`（`0700`），并核验安装前后 Worker `MainPID` 与 `InvocationID` 不变。若宿主需开机自动补齐用户态临时锁（如 4090Wsl2 的 TestLoop 锁），由该用户将 `happy-worker-lock.conf` 放到 `~/.config/user-tmpfiles.d/` 并启用 `systemctl --user enable --now systemd-tmpfiles-setup.service`。

#### 运行中交接

可以带着在途任务、排队任务、取消中的任务及待核对的发送回执切换。发布协调器核对 Worker、机器、并发策略、授权绑定和定向取消记录。无法解释的整机排他占用、尚未判明的会话恢复和身份冲突仍会阻止切换。

新版本收到停机信号后立即封住派发。对于没有此能力的旧版本，协调器先对现有 `.queue-lock` 加共享锁，直到旧实例退出，阻止它再提交新派发。切换使用 `KillMode=process`，确认旧 PID 退出、原所有权释放且冷备通过后才启动新实例。两版读取器校验同一代队列。只有原任务的取消终态和进程组退出均可核实时，原进程消失才算预期取消。

维护状态中的 `stopToReadyMs` 和 `rollbackStopToReadyMs` 分别记录正向切换和回退从开始停止到新实例就绪检查通过的耗时，包含冷备与检查。控制面在此期间可能短暂不可用。另行核对业务会话 PID、启动时钟、cgroup 和执行进度。回退到旧版本可能失去已恢复的管理能力，保留原账本，按原 ID 查询。

#### 3.2 原请求目录安装、预检、启动、续办与回退命令

以 dev 从 Happy 仓库执行。先更新发布清单对应的 Git 校验仓，确保其能解析个人 fork/main 最新提交。按 2 节核对清单和 AGY 回放。stage 使用既有清单中的 stageId。用户维护目录与旧系统维护目录各自保留，旧系统定时轮换不删除用户目录中的备份。

```bash
tool=deploy/automation/worker-release.py
MAINT_DIR="$HOME/.local/state/happy-worker-maintenance/$stage_id"
python3 -I -B "$tool" --live
python3 -I -B "$tool" --install --manifest "$worker_manifest_json" --stage "$stage_id"
python3 -I -B "$MAINT_DIR/worker-release.py" --check --stage "$stage_id"
python3 -I -B "$MAINT_DIR/worker-release.py" --launch --stage "$stage_id"
python3 -I -B "$MAINT_DIR/worker-release.py" --status --stage "$stage_id"
python3 -I -B "$tool" --live
```

提交返回单元名，先查原单元及 `attempts/attempt-N/status.json`，等 `worker-verified` 且实际 PID、版本、CLI、队列留存与受保护进程一致再验收。预检后中断且确认没有提交时续用原目录 `--launch`。已经提交的操作只读取原进度。前置失败或确认原版恢复后使用原清单 `--install --retry`，再预检并启动新尝试。版本或身份不符、`recovery-unconfirmed`、无结论的切换须保留现场。

主动回退由同一安装目录执行 `python3 -I -B "$MAINT_DIR/worker-release.py" --rollback-launch --stage "$stage_id"`，核对 `rollback-complete` 和 `--live`。回退重查现行账本、在途会话、AGY 兼容、旧版文件和生效配置，保留上线后的任务。历史 root 请求保留原始记录，若须从它切回前版，在用户目录按原始双侧 SHA 准备反向发布清单并走完整校验。当前 `req-sleep-854df5480983` 的反向 stage 为 `restore-sleep-854df5480983`，已预检未启动。实际回退时复核基线和授权，重新执行该 stage 的 `--check`，再按正向提交反向清单。不得对尚未发布的反向 stage 调用 `--rollback-launch`。

#### 3.3 普通用户只读版本回读

```bash
# 1) 读取跨尝试脱敏汇总（无密钥/私密配置）
python3 -I -B deploy/automation/worker-release.py --status --dest "$MAINT_DIR" --stage "$stage_id"
# 或读取清单里配置的 publicStatusPath（0644）

# 2) 核对实际服务 PID、生效入口、环境变量与全局 CLI 符号链接
systemctl show happy-automation-worker.service -p ActiveState -p SubState -p MainPID -p ExecStart -p DropInPaths
readlink -f /home/dev/.local/bin/happy
cat /home/dev/.happy/daemon.state.json
```

### 4. 区分实际阻塞与已有/非阻塞场景

| 现象 | 属于什么 | 正确处置 |
| --- | --- | --- |
| `UNSAFE_RELEASE` | **安全边界（制品不在受控目录）** | 将发布包正式构建/物化到 `/home/dev/.local/share/happy-automation/releases/<name>` 后重跑 `--verify-manifest` |
| `BASELINE_ROLLBACK_INCOMPATIBLE` / `TARGET_REPLAY_INCOMPATIBLE` | **真实兼容阻塞**（例如 `b9da6e064` 缺 AGY 完整回放） | 先走 `establish-compat-baseline` 阶段切到兼容基线（如 `0b928a698`），再切目标版 |
| `RECOVERY_UNCONFIRMED_CANNOT_RETRY` / `recovery-unconfirmed` | **真实安全阻塞**（回退未确认） | 先用 --live、原回执及单元日志核对实际服务、drop-in 与账本状态，确认回到明确基线后再处理 |
| `fork/main` 已新增纯 Web 提交、`worker-release.py` 报错 | 若使用旧 `worker-ops.py` 则是**工具历史局限**；新版使用祖先判定不会因此阻塞 | 改用 `worker-release.py` 与清单校验 |
| 调用终端断开，但 `systemd-run` 单元仍在运行 | **已有正常特性**（独立单元持续执行） | 用 `--status` 与 `systemctl status <unit>` 查询结果，不要重复发起新单 |
| 要求“双人审批 / approvalOwner” | **非规范限制**（无代码与规则依据） | 不添加该门槛；只检查客观技术前置与对应授权 |

### 5. 需另行立项的已知边界外问题

1. **宿主授权读竞态误判（`hosted_authority_file_changed`）**：[hostedDotAuthority.ts](packages/happy-cli/src/codex/hostedDotAuthority.ts#L101-L114) 二次哈希仍包含会随 output ACK 递增的 `authority.revision`，需单独对照 TestLoop `assistant-hosted-input.ts` / `assistant-mandate.ts` 做受控追踪与回归修复（本轮未修改授权语义）。
2. **只读沙箱网络 `EPERM` 与验收分层**：[executionPolicy.ts](packages/happy-cli/src/codex/executionPolicy.ts#L49) 将 `read-only` 映射为无网络沙箱且 [runAgy.ts](packages/happy-cli/src/agyStream/runAgy.ts#L29) 拒绝 `HAPPY_TASK_RESTRICTION`，使线上浏览器（`9222`/`18194`/Tailnet）无法在纯 `read-only` 沙箱直接连通；需单独立项把“线上业务验收”与“无网代码审查”解耦，不靠临时放开全局权限或端口解决。

## Happy Web

个人 Web 地址为 https://szsp.suitbim.com.cn:7100/happy/ 及 https://desktop-8ut4p0p.taild92624.ts.net/happy/ 。两者均经本机 18194 网关，静态根为 `~/code/happy-local/web`。只用[统一入口](docs/release.md)让 TestLoop 发布校验过的同一份清单。8989 走独立的固定目录和用户单元。

## Relay

当前实例为本机 `/home/dev/code/happy-relay`，监听 `127.0.0.1:8193`，由本机 Nginx
剥离 `/home-relay` 前缀并转发 WebSocket。`RELAY_PUBLIC_URL` 历史上使用过私网和公网基址，操作前读回实际值；原镜像、主密钥和账号策略保持，数据库与附件迁到新的外部命名卷
`happy-relay_relay-data-tailscale-20261107`。

99.55 原 Relay 已停用，原卷与最终冷备保留。历史 SSH 脚本已要求显式传 `--host`，旧文档中的
99.55 定向发布也不代表当前本机目标；不要直接照搬旧命令覆盖已有本机卷。
具体启动、备份及回退约束见 [本机迁移记录](docs/deployment.md#本机与-tailscale-迁移2026-11-07)。

## 手机 App：OTA 与 TestFlight

个人 Expo 身份、`preview prophet` 渠道、预检、发布命令及回读要求见
[AGENTS.md](AGENTS.md#3-preview-prophet-的个人发布目标)。执行发布前阅读
[release 技能](.agents/skills/release/SKILL.md)，上游默认值以个人约定覆盖。

`packages/happy-app/app.config.js` 包含上游默认身份，个人发布必须显式加载已核验配置，
不能依赖未提交的本机修改。纯 JS OTA 保持与安装包兼容的 runtime；原生接口变化时，
更新 runtime 并重建安装包。原生构建与送达 TestFlight 分别核验，不将构建完成视为可安装。

统一入口按个人 profile 读回项目、渠道、最新更新并复核候选，禁止直接执行旧命令。

## CLI 与 daemon

本地构建、安装参考 [dev 技能](.agents/skills/dev/SKILL.md)。CLI 的包名是 `happy`，
构建使用 `pnpm --filter happy run build`；不默认替换为上游 npm 的 `happy@latest`。

先通过 `command -v happy` 与实际链接核对安装路径。已链接到目标源码且依赖未变时，
构建后显式重启 daemon，无需重复 `npm link`。停止与启动必须放在独立进程执行的同一
序列中，避免当前会话终止后停在未启动状态，具体要求见
[AGENTS.md](AGENTS.md#执行顺序与耗时控制2026-10-23-实操经验)。

重启后核对 daemon PID、实际 `dist/index.mjs` 路径和启动时间晚于构建产物 mtime；
版本号可能不变，不能仅靠版本号判断是否更新。已有会话进程不会随构建自动替换代码。
