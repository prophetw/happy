# Happy 个人 Fork 构建发布审计

2026-12-16，WSL，UTC+8。可执行流程见[发布指南](release.md)。旧代码的路径和行号统一按 `bb57d81d6` 定位，可用 `git show bb57d81d6:路径 | nl -ba` 复核。开工时 `main` 为 `6dceb6319`，相邻 APK 工作项提交了 `bb57d81d6`。它的两条 Web 回执和 16:55 静态清理回执独立于本次隔离测试。初始 happy-control.mjs 模式变化、pyc 与 markdown-preview-test.md 均排除。

## 结论与处置顺序

| 优先级 | 证据和风险 | 本次处理 | 仍需注意 |
| --- | --- | --- | --- |
| P0 | Windows 成品外层 9750e5a74209，内嵌入口 efdc5113591e。旧 ZIP 哈希正确也会装错 Web。见下文 | 切断预导出复用，检查解压后真实入口和内层清单 | 历史包仍存在，禁止据此新分发，需另行授权换包 |
| P0 | 工作区跳过生命周期，Web 历史看不见，原生列表和语音修复也会漏 | 显式准备、固定补丁输出、Metro 原有两道检查、最终包复查 | 老 vc3 缺列表特征。手机是否出现抖动未知，换包和 OTA 另行决定 |
| P0 | App 快捷命令能走上游项目或多平台自动提交，preview.yaml 对 main push 有触发声明 | 删除旧快捷路径、上游提交配置及 EAS 自动触发，个人目标显式发布 | 不控制外部 webhook、直接运行第三方 CLI、TestLoop 独立操作员或历史 clone |
| P1 | 旧 8989、Web 操作脚本依赖任务目录，APK 曾默认 code=1，正式与旧私网说明相互冲突 | 固定 source、锁文件、签名证书、回退目标、封存目录、TestLoop 证据和统一 Agent 入口 | 证书保管、真机、远端事故回退仍由发布人验收 |
| P1 | 原 Relay SSH 默认连接已退役地址，PGlite 脚本找不到目标也可退出 0 | 要求显式 host，检查服务镜像依赖与单机专用副本 | 未构建镜像或切换有状态服务，数据库恢复仍走专用手册 |
| P2 | 旧补丁名和警告可能误导，pnpm bin 改执行位，Docker Web 过滤安装，预编译原生库 | 区分空操作和活跃依赖，仅修正构建副本文件模式 | 锁、ABI、runtime 或工具变更要重新审查，不自动更新补丁散列 |

## 补丁逐项核对

根 `package.json:14` → `scripts/postinstall.cjs:4–13` 依次同步调用下表。版本证据为 `pnpm-lock.yaml` 行号。脚本名相对 `patches/`。本次在无 node_modules 的 clone 冻结安装、禁止生命周期，逐项核查前后内容。新 `patches/expected.json` 保存审过的 20 个文件 SHA-256，`patches/verify.cjs` 复查版本和根、App 或 Server 副本，另跟随 RN 的解析，`scripts/release/prepare.sh` 显式调用。仅验证安装日志不足以证明补丁生效。

| 脚本与位置 | 锁定版本、作用范围 | 改动、实际应用和验证 |
| --- | --- | --- |
| fix-pglite-prisma-bytes.cjs:15–41 | pglite-prisma-adapter 0.7.2，9577，Relay/自托管 | dist/index.cjs、mjs 各两处将 Bytes 解析为普通数组供 Prisma WASM 使用。单机 build-images.sh:91–105 另在 stage 补一次，现加 relay 校验。Postgres 路径不靠此修复 |
| fix-livekit-room-reuse.cjs:22–78 | @livekit/components-react 2.9.19，3547，语音 | 恢复 useLiveKitRoom.ts、room-Bb6uLxS5.mjs、shared-BGiZtWPs.js 三处原始依赖数组，移除旧 token 改动。新装已是原样，保留反向修复与散列 |
| 同文件:80–128 | @elevenlabs/react-native 0.5.8，2058，RN 语音 | LiveKitRoomWrapper.tsx 和 lib 的 js/module/modern/umd 四份入口均设 singlePeerConnection=false，避免 /rtc/v1 重试。干净安装改 5 份。Hermes 中属性名只能作辅助证据，通话仍需真机 |
| expose-pierre-diffs-style.cjs:12–40 | @pierre/diffs，当前锁中无，原生 WebView | 暴露 style.js、补 style.d.ts。现在无目标，无版本可填 |
| force-preact-cjs.cjs:14–42 | preact 10.29.1，9774，Metro | 根 package.json 统一 CJS exports 并去掉 module。metro.config.js:30–52 还把 preact/hooks 和 preact 解析到单实例。过滤安装可能只有局部副本 |
| fix-pierre-trees-preact-hooks.cjs:25–53 | @pierre/trees，当前锁中无，Web 文件树 | runtime.js 提前加载 preact/hooks，防 inlineRequires 导致首渲染崩溃。目前空操作，任一 Pierre 包回归时新入口停止并要求重审 |
| fix-react-native-audio-api-size-t.cjs:16–36 | react-native-audio-api 0.8.4，9977，原生 C++，主要 Xcode 26 | Constants.h 增加 cstddef 和 std::size_t。校验头文件，Android 实编，Xcode 未验证 |
| fix-expo-camera-scanner-dismissal.cjs:15–126 | expo-camera 55.0.10，7251，iOS 原生 | 强制 ExpoCamera.podspec 编译源码，CameraViewModule.swift、Current/VisionScannerDelegate.swift 处理滑动关闭和释放。3 文件校验，OTA 无法替换原生二进制，真机相机指示灯未验证 |
| fix-flash-list-web-inversion.cjs:11–55 | @shopify/flash-list 2.3.1，4853，Web、8989、Windows Web | measureLayout.web.ts/js 翻转轴按另一端测量。App 实际解析路径二次核验，入口 JS 检查 DOMMatrixReadOnly、m22 和 bottom 差 |
| fix-flash-list-web-autoscroll.cjs:16–68 | 同上，非原生 offset correction 分支 | useRecyclerViewController.tsx/js 读阈值、当前偏移并按条件归零。入口检查阈值到 scrollTo 的实际计算。原生不套 Web DOM 规则 |
| fix-virtualized-list-stale-frame-offset.cjs:21–151 | @react-native/virtualized-lists 0.83.1，4470，RN 双端 | Lists/ListMetricsAggregator.js 重排后保留首行偏移、重建估算，避免滚动震荡。按 RN 实际路径检查，最终 Hermes 查 _estimatedEnds、_layoutVersion、_leadingOffset |
| 直接纳入第三方源码 | 独立 packages/happy-android，ElevenLabs Android SDK 0.12.2 | settings.gradle.kts:38 指向 vendor/elevenlabs。UPSTREAM.md:1–44 记载来源哈希、LiveKit 单一音频焦点、切麦、取消和断连清理。5c4336a6f 导入，538d5e885 修改。复核 :elevenlabs:testDebugUnitTest 与 voice 测试，本次只读，个人 Expo APK 不引用此 Gradle 工程 |

包管理器核查覆盖所有跟踪的 package.json、pnpm-workspace.yaml、各锁文件、.npmrc、.pnpmfile、.patch、plugins、构建脚本和 vendor 说明。没有生效的 pnpm patchedDependencies、Yarn patch: 或 patch-package 补丁文件。App package.json:26、217 调 patch-package 8.0.1，patches 仅 .keep。根 package.json:44–60 的 whatwg-url 14.2.0、parse-path 和 @types/parse-path 7.0.3 是解析覆盖，冻结安装保留。withAndroidReleaseSigning.js:1–54 改预生成的 build.gradle，强制环境签名。Skia 安装复制平台库和 CanvasKit、libsodium 解压 build.tgz、CLI 解工具、Prisma generate 都是必需产物准备，单独统计，不当作补丁。未跟踪的临时改动不能推断作者。

## 跳过安装脚本的边界

复查命令覆盖隐藏的跟踪文件，包括 CI、容器、shell、打包器、发布文档和 Agent 指令。还查了 npm/pnpm 大小写环境开关、用户 rc、全局策略、TestLoop、当前用户 unit、生效目录、可读发布清单和部分实际命令。排除 Prism 示例、压缩库、测试字符串、截图和重复的历史副本。权限外备份、加密会话、远端 CI 变量和控制台配置未知。

```bash
git grep -niE 'ignore[-_]?scripts|enableScripts|skip[-_]?(builds?|scripts)|onlyBuiltDependencies|ignoredBuiltDependencies|dangerouslyAllowAllBuilds|neverBuiltDependencies|patchedDependencies|no-install|ignore-pnpmfile' bb57d81d6
git grep -nE 'pnpm (i|install|fetch|deploy)|node_modules|WEB_EXPORT|postinstall|prepublishOnly|expo export' bb57d81d6 -- '*Dockerfile*' '*.sh' '*.cjs' '*.mjs' '*.yml' '*.yaml' '*package.json' '*.md'
git -C ../testLoop grep -niE 'ignore[-_]?scripts|ignore-pnpmfile|WEB_EXPORT|dot-deploy'
```

| 旧位置 | 实际效果与能否跳过 |
| --- | --- |
| 根 package.json:50–60，.npmrc:1–5 | pnpm 10.11.0 只准列出的 9 个第三方包构建，和工作区脚本分开。--ignore-scripts、npm_config_ignore_scripts、NPM_CONFIG_IGNORE_SCRIPTS、rc ignore-scripts 及等效全禁会一起漏根补丁、wire、App、CLI、Server 生命周期。未见仓内启用全放行。新流程显式禁止隐式脚本，按需执行可信文件 |
| Dockerfile:30、Dockerfile.server:27、Dockerfile.webapp:22–26、50–51 | SKIP_HAPPY_WIRE_BUILD=1 仅在根补丁之后退出，再独立建 wire。Web 用 isolated、--filter happy-app...，不应依赖根生命周期一定执行。主 Web 不用这个 Docker 入口 |
| deploy/automation/site-99-55/Dockerfile.control:8,17,32，validation.worker-2026-11-04.json:55，docs/features/automation-control.md:461 | Control/Worker 定向冻结安装或历史离线演练。无 App 时可跳 App，仍要建 wire、agent，并核验最终运行依赖 |
| deploy/dot-single-host/build-images.sh:54–78,91–119 | prod 专用副本跳过，runtime 解工具，Relay 显式生成/复制 Prisma 并补 PGlite。Web 来自另一套依赖或 HAPPY_DOT_WEB_EXPORT，原只检查首页，现复核真实引用 JS、版本及两项计算 |
| deploy/win-client-worker/build-win-package.sh:112–132,151–185,201–205,273–280,390 | 两次跳过限 worker/CLI/wire，另建和解工具，可有条件跳。内嵌 Web 单独取当前根依赖或复制旧产物，不能从前两次 install 推导 Web 漏补丁。旧内层 find -maxdepth 3 漏深层 JS 和 Codex，新版清单全覆盖 |
| packages/happy-app/scripts/build-android-internal.sh:65–71，scripts/app-store/ANDROID.md:56 | prebuild --no-install 沿用已有依赖，无法补回缺失的生命周期。截图构建不应用作发行。Android 原生须准备 Skia/libsodium。OTA 同样要显式补 JS |
| packages/happy-cli/scripts/bundle-webapp.cjs:42–54，packages/happy-server-self-host/package.json:34–39，scripts/postinstall.cjs:15 | 直接导出使用现有依赖。自托管 prepublishOnly 需要重建服务、Web、测试，禁止绕过。self-host/scripts/postinstall.cjs:15–24 无 schema 时跳 generate 仅适用于源码阶段 |
| .github/workflows/expo-tailcat.yml:128–130，packages/expo-tailcat/README.md:147–148 | 独立 example --ignore-workspace、--ignore-scripts、--no-install，仅示例验证。docs/deployment.md:1034 单独 QR 解码器同理 |
| .github/workflows/{cli-smoke-test:48,158,typecheck:33,server:55,release-happy-cli:84,90,193}.yml | 正常冻结安装，发布 CLI 另显式跑 prepublishOnly 和同 tgz 安装冒烟。已打包 tgz 的 publish 不会重建源码。CLI 发布仅 workflow_dispatch。happy-ios、happy-android 独立工程 CI 无个人分发 |
| docs/deployment.md:1022,1204–1235，DEPLOY.md:42–52,671–684，AGENTS.md:172–190 | 直接导出、链接/复用 node_modules 或“依赖已在”也会跳过补丁，旧 Web 文档的容器与生产静态快路径分开。旧 8989 固定目录无 Git，靠外部 source-sha 与启动脚本 |
| .agents/skills/release/SKILL.md:241,321,365–409，dev/SKILL.md:17,169，packages/happy-app/CLAUDE.md:25–31 | 前两处 ignore-scripts 是警告。旧指令有 origin/main、自动提交和旧 preview。根 AGENTS.md:125–158 另教直接 EAS。检查所有跟踪 AGENTS、CLAUDE、agents、.agents 技能，未找到其它有效跳过指令。全局规则仅约束镜像、授权与验证 |
| TestLoop f28bac83c 的 scripts/dot-release-dependencies.mjs:89–108、dot-single-host-hosted/Dockerfile:11,18 | 仅为指定运行包准备 prod，ignore-pnpmfile 只抑制 hooks，另显式 ignore-scripts。不可挪作 App。DEPLOY.md:323–353、scripts/dot-release-web.mjs:48–142,195–298 只消费预制清单，不替生产方构建补丁 |
| 用户状态目录下的 prepare_web.py、switch_8989.py、launch-8989.py | py 直接调用 Expo CLI、注入 config 或启动 Metro，前序安装由 Agent 另做。历史 web-export.sh:14 也直接导出。冻结锁、offline、prefer-offline、CI=1 本身不等于忽略生命周期 |

## 事故与操作者证据

- ca9257a30、9795dc2df 分别引入反转测量和跟随修复。16:24 `~/.local/state/happy-flash-web-1216.*/old-neg:1–6` 为旧 JS 缺倒置测量，negative:1–6 为干净依赖未补。6dceb6319 在 metro.config.js:59–77 和 scripts/flashListWeb.cjs:14–66 按 App 实际解析的 4 个文件以临时文件替换、序列化后查行为，覆盖 Web 主入口，不处理原生或预导出的 ZIP。
- 只读比对 `~/.local/share/happy-dev-8989/releases/<SHA>/node_modules` 中 measureLayout.web.ts 的 DOMMatrixReadOnly、useRecyclerViewController.tsx 的 _autoscrollThreshold、ListMetricsAggregator.js 的 _estimatedEnds、lib.js 的 singlePeerConnection:false。db36e53d8、d4d54ae06、d5f9c6505 四项都有，ebb0ee117、0cac906d5、0a7571a03、d359c45a7、24136a49e 四项都缺，6dceb6319、bb57d81d6 只有前两项。后两项缺失不能据此确认在 Web 上执行到对应代码。
- Codex 本机 rollout 的工具调用，按日期时间与 JSONL 行定位。12-15 15:58:39 第 94/574/4789 行是 offline frozen ignore-scripts、expo export、TestLoop deploy web。12-16 09:55:48 第 941/972/1161/1984/2024 行有忽略安装脚本、静态发布和 iOS EAS 调用。13:17:55 第 165/590/722/1669/1722 行有多次跳过及 Web 发布。16:40:33 第 191/229 行 Web 和 8989 都跳过，后续已经有 Metro 兜底。命令出现不单独证明执行成功。
- Claude 本机项目日志 `~/.claude/projects/-home-dev-code-happy/` 792e9b4a…:194 有冻结且忽略安装脚本，b051013e…:363、08564795…:4781 有普通冻结安装，08564795…:2209、0a78e739…:558 有 TestLoop Web 交接。后一个安装时间晚于该会话交接，不能据此反推前次制品。未获得可绑定到 Windows、APK 或每条历史 Web 的完整 Agent 身份和命令。AGY、Gemini、CodeBuddy 与其它执行器归因未知。release 目录中的 codex/claude/agy 后缀本身不足以证明操作者。
- 16:30 flash-web 的 web-artifact.json、live.json、8989-receipt.json 从 24136a49e 到 6dceb6319，公网、Tailscale、本机首页 SHA-256 前缀 e3026cb1ff6e，localhost Metro 为另一份 JS。16:49 apk-web-bb57d81d6e55-1216 的 web-readback.json、live.json 与用户 unit 回执为 bb57d81d6，三入口首页 a9b6ae71f40f，JS 汇总 120d5dea90b0。操作脚本见对应状态目录 prepare_web.py:35–74、switch_8989.py:57–129。这些是已有记录，本次未切线上。
- `~/.local/share/happy-releases/beta-v1-20261214-9750e5a74209/` 的 RELEASE.md 第 1–5 节、VERSION:1–12、SHA256SUMS 和实际 ZIP。外层 64ee66b9d47b…、可选 WSL2 56cb8ec268af…，内层 HTML 引用 index-3f07dd2e…js 的 buildCommitSha 是 efdc5113591eef162709efbbbbfb3301ef135469，缺 DOMMatrixReadOnly。旧脚本允许直接复制预导出，实际是谁设置变量、是否经别的复用途径未知。
- 同目录 vc3 APK SHA-256 121d47dead48… 拆包、证书、版本与 9750e5a74209 一致，Hermes 缺 _estimatedEnds 和 _leadingOffset。已保留原下载绑定，旧包不作为新 Android 候选。独立 `android-internal-20261214/RELEASE.md` 的 vc1 和后续 Android OTA 分属 afe6189b2fa8、0dda45b5a。仅凭旧文件不能确定安装参数。
- 个人 EAS 22.6.0 只读核验，preview → preview-prophet，production → preview，android-internal 同名。iOS 最近组 a1fa9be2-50ad-4066-b886-2f5d789b3c2f，来源 ebb0ee117。Android 最近组 5b2a122d-4382-4d3a-98e1-9a2e9d40b28c，来源 0dda45b5a。均 runtime 21 且提交可达。远端记录不能证明包内补丁或真机激活。

## 组件边界

各客户端逐步对照见[指南](release.md)。此外，个人 CLI、系统 Worker、全局 CLI 链接、Control、workspace-owner、TestLoop producer/宿主、Relay、单机镜像各有独立版本和数据恢复约束。沿用 DEPLOY.md 的清单与独立切换，不让静态发布触发进程重启。happy-wire 是共享构建输入，agent 与 CLI 的依赖打包策略不同。独立 Swift/Kotlin、expo-tailcat、Tauri、上游 Docker/K8s、npm、自托管、文档站、happy-desktop 外仓没有个人这五类发布的自动分发授权。未审计外仓私有流水线或商店后台。未更改 TestLoop 仓、外部脚本、在服目录或凭据。

## 隔离验证记录

在 bb57d81d6 之上的私有测试 clone 逐步提交，用其干净检出构建。下表短 SHA 是隔离测试版本，不是个人 main 上的正式发布提交。这些候选不得分发。主仓一次提交，最终变更另做脚本、负例和入口预检。共同环境为 Linux x64、Node 22.22.0、pnpm 10.11.0、pnpm-lock.yaml SHA-256 `b14aac18b4ef812b8f9cc3aefcd98ce9a3e15d8191517ee569e761f2c4c255df`。Web、8989、Windows、移动端全量导出均执行隔离安装、补丁与类型校验。

| 对象 | 真实执行和摘要（SHA-256 前缀） | 模拟与未验证 |
| --- | --- | --- |
| Web 55bb584006a5 | Expo 静态导出，清单 dbc720e3707f，核对 HTML、gzip、引用入口、配置、WASM 和 vc3。TestLoop f28bac83c 的 publishWeb 在临时挂载和随机端口逐文件复验、恢复原首页 | 基线与浏览器证据为演练数据。首次缺 fixture 锁，补锁后遇连接复用导致读取失败和自动恢复，临时服务改为关闭连接后通过。未调用正式 deploy |
| 8989 cd52e38bcca4 | 回环 47089 的 Metro 真 bundle 1eb1e754127e，清单 ae63f787161e，复验固定目录、临时复制和回退 | 未绑定 8989、重载 systemd 或验证真浏览器 |
| Windows 216f364add1a | Linux 真打包，ZIP 45e81e33bd29，WSL2 666e35a14553。核对解包后的深层文件、运行组件、版本和 JS。临时私有交付和回退 | 未在 Windows 上安装、启用 WSL 或验收业务 |
| Android 2a45add8f527 | Gradle assembleRelease 成功，1.8.0 vc4，295442083 字节，fdb877e227d569c7958f8f5c11a851a49bb9bfddf2bb6bb79703256e1e89cfca。签名、应用名、ABI、配置、Hermes 均检查，临时交付和恢复 | 首次精简环境造成中文名变成问号，成品校验拦截，固定 UTF-8 后重新构建。未发包或安装 |
| iOS / Android OTA 55bb584006a5 | 两次真实 Expo export，清单 cfc89b729767、b71d44984547，检查 metadata 引用、Hermes 内部校验、平台和提交。分别只读查询个人 EAS | 初次 update:view 多传不支持的 non-interactive，改用 json 后重查成功。只演练文件交接，未上传、重发或真机验收 |
| iOS 原生、TestFlight | Linux 缺 Mac 与签名环境。只复核 profile、已有个人渠道和校验代码 | 本地 EAS 构建、二次安装钩子、IPA、签名、Transporter 和实际恢复未验证 |
| 其它 | Relay 与单机相关测试使用隔离 HOME 和替身 Docker。固定 App 测试夹具后通过 | 未构建 Docker 镜像、发布 npm、变更服务或验收有状态恢复 |

负例和最小回归命令如下。脚本需要预热过的 pnpm 离线仓。候选参数可按实际已构建目录减选。测试读取原文件并在私有副本中损坏，禁止在交付目录直接编辑。

```bash
bash scripts/release/test-patches.sh
node --test patches/*.test.cjs packages/happy-app/scripts/flashListWeb.test.cjs
node --test scripts/{dot-storage-review,deploy-relay}.test.mjs
pnpm --filter happy-app exec vitest run sources/sync/mobileConnect.test.ts
python3 -B scripts/release/test_release.py
python3 -B scripts/release/test_release.py "$WEB_OUT" "$WINDOWS_OUT" "$ANDROID_OUT" "$IOS_OTA_OUT" "$ANDROID_OTA_OUT"
```

实测跳过生命周期的干净安装不能通过补丁校验。手动执行两次补丁，20 个文件摘要一致。篡改 FlashList 和删除 CameraViewModule.swift 均被拒绝。上述五种候选损坏后完整性和目标检查均失败。另覆盖错误版本、外链、篡改清单、错误 seal 和已有后续交付时的回退保护。Node 补丁与 FlashList 21 项、部署相关 27 项、连接手机 4 项、Python 基础 4 项通过。检查只能证明所列文件与特征，不证明 Hermes 每个分支或语音、摄像头、列表在真机上的体验。

保留风险包括 Expo 对部分包 exports 的回退、CLI 循环依赖提示、Gradle 弃用提示、Android 合并时去除 BLUETOOTH 冲突 maxSdkVersion 和 EAS CLI 有新版提示。需在后续原生验收验证蓝牙。未以升级依赖或更换发布渠道消除提示。仓内 push 工作流复核为测试，CLI 发布需手动触发。外部不可见自动化仍属未知。
