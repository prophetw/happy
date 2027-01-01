# Happy Windows Desktop（轻量桌面壳）构建与接入说明

本目录交付 **Happy Windows 轻量桌面壳（`HappyDesktop.exe`）** 及其独立构建脚本与接口协议，复用仓库既有 Tauri v2 工程（`packages/happy-app/src-tauri`）与系统内置 Windows WebView2，不另建业务前端、不另建发布系统。

## 1. 架构与安全边界摘要

| 维度 | 设计约定 |
| --- | --- |
| **前端复用** | 复用正式 Happy Web 和启动器的首次配对卡片。本机管理使用内嵌设置与诊断窗口，旧控制台仅用于排障。 |
| **本地服务复用** | 100% 复用既有 `%LOCALAPPDATA%\HappyClientWorker\<instance>` 目录、`config.json`、`defaults.json`、`VERSION`、`state/` 及 `scripts/{start,stop,restart,repair,status}.ps1`；不重复造启动器或 Worker。 |
| **双窗口权限隔离** | - **`main` 业务窗口**：仅加载配置中的 `formalWebUrl` 或本实例 `http://127.0.0.1:<port>`，**零 Tauri IPC 权限**（不在任何 capability 中授权，禁止远端通用 IPC / 命令 / 文件 / 注册表访问）。<br>- **`control` 可信本地控制台窗口**：仅加载二进制内嵌的本地静态资源（`tauri.localhost`），严格 CSP（无 `unsafe-inline` 脚本、无 `innerHTML`），所有本机特权操作仅由该窗口显式触发，并在 Rust 命令层二次校验窗口标签与来源。 |
| **导航与外链控制** | `main` 窗口仅允许同源 `formalWebUrl` 与本实例 `127.0.0.1:<port>`；非允许来源的 `https://` 链接改由系统默认浏览器打开；无条件拦截 `file:`、`javascript:`、`data:`、`smb:`、`ms-msdt:` 等危险协议；`control` 窗口禁止跳离本地内嵌源。 |
| **WebView2 隔离** | 每个实例使用独立 WebView2 数据目录 `<InstallDir>\desktop-webview`，保护正式账号，允许 QA / 多实例并行运行且互不串号，升级保留登录态。 |
| **密钥与日志红线** | 禁止将任何 Token / Recovery Key / API Key 写入 URL、命令行参数、托盘提示或 `logs\desktop.log`；所有记录 URL 均自动剥离 query 与 fragment。 |

---

## 2. 生命周期与交互语义

1. **单实例（按 `InstallDir` 隔离）**
   - 使用按规范化 `InstallDir` SHA-256 派生的 Win32 命名互斥锁 `Local\HappyDesktop_Mutex_<hash16>` 与唤醒通道 `Local\HappyDesktop_Event_<hash16>`（不额外占用网络端口）。
   - 重复启动同一实例时，唤醒并前置已有窗口后立即退出（退出码 `0`），**绝不重复启动 Launcher 或 Worker**。
   - 不同 `--install-dir` 的隔离实例可同时运行、互不干扰。
2. **隐藏与退出**
   - 点主窗口的 X 会隐藏到托盘。托盘依次显示状态与进行中任务数、打开 Happy、设置与诊断…、重启服务、检查更新、退出 Happy。
   - 退出 Happy 先检查活动任务，需要时请求确认，停服成功后再退出。安装维护专用的 `--quit-desktop` 只关闭桌面进程。
3. **服务恢复**
   - 启动、再次打开和「启动 / 恢复服务」均调用 `scripts\start.ps1 -ResumePaired`，验证端口归属，复用当前实例的启动器与 Worker，按配对状态恢复未运行的 Worker 和已启用的 Dot。停止仅影响当前运行，不跨启动生效。
   - 启动时显示本机状态或首次配对卡片。托盘和诊断共用一份快照，状态变化才推送。已在线每 60 秒读取本机状态。本机 Dot 启用后每 2 秒查看状态文件的修改时间，任务数变化时提前刷新。计数取宿主工作项（含排队），保活会话只用于停止和升级保护。服务恢复时每 2 秒检查一次，持续异常时降至每 15 秒一次。默认折叠诊断，定时检查只访问本机。
   - 版本检查按 `VERSION` 中的数字版本和 `BuildNumber` 比较。远端清单必须有 `buildNumber` 且严格更新，并通过清单验签，才提供升级入口。
4. **可选开机自启（用户级、按实例隔离）**
   - 默认关闭，仅由用户在可信本地窗口显式开启。
   - 写入当前用户注册表 `HKCU\Software\Microsoft\Windows\CurrentVersion\Run`，值名固定为 `HappyDesktop_<safe_instance>`，值内容为 `"<HappyDesktop.exe>" --install-dir "<InstallDir>" --start-hidden`（无需管理员权限；QA 实例可独立开关与清理）。
5. **本地目录选择**
   - 在可信本地窗口通过 Win32 原生文件夹选择对话框（`IFileOpenDialog` + `FOS_PICKFOLDERS`）选择授权工作目录，校验为存在的本地目录后通过本机启动器 `POST /api/local/config`（带 `X-Happy-Local: 1`）或停服安全写入 `config.json` 保存。

---

## 3. 独立构建命令与环境要求

### 前置依赖（Windows 构建机）
- Rust `x86_64-pc-windows-msvc` 工具链（`rustc >= 1.77.2`，`cargo`）
- Visual Studio 2022 Build Tools / Community（MSVC C++ x64 + Windows 10/11 SDK）
- 运行端仅需 Windows 10/11 系统自带 WebView2 Runtime（Evergreen），**无需管理员权限、无需 Node.js、无需 Expo 前端打包**。

### 构建命令

**在原生 Windows PowerShell 执行：**
```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\deploy\win-desktop\build-win-desktop.ps1 `
  -OutputDir .\.e2e-artifacts\win-desktop `
  -TargetDir D:\happy-desktop-target
```

**在 WSL2 中调用（自动透传至宿主机 Windows 构建并回收产出到指定目录）：**
```bash
bash deploy/win-desktop/build-win-desktop.sh \
  --output-dir .e2e-artifacts/win-desktop \
  --target-dir 'D:\happy-desktop-target'
```

> **磁盘提示**：通过 `-TargetDir` / `--target-dir` 将 Cargo 中间产物放到 Windows 大容量盘（如 `D:\`），避免占用 WSL2 根分区空间。

---

## 4. 构建产物清单

构建完成后在 `-OutputDir` 生成以下 3 个文件（无符号链接、无额外 DLL 依赖）：

| 文件 | 说明 |
| --- | --- |
| `HappyDesktop.exe` | 独立 Windows x64 GUI 可执行文件（Tauri v2 + 系统 WebView2，预期约 5–12 MiB） |
| `HappyDesktop.exe.sha256` | 标准 SHA-256 校验文件（`<64位十六进制>  HappyDesktop.exe`） |
| `desktop-build-manifest.json` | 机器可读构建元数据（含 `schemaVersion`、`artifact`、`arch`、`desktopVersion`、`sourceSHA`、`bytes`、`sha256`、`builtAt`） |

`desktop-build-manifest.json` 示例：
```json
{
  "schemaVersion": 1,
  "artifact": "HappyDesktop.exe",
  "arch": "x86_64-pc-windows-msvc",
  "desktopVersion": "0.1.0",
  "sourceSHA": "0123456789abcdef0123456789abcdef01234567",
  "bytes": 8421376,
  "sha256": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  "builtAt": "2026-12-25T05:00:00Z"
}
```

---

## 5. 集成方接入约定（给 `win-client-worker` / `install.ps1` / `happy-release`）

### 5.1 安装目录布局与自动发现
将 `HappyDesktop.exe` 放入 ZIP 与目标安装目录的以下任一位置均可自动识别：
- **推荐**：`<InstallDir>\HappyDesktop.exe`
- **兼容**：`<InstallDir>\desktop\HappyDesktop.exe`

`InstallDir` 解析优先级：
1. `--install-dir <path>` 命令行参数
2. 环境变量 `HAPPY_DESKTOP_INSTALL_DIR`
3. 可执行文件所在目录（若存在 `config.json`、`scripts\start.ps1` 或 `defaults.json`）
4. 可执行文件父目录（兼容 `<InstallDir>\desktop\HappyDesktop.exe`）
5. `%LOCALAPPDATA%\HappyClientWorker\<instance>`（`<instance>` 取 `--instance <name>`，默认 `default`）

### 5.2 命令行参数协议
| 参数 | 作用 |
| --- | --- |
| `--install-dir <path>` | 显式绑定目标实例安装目录（强烈建议快捷方式与开机自启均显式传入） |
| `--instance <name>` | 未传 `--install-dir` 时指定实例名（默认 `default`） |
| `--start-hidden` / `--background` | 启动后直接驻留系统托盘，不自动弹出主窗口（供开机自启使用） |
| `--open-control` | 启动后打开可信本地状态与设置窗口 |
| `--no-auto-start-service` | 启动桌面壳时不自动调用 `scripts\start.ps1` |
| `--quit-desktop` | 向同一 `InstallDir` 已运行的桌面壳发送优雅退出信号（**仅退出桌面壳，不强杀后台 Worker/活动任务**），供覆盖升级前调用 |
| `--disable-autostart` | 仅清理当前实例在 `HKCU\...\Run` 下的开机自启项并退出（退出码 `0`），供 `uninstall.ps1` 调用 |
| `--print-resolved-config` | 输出脱敏后的 JSON 配置解析结果并退出（无 GUI、零密钥，便于安装器/CI 校验） |

### 5.3 快捷方式、覆盖升级与卸载配合
- **桌面 / 开始菜单主快捷方式**：
  - 目标：`<InstallDir>\HappyDesktop.exe`
  - 参数：`--install-dir "<InstallDir>"`
  - 工作目录：`<InstallDir>`
  - 默认实例只创建 `Happy.lnk`。根目录保留 `happy.cmd`、`重启服务.cmd`、`卸载客户端.cmd`，诊断脚本在 `scripts\` 下。
- **覆盖升级前（`install.ps1`）**：
  - 若 `<InstallDir>\HappyDesktop.exe` 正在运行，先执行（注意 `HappyDesktop.exe` 为 Windows GUI 子系统程序，PowerShell 须使用 `Start-Process -Wait` 等待退出完成）：
    ```powershell
    Start-Process -FilePath "$InstallDir\HappyDesktop.exe" -ArgumentList @("--install-dir", $InstallDir, "--quit-desktop") -Wait
    ```
    等待原桌面壳退出后再覆盖该文件（保留 `<InstallDir>\desktop-webview` 登录态与 `<InstallDir>\state` 私有数据）。
- **卸载（`uninstall.ps1`）**：
  - 先通过 `Start-Process -Wait` 依次执行 `--quit-desktop` 与 `--disable-autostart`，清理当前实例的自启注册表项，再按既有卸载策略删除文件。

### 5.4 签名升级

托盘和面板共用检查更新命令。默认读取正式站点的 `/happy/assets/windows/release.json`，支持安装包中 `defaults.json` 的受信 HTTPS 来源。检查和下载均拒绝重定向。只有原生 Windows 实例使用一键升级。

清单包含包版本、构建号、ZIP、可选组件、安装器的 URL、字节数和 SHA-256。签名覆盖移除 `signature` 后按键递归排序的紧凑 UTF-8 JSON，签名字段为 Ed25519 签名的十六进制。客户端内置公钥，只允许严格更高的已签名版本。旧清单缺构建号时继续保留当前版本。

点击「立即升级」后，客户端检查活动任务、下载至当前用户临时目录、从磁盘重新读取并核实长度与 SHA-256，持有禁止写入的文件句柄启动安装器。安装器再次检查任务和文件，退出同目录旧进程，覆盖后自动恢复上线。Windows 的「已安装的应用」、控制面板和离线卸载命令共用实例卸载脚本，保留用户数据。

隔离测试时，仅显式传入 `--allow-insecure-test-manifest` 的进程使用 `http://127.0.0.1:28694/release.json`，仍然强制验签。正常启动没有该入口。

---

## 6. 状态说明

- 历史隔离实测结果只适用于当时的构建，当前版本以本次验收报告为准。
- 集成方核实与接入清单：详见同目录 [`INTEGRATION_READY.md`](./INTEGRATION_READY.md)。
- 可复现隔离验收脚本：`deploy/win-desktop/verify-win-desktop.ps1`（使用独立临时目录与端口，不触碰正式实例、真实账号或用户自启项）。
