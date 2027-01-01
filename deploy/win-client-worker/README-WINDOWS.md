# Happy Windows 客户端 + Worker 安装说明

本安装包为独立 Windows 桌面客户端与执行机（Worker）分发包，内置 Happy CLI、自动化 Worker、本地启动器与 Windows 本地 TestLoop Host。本机连接状态由桌面窗口展示，工作台使用正式 Happy Web，跟随远端站点更新。安装包不含账号和模型密钥。

## 安装和更新

双击 `HappySetup-<版本>-x64.exe` 为当前用户安装。默认目录是 `%LOCALAPPDATA%\HappyClientWorker\default`，安装结束自动打开 Happy。静默部署可用 `/VERYSILENT /SUPPRESSMSGBOXES /NORESTART /SP-`，指定目录可附加 `/DIR="D:\Happy"`。已有实例请使用原目录。

从托盘或面板点击「检查更新」。出现更高构建时点击「立即升级」，客户端会校验签名和安装器摘要，通过后自动切换并恢复服务。校验失败会保留当前版本。若仍有任务运行，请等任务结束再升级。可在 Windows 的「已安装的应用」卸载，保留账号和工作目录。

## 本机服务管理（Windows 原生版）

双击桌面「Happy」恢复本机服务。右键托盘图标选择「设置与诊断…」管理服务或卸载。关闭主窗口只隐藏到托盘。「退出 Happy」会停止服务并退出，有在途任务时会先请求确认。下次打开自动恢复已配对的 Worker 和已启用的 Dot。

桌面无法打开时，双击安装目录的 `重启服务.cmd`，或用 `scripts\Status-Happy.cmd` 检查端口、启动器与 Relay 连接。遇到端口冲突先核对占用程序，不要按进程名批量结束 Node。

卸载前核对目录，在管理窗口确认，或在命令窗口输入 `YES`，直接回车取消。卸载只移除本实例的程序、桌面快捷方式及当前用户启动项。保留 `config.json`、`state`、桌面登录数据、会话、日志及项目文件。若提示占用，请等任务完成，退出此实例后重试。重装、覆盖升级或回退时从独立解压目录运行对应版本安装程序，使用原目录和原实例名，再启动服务。不要删除保留目录或恢复出厂设置。

默认安装目录是 `%LOCALAPPDATA%\HappyClientWorker\default`。多实例使用带实例名的桌面图标。可在「设置与诊断…」修改工作目录，展开「诊断详情」查看服务状态。

### 本地 Dot 的记忆和职责

原生 Windows 版请退出旧 Worker 后在原实例、原安装目录覆盖升级，保留 state、配对账号和项目目录。重新启动后原有 Dot 直接使用新工具。历史上错存为事实的职责不会被自动改写，可在「记忆 → 当前 Dot → 查看全部记忆」核对，单独在「本 Dot」确认职责。

默认只写当前 Dot。明确说「用户级记住」可在本机同实例同账号的 Dot 之间共享。用户级读写需要在线核验 Relay 账号，内容保存在实例私有目录，未启用远端语义索引。连接失败先在本机配置中检测站点和账号，恢复后刷新，核对版本再重试。聊天中的「更新职责」直接修改本 Dot 的职责，下一轮起生效。记忆和职责写入均以宿主提交回执和面板回读为准。

清空当前对话会切换到新会话，保留记忆、职责、模型和授权。若提示正在处理，请待当前回合完成后重试。

## 1. 运行环境与分包结构（默认原生 Windows 精简包 + 可选 WSL2 组件）

安装时支持两种运行环境，**默认并预选 Windows 原生模式**：

| 分发产物 | 用途 | 系统前置依赖 | 私有状态保护 |
| --- | --- | --- | --- |
| **默认主包** `happy-client-worker-<ver>-win-x64.zip` | **Windows 原生模式完整离线包**（内置便携 Windows Node.js `v22.22.0` + 便携 Windows Codex `0.173.0-win32-x64` + 零符号链接 Windows Worker + 轻量启动器与内嵌首次配对页） | **无需 WSL2，无需预装 Node.js，无需管理员权限** | `<InstallDir>\state`（NTFS ACL 仅当前用户 SID 可访问） |
| **可选 WSL2 组件** `happy-worker-wsl2-runtime-<ver>-linux-x64.tar.gz` | 仅当安装时显式选择 `wsl2` 模式所需（与主包版本及 `defaults.json` 内置 SHA-256 严格绑定） | 需已安装 WSL2 及 Linux 发行版（如 Ubuntu-24.04），无需管理员权限 | WSL2 ext4 `~/.local/share/happy-win-client/<instance>/state`（`0700`/`0600`） |

> 安全约束：
> - 安装脚本**不会**自动开启或安装 WSL2，**不会**索取管理员权限，**不会**默认联网下载，也不会在 WSL2 缺失或可选组件缺失/损坏时静默回退到原生 Windows（交互模式仅在用户明确确认后切换；静默模式返回退出码 `2` 或 `4`）。
> - 无论使用本地离线 WSL2 组件还是通过 `-WslRuntimeUrl` 按需下载，均在解包前对 `defaults.json` 固定的 64 位 SHA-256 摘要与字节大小做强制校验；校验失败或下载异常时立即删除临时文件并拒绝安装。

## 2. ZIP 离线安装与命令行参数

1. 解压默认主包 ZIP 到任意普通用户目录（支持无管理员权限与未开启开发者模式，不含符号链接）。
2. 如需**离线安装 WSL2 模式**，将同版本可选组件 `happy-worker-wsl2-runtime-<ver>-linux-x64.tar.gz` 放在解压后的 `happy-win` 目录同级（或通过 `-WslRuntimeArchive <路径>` 指定）。
3. 双击 `Install-Happy-Windows.cmd`，或使用 PowerShell 参数化安装：

```powershell
# 1) 静默安装（默认 Windows 原生模式，完全离线，默认 Relay 为 https://szsp.suitbim.com.cn:7100/home-relay/）
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\install.ps1 -NonInteractive -NoOpenBrowser

# 2) 显式指定 Windows 原生模式与自定义实例/端口/项目目录
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\install.ps1 -RuntimeMode windows -InstanceName mywin -ProjectDir D:\my-project

# 3) 显式选择 WSL2 模式（使用本地离线可选组件，强制 SHA-256 校验）
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\install.ps1 -RuntimeMode wsl2 -WslDistro Ubuntu-24.04 -WslRuntimeArchive C:\Downloads\happy-worker-wsl2-runtime-<ver>-linux-x64.tar.gz -ProjectDir D:\my-project

# 4) 显式选择 WSL2 模式并从受信 HTTPS 源按需下载（下载后按固定 SHA-256 校验）
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\install.ps1 -RuntimeMode wsl2 -WslDistro Ubuntu-24.04 -WslRuntimeUrl https://<trusted-host>/happy-worker-wsl2-runtime-<ver>-linux-x64.tar.gz -ProjectDir D:\my-project
```

默认内置 Relay：`https://szsp.suitbim.com.cn:7100/home-relay/`（安装时可用 `-RelayUrl` 覆盖，也可在首次配对时展开「站点与工作目录」修改）。

## 3. 安装目录与离线操作

日常启动请用桌面图标或安装目录的 `HappyDesktop.exe`。`happy.cmd` 是命令行入口。原生模式的 `卸载客户端.cmd` 需要确认，保留用户数据。`重启服务.cmd` 会检查活动任务并恢复服务。

排障时进入安装目录下的 `scripts`。`Status-Happy.cmd` 查看状态，`Repair-Happy.cmd` 修复当前用户的私有目录权限，`Open-Happy-Console.cmd` 打开本机控制台。也可用 PowerShell 运行 `.\start.ps1`、`.\stop.ps1` 和 `.\restart.ps1`。端口由当前实例配置决定。

## 4. Windows 原生空闲休眠、唤醒与跨重启安全接管

Windows 原生模式现已支持原生进程身份校验、空闲休眠、单次唤醒与跨 Worker/Daemon 重启安全接管：

- **进程归属与防 PID 重用**：基于 Windows `Win32_Process`（`ProcessId`、`ParentProcessId`、`CreationDate`、`ExecutablePath`、`GetOwnerSid`）与 `Win32_OperatingSystem.LastBootUpTime` 派生 `bootID`，结合当前用户 NTFS ACL 私有状态目录中的 `(pid, startTicks)` 启动绑定，严格防范 PID 重用、跨用户冒充、工作区变更与权限收窄，并区分**服务重启**（同 `bootID` 可验证并安全接管）与**整机重启**（`bootID` 变化则拒绝复用旧 PID）。
- **真正空闲检测与默认策略**：保留默认 **30 分钟** 空闲休眠策略（可通过 `HAPPY_CODEX_IDLE_SLEEP_MS` / `HAPPY_TASK_IDLE_SLEEP_MS` 调整），检查进程树确认无活跃子命令、无待审批请求与未确认输出后才交接休眠检查点（持久化至 `sessions.json` 并与 Relay 校验），绝不以强杀活跃任务代替休眠。
- **单次唤醒与跨重启接管**：休眠期间或任务在途重启 Worker/Daemon 后，新守护进程自动恢复休眠检查点或安全接管既有任务进程；人工回复或 Dot 新消息按原授权、原工作区与原执行器单次唤醒，重复唤醒幂等、越权唤醒拒绝。

## 5. 执行器自动发现与已有登录态安全复用

Worker 仅在**当前所选运行环境**内自动探测本地执行器（`codex`、`claude`、`agy`、`codebuddy`），**绝不直接读取、拷贝、输出或上传用户密钥/令牌，不跨环境搬运凭据，不修改用户已有登录配置，也不触发付费调用**：

- **4 级能力区分**：在本地状态接口与 Happy Web / 移动端 `设置 → 大模型供应商` 中明确区分：
  1. `CLI 存在 (installed)`（含路径、版本、内置标记）
  2. `认证/配置状态 (authenticated)`（优先识别绑定的 BYOK API Key / 环境变量；否则仅通过官方只读状态命令 `claude auth status`、`codex login status`、`agy models` 验证，不再因空目录存在误报已认证）
  3. `模型列表可读 (canListModels / modelsCount)`
  4. `实际可执行 (executable)` 及明确的 `unavailableReason`
- **双端下拉一致**：同一台配对机器上，电脑 Web 与移动端共享同一套机器元数据与目录刷新逻辑；未登录的 CLI 不会在活跃派活/新建会话下拉中误显示为就绪，配置或登录后实时刷新。

## 6. 首次使用本地 Dot

1. 解压后双击 `happy-win` 中的 `Install-Happy-Windows.cmd`。首次使用可直接点击「配对这台电脑」，在 Happy 账号窗口确认。仅需自定义配置时展开「站点与工作目录」。
2. 账号确认后会自动同步本机 Dot 授权并复用现有模型登录。缺少模型凭据时，按提示登录 Codex 或配置本机 API Key。已明确撤销的授权不会静默恢复。
3. 就绪后自动进入工作台。再次启动时可在桌面窗口查看连接状态、打开 Happy，或展开诊断查看详情。重启服务后状态自动更新。

### 本机派活权限和回执

- 启用时 Codex 权限列表默认提供 Auto、Workspace（工作区写入沙箱内免询问）、Read、Default 和 YOLO（无沙箱、免询问）；默认仍为 Default，可选不代表自动选中。未设置的机器继承账号的派活设置。对话框上方「本次权限」只影响下一条消息，提交后恢复继承。本次指定的工作目录不会改写本机登记路径。
- Codex 的 Workspace（safe-yolo）在工作区写入沙箱内免询问。YOLO 关闭沙箱和审批，可使用当前 Windows 用户的全部权限。Claude Code 的 Auto、acceptEdits、plan 和跳过审批的 bypassPermissions 有独立授权，实际可用项受本机执行器与连接范围限制。Windows 本机 Dot 目前只派发 Codex。
- 在「设置 → 派活模型」选择机器和连接，核对权限是否可见，再选择默认权限并保存。机器专属设置优先于账号默认值。保存后无需额外弹窗或再次审批即可生效。若某受限连接或旧版未升级客户端未提供对应模式，请核对限制或升级客户端。已选的单次权限与执行会话回执不符时停止发送。
- 本机对话显示 Dot 收到消息、准备派活、Worker 排队、任务送达和执行回合状态。只有创建会话的回执还不能说明任务已送达。遇到连接中断请核对原请求，不要重复派发。
- 升级保留旧授权和本地 `state/`、`config.json`。旧版只有四档 Codex 权限的普通登记在升级并启动新版 Worker 后，会在现有可信签名链路内自动同步为五档（保留原身份、工作台与历史，保留所有模型限制与用户明确收窄的权限），无需打开控制台勾选开关、手动更新登记或前往助手连接再次审批。
- 原生 Windows 自带密钥配置使用 Codex 非提权沙盒。受限 PowerShell 可用内置命令和纯文本输出。只读模式下写入会被拒绝。「执行回合已结束」表示已经收到该回合的结果，是否完成目标需核对正文。工作详情的「移出待办」只将卡片放入历史，可恢复，保留执行会话和目录。
- 本地 Dot 默认沿用本机权限，无需绑定项目。登记目录是起始位置，单次选择其他工作目录会单独核验路径。执行器权限、签名登记、明确设置的目录限制和撤销仍然有效。模型目录需要 options.list 和 tasks.create。执行还需要 sessions.send、requests.get、sessions.status、sessions.logs 和 sessions.result。若看到授权范围拒绝，请核对提示中的阶段、账号、机器、登记目录和权限。结果未知时保留原实例和连接，重连后核对原请求，勿撤销或重发。
- 看到「尚无法核实」时，先保留配对和原工作目录，从「工作」进入详情并选择「在对话中跟进此工作」。跟进按当前对话中的工作编号查询，不再创建执行任务。新版暂停查询时也可发“进度如何”复查原请求。可在「本 Dot → ⋯ → 管理连接与授权 → 电脑访问范围」核对当前机器。Windows 原生执行器无法强制目录隔离，有限制时阻止新派活，原工作目录仍被允许时可查询原回执。升级请保留原安装目录和账号。若安装器提示文件占用，先确认执行回合已结束，再关闭该实例的空闲执行会话和 Worker，原目录安装后从本机引导启动。不要恢复出厂设置。只有显示「未送达」或「尚未创建执行会话或发送任务」才能确认这一阶段没有派出任务。
- 重连会按原编号复查。若 Worker 刚启动时暂不可用，会有限次重试。即使对话里已有下一条指令，也可以发送“进度如何”唤醒暂停的查询。之前排队的指令会保留，并在原工作结束后按顺序处理。
- 原请求回报前重复提交相同文字及相同选项会合并，收到回报后可再次派发。

### 关闭、恢复与隐私

- 每台电脑首次启用时在当前账号下新建本地工作台。其他设备登录同一账号可查看会话。本机离线时无法进行新的本地决策。关闭网页不停止 Worker，停止 Worker 同时停止本地 Host。再次启动 Happy 会恢复已配对服务。
- Dot 共用一个 Host。保存或切换本机 Codex 供应商后，当前回合继续执行，下一回合自动使用最新地址和密钥，无需重启服务。原模型在新供应商中不可用时，使用新供应商的默认模型。任务交给 Worker 执行。对话、职责、相关记忆和待办会作为模型输入。工作台、记忆及回执保存在当前安装实例的私有状态目录，使用内置 SQLite，无需单独安装记忆服务。
- 断线后检查网络、Control 批准和 Worker 状态，恢复连接后使用原请求号查询进度。权限异常请用「修复权限」或双击 `scripts\Repair-Happy.cmd`。重复安装在原目录保留状态。切换账号前请停止 Worker，在控制台核对换绑，勿复制凭据。原账号的本地状态不会自动迁移到新账号。
