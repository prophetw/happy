# Happy Windows 客户端 + Worker 安装说明

本安装包为独立 Windows 桌面客户端与执行机（Worker）分发包，仅提供 Happy Web 本地入口、Happy CLI 与自动化 Worker，不部署服务器组件或 TestLoop 全家桶，也不内置任何账号密钥或模型 API Key。

## 1. 运行环境选择（默认 Windows 原生，可选 WSL2）

安装时支持两种运行环境，**默认并预选 Windows 原生模式**：

| 运行模式 | 默认状态 | 系统前置依赖 | 私有状态保护 | 适用场景 |
| --- | --- | --- | --- | --- |
| **Windows 原生 (`windows`)** | **默认（交互预选 / 静默默认）** | **无需 WSL2，无需预装 Node.js，无需管理员权限** | `<InstallDir>\state`（NTFS ACL 仅当前用户 SID 可访问） | 绝大多数 Windows 用户开箱即用 |
| **WSL2 Linux (`wsl2`)** | 可选 | 需已安装 WSL2 及 Linux 发行版（如 Ubuntu-24.04），无需管理员权限 | WSL2 ext4 `~/.local/share/happy-win-client/<instance>/state`（`0700`/`0600`） | 需要复用 WSL2 Linux 工具链与已有 Linux CLI 环境的用户 |

> 安全约束：安装脚本**不会**自动开启或安装 WSL2，**不会**索取管理员权限修改系统，也不会在显式选择 `wsl2` 且缺失环境时静默回退（交互模式会明确询问是否改选原生 Windows；静默模式返回退出码 `2` 并给出指引）。

## 2. 安装与命令行参数

1. 解压 ZIP 到任意普通用户目录（支持无管理员权限与未开启开发者模式，原生目录不含符号链接）。
2. 双击 `Install-Happy-Windows.cmd`：
   - 交互提示中直接回车（或输入 `1`）安装 **Windows 原生模式**；输入 `2` 安装 **WSL2 Linux 模式**。
3. 静默 / 参数化安装示例（PowerShell）：

```powershell
# 静默安装（默认 Windows 原生模式，默认 Relay 为 https://szsp.suitbim.com.cn:7100/home-relay/）
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\install.ps1 -NonInteractive -NoOpenBrowser

# 显式指定 Windows 原生模式与自定义实例/端口/项目目录
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\install.ps1 -RuntimeMode windows -InstanceName mywin -Port 18765 -ProjectDir D:\my-project

# 显式选择 WSL2 模式（仅此时检查 WSL2 与 Linux 发行版）
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\install.ps1 -RuntimeMode wsl2 -WslDistro Ubuntu-24.04 -ProjectDir D:\my-project
```

默认内置 Relay：`https://szsp.suitbim.com.cn:7100/home-relay/`（安装时可用 `-RelayUrl` 覆盖，或在本地控制台 `/client-setup` 随时修改）。

## 3. 安装目录与日常运维命令

默认安装到 `%LOCALAPPDATA%\HappyClientWorker\<instance>`，安装后会生成以下入口：

- `Open-Happy-Web.cmd`：启动并打开本地 Happy Web (`http://127.0.0.1:<port>/`)
- `Start-Happy.cmd`：启动本地 Web 启动器（加 `-StartWorker` 同时拉起 Worker）
- `Stop-Happy.cmd`：优雅停止本地启动器与 Worker（原生模式先发 Daemon `/stop`，超时再用 `taskkill /T /F` 清理进程树）
- `Restart-Happy.cmd`：平滑重启启动器与运行中的 Worker
- `Status-Happy.cmd`：查看当前 `RuntimeMode`、启动器与 Worker 状态
- `happy.cmd`：内置便携 Happy CLI 入口（原生模式直接使用内置 `runtime-win\node.exe`，无需系统 Node.js）
- `Uninstall-Happy.cmd`：停止并卸载当前实例（默认保留私有状态目录；加 `-RemoveState` 或 `-RemoveWslState` 一并清除状态）

## 4. 配对、审批与安全模型

1. 打开 `http://127.0.0.1:<port>/` 登录 Happy 账号；
2. 打开 `http://127.0.0.1:<port>/client-setup` 点击 **「一键配对本机 Worker」** 并在 Happy Web 批准设备绑定；
3. 点击 **「申请登记到远端 Control」**，随后前往 `/settings/automation` 核对 Worker Ed25519 指纹并批准；
4. 点击 **「启动 Worker」**，即可开始接收经授权项目目录的任务执行。

安全边界：
- 仅授权你显式指定的本地盘符目录（拒绝 UNC `\\` 路径、盘符根目录与符号链接逃逸）；
- 私有身份密钥、配对凭证与自带 API Key 仅存储在当前运行环境的私有状态目录内（Windows 模式由 NTFS `icacls` 限定仅当前用户 SID；WSL2 模式存放在 ext4 `0700/0600` 目录）；
- 防重复启动锁保证同一实例不会并发启动多个 Worker 或在 Windows/WSL2 两套模式间同时占用。

## 5. 执行器自动发现与已有登录态复用

安装并启动后，Worker 仅在**当前所选运行环境**内自动探测本地执行器（`codex`、`claude`、`agy`、`codebuddy`），**不会跨 Windows/WSL 搬运凭据，也不读取或打印用户明文密钥/令牌**：

- **内置 Codex**：Windows 原生模式自带便携 `runtime-win\codex\bin\codex.exe`（`0.173.0-win32-x64`），WSL2 模式自带 `0.173.0-linux-x64`。
- **已有 CLI 与认证复用**：自动识别当前环境 PATH 及常见用户安装目录（如 `%APPDATA%\npm`、`%USERPROFILE%\.local\bin`、`%LOCALAPPDATA%\Programs\antigravity-cli`）中的 `codex` / `claude` / `agy` / `codebuddy`，通过配置文件/登录态存在性区分 **已发现 / 已认证 / 实际可执行 / 不可用原因**。
- **自带 API Key（BYOK）**：可在 Happy Web `设置 → 大模型供应商` 或 `/client-setup` 中配置 DeepSeek、OpenAI、Anthropic 或兼容网关 Key（仅写入本机私有目录，不回传明文到 Relay）。

## 6. Windows 原生模式已知能力边界

- **Linux `/proc` 会话休眠接管 (`sessionSleep`)**：Windows 原生模式不支持，已在状态探测中明确标注为不支持（不影响正常任务执行、取消与结果回传）。
- **跨重启子会话热接管 (`crossRestartHandoff`)**：Windows 原生模式不支持，重启时采用优雅停止与重新启动。
- 若明确需要上述 Linux 特性或依赖 Linux 容器/工具链，可在安装时显式选择 `-RuntimeMode wsl2`。
