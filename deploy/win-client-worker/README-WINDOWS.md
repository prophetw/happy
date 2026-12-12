# Happy + Happy Worker Windows 试验安装包

本安装包面向 **Windows 客户端与执行机**，仅提供：
1. **Happy Web 客户端**（本地轻量 Node 启动器，默认监听 `127.0.0.1:18765`，连接已授权的远端 Happy Relay / Control 与 Hosted Dot；**不在 Windows 上部署 Relay、Control 或 TestLoop 全家桶**）。
2. **Happy Worker 执行器**（复用真实 `happy-cli` 与 `happy-agent`，附带独立便携 Linux x64 Node.js 与 Codex CLI 二进制，在既有 WSL2 的 ext4 私有目录运行）。

本安装包**不包含任何账号凭证、API Key 或长效令牌**。首版默认指向 `https://szsp.suitbim.com.cn:7100/home-relay/`，安装时和安装后均可随时覆盖。

## 前提条件

- Windows 10/11 x64（普通用户权限即可安装到 `%LOCALAPPDATA%` 或自定义目录，无需 UAC 管理员权限）。
- 包内已自带便携 Windows `node.exe`（无须预装系统 Node.js）。
- 已启用 WSL2 且至少存在一个可用的 Linux 发行版（如 `Ubuntu-24.04`）；**WSL2 内无需预装 Node.js 或全局 happy**（包内已自带便携 Linux x64 Node.js 与 Codex）。

## 快速安装

1. 核对 `.sha256` 摘要并解压 `happy-client-worker-*.zip`。
2. 双击运行 `Install-Happy-Windows.cmd`（默认使用 `https://szsp.suitbim.com.cn:7100/home-relay/`；如需覆盖可运行 `powershell -NoProfile -ExecutionPolicy Bypass -File scripts\install.ps1 -RelayUrl https://your-gateway:7100/home-relay/ -ProjectDir D:\your-project`）。
3. 浏览器打开 `http://127.0.0.1:18765/` 登录 Happy Web，点击「连接手机」（`http://127.0.0.1:18765/connect-mobile`）安装 Android / iOS 客户端并扫码连接同一 Happy 服务与账号（移动端继续沿用原有商店 / TestFlight 更新渠道，不依赖电脑本机回环）。
4. 在 `http://127.0.0.1:18765/client-setup` 可管理 Relay 地址覆盖、一键配对与登记本机 WSL2 Worker。

## Windows 与 WSL2 路径映射及支持边界

| 项目 | 位置 | 支持情况与边界说明 |
| --- | --- | --- |
| Worker 私钥、状态、Happy Home、队列账本 | WSL2 ext4：`~/.local/share/happy-win-client/<instance>/state`（`0700`） | **必须位于 WSL2 ext4**。Happy Worker 的 `privateFs.ts` 强制检查 POSIX UID 与 `0700`/`0600` 权限，Windows DrvFs（`/mnt/c`、`/mnt/d`）默认权限为 `0777`，直接存放私钥/状态会被安全拒绝。 |
| 授权工作目录（项目代码） | Windows 盘路径（如 `D:\happy-win-trial-workspace`）↔ WSL2 `/mnt/d/happy-win-trial-workspace` | **支持映射读写**。安装器将 Windows 盘符路径转为 `/mnt/<drive>/...`；通过 DrvFs 跨文件系统 I/O 与 `git` 性能弱于 WSL2 原生 ext4，不支持 UNC 路径（`\\server\share`）或 Windows 符号链接穿越目录边界。 |
| 进程与停止证明 | WSL2 Linux `/proc` 与 POSIX 进程组 | Worker 运行在 WSL2 内核中，完整保留 POSIX 进程组停止证明与 `/proc` 身份佐证。 |

## 常用维护入口

安装完成后可在安装目录直接运行：
- `Open-Happy-Web.cmd`：启动本地 Web 启动器并打开 Happy Web
- `Start-Happy.cmd -StartWorker`：启动本地 Web 与 WSL2 Worker
- `Stop-Happy.cmd`：停止本实例的本地 Web 启动器与 WSL2 Worker
- `Status-Happy.cmd`：查看本实例状态
- `Uninstall-Happy.cmd`：停止并卸载（加 `-RemoveWslState` 可同时清理 WSL2 私有状态）
