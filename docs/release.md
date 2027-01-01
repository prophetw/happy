# Happy 个人版部署指南

Codex、Claude、Gemini、其它 Agent 和人工一律在 Happy 根目录调用 `scripts/happy-release 目标 动作`。省略动作只做本地 plan。先读本机 `~/.agent-policies/deployment-servers.md`、[部署约定](../DEPLOY.md)、[发布技能](../.agents/skills/release/SKILL.md) 和[专项审计](release-audit.md)。确认任务授权的具体目标，同一时间只让一人切换。不要沿用历史会话里的安装、重启、复制或 EAS 命令。

4090 WSL 日常在任一开发仓执行 `pnpm run dot:release -- --only web,8989`，可加 `--dry-run`。两仓的 main 提交和范围在入队时固定，脏文件不带入。Linux 单目标命令也由 TestLoop `scripts/dot-publish.py` 排队，按命令持锁，嵌套调用沿用同一个临时用户单元。专用源码在 `~/code/dot-release/{testLoop,happy}`，禁止在其中手工开发或运行服务。等待位置与依赖耗时输出到 stderr，队列和最近阶段在 `~/.local/state/dot-quick-releases/{queue,progress}`。远端已前进时重新提交请求。回滚仍须原请求、seal 和目标确认。

## 准备干净源码

在本机 WSL 的 Linux 文件系统执行，iOS 原生使用有个人签名权限的 Mac。需要 Git、Bash、Python 3.10+、Node 22.22.0、pnpm 10.11.0、tar 和充足磁盘。确认个人 Git SSH 可读，pnpm 和 Corepack 已按阿里源准备。不要复用工作区 node_modules，不要在共享脏目录切分支。下例各段在同一 Bash 中执行。

```bash
set -euo pipefail
umask 077
export COREPACK_NPM_REGISTRY=https://registry.npmmirror.com
export npm_config_registry=https://registry.npmmirror.com
export TESTLOOP_ROOT="$HOME/code/testLoop"
WORK="$HOME/code/happy"
cd "$WORK"
test "$(git remote get-url fork)" = git@github.com:prophetw/happy.git
test "$(git branch --show-current)" = main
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
O="$HOME/.local/state/happy-release/$T/builds/$REQ"
mkdir -p "$(dirname "$O")"
"$R" "$T" plan "${EXTRA[@]}"
case "$T" in
  ios|testflight|*-ota) "$R" "$T" remote ;;
esac
```

plan 不安装、不切换、不调用 EAS。remote 在受管源码中核对依赖、补丁、类型和 EAS 只读查询，会使用缓存和网络。仅构建离线 OTA 候选可以单独运行 plan 和 build。原生 iOS build 需事先授权，详见后文。检查当次基线到 HEAD 的变更，缺失已发布提交、依赖不兼容或身份不明时停止。

```bash
"$R" "$T" build --request "$REQ" "${EXTRA[@]}" | tee "$O.log"
S=$(awk '/^seal /{print $2}' "$O.log")
[[ "$S" =~ ^[a-f0-9]{64}$ ]]
ARGS=(--out "$O" --seal "$S")
"$R" "$T" check "${ARGS[@]}"
"$R" "$T" rehearse "${ARGS[@]}"
cat "$O/release.json"
```

4090 WSL 并行请求会自动排队，共用专用检出。受管输出按目标与请求号分开，目录必须不存在。旧的自定义 --out 仍能检查、交付和回退，不参与自动删除。在锁内使用入队提交。首次安装或依赖失效时用冻结锁和 copy 模式禁用自动安装脚本，显式运行根补丁、版本和文件摘要校验、wire、Skia、changelog、App 类型检查。原生另备 Skia/libsodium，Windows 单独准备 worker。补丁升级时先审源码和实际解析路径，再更新 `patches/expected.json` 和相应行为测试。不要自动刷新摘要或全放开生命周期。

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

「下载与访问」沿用 `/connect-mobile`。首次提供或更换 Windows 下载时，先按下文使用统一入口交付并回读 Windows 成品，复核内嵌 Web、清单和隐私。将该版版本号、`VERSION` 中的 `BuildNumber`（清单字段 `buildNumber`）、两个文件的公网 HTTPS 地址、字节数和 SHA-256 同步到 `packages/happy-app/sources/sync/windowsRelease.json` 后提交。URL 使用 `/happy/assets/windows/` 和原文件名。再从新主线构建 Web，在 Web 的 plan 和 build 参数中追加 `--windows "$HOME/.local/share/happy-releases/windows/current/artifact"`。候选仅收取与记录一致的 ZIP 和可选 WSL2 tar.gz。常规 Web 更新省略此参数，发布前复核线上目录的两个文件，增量发布保留既有下载。禁止目录映射或覆盖旧版同名文件。发布后从页面完整下载两份文件，按原交付记录校验。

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

脚本核对基线可达、三个入口、TestLoop preflight、清单和实际加载的 JS，再由 TestLoop 加锁备份和切换。检查 `~/.local/state/testloop-dot-releases/$REQ/receipt.json` 的状态。live 对照本机 `http://127.0.0.1:18194/happy/`、[公网](https://szsp.suitbim.com.cn:7100/happy/)和 [Tailscale](https://desktop-8ut4p0p.taild92624.ts.net/happy/) 首页、入口脚本及两条 HTTPS 下载。另作线上业务验收并执行下文的 accept，由入口登记 TestLoop 验收。公共 rollback 恢复上一首页与 gzip 并读回，已公布的静态资源保留。出现外网读回失败时核查是否已切换，不以命令退出码推断已恢复。

## 8989

受管 8989 从独立固定目录运行，开发目录的编辑不触发线上热更新。改动提交推送后运行 `pnpm run dot:release -- --only 8989`。若此前运行 live-dev，首次发布将迁移并保留旧覆盖配置以便回退。单目标切换沿用下列操作，首次迁移用 `OLD=live-dev`。

同盘发布将已封存的独立 `artifact` 原子移入固定目录，保留原始 seal、完整清单和验收回执。写入切换意图前探测失败或锁忙会移回候选。进程中断后，仅原请求、原 inode、无切换记录且未占用的候选可复核续发。存在未完成的切换意图时保留现场。

只核查某次请求的多余构建副本可用 `scripts/happy-release 8989 gc-copies --request "$REQ"`。复核计划后追加 `--apply "$PLAN"`，范围不含固定运行目录和覆盖配置。已验收的副本在验收时清理未成功可由周期维护补偿。旧 `.unpublished-<inode>` 至少保留 24 小时，须逐文件匹配同一请求后续发布的原始封存清单。保留标志、未完成切换、引用、锁忙或校验失败都会阻止回收。

```bash
D=$(systemctl --user show happy-dev-8989.service --property=WorkingDirectory --value)
OLD=$(basename "$(dirname "$(dirname "$D")")")
"$R" 8989 publish "${PROMOTE[@]}" --baseline "$OLD"
```

只针对 `~/.local/share/happy-dev-8989/releases/<SHA>`。脚本复核私有副本、随机端口、原版本及恢复清单，按 Web、Owner/8989、TestLoop 顺序持锁，检查无在用连接，再添加用户单元覆盖文件并重启。验证进程、监听、实际入口修复与提交。运行时缓存 metro-8989 与 App .expo 不封存。回执在 `~/.local/state/happy-release/8989/$REQ.json`。异常尝试恢复原版本。公共 rollback 检查本次 InvocationID 和覆盖配置后撤销本次覆盖。锁忙、目录已存在、进程或入口变化时保留现场，不清理在用目录。浏览器另验历史、刷新、工作区与 Relay 收发。

## Windows 单文件安装器与更新签名

请在构建宿主的当前 Windows 用户下安装 Inno Setup 6.7（ISCC），Linux 构建环境需具备 Python cryptography。受管 Windows 构建同时生成 Inno 安装器、兼容 ZIP、可选组件、各文件 SHA-256 和已签名的 `release.json`。签名使用构建账号独占的 `~/.config/happy-windows/update-ed25519.pem`（0600），须与桌面代码中的 `update-ed25519.pub` 匹配。私钥不能入库、随包分发或传到测试机。保管好原密钥，不能在日常构建中临时替换。

测试包仅签发回环地址。正式升级须另行授权并使用正式构建的完整签名清单，保持所有字段和字节摘要一致。首次迁移时将正式清单同步至 `windowsRelease.json` 并一同交付三件产物。当前线上旧版仍沿用双文件流程。首次安装应从可信渠道核对安装器 SHA-256，清单签名不等于 Windows Authenticode。

## Windows 本地真机测试包

需要在推送前验证 Windows 时，从个人 fork 的干净 main 检出执行 `scripts/happy-release windows test-package --request "$REQ" --out "$O"`。使用独立的新输出目录，保留 `test-package.json` 和 seal，按下方 Windows 步骤校验、安装。该动作隔离构建并检查产物，不生成正式发布回执，不可用于 publish。正式版本仍走公共构建流程。

## 本地交付 Windows、Android、iOS、TestFlight

```bash
"$R" "$T" publish "${PROMOTE[@]}"
DELIVERY="$HOME/.local/share/happy-releases/$T/current/artifact"
ls "$DELIVERY"
```

这四个目标只原子切换本机私有交付目录，live 复验交付字节。公共 rollback 恢复上一个指针，首次交付则撤下指针。已发送的文件、已安装应用、商店记录要另行处理。经授权再将同一文件交给接收方，收端复算 SHA-256。不能用重新打包的文件沿用回执。

- Windows 先在交付目录执行 `sha256sum -c ARTIFACTS.sha256`。保留旧安装和数据。目标 Windows x64 用 PowerShell `Get-FileHash -Algorithm SHA256 .\*.zip` 对照原回执。解压进入 happy-win 执行 `.\scripts\install.ps1 -NonInteractive -NoOpenBrowser`，使用安装目录的 `scripts\Status-Happy.cmd` 核对运行状态，检查本地 Web、会话与 Worker。可选 WSL 组件按随包 README-WINDOWS.md 使用相同版 tar.gz。校验覆盖内外清单、运行文件、内嵌 Web 源码与补丁。没有自有 Authenticode 签名，哈希须经可信渠道获取。回退先停本实例，再按随包说明用旧版恢复，保留用户状态。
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

## 发布后的验收和回收

一次交付只操作一个目标。统一顺序为 build → check → rehearse → publish → live → 业务验收 → accept。发布成功时先记录 `$O/published.json`，保留候选。仅在验收人核实实际交付和恢复能力后执行 accept。发布、回退和验收结束后通过 `.published` 唤醒 TestLoop 原有维护服务。业务验收与制品退役各自核验，维护不会代写 accept。

`scripts/happy-release maintain` 只预演，追加 `apply` 执行。有完整请求、源码和退出证据的终态失败构建默认立即回收无引用的 `artifact/`，保留诊断与回执。可用 `DOT_FAILED_RETENTION_HOURS` 或 `failedRetentionHours` 延长等待时间。中断或证据不足的构建仍至少等 24 小时。未发布的 8989 成功候选按可用空间默认保留最近 1 至 2 份，最长按原过期策略复查。核查构建身份、发布锁、交付回执、引用和内容后才释放可再生制品。旧临时克隆仅核实并回收已推送干净检出的依赖，保留源码。已发布未验收的 Web、Windows 和 8989 重复副本保留至少 24 小时，再凭发布回执、交付清单等复查。Windows 与 8989 从实际在服入口沿交接记录回溯，缺失验收时独立核验可恢复性。8989 同时读取服务目录与进程工作目录。已核验的 8989 固定目录和本地 OTA 导出默认保留当前及两个前版，超额无需等满 24 小时。OTA 通过原项目、分支和运行时在线核对恢复组，远端不明则保留。仅处理本地导出，不删除远端更新或下载包。每次操作输出分配块新增估计、回收量、净变动和整盘余量，异步回收明细以 `testloop-dot-releases/lifecycle-status.json` 为准。

### 登记验收

在 `$O.approval.json` 保存独立的验收结论。替换以下示意值，checks 列实际操作与证据位置，不填凭据。rollbackVerified 需要核实原提交仍可检出，原 seal 与清单相符，按对应目标核验上版、备份、签名或远端原组，完成适用的隔离恢复试验。首版确无前版时验证撤下交付。验收不全就保留候选，不生成通过记录。

```json
{
  "target":"目标 T", "request":"原请求 REQ", "sourceSHA":"原完整提交",
  "seal":"任务里独立记录的 S", "status":"passed", "rollbackVerified":true,
  "checks":["实际业务验收记录路径","隔离恢复记录路径"]
}
```

```bash
"$R" "$T" accept --request "$REQ" --seal "$S" --confirm "$T" --evidence "$O.approval.json"
```

入口复验交付和回执，在 `$O/accepted.json` 记录验收后立即尝试回收。同请求可用相同证据重试。清理失败单独输出 cleanupSkipped，先核实发布结果，切勿重发。保留 `source-sha`、release.json、manifest.json、日志、证据、回执和冷备。要延长某次保留可在受管输出根放置 `.keep`，在复核前会阻断该链的轮换。不能把资料放进 artifact 或固定目录。

未发布的 Web 构建满 24 小时后，先校验封存清单原始字节，再按路径核对逐文件哈希。旧版缺少 published.json 的构建，仅当 TestLoop 同请求的验收和正式退役凭据均匹配、退役满 24 小时且无重试或保留标记时，才允许回收额外的 artifact。锁忙或引用不明时保留到下一轮复查。

周期维护复查 Web 构建副本时，若 TestLoop 验收已满一小时且请求、源码、首页、回执摘要、封存文件和目录身份都通过复核，可提前回收 Happy 构建目录中的 `artifact`。其他副本沿用各自保留条件。发布请求的 `.keep`、活动引用、文件变化或无法确认的占用都会阻止回收。线上资源、验收证据与 TestLoop 回退资料保留。

| 目标 | 验收后可回收 | 继续保留和恢复 |
| --- | --- | --- |
| Web | 发布时调用 TestLoop prepare-web，验收时调用 preview-web 和 accept-web，再核对在服清单，释放 Happy 构建副本 | TestLoop 负责暂存和首页冷备的退役。仍需其发布锁、原回执、前版首页及 gzip、网关资源。rollback 用原清单逐个复核在服文件，恢复原入口。下载区不清理 |
| 8989 | 已验证的固定目录替代构建副本。沿旧提交与连续覆盖配置查找恢复点，仅轮换已完全被后续版本覆盖的旧固定目录及其专属用户 systemd 覆盖文件并执行 `daemon-reload` | 保留当前和最近 **2 个**已验可用前版（`DOT_RECOVERY_KEEP` 默认 2）。原入口、fixed-entry、清单、工作目录、活进程和三把切换锁均参与检查，跨 WSL 重启不再受 `InvocationID` 变化阻断。回收不调用服务重启 |
| Windows、Android、iOS、TestFlight | 已验证的本机私有交付替代构建副本。沿 handoff 的前版名和完整文件哈希轮换更早的私有交付 | 保留当前和至少两个有效前版。公开下载、用户安装、签名材料和商店记录不动。Mac 无 Linux 占用检查时只登记并保留 |
| 双端 OTA | 验收中核实当前和前两个 EAS 组、分支、平台、来源和 runtime，沿连续回执只回收更早的本地导出 | 保留当前和至少两个恢复点的原始导出与回执。不会删除远端更新。重发旧组后以回读的新组身份衔接下次回退。维护也可在线核验已发布的历史组后轮换 |

不足两个恢复点时保留所有有效前版。按不同源码和相邻交接验证，断链、重复或校验失败时不把该版本计作有效恢复点。既有工作区、未登记目录、业务数据、Worker 冷备和共享依赖继续保留。锁忙、在用、权限不足、共享硬链接、越界链接、挂载、额外引用或计划变化时先复核原因。不要自行手工删除。

### 已回收副本后回退

恢复原 T、REQ、S。4090 WSL 仍在日常目录执行，先检查原 seal、清单、回执和恢复点。主线已前进时核对原提交仍在主线历史中。仅获得回退授权后才运行 rollback。每次回退用对应版本自己的请求和 seal。

```bash
"$R" "$T" check --request "$REQ" --seal "$S"
"$R" "$T" rollback --request "$REQ" --seal "$S" --confirm "$T"
```

旧流程若使用自定义 --out，仍需原候选和原入口，不能套用受管目录的命令。

### 只读盘点与周期策略

在 WSL 本机 dev 账号用 GNU du、lsof、findmnt、Docker 和已校验的 TestLoop lifecycle 运行目录。按需使用下列命令。disk 只统计列出的范围，不能把它当作整机剩余可删空间。gc 不带 --apply 只预览。客户端 gc 限当前请求，OTA 的离线计划不能代替远端核验。

```bash
scripts/happy-release disk
scripts/happy-release maintain        # 跨目标只读维护预演（含低空间预警与跳过原因）
scripts/happy-release maintain apply  # 跨目标受管维护执行（由 testloop-dot-lifecycle.service 定时调用）
scripts/happy-release "$T" gc --request "$REQ"
scripts/happy-release web-assets gc
scripts/happy-release e2e gc
scripts/happy-release containers gc
```

- `scripts/happy-release maintain [apply]` 以分域容错方式统一覆盖 `web`、`8989`、`windows`、`android`、`ios`、`testflight`、失败/中断未发布构建（按 `build-status.json` 核验退出与归属后仅释 `artifact/` 并保留日志与状态）、`e2e`、`web-assets`（兼容 `web-retry*.json` 回执哈希）及一次性测试容器；单个目标锁忙或证据不全仅跳过该目标，不阻断其余目标。`web publish` 统一经 TestLoop `prepare-web` 暂存以防产生验收链空洞。
- 低空间阈值可通过 `DOT_LOW_SPACE_WARN_GIB`（默认 100）与 `DOT_LOW_SPACE_CRIT_GIB`（默认 50）配置，仅写入维护输出，不向外发消息。

- 建议每日盘点一次 E2E 与容器，每周盘点 Web 缓存。可以由现有调度器在已授权范围内执行，不自动安装定时任务。
- Web 网关对 _expo 和 assets 使用一年 immutable 缓存。只考虑 TestLoop 已正式退役超过保留期、文件也超过保留期（`DOT_WEB_ASSET_RETENTION_DAYS` 默认 30 天，最少 7 天）、无未退役或近期清单引用的 _expo/static/js/web 哈希 JS。再核对实际首页和连续两份冷备。保留其它静态资源、下载和未知文件。历史退役凭据矛盾会停止整批。
- Happy 和 TestLoop 的 `.e2e-artifacts/happy-test-*` 用 start 独占创建。报告、截图、日志等放在运行目录，只有 `runtime/` 用于可再生的缓存、临时编译产物和隔离 PGlite 测试库。测试成功、证据落盘且进程退出后才执行 finish。满 7 天后复核登记、内容、活动任务、挂载和打开文件，仅回收未变化的 runtime。根目录、运行目录或 runtime 的 `.keep` 会阻止回收。未知文件、未结束现场和旧的 `.discard.json` 均保留。用 TestLoop 的 `node scripts/dot-lifecycle.mjs preview --e2e` 只读估算大文件重复量。
- 一次性测试容器在创建时指定 `--label com.prophetw.happy.disposable=e2e-v1` 和 `--name happy-test-唯一小写编号`。仅回收退出码 0、已退出 **7 天**、无挂载、无重启策略、无活动任务引用的容器，按完整 ID 再次核对并普通 rm。失败容器、未标记 Compose 项目、镜像、卷和网络保留。不要把标签加到业务容器上。

```bash
run="$HOME/code/happy/.e2e-artifacts/happy-test-${REQ:?}"  # 第二仓将 happy 换为 testLoop
scripts/happy-release e2e start --out "$run" --confirm e2e
# 运行测试，例如将 NODE_COMPILE_CACHE 指向 "$run/runtime/node-compile-cache"
scripts/happy-release e2e finish --out "$run" --confirm e2e
scripts/happy-release e2e gc
```

执行已授权的周期回收时，用同一次预览的 plan。下例可用于已获授权的定期任务，SCOPE 每次只选 e2e、containers 或 web-assets。禁止绕过预览。无计划则不执行，计划变化时重新评审。

```bash
set -euo pipefail
SCOPE=e2e
REPORT=$(scripts/happy-release "$SCOPE" gc)
printf '%s\n' "$REPORT"
PLAN=$(printf '%s\n' "$REPORT" | jq -rs '[.[] | .plan // empty] | last // empty')
if [[ -n "$PLAN" ]]; then
  scripts/happy-release "$SCOPE" gc --apply "$PLAN"
fi
```

客户端需补偿时可在原 gc 命令后追加 `--apply "$PLAN"`，使用该请求自身的计划。记录每一步的 JSON 行。allocatedDeltaBytes 是对应目标目录的实际净变化，estimatedTotalBytes 是按分配块去重的可释放估算，removedAllocatedBytes 统计已移除的独占分配块，freeDeltaBytes 和 freeBytes 是 HOME 文件系统的实测变化和剩余值，可能受同时写盘影响。Docker SizeRw 只估可写层，不能推算镜像可释放量。报告有失败时保留错误和路径并单独记录，不能以一次回收结果替代部署验收。
