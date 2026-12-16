# Happy Android 独立签名内测 APK 与专用 OTA 指南

本文档说明个人 Fork（`prophetw/happy`）在不公开上架 Google Play 的前提下，本地构建独立包名、正式签名的 Android 通用 Release APK，以及使用隔离 Android 内测 OTA 渠道的方法。

## 1. 身份与隔离边界

| 项目 | 配置值 | 说明 |
| --- | --- | --- |
| 应用显示名 | `Happy 内测` | 与上游及 iOS Preview 区分 |
| Android 包名 | `com.prophetwayen.happy.internal` | 独立包名，可与官方/其他包并存且支持同签名覆盖升级 |
| 版本名 / VersionCode | `1.8.0` / 显式递增正整数 | 覆盖升级时递增 `EXPO_ANDROID_VERSION_CODE` |
| Runtime Version | `21` | 与原生层一致，纯 JS 变更可走 OTA |
| Expo 项目 | `@prophetwayen/happy`（`1d018bd8-34db-4b57-a0a9-61f24671153e`） | 个人项目，不使用上游 `bulkacorp` |
| 专用 OTA 渠道 / 分支 | channel `android-internal` → branch `android-internal` | 与 `preview`（`preview-prophet`）及 `production`（`preview`）完全隔离 |
| 默认自建 Relay | `https://szsp.suitbim.com.cn:7100/home-relay` | 原生支持路径前缀、HTTPS 与 WSS，无需 Metro / Expo Go / 开发机在线 |
| Google Services | 禁用上游 `google-services.json`（`EXPO_ANDROID_DISABLE_GOOGLE_SERVICES=1`） | 不绑定上游 Firebase；未配置独立 FCM 时不提供系统级 FCM 离线推送 |
| ABI 架构 | `armeabi-v7a,arm64-v8a,x86,x86_64` | 通用 APK，兼容真机与模拟器 |

iOS 与 `production` / `preview` 配置保持不变。

## 2. 签名密钥保管与备份

本地 Release 构建强制通过 `packages/happy-app/plugins/withAndroidReleaseSigning.js` 读取环境变量签名，禁止回退到 `debug.keystore`，且不把密钥、口令或令牌写入仓库、日志或 APK。

- 持久化目录（工作树外，权限 `700`）：`~/.local/share/happy-android-signing/`
  - `happy-android-internal.keystore`（权限 `600`，PKCS12，RSA 2048-bit / SHA256withRSA）
  - `signing.env`（权限 `600`，保存 `HAPPY_ANDROID_KEYSTORE_FILE`、`HAPPY_ANDROID_KEY_ALIAS`、`HAPPY_ANDROID_STORE_PASSWORD`、`HAPPY_ANDROID_KEY_PASSWORD`）
- 证书公钥指纹（SHA-256）：
  `58:07:92:CD:C6:69:92:C9:89:BC:2A:8F:0A:A5:64:69:28:DF:9F:37:2C:06:65:23:1B:27:7F:61:F2:81:29:A2`
- 备份建议：离线加密备份整个 `~/.local/share/happy-android-signing/` 目录（例如存入密码管理器或加密移动介质）。若丢失该 keystore，后续新版将无法保留数据覆盖安装，只能卸载重装。

## 3. 本地构建、校验、内测分发与回退

从仓库根按[统一发布指南](../release.md)使用 `scripts/happy-release android plan --code 4`。数字仅作示例，始终大于已分发最高版本。构建器显式准备原生依赖、生成 Android 目录并用 Gradle 签名，校验完整包、实际证书、来源与内嵌 JS。签名环境仅供本机使用。

## 4. 专用 Android 内测 OTA

按同一指南使用 `scripts/happy-release android-ota remote`，审查 runtime 兼容性和渠道，再构建、校验并显式发布同一目录。

## 5. 安装与覆盖升级步骤

1. 将 `.apk` 文件传到 Android 设备，校验 SHA-256 与 `.sha256` 文件一致。
2. 允许从当前文件管理器/浏览器安装未知来源应用，直接安装 `Happy 内测`（包名 `com.prophetwayen.happy.internal`）。
3. 首次打开即可直接连接默认自建 Relay（`https://szsp.suitbim.com.cn:7100/home-relay`），使用「恢复已有账号」二维码配对或恢复密钥登录。
4. 后续升级：
   - JS 层热更新：应用在前台启动/切回时自动向 `android-internal` 渠道检查并拉取 OTA，点击提示或重启应用生效。
   - 原生包覆盖升级：直接安装更高 `versionCode` 且同签名的 APK（或 `adb install -r <apk>`），无需卸载，本地登录态与数据保留。
