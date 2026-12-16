# Happy 个人版部署指南

Codex、Claude、Gemini、其它 Agent 和人工一律在 Happy 根目录调用 `scripts/happy-release 目标 动作`。省略动作只做本地 plan。先读本机 `~/.agent-policies/deployment-servers.md`、[部署约定](../DEPLOY.md)、[发布技能](../.agents/skills/release/SKILL.md) 和[专项审计](release-audit.md)。确认任务授权的具体目标，同一时间只让一人切换。不要沿用历史会话里的安装、重启、复制或 EAS 命令。

## 准备干净源码

在本机 WSL 的 Linux 文件系统执行，iOS 原生使用有个人签名权限的 Mac。需要 Git、Bash、Python 3.10+、Node 22.22.0、pnpm 10.11.0、tar 和充足磁盘。确认个人 Git SSH 可读，pnpm 和 Corepack 已按阿里源准备。不要复用工作区 node_modules，不要在共享脏目录切分支。下例各段在同一 Bash 中执行。

```bash
set -euo pipefail
umask 077
export COREPACK_NPM_REGISTRY=https://registry.npmmirror.com
export npm_config_registry=https://registry.npmmirror.com
export TESTLOOP_ROOT="$HOME/code/testLoop"
WORK=$(mktemp -d "$HOME/happy-release.XXXXXXXX")
git clone --origin fork --branch main --single-branch git@github.com:prophetw/happy.git "$WORK/src"
cd "$WORK/src"
git fetch fork main
test "$(git rev-parse HEAD)" = "$(git rev-parse fork/main)"
git status --porcelain=v1 -uall
R="$PWD/scripts/happy-release"
"$R" --help
```

从以下表选一行。计划、构建与核验只针对这一行。切换目标时重新执行选行和后面的公共段。

| 场景 | Bash 选行 | 环境与产物 |
| --- | --- | --- |
| 正式 Web，公网和 Tailscale 共用 | `T=web; EXTRA=(--apk "$HOME/code/happy-local/web/assets/android/Happy-1.8.0-3-121d47dead48.apk")` | 本机 WSL，Android build-tools 36.0.0，Java，TestLoop，静态目录含 APK |
| 固定开发 Web | `T=8989; EXTRA=()` | 本机 WSL，用户 systemd、ss、sha256sum，包含依赖的固定目录 |
| Windows 默认原生及可选 WSL2 | `T=windows; EXTRA=()` | Linux x64，TestLoop 检出、zip、unzip、curl、GNU 工具，ZIP 和 tar.gz |
| Android 内测 | `T=android; EXTRA=(--code 4)` | WSL，JDK 17、SDK 36、Gradle 缓存和签名环境，四 ABI APK。4 只在已分发最高值为 3 时使用 |
| Android 热更新 | `T=android-ota; EXTRA=()` | WSL，android-internal，单平台 metadata.json、Hermes 和资源 |
| iOS preview prophet 热更新 | `T=ios-ota; EXTRA=()` | WSL，preview → preview-prophet，同上 |
| iOS 内部分发 | `T=ios; EXTRA=()` | Mac，preview 内部描述文件，happy.ipa |
| TestFlight 候选 | `T=testflight; EXTRA=()` | Mac，preview-store 商店描述文件，happy.ipa |

### 公共构建和验收

```bash
REQ="happy-$T-$(date -u +%Y%m%d%H%M%S)"
O="$WORK/$REQ"
"$R" "$T" plan "${EXTRA[@]}"
case "$T" in
  ios|testflight|*-ota) "$R" "$T" remote ;;
esac
```

plan 不安装、不切换、不调用 EAS。remote 在临时检出执行安装、补丁、类型检查和 EAS 只读查询，会使用缓存和网络。仅构建离线 OTA 候选可以单独运行 plan 和 build。原生 iOS build 需事先授权，详见后文。检查当次基线到 HEAD 的变更，缺失已发布提交、依赖不兼容或身份不明时停止。

```bash
"$R" "$T" build --out "$O" "${EXTRA[@]}" | tee "$O.log"
S=$(awk '/^seal /{print $2}' "$O.log")
[[ "$S" =~ ^[a-f0-9]{64}$ ]]
ARGS=(--out "$O" --seal "$S")
"$R" "$T" check "${ARGS[@]}"
"$R" "$T" rehearse "${ARGS[@]}"
cat "$O/release.json"
```

输出必须是仓外不存在的新目录。构建从当前 main 另建隔离副本，用冻结锁和 copy 模式禁用自动安装脚本，显式运行根补丁、版本和文件摘要校验、wire、Skia、changelog、App 类型检查。原生另备 Skia/libsodium，Windows 单独准备 worker。补丁升级时先审源码和实际解析路径，再更新 `patches/expected.json` 和相应行为测试。不要自动刷新摘要或全放开生命周期。

`$O/artifact` 是唯一候选，`source-sha`、`manifest.json`、`release.json` 依次绑定源码、内容和元数据。把构建输出的 seal 独立记入任务回执。下次会话从原回执取 S，恢复相同 R、T、REQ、O、ARGS 和原提交。不得重算 seal 放行变化。保留候选、基线和证据直到解除回退职责。check 重算并复核真实内容。rehearse 用临时目录做切换和恢复，Web 调 TestLoop 真实发布函数和随机回环端口，其余仅演练文件交接，不调用系统切换、商店或 EAS。8989 的真实随机端口 Metro 验证在 build，演练需再留一份完整目录空间。

### 显式发布与回退

以下命令会改变目标。仅在对应授权、独立验收和报告齐备后执行。请求号使用 6–80 位小写字母、数字或连字符，以字母或数字开头。发布前再 fetch 核对 fork/main。先准备公共参数，再执行下文对应目标的一条 publish。

```bash
PROMOTE=("${ARGS[@]}" --request "$REQ" --confirm "$T")
```

成功后回读。失败先查当前版本和回执，已有后续版本、部分写入或 pending 无终态时暂停，禁止换号盲重试。回退使用原请求、原干净源码和原 seal，不要求退回主线。以下第二条仅在需要且获准回退时单独执行。

```bash
"$R" "$T" live "${ARGS[@]}" --request "$REQ"
# 如需撤销本次发布，取消下一行注释
# "$R" "$T" rollback "${PROMOTE[@]}"
```

## 正式 Web

发布机须为本机 dev 用户，可读 Docker 挂载，TestLoop 使用已核验的 `scripts/dot-deploy.mjs`，记录其 Git SHA。只允许静态兼容更新。协议、存储、Worker 或宿主有联动时先走 TestLoop 对应的联合验证和备份流程。正式 Web 基址 `/happy/`，Relay 为公网同站 `/home-relay`。不要分别构建两个入口。

「下载与访问」沿用 `/connect-mobile`。首次提供或更换 Windows 下载时，先按下文使用统一入口交付并回读 Windows 成品，复核内嵌 Web、清单和隐私。将该版版本号、两个文件的公网 HTTPS 地址、字节数和 SHA-256 同步到 `packages/happy-app/sources/sync/windowsRelease.json` 后提交。URL 使用 `/happy/assets/windows/` 和原文件名。再从新主线构建 Web，在 Web 的 plan 和 build 参数中追加 `--windows "$HOME/.local/share/happy-releases/windows/current/artifact"`。候选仅收取与记录一致的 ZIP 和可选 WSL2 tar.gz。常规 Web 更新省略此参数，发布前复核线上目录的两个文件，增量发布保留既有下载。禁止目录映射或覆盖旧版同名文件。发布后从页面完整下载两份文件，按原交付记录校验。

先用候选目录在隔离回环端口模拟挂载，获授权后用真实浏览器验证长报告上滚、历史提问和工作组、下载与访问入口、网页打开与复制、扫码下载和配对、网络和控制台。可用下列命令从另一个终端访问输出的随机端口加 `/happy/`，测试结束按 Ctrl+C。业务请求需使用获准的测试账号和环境。

```bash
mkdir "$O-browser"
ln -s "$O/artifact" "$O-browser/happy"
python3 -m http.server 0 --bind 127.0.0.1 --directory "$O-browser"
```

检查旧首页及实际引用的 JS 中的 buildCommitSha，与上次回执比对。记录基线。

```bash
sha256sum "$HOME/code/happy-local/web/index.html"
git -C "$TESTLOOP_ROOT" rev-parse HEAD
E="$O.browser.json"
```

由验收人生成 E 文件。下面是字段示意，替换为实测数据，留存浏览器记录和兼容性结论，不得使用模拟数据。

```json
{
  "status":"passed", "scope":"happy-web-static-only", "environment":"happy-local",
  "sourceSHA":"候选完整提交", "manifestSHA256":"release.json 内的 manifestSHA256",
  "checks":["isolated-browser","existing-protocol-storage-worker-compatible"],
  "baseline":{"sourceSHA":"在服完整提交","indexSHA256":"在服首页 SHA256"}
}
```

```bash
"$R" web publish "${PROMOTE[@]}" --evidence "$E"
```

脚本核对基线可达、三个入口、TestLoop preflight、清单和实际加载的 JS，再由 TestLoop 加锁备份和切换。检查 `~/.local/state/testloop-dot-releases/$REQ/receipt.json` 的状态。live 对照本机 `http://127.0.0.1:18194/happy/`、[公网](https://szsp.suitbim.com.cn:7100/happy/)和 [Tailscale](https://desktop-8ut4p0p.taild92624.ts.net/happy/) 首页、入口脚本及两条 HTTPS 下载。另作线上业务验收并按 TestLoop 手册登记。公共 rollback 恢复上一首页与 gzip 并读回，已公布的静态资源保留。出现外网读回失败时核查是否已切换，不以命令退出码推断已恢复。

## 8989

```bash
D=$(systemctl --user show happy-dev-8989.service --property=WorkingDirectory --value)
OLD=$(basename "$(dirname "$(dirname "$D")")")
"$R" 8989 publish "${PROMOTE[@]}" --baseline "$OLD"
```

只针对 `~/.local/share/happy-dev-8989/releases/<SHA>`。脚本复核私有副本、随机端口、原版本及恢复清单，按 Web、Owner/8989、TestLoop 顺序持锁，检查无在用连接，再添加用户单元覆盖文件并重启。验证进程、监听、实际入口修复与提交。运行时缓存 metro-8989 与 App .expo 不封存。回执在 `~/.local/state/happy-release/8989/$REQ.json`。异常尝试恢复原版本。公共 rollback 检查本次 InvocationID 和覆盖配置后撤销本次覆盖。锁忙、目录已存在、进程或入口变化时保留现场，不清理在用目录。浏览器另验历史、刷新、工作区与 Relay 收发。

## 本地交付 Windows、Android、iOS、TestFlight

```bash
"$R" "$T" publish "${PROMOTE[@]}"
DELIVERY="$HOME/.local/share/happy-releases/$T/current/artifact"
ls "$DELIVERY"
```

这四个目标只原子切换本机私有交付目录，live 复验交付字节。公共 rollback 恢复上一个指针，首次交付则撤下指针。已发送的文件、已安装应用、商店记录要另行处理。经授权再将同一文件交给接收方，收端复算 SHA-256。不能用重新打包的文件沿用回执。

- Windows 先在交付目录执行 `sha256sum -c ARTIFACTS.sha256`。保留旧安装和数据。目标 Windows x64 用 PowerShell `Get-FileHash -Algorithm SHA256 .\*.zip` 对照原回执。解压进入 happy-win 执行 `.\scripts\install.ps1 -NonInteractive -NoOpenBrowser`，使用安装目录的 Status-Happy.cmd 核对运行状态，检查本地 Web、会话与 Worker。可选 WSL 组件按随包 README-WINDOWS.md 使用相同版 tar.gz。校验覆盖内外清单、运行文件、内嵌 Web 源码与补丁。没有自有 Authenticode 签名，哈希须经可信渠道获取。回退先停本实例，再按随包说明用旧版恢复，保留用户状态。
- Android 只使用 `HAPPY_ANDROID_SIGNING_ENV` 指定的受保护文件，默认 `~/.local/share/happy-android-signing/signing.env`。由签名管理员维护 HAPPY_ANDROID_KEYSTORE_FILE、HAPPY_ANDROID_STORE_PASSWORD、HAPPY_ANDROID_KEY_ALIAS、HAPPY_ANDROID_KEY_PASSWORD。JAVA_HOME、ANDROID_HOME 默认在 `~/.local/share/kid-talk-android/{jdk-17,sdk}`。核对所有已交付 versionCode，手工选择更高值。脚本核验正式证书、包名、中文名、版本、ABI、嵌入配置、Relay 和 Hermes。真机获准后执行 `adb install -r "$DELIVERY"/*.apk`，验证升级保留数据、语音、列表和扫码。已安装设备回退优先同签名更高版本修复，禁止自动卸载清数据。
- 更换下载与访问页 APK 是另一次 Web 变更。先提交 `packages/happy-app/sources/sync/mobileConnect.ts` 中新的 sourceSHA、版本、code、字节数、完整 SHA-256、带摘要的 URL 及对应测试。再从新 main 以 `--apk` 指向已验 APK 构建 Web。旧 vc3 仅允许按原散列维持现有下载，不能当新包。换链接回退用 Web 原请求。
- iOS 需 Mac、Xcode、CocoaPods、个人 Expo 登录和已有可用凭据。从个人 Apple Developer 核实并导出 HAPPY_APPLE_TEAM_ID，在 App Store Connect 核对 app ID、bundle、历史 build number。preview 和 preview-store 使用 EAS preview 环境，先确认远端没有冲突配置。build 调 EAS 本地构建，会联网读取凭据，profile 的 autoIncrement 可改变远端 build number。未获授权不要执行。核对 IPA 的版本、build number、签名团队、描述文件、Expo.plist 和 Hermes。内部包仅装到已登记设备。TestFlight 需要额外授权，由签名人用 Transporter 上传已验同一 IPA，记录 Apple 处理结果和可安装状态。回退时停止分发问题版本，恢复可用的旧测试构建，必要时以新 build number 修复。不得自动上架。

## iOS 与 Android OTA

EAS CLI 22.6.0，使用个人已登录会话或由密钥管理器注入 EXPO_TOKEN。项目 `@prophetwayen/happy`，身份从 App eas.json 的个人 profile 读取。iOS 为 `com.prophetwayen.happy.preview`，Android 为 `com.prophetwayen.happy.internal`。两端当前 runtime 21。核对 remote 输出的渠道、最近更新组、提交和原生依赖差异。production 应仍指向 preview。插件、权限、Expo SDK、原生补丁或 ABI 改变时先核对已装二进制，无法证明兼容就停，必要时升 runtime 并重新构建原生包。

```bash
"$R" "$T" remote
read -r -p '此次核实的旧 group UUID > ' OLD
E="$O.compat.json"
```

由审核人根据实际兼容性检查写入 E，格式为 `{"seal":"本次S","baseline":"本次OLD","nativeCompatible":true,"runtime":"21"}`，保留审核依据。脚本复查最近组、祖先和封存副本，使用 preview 环境和单平台已有导出，禁止发布时重新打包。

```bash
"$R" "$T" publish "${PROMOTE[@]}" --baseline "$OLD" --evidence "$E"
```

回执在 `~/.local/state/happy-release/$T/$REQ.json`，记录前后 group、update ID 与源码。公共 rollback 仅在本次组仍最新时重发之前同平台兼容组，回查新组和旧来源。EAS 接收后还需真机重新加载、确认更新 ID、Relay、历史、会话收发、语音和本次操作。OTA 无法回退已变更的原生层。

## 其它组件及记录

CLI、系统 Worker、Control、Owner、Relay、单机镜像和 TestLoop 宿主沿用 [DEPLOY.md](../DEPLOY.md) 与 [Relay 手册](deployment.md) 的独立操作及冷备。先定位实际 home、机器、进程和入口。系统 Worker 必须走独立维护单元，普通 daemon 重建后独立停启并核实新 PID。数据库迁移先排空并验证冷备。不要借客户端发布更新这些组件、上游 npm 或独立原生工程。

每个 Agent 在原任务渠道记录目标、主机、授权范围、Happy 和 TestLoop SHA、工具版本、锁和清单摘要、原始 seal、请求号、旧新入口与版本、产物哈希、签名核验、测试与未验证项、发布回执、读回及回退结果。只交付必要的非敏感字段，不粘贴凭据、完整环境、签名 URL 或用户账本。分开报告已构建、已交付、平台已接收、真机已验证。
