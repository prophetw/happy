# Happy Windows Desktop（轻量桌面壳）构建与接入说明

本目录交付 **Happy Windows 轻量桌面壳（`HappyDesktop.exe`）** 及其独立构建脚本与接口协议，复用仓库既有 Tauri v2 工程（`packages/happy-app/src-tauri`）与系统内置 Windows WebView2，不另建业务前端、不另建发布系统。

> **职责边界**：
> - 本分支（`fork/win-desktop-20261225`）仅改动桌面壳工程（`packages/happy-app/src-tauri/`）及本目录（`deploy/win-desktop/`），**不修改** `deploy/win-client-worker/`、`scripts/happy-release`、`packages/happy-app/sources/`、正式站或 TestLoop。
> - 安装包整合、快捷方式、版本清单发布、签名/受管验收与回退由 Windows 运行时集成方统一负责。
> - 功能与安全实测全部通过后，本目录将新增 `INTEGRATION_READY.md` 并随最终提交推送至 `fork/win-desktop-20261225`。

---

## 1. 架构与安全边界摘要

| 维度 | 设计约定 |
| --- | --- |
| **前端复用** | 100% 复用远端正式 Happy Web（`config.json` 的 `formalWebUrl`）及现有本地启动器页面（`http://127.0.0.1:<port>/setup`、`/client-setup`）；**零重复打包 Web 静态站点**。 |
| **本地服务复用** | 100% 复用既有 `%LOCALAPPDATA%\HappyClientWorker\<instance>` 目录、`config.json`、`defaults.json`、`VERSION`、`launcher-state.json`、`state/` 及 `scripts/{start,stop,restart,repair,status}.ps1`；不重复造启动器或 Worker。 |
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
2. **明确区分三种关闭动作**
   - **关闭窗口（点 `X` 或托盘「后台运行」）**：仅隐藏窗口到系统托盘，桌面壳与本机服务保持后台运行。
   - **仅退出桌面窗口**：仅关闭桌面壳进程与托盘，**保留 Launcher / Worker / Hosted Dot 后台运行**，不中断在途任务。
   - **停止本机服务 / 退出并停止本机服务**：显式触发，先检测活动任务（读取 `state/dot-status.json` `executions`、`state/happy/daemon.state.json` 对应 daemon `POST /list` 及本机状态接口），存在活动任务时阻止静默强停并要求用户明确确认；确认或空闲后调用既有 `scripts\stop.ps1` 优雅停服并尊重 `launcher-state.json`。
3. **启动不重复拉起 Worker**
   - 启动桌面壳时先探测 `http://127.0.0.1:<port>/api/local/health`（核对 `instanceName` 与 `installDir`）；若本实例启动器已健康运行，不重复调用 `start.ps1`。
   - 若启动器未运行且未传 `--no-auto-start-service`，调用既有 `scripts\start.ps1 -InstallDir <InstallDir>`（不传 `-OpenBrowser` 与 `-StartWorker`），完全沿用其对 `launcher-state.json`（`workerDesired == "stopped"`）的尊重与防重复启动逻辑。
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
  - 保留既有 `Open-Happy-Console.cmd`、`Start-Happy.cmd`、`Stop-Happy.cmd`、`Restart-Happy.cmd`、`Status-Happy.cmd`、`Repair-Happy.cmd` 不变作为兜底与运维脚本。
- **覆盖升级前（`install.ps1`）**：
  - 若 `<InstallDir>\HappyDesktop.exe` 正在运行，先执行（注意 `HappyDesktop.exe` 为 Windows GUI 子系统程序，PowerShell 须使用 `Start-Process -Wait` 等待退出完成）：
    ```powershell
    Start-Process -FilePath "$InstallDir\HappyDesktop.exe" -ArgumentList @("--install-dir", $InstallDir, "--quit-desktop") -Wait
    ```
    等待原桌面壳退出后再覆盖该文件（保留 `<InstallDir>\desktop-webview` 登录态与 `<InstallDir>\state` 私有数据）。
- **卸载（`uninstall.ps1`）**：
  - 先通过 `Start-Process -Wait` 依次执行 `--quit-desktop` 与 `--disable-autostart`，清理当前实例的自启注册表项，再按既有卸载策略删除文件。

### 5.4 受信任版本检查清单协议（可选增强）
桌面壳内置受信任版本检查，按以下顺序确定清单 URL：
1. `<InstallDir>\defaults.json` 中的 `desktopUpdate.manifestUrl`（或 `releaseManifestUrl`）
2. 默认回退：`<formalWebUrl 源>/happy/assets/windows/release.json`

**强制信任规则**：
- 清单 URL 与下载包 `zip.url` **必须**使用 `https://` 且与配置的 `formalWebUrl` / `remoteOrigin` 同源（`scheme + host + port` 一致，或命中 `defaults.json` 显式声明的 `desktopUpdate.trustedOrigins` 中 HTTPS 源）；拒绝明文 HTTP、跨源重定向及任何含凭据的 URL。
- 清单 JSON 格式直接兼容仓库现有 `packages/happy-app/sources/sync/windowsRelease.json`：
  ```json
  {
    "version": "0.5.0-win-native+3634416a67a0",
    "desktopVersion": "0.1.0",
    "notes": "可选纯文本更新说明",
    "zip": {
      "url": "https://szsp.suitbim.com.cn:7100/happy/assets/windows/happy-client-worker-0.5.0-win-native+3634416a67a0-win-x64.zip",
      "bytes": 253200856,
      "sha256": "3441646469f80b6137631411abedc3eb7bb549c189c4fd543ab3922e51555818"
    }
  }
  ```
- 比较本机 `<InstallDir>\VERSION` 首行与清单 `version`（以及可选 `desktopVersion`）。若远端站点暂未部署该 JSON（返回 404），界面友好提示「远端暂未发布版本清单」，不影响正常使用。
- 发现新版本时，仅做**升级提示 + 校验可信来源下载入口 + 升级前安全停服准备（尊重活动任务）**，不自动静默覆盖运行中的文件，也不引入独立发布/更新系统。

---

## 6. 状态说明

- 当前阶段：**桌面壳实现、Rust 单元与集成测试（18/18）及原生 Windows 隔离实测（11/11）已全部通过**。
- 集成方核实与接入清单：详见同目录 [`INTEGRATION_READY.md`](./INTEGRATION_READY.md)。
- 可复现隔离验收脚本：`deploy/win-desktop/verify-win-desktop.ps1`（使用独立临时目录与端口，不触碰正式实例、真实账号或用户自启项）。
