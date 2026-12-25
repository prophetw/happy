# Happy Windows Desktop — 集成就绪声明（INTEGRATION_READY）

- **交付分支**：`fork/win-desktop-20261225`（基于 `fork/main` `7b789316c13c5c221a29316c396254170f663e38`）
- **交付范围**：仅包含桌面壳工程（`packages/happy-app/src-tauri/`）及本目录构建/验证/说明文件（`deploy/win-desktop/`）；**未修改** `deploy/win-client-worker/`、`scripts/happy-release`、`packages/happy-app/sources/`、`packages/happy-app/package.json`、正式站或 TestLoop，零发布系统侵入。
- **发布状态**：仅提交至个人分支 `fork/win-desktop-20261225`，**未自行发布或上线**，移交 Windows 运行时集成方（工作项 `ceeb7118-7704-4360-95e2-4b0b498da3e9`）核实并合入。

---

## 1. 变更文件清单（零越界）

- 桌面工程（复用现有 Tauri v2 工程，通过 `--features windows-shell` + 独立 `[[bin]] name = "happy-desktop"` 隔离，不破坏既有 macOS `app` 目标）：
  - `packages/happy-app/src-tauri/Cargo.toml`、`Cargo.lock`、`build.rs`
  - `packages/happy-app/src-tauri/tauri.win-desktop.conf.json`（`withGlobalTauri: false`，严格 CSP，仅绑定 `win-desktop-local` capability）
  - `packages/happy-app/src-tauri/capabilities/win-desktop-local.json`（仅授权 `"windows": ["control"]`，`main` 与 `pair-popup` 零权限）
  - `packages/happy-app/src-tauri/src/win_desktop/{main,config,security,single_instance,autostart,service,updater}.rs`
  - `packages/happy-app/src-tauri/win-shell-ui/{control.html,control.css,control.js,offline.html,offline.css}`（纯原生 DOM `textContent`，无 `innerHTML`、无内联脚本、无 `alert/confirm`）
- 构建与验证入口：
  - `deploy/win-desktop/README.md`
  - `deploy/win-desktop/build-win-desktop.ps1`
  - `deploy/win-desktop/build-win-desktop.sh`
  - `deploy/win-desktop/verify-win-desktop.ps1`
  - `deploy/win-desktop/INTEGRATION_READY.md`

---

## 2. 实测构建产物（原生 Windows `x86_64-pc-windows-msvc`）

- 构建工具链：原生 Windows `rustc 1.101.0` / `cargo 1.101.0` + VS 2022 MSVC `14.43.34808` + Windows SDK `10.0.22621.0` + 系统 WebView2 `159.0.4402.78`
- 推荐构建命令（Cargo 目标目录指向 Windows 大容量盘，不占用 WSL2 根分区）：
  ```bash
  bash deploy/win-desktop/build-win-desktop.sh \
    --output-dir .e2e-artifacts/win-desktop \
    --target-dir 'D:\happy-desktop-target'
  ```
- 验收轮实测产物：
  - `HappyDesktop.exe`：`14,242,304` 字节（**`13.58 MiB`**，单文件零符号链接、零内置 Chromium、零重复 Web 静态包）
  - `SHA-256`：`70dd18c19c6458f020d82423d702be4cd6039ffe7769cd07cc3050e6f2817c95`
  - 随产出同目录生成 `HappyDesktop.exe.sha256` 与 `desktop-build-manifest.json`（构建脚本会自动写入当前 HEAD 的 `sourceSHA`）。

---

## 3. 验证结果（严格区分模拟/单元 vs 原生 Windows 真机）

### A. Rust 单元与集成测试（原生 Windows `cargo test --bin happy-desktop --features windows-shell`）

**结果：18 passed, 0 failed（零编译告警）**

- 安全策略与导航隔离：`main_navigation_enforces_strict_origin_allowlist`、`control_webview_guard_rejects_remote_and_main_window`、`trusted_update_url_rejects_foreign_origin_and_http`、`redacts_secrets_and_query_strings_from_logs`、`project_directory_validation_blocks_unc_and_traversal`
- 配置与实例哈希：`parses_cli_flags_cleanly`、`instance_hash_is_stable_and_case_insensitive`、`loads_config_and_defaults_without_leaking_secrets`
- 单实例 Win32 互斥锁与命名事件：`named_ipc_keys_are_distinct_and_local_scoped`、`single_instance_mutex_blocks_duplicate_and_allows_distinct_instances`
- 服务生命周期与防误停（含本地 HTTP 桩与真实 PowerShell 停服脚本）：`ensure_launcher_started_skips_duplicate_start_when_already_healthy`、`blocks_unconfirmed_stop_when_active_tasks_present_and_allows_confirmed_stop`、`save_project_directory_persists_valid_dir_and_rejects_invalid`
- 受信任版本检查（含本地 HTTP 清单 5 场景：纯 HTTP 拒绝、有更新、已是最新、跨源恶意 zip URL 拦截、404 优雅降级）：`validates_trusted_manifest_and_rejects_tampered_download_origin_or_sha`、`detects_version_upgrade_accurately`、`live_manifest_check_handles_update_uptodate_404_and_untrusted_origin`
- 用户级按实例隔离自启注册表（真实写入/读取/清理隔离键）：`formats_safe_per_instance_registry_entry`、`toggles_isolated_hkcu_run_entry_and_cleans_up`

### B. 原生 Windows 隔离实测（`verify-win-desktop.ps1`，运行 ID `qa-20261225-123059`）

> 说明：使用真实系统 WebView2 `159.0.4402.78`、真实正式站 `https://szsp.suitbim.com.cn:7100/happy/`（只读未登录态）、以及独立目录（`D:\happy-desktop-qa-tmp\...`）和独立回环端口（`28765` / `28766` / `28767`）的 QA 隔离桩，**零触碰真实账号、正式实例及用户自启项**，测试后全部自动清理并核查无残留。

**结果：11/11 全部通过（`allPassed: true`）**

| 测试项 | 类别 | 结果 | 实测证据 |
| --- | --- | --- | --- |
| `printResolvedConfig` | 真机无头配置解析 | 通过 | 正确解析 `instanceName`、端口、`formalWebUrl`、独立 `desktop-webview` 目录，零密钥输出 |
| `noDuplicateWorkerStart` | 真机防重复启动 | 通过 | 启动器已在运行时启动桌面壳，`start.ps1` 调用次数 = `0` |
| `singleInstance` | 真机单实例 | 通过 | 二次启动同一 `InstallDir` 在 `1015ms` 内以退出码 `0` 唤醒旧窗退出，进程数保持 `1` |
| `controlPanelWindow` | 真机可信本地界面 | 通过 | 正常渲染服务状态、活动任务、目录选择、自启开关、受信任版本检查（正式站 404 优雅提示） |
| `closeToTrayAndRestore` | 真机关窗托盘化与恢复 | 通过 | 发送 `WM_CLOSE` 后可见窗降为 `0`，桌面进程与本地启动器保持存活；再次触发恢复为 `1` 个可见窗 |
| `quitDesktopOnlyPreservesService` | 真机仅退壳不杀服务 | 通过 | `--quit-desktop` 后桌面壳退出、释放互斥锁，本机服务持续存活、`stop.ps1` 未被调用 |
| `remoteWebviewZeroPrivilegeIpc` | 真机远端零特权隔离 | 通过 | `main` 窗口加载 HTTP 探针页：`window.__TAURI__` 为 `undefined`；调用自定义命令被 Rust 拒绝（`FORBIDDEN_WINDOW`）；调用内置 `plugin:window|hide` 被 Tauri ACL 拒绝（`Command plugin:window|hide not allowed by ACL`） |
| `offlineGracefulRecovery` | 真机离线降级与恢复 | 通过 | 正式站不可达 + 启动器未运行：`main` 加载零特权离线提示页，同时自动弹出可信本地恢复窗口并准确展示「本机启动器未运行」「已手动停止（保持尊重）」「无法连接到正式站点」「版本检查离线」 |
| `perInstanceAutostart` | 真机按实例自启与清理 | 通过 | 识别独立键 `HappyDesktop_qa_...`，`Start-Process ... --disable-autostart -Wait` 退出码 `0` 且完整删除该键 |
| `startHiddenZeroWebviewIdle` | 真机后台静默驻留资源 | 通过 | `--start-hidden` 启动后 `0` 可见窗口、`0` WebView2 进程，仅 `1` 个 `HappyDesktop.exe`（**`15.60 MiB` Working Set / `4.34 MiB` Private RAM / `0.03s` CPU**） |
| `desktopLogClean` | 真机日志脱敏审计 | 通过 | `logs\desktop.log`（`1102` 字节）零密钥/Token/查询参数泄露 |

### C. 原生 Windows 实测资源占用

| 场景 | 进程数 | 总 Working Set | 总 Private RAM | 说明 |
| --- | --- | --- | --- | --- |
| 后台开机静默驻留托盘（`--start-hidden`） | `1`（仅 `HappyDesktop.exe`） | **`15.60 MiB`** | **`4.34 MiB`** | 延迟创建 WebView2，极低常驻开销（`0.03s` CPU） |
| 前台打开正式 Happy Web（在线渲染） | `7`（1 壳 + 6 WebView2） | `450.71 MiB` | `277.29 MiB` | 其中 `HappyDesktop.exe` 仅占 `29.83 MiB WS / 6.76 MiB Private`；其余为系统 WebView2 渲染正式 Web SPA |
| 关窗隐藏至托盘（已关 `control`，保留 `main` 热唤醒） | `7`（1 壳 + 6 WebView2） | `462.09 MiB` | `278.10 MiB` | 关闭 `control` 自动销毁其渲染器；保留 `main` 实例以便点击托盘秒开且不丢会话滚动位置 |

### D. 脱敏实机截图证据（已上传共享图床）

| 场景 | 图床原图链接 |
| --- | --- |
| 1. 原生窗口加载正式 Happy Web（WebView2，未登录脱敏） | http://100.116.89.36:3210/img-bed/images/64cdc7d5-9500-42fb-ae92-32f7e2050563.png |
| 2. 可信本地控制面板（在线运行态 + 站点 404 清单优雅提示） | http://100.116.89.36:3210/img-bed/images/3628cde0-faee-414d-8a7e-cdc877451a7b.png |
| 3. 可信本地控制面板（实时检测 `1 个进行中` 活动任务） | http://100.116.89.36:3210/img-bed/images/7a2934c7-7804-4c0b-a404-398756c076a4.png |
| 4. 离线 / 不可达模式主窗口零特权降级页 | http://100.116.89.36:3210/img-bed/images/f41b65f6-23c4-458b-bb0b-76698004ade2.png |
| 5. 离线模式自动弹出可信本地恢复窗口（尊重手动停止） | http://100.116.89.36:3210/img-bed/images/6a639bf7-74ec-4adf-ae33-4a18074fdaf2.png |

### E. 明确标注的未验证项（留待集成方合入与真实安装包联调）

1. **真实安装包合入与覆盖升级联调**：本任务不改动 `deploy/win-client-worker/` 与 `scripts/happy-release`，因此尚未在完整 `happy-client-worker-*.zip` + `install.ps1` / `uninstall.ps1` 真实安装与覆盖升级链中联调。
2. **真实登录态交互与原生目录选择器人工点击**：Win32 `IFileOpenDialog` 目录选择逻辑已编译并通过 `save_project_directory` 自动化持久化与路径安全单测，但非交互自动化无法点击系统模态文件夹框，且未登录真实生产账号在桌面窗口内执行对话/派活。
3. **正式站点 `release.json` 线上端到端更新提示**：正式站当前 `https://szsp.suitbim.com.cn:7100/happy/assets/windows/release.json` 返回 404（已验证优雅提示「站点暂未发布清单」）；受信任有更新/同版本/恶意跨源拦截已通过本地 HTTP 集成测试验证，待集成方随正式发布提供清单后可端到端联调。

---

## 4. 集成方接入步骤（Quick Checklist）

1. 核验并合入 `fork/win-desktop-20261225`。
2. 在构建流程调用 `deploy/win-desktop/build-win-desktop.sh`（或 Windows 直接调用 `deploy\win-desktop\build-win-desktop.ps1`），校验 `HappyDesktop.exe.sha256` 与 `desktop-build-manifest.json`。
3. 将 `HappyDesktop.exe` 放入 ZIP / `<InstallDir>\HappyDesktop.exe`（或 `<InstallDir>\desktop\HappyDesktop.exe`）。
4. 桌面 / 开始菜单主快捷方式指向 `"<InstallDir>\HappyDesktop.exe" --install-dir "<InstallDir>"`，保留既有 `.cmd` 脚本作为兜底。
5. `install.ps1` 覆盖升级前使用 **阻塞等待** 方式先优雅关闭旧桌面壳（不强杀后台 Worker）：
   ```powershell
   Start-Process -FilePath "$InstallDir\HappyDesktop.exe" -ArgumentList @("--install-dir", $InstallDir, "--quit-desktop") -Wait
   ```
6. `uninstall.ps1` 卸载前依次以 `Start-Process ... -Wait` 执行 `--quit-desktop` 与 `--disable-autostart`。
7. 如需启用线上版本升级提示，随 Windows 发布在正式站点同源发布 `https://<origin>/happy/assets/windows/release.json`（兼容 `windowsRelease.json` 字段格式）或在 `defaults.json` 配置 `desktopUpdate.manifestUrl`。
