# Happy Windows 客户端 + Worker 安装说明

本安装包为独立 Windows 桌面客户端与执行机（Worker）分发包，仅提供 Happy Web 本地入口、Happy CLI 与自动化 Worker，不部署服务器组件或 TestLoop 全家桶，也不内置任何账号密钥或模型 API Key。

## 1. 运行环境与分包结构（默认原生 Windows 精简包 + 可选 WSL2 组件）

安装时支持两种运行环境，**默认并预选 Windows 原生模式**：

| 分发产物 | 用途 | 系统前置依赖 | 私有状态保护 |
| --- | --- | --- | --- |
| **默认主包** `happy-client-worker-<ver>-win-x64.zip` | **Windows 原生模式完整离线包**（内置便携 Windows Node.js `v22.22.0` + 便携 Windows Codex `0.173.0-win32-x64` + 零符号链接 Windows Worker + Happy Web） | **无需 WSL2，无需预装 Node.js，无需管理员权限** | `<InstallDir>\state`（NTFS ACL 仅当前用户 SID 可访问） |
| **可选 WSL2 组件** `happy-worker-wsl2-runtime-<ver>-linux-x64.tar.gz` | 仅当安装时显式选择 `wsl2` 模式所需（与主包版本及 `defaults.json` 内置 SHA-256 严格绑定） | 需已安装 WSL2 及 Linux 发行版（如 Ubuntu-24.04），无需管理员权限 | WSL2 ext4 `~/.local/share/happy-win-client/<instance>/state`（`0700`/`0600`） |

> 安全约束：
> - 安装脚本**不会**自动开启或安装 WSL2，**不会**索取管理员权限，**不会**默认联网下载，也不会在 WSL2 缺失或可选组件缺失/损坏时静默回退到原生 Windows（交互模式仅在用户明确确认后切换；静默模式返回退出码 `2` 或 `4`）。
> - 无论使用本地离线 WSL2 组件还是通过 `-WslRuntimeUrl` 按需下载，均在解包前对 `defaults.json` 固定的 64 位 SHA-256 摘要与字节大小做强制校验；校验失败或下载异常时立即删除临时文件并拒绝安装。

## 2. 安装与命令行参数

1. 解压默认主包 ZIP 到任意普通用户目录（支持无管理员权限与未开启开发者模式，不含符号链接）。
2. 如需**离线安装 WSL2 模式**，将同版本可选组件 `happy-worker-wsl2-runtime-<ver>-linux-x64.tar.gz` 放在解压后的 `happy-win` 目录同级（或通过 `-WslRuntimeArchive <路径>` 指定）。
3. 双击 `Install-Happy-Windows.cmd`，或使用 PowerShell 参数化安装：

```powershell
# 1) 静默安装（默认 Windows 原生模式，完全离线，默认 Relay 为 https://szsp.suitbim.com.cn:7100/home-relay/）
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\install.ps1 -NonInteractive -NoOpenBrowser

# 2) 显式指定 Windows 原生模式与自定义实例/端口/项目目录
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\install.ps1 -RuntimeMode windows -InstanceName mywin -Port 18765 -ProjectDir D:\my-project

# 3) 显式选择 WSL2 模式（使用本地离线可选组件，强制 SHA-256 校验）
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\install.ps1 -RuntimeMode wsl2 -WslDistro Ubuntu-24.04 -WslRuntimeArchive C:\Downloads\happy-worker-wsl2-runtime-<ver>-linux-x64.tar.gz -ProjectDir D:\my-project

# 4) 显式选择 WSL2 模式并从受信 HTTPS 源按需下载（下载后按固定 SHA-256 校验）
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\install.ps1 -RuntimeMode wsl2 -WslDistro Ubuntu-24.04 -WslRuntimeUrl https://<trusted-host>/happy-worker-wsl2-runtime-<ver>-linux-x64.tar.gz -ProjectDir D:\my-project
```

默认内置 Relay：`https://szsp.suitbim.com.cn:7100/home-relay/`（安装时可用 `-RelayUrl` 覆盖，或在本地控制台 `/client-setup` 随时修改）。

## 3. 安装目录与日常运维命令（区分网页启动器与 Worker，无需重装即可恢复）

默认安装到 `%LOCALAPPDATA%\HappyClientWorker\<instance>`，网页启动器（本地 Web 与控制台 `http://127.0.0.1:<port>/`）与本机 Worker（后台执行机）相互独立。日常使用**无需重新运行安装程序**，直接使用安装目录中的以下入口：

- `Open-Happy-Web.cmd`：启动并打开本地 Happy Web (`http://127.0.0.1:<port>/`)；若本机已配对且未手动停止 Worker，会自动拉起 Worker（若此前执行过手动停止，则尊重显式停止，不会擅自拉起；重复双击幂等安全）。
- `Open-Happy-Console.cmd`：仅确保本地网页启动器运行并直接打开本机控制台 (`http://127.0.0.1:<port>/client-setup`)，不强制启动 Worker。
- `Start-Happy.cmd`：启动本地网页启动器（已配对且未手动停止时同时恢复 Worker；加 `-LauncherOnly` 仅启启动器，加 `-StartWorker` 显式启动 Worker）。
- `Stop-Happy.cmd`：优雅停止本地启动器与 Worker，并记录 Worker 为“显式停止”（支持 `-WorkerOnly` 仅停 Worker 或 `-LauncherOnly` 仅停启动器；原生模式先发 Daemon `/stop`，不误杀独立子会话）。
- `Restart-Happy.cmd`：平滑重启启动器与运行中的 Worker（若 Worker 此前已显式停止则仅重启启动器；支持 `-LauncherOnly`、`-WorkerOnly`、`-StartWorker`）。
- `Status-Happy.cmd`：查看当前 `RuntimeMode`、网页启动器（含端口占用检测）、私有状态 ACL 健康度与 Worker 状态。
- `Repair-Happy.cmd`：原地安全修复 `state` 目录的当前用户 NTFS ACL 权限并校验身份/配对完整性，不删除、不重置，也不接管他人文件或跟随链接目标。
- `happy.cmd`：内置便携 Happy CLI 入口（原生模式直接使用内置 `runtime-win\node.exe`，无需系统 Node.js）。
- `Uninstall-Happy.cmd`：停止并卸载当前实例（默认保留私有状态目录；加 `-RemoveState` 或 `-RemoveWslState` 一并清除状态）。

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

## 6. 首次使用、配对、可选 Control 登记与安全边界

1. 打开 `http://127.0.0.1:<port>/`（或双击 `Open-Happy-Web.cmd`）登录 Happy 账号：
   - **已有账号 / 管理员开通的受邀账号（免手机）**：直接点 **「使用恢复密钥登录（免手机）」** 输入恢复密钥登录；重开浏览器会自动保持登录状态。
   - **纯电脑首次使用**：点 **「纯电脑首次使用（创建新账号）」**（若远端 Relay 开启了账号白名单返回 403，界面会明确提示，改用恢复密钥登录或联系管理员开通）。
   - **可选连接手机**：随时可在右上角或设置中进入「下载与访问 / 连接手机」。
2. 打开 `http://127.0.0.1:<port>/client-setup`（或从 Happy Web 侧边栏 / 设置 / Agents 页点击「本机 Worker 控制台」），点击 **「配对本机 Worker」** 并在 Happy Web 批准设备绑定；批准页面会给出明确成功反馈与返回控制台入口。
3. 点击 **「启动本机 Worker」**，机器上线后即可在 Happy Web 新建并运行本地会话。
4. **（可选）远端 Control / Dot 自动派活登记**：普通 Happy Web 本地会话**无需**此步骤。仅当需要通过远端 Dot 自动派活到此电脑时，再点击「申请远端 Control / Dot 登记」并在 `/settings/automation` 核对 Ed25519 指纹批准。
