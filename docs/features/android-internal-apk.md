# Happy Android 独立签名内测 APK 与专用 OTA 指南

本文档说明个人 Fork（`prophetw/happy`）在不公开上架 Google Play 的前提下，本地构建独立包名、正式签名的 Android 通用 Release APK，以及使用隔离 Android 内测 OTA 渠道的方法。

## 1. 身份与隔离边界

| 项目 | 配置值 | 说明 |
| --- | --- | --- |
| 应用显示名 | `Happy 内测` | 与上游及 iOS Preview 区分 |
| Android 包名 | `com.prophetwayen.happy.internal` | 独立包名，可与官方/其他包并存且支持同签名覆盖升级 |
| 版本名 / VersionCode | `1.8.0` / 递增正整数（默认 `1`） | 覆盖升级时递增 `EXPO_ANDROID_VERSION_CODE` |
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

## 3. 本地构建通用签名 Release APK

前提：已安装 JDK 17、Android SDK（API 36、Build-Tools 36.0.0、NDK 27.1.12297006、CMake 3.22.1）与工作区依赖（`pnpm install --frozen-lockfile`）。

```bash
HAPPY_ANDROID_OUTPUT_DIR="$HOME/.local/share/happy-releases/android-internal-$(date +%Y%m%d)" \
EXPO_ANDROID_VERSION_CODE=1 \
bash packages/happy-app/scripts/build-android-internal.sh
```

脚本会自动：
1. 读取 `~/.local/share/happy-android-signing/signing.env`（不回显敏感信息）；
2. 构建 `@slopus/happy-wire` 并以隔离内测环境变量执行 `expo prebuild --platform android --clean --no-install`；
3. 运行 `./gradlew assembleRelease` 生成包含 4 种 ABI 的通用 Release APK（内嵌 Hermes JS 包，支持离线冷启动）；
4. 调用 `apksigner verify --verbose --print-certs` 校验签名，并输出 APK 与 `.sha256` 校验文件。

后续需要发布原生层升级包时，保持相同 keystore，仅递增 `EXPO_ANDROID_VERSION_CODE`（如 `2`、`3`）重新执行即可覆盖升级并保留账号与本地数据。

## 4. 专用 Android 内测 OTA 发布

纯 JS / 资源变更（未改原生依赖与 `runtimeVersion`）可直接向隔离分支 `android-internal` 推送 Android OTA，不会影响 iOS `preview-prophet` 或 `production` 渠道：

```bash
cd packages/happy-app
pnpm typecheck && \
APP_ENV=preview \
EXPO_OWNER=prophetwayen \
EAS_PROJECT_ID=1d018bd8-34db-4b57-a0a9-61f24671153e \
EXPO_UPDATES_URL=https://u.expo.dev/1d018bd8-34db-4b57-a0a9-61f24671153e \
EXPO_UPDATES_CHANNEL=android-internal \
EXPO_APP_NAME="Happy 内测" \
EXPO_ANDROID_PACKAGE=com.prophetwayen.happy.internal \
EXPO_ANDROID_DISABLE_GOOGLE_SERVICES=1 \
EXPO_PUBLIC_HAPPY_SERVER_URL=https://szsp.suitbim.com.cn:7100/home-relay \
eas update --branch android-internal --platform android --environment preview \
  --message "<变更说明> ($(git rev-parse --short HEAD))" --non-interactive
```

发布后核验：

```bash
eas update:list --branch android-internal --platform android --limit 1 --non-interactive --json
```

## 5. 安装与覆盖升级步骤

1. 将 `.apk` 文件传到 Android 设备，校验 SHA-256 与 `.sha256` 文件一致。
2. 允许从当前文件管理器/浏览器安装未知来源应用，直接安装 `Happy 内测`（包名 `com.prophetwayen.happy.internal`）。
3. 首次打开即可直接连接默认自建 Relay（`https://szsp.suitbim.com.cn:7100/home-relay`），使用「恢复已有账号」二维码配对或恢复密钥登录。
4. 后续升级：
   - JS 层热更新：应用在前台启动/切回时自动向 `android-internal` 渠道检查并拉取 OTA，点击提示或重启应用生效。
   - 原生包覆盖升级：直接安装更高 `versionCode` 且同签名的 APK（或 `adb install -r <apk>`），无需卸载，本地登录态与数据保留。
