# Dot 派发会话休眠本地验收

## 托管首发在创建期间被替代

TestLoop 核对本机已永久阻断且从未登记发送的首发后，向 Worker 的回环入口提交带时效签名的单会话请求。Worker 核对创建回执、工作区、原进程身份、投递历史、Relay 原始消息及执行器活动，只接受没有消息或仅有启动就绪事件的独占会话。禁用休眠时不释放。预检返回 `eligible` 后，执行时再次检查，复用单会话停止和退出确认，最终以 `sleep.releaseState=released` 和原进程组退出为准。不会生成轮次、写空闲起点、补发首消息或删除回执。正常任务仍从完成轮次开始空闲计时。

## Hosted Dot 主会话空闲卸载（2026-12-21）

Linux 上的 Happy producer 保留原运行锁、Relay 连接、心跳和任务收件箱。空闲时限沿用该 Dot 的 Happy home 下 `settings.json` 中的 `idleSleepMinutes`，默认 30 分钟，0 关闭。已有毫秒环境覆盖继续生效。主循环到期后检查输入、输出确认、附件、暂停、停止和原生后台活动，异步探测返回后再查一次。证据不足时保留进程。Codex 检查已加载线程、目标、终端和工具子进程，Claude 核对独立进程和已有会话记录，AGY 检查当前提示和网关调用。

确认空闲后关闭本 Dot 的执行器和工具连接，原账本可选字段 `nativeUnloaded` 记录卸载完成。重启时可沿用已保存的模型目录。休眠期间修改工具配置不会单独拉起进程。有获准派发的输入后，沿用现有工具刷新和原生恢复逻辑，重新检查绑定与停止指令。Codex 从未派发过输入且没有导入历史时没有可恢复的原生记录，沿用原有新建空线程逻辑。用户主动停止继续生效。TestLoop 的调度和事件格式保持不变。

### 本机只读基线

2026-12-21 19:50:04（UTC+8）按 `happy-hosted-dot.mjs` 根进程和 PPID 递归统计，逐 PID 读取 Linux `smaps_rollup` 的 PSS。当前受管进程未切换。历史参照为 12 个 Dot 合计 7.01 GiB，其中 79 个 MCP 约 4.69 GiB。

| 分组 | 进程数 | 本轮基线 PSS（KiB） |
| --- | ---: | ---: |
| Happy producer | 12 | 1,461,588 |
| 原生执行器及其余子进程 | 27 | 830,709 |
| 自有 MCP 网关 | 79 | 4,853,187 |
| 合计 | 118 | 7,145,484 |

网关含 42 个项目、12 个记忆、12 个主机读取、12 个待办和 1 个工具网关。另一次只读核对中，11 个 Codex 主会话持有 73 个网关，1 个 AGY 主会话持有 6 个。按每个 Dot 内的完整启动参数比较，没有重复项。未合并身份或创建共享进程池。

### 隔离对照

同一台 Linux、真实 Codex 0.177.4、两个独立 stdio MCP 测试进程、回环 Responses 模型和模拟 Relay。旧版取 `1bd8cabeedd999bb10022c8e4f3c8829023a6f4c` 源码，候选启用 650 毫秒测试阈值。先让一个网关保留真实后台子进程，确认探测拒绝卸载，再结束该作业并采样。下一条输入沿用原生线程，模型收到之前的消息，两项工具均可调用，撤销后再调用均被拒绝。

各 PSS 列单位为 KiB，箭头表示作业结束后到空闲采样。producer 与 Vitest 同进程，受测试框架和垃圾回收影响。原生列包含启动包装进程。耗时从送入消息起算，分别到回环模型收到首个请求和账本读到完成。完成采样含轮询间隔。

| 版本与次数 | producer | 原生 | MCP | 空闲进程数 | 首请求（毫秒） | 完成（毫秒） |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 旧版 1 | 151483 → 151458 | 48294 → 60993 | 17512 → 17512 | 5 | 89.2 | 440.0 |
| 旧版 2 | 146448 → 146443 | 47566 → 52542 | 17456 → 17504 | 5 | 72.3 | 316.2 |
| 旧版 3 | 145472 → 145443 | 45950 → 51178 | 17485 → 17484 | 5 | 77.1 | 377.3 |
| 候选 1 | 149475 → 120066 | 55622 → 0 | 20678 → 0 | 1 | 305.2 | 610.4 |
| 候选 2 | 146778 → 118009 | 49623 → 0 | 20698 → 0 | 1 | 350.3 | 642.7 |
| 候选 3 | 149937 → 120720 | 45934 → 0 | 20695 → 0 | 1 | 348.4 | 668.9 |

旧版空闲原生与网关合计中位数为 70,046 KiB，候选为 0。首请求中位数从 77.1 增至 348.4 毫秒。测试网关的内存、模型和网络耗时与在服环境不同。12 个实际 Dot 的卸载收益及端到端耗时待统一发布后独立复测。

复测在 `packages/happy-cli` 下运行，使用仓库现有依赖。以下临时 Vitest 配置直接加载 TypeScript，避免全局构建覆盖其他任务的 dist。两个用例可在候选上对照关闭和开启卸载。复现旧版时保留同一测试，使用 Vitest 的预加载插件从上述提交读取对应的非测试源码，仅运行 `-t 'unload=false'`。

```bash
mkdir -p ../../.e2e-artifacts
run_dir=$(mktemp -d ../../.e2e-artifacts/dot-idle-XXXXXX)
mkdir "$run_dir/tmp"
echo "export default { resolve: { alias: { '@': process.cwd() + '/src' } } }" > "$run_dir/local.mjs"
HAPPY_TEST_CODEX_APP_SERVER=$(command -v codex) TMPDIR=$(realpath "$run_dir/tmp") \
  pnpm exec vitest run --config "$run_dir/local.mjs" src/codex/hostedDotMcpRefresh.test.ts
```

模拟时钟覆盖 5 分钟、30 分钟和禁用设置。任务回报、持续授权、按时投递、重复输入、重启、到期并发、主动停止和错误线程使用隔离事件与账本验证，未启动真实 TestLoop 调度。Claude 使用真实 CLI 和回环模型，AGY 使用 ACP 夹具和独立 MCP 传输测试。Windows 启动器和供应商回环测试与本人 OAuth 分开验收。既有首用报告仅记录登录请求进入等待，未证实本人登录和真实模型首轮对话。

### 复核 b8bef01 的三处失败（2026-12-21）

在 Happy 工作树内从 `b8bef01bb2b6167eccaf318813a643cc5b1fde8e` 开始，先用新增用例复现，再在同一目录回归。独立验收时先比对交付的完整提交和树对象，检查目标文件与提交之间无差异。以下命令在 `packages/happy-cli` 下执行，使用已安装依赖、Linux、Codex 0.177.4 和 Claude Code 2.1.348。直接运行源码以免替换已有 CLI 构建。

```bash
git show -s --format='%H %T %P' HEAD
git status --porcelain=v1 -uall
mkdir -p ../../.e2e-artifacts
run_dir=$(mktemp -d ../../.e2e-artifacts/dot-recheck-XXXXXX)
mkdir "$run_dir/tmp"
export TMPDIR=$(realpath "$run_dir/tmp")
echo "export default {resolve:{alias:{'@':process.cwd()+'/src'}},test:{environment:'node',testTimeout:10000}}" > "$run_dir/local.mjs"
pnpm run typecheck
pnpm exec vitest run --config "$run_dir/local.mjs" --maxWorkers=1 --minWorkers=1 src/claude/hostedClaudeRunner.test.ts
GIT_ALLOW_PROTOCOL=file HAPPY_TEST_CODEX_APP_SERVER=$(command -v codex) \
  pnpm exec vitest run --config "$run_dir/local.mjs" --maxWorkers=1 --minWorkers=1 \
  src/daemon/{manualSleepRealProcess,taskIdleSleep,sessionSleepPolicy,registerSleepSessionHandler,codexSleep,win32SleepHandoff}.test.ts \
  src/agyStream/{AgyBackend,AgyAcpBackend,runStreamJsonAgy,hostedAgyTransport,hostedAgyRunner}.test.ts \
  src/codex/{taskSleepProcesses,hostedDotMain,hostedDotMcpRefresh}.test.ts
```

本轮 CLI 类型检查通过。Claude 16 项、其余 14 个文件 234 项，共 250 项通过。AGY 新上下文通知的旧测试监听了协议消息，现按实际的 `sendSessionEvent` 检查只发送一次提示。

- Linux 隔离进程组里，旧版漏掉已重新挂父的作业，实际清理还会结束异代、无标记和快照后启动的进程。修复后，同代后台工作阻止休眠。AGY 仅给空闲原生子进程保留兜底清理资格，逐次发信号前复查归属和启动时间。PID 复用由模拟进程表验证。
- 两个真实 stdio 工具进程中，注入一个关闭拒绝。旧版并发关闭两次均返回成功。修复后两次都报告失败，只重试未关的客户端，最终两个 PID 都退出。模拟主循环验证关闭中到达的输入先落账，重试成功后只发一次，重试仍失败则保留排队输入并阻止恢复。故障注入会打印预期错误码。
- Claude SDK 0.3.295 的控制初始化在输入前完成，本机 CLI 返回 PID，流中的 `system/init` 在输入后才到。旧版无项目工具时跳过初始化核验，注入错误 ID 仍完成派发。修复后先读原工作区会话，核对初始化 ID，缺少 ID 时核对独立 Claude 目录下 `sessions/<pid>.json` 的 PID、目录和会话 ID。缺证据时保留输入。真实 CLI 配回环模型，分别注入错误 ID、错误登记、初始化拒绝和停止，最终只收到一次新请求并含原上下文。其他 CLI 版本的登记格式与时序未验证。

同一候选关闭和开启卸载各采样一次。关闭时空闲 5 个进程，producer、原生和 MCP 分别为 158552、54963、27706 KiB PSS，下一轮首请求 59.2 毫秒，完成 331.9 毫秒。开启时从 5 个进程降至 1 个，分项从 133111、58577、27501 降至 136257、0、0 KiB，冷唤醒首请求 317.8 毫秒，完成 575.1 毫秒。测试框架与 producer 同进程。此处为本地自测，未切换受管服务，未访问其他机器，线上收益与独立版本验收仍待确认。

### 复核 fbeac6cb 的断线和退出问题（2026-12-21）

父提交 `fbeac6cb27fbdfffe1c467e3b601b098ae1b2c3c`。在导出的只读目录根执行下列 Bash 命令，不需要 Git 或 Node。8 个实现与测试文件的联合摘要应为 `ed67242ca0a29167ba2418e0ae186e48325611c94b12524701d3eae00c28f129`。有 Git 时另用 `git show -s --format='%H %T %P' HEAD` 对照交付的提交、树和父提交。摘要只核对这些文件的内容，不能证明整棵树或测试执行结果。

```bash
sha256sum packages/happy-cli/src/agyStream/{AgyBackend,runStreamJsonAgy,runStreamJsonAgy.test}.ts \
  packages/happy-cli/src/claude/hostedClaudeRunner{,.test}.ts \
  packages/happy-cli/src/codex/{codexAppServerClient,hostedDotMain,hostedDotMain.test}.ts | sha256sum
```

| 可检索的用例 | 复现与回归证据 |
| --- | --- |
| `checks the second resume` | 真实 Codex 客户端与两个模拟 stdio 对端。旧版两次请求原 ID，第二次收到异线程后向异线程写入一次。修复后异线程或并发停止均零派发，输入留队，对端退出。原 ID 只发一次。写入后断线只读历史，原线程匹配则完成，异线程同文仍为 `unknown`，均不补发。 |
| `bounds AGY sleep disposal` | 模拟已批准休眠，实际执行 `runStreamJsonAgy`、Linux 子进程和按身份清理。旧版拒退超过 8.5 秒，异代进程收到 TERM 后还返回成功。修复后 EOF 正常退出，同代拒退约 6.8 秒经 SIGKILL 退出，异代进程仍存活并报 `agy_sleep_exit_unconfirmed`。异代夹具由测试最后单独回收。PID 复用用模拟进程表验证，重新挂父和独立作业用进程夹具验证。 |
| `closes real SDK initialization`、`fences cold Claude resume` | 旧版中止两秒后仍为 ready。SDK 0.3.295 与静默进程实测初始化和模型目录同时未决，关闭后两者拒绝且子进程退出。目录超时加速时钟。Claude Code 2.1.348 与回环模型实测冷恢复，在控制响应后注入挂起，分别中止、实等 30 秒超时，再迟到完成或拒绝。重试前输入留队且请求为零，重试只发一次并含原上下文。 |
| `resumes across producer processes` | 两个不同 PID 依次运行 producer，真实账本和文件收件箱，模拟 Relay 与原生客户端。第一进程发送原输入和任务回执各一次，停后重投相同回执。第二进程收到两条同序号定时消息，只恢复一次原线程，只派发一次定时消息。持续授权另见 `keeps the producer on restart`。 |

在有依赖的 Linux 工作树中沿用上节 `packages/happy-cli` 下的临时目录、`TMPDIR` 和 `local.mjs` 配置。受管服务和工作树的 CLI 构建目录均不参与测试。

```bash
pnpm run typecheck
runlocal() { pnpm exec vitest run --config "$run_dir/local.mjs" --maxWorkers=1 --minWorkers=1 "$@"; }
runlocal src/claude/hostedClaudeRunner.test.ts
GIT_ALLOW_PROTOCOL=file HAPPY_TEST_CODEX_APP_SERVER=$(command -v codex) runlocal \
  src/daemon/{manualSleepRealProcess,taskIdleSleep,sessionSleepPolicy,registerSleepSessionHandler,codexSleep,win32SleepHandoff,automationHandoff}.test.ts \
  src/agyStream/{AgyBackend,AgyAcpBackend,runStreamJsonAgy,hostedAgyTransport,hostedAgyRunner}.test.ts \
  src/codex/{taskSleepProcesses,hostedDotMain,hostedDotMcpRefresh,codexAppServerClient,resumeExistingThread,runCodex.resume,hostedDotLifecycle,hostedTaskRetention,hostedInputCheckpoint}.test.ts
restart_file="$(mktemp -d)/restart.json"
for phase in 1 2; do
  HAPPY_TEST_RESTART_FILE="$restart_file" runlocal src/codex/hostedDotMain.test.ts -t 'resumes across producer processes' || break
done
GIT_ALLOW_PROTOCOL=file python3 -I -B ../../deploy/automation/worker-release.test.py \
  WorkerReleaseHardeningTest.test_{plan_uses_the_pinned_manifest_for_both_entrypoints_and_their_modules,pre_upgrade_worker_cannot_commit_dispatch_during_stop,release_distinguishes_cancelled_group_from_unexplained_loss_or_pid_reuse,end_to_end_two_stage_interruption_rollback_and_same_id_retry,user_release_interruption_retry_and_rollback}
```

本机 Node 22.22.0、pnpm 10.11.0，CLI 类型检查通过。最终源码的 Claude 18 项通过，其余 21 个文件 387 项通过。跨进程用例另跑两次，两阶段均通过。5 分钟、30 分钟和关闭休眠用模拟时钟，手动接管走隔离夹具。预期故障注入包括异线程、初始化失败、项目网关 503 和工具目录不匹配。

同一候选在上述 Codex 回环夹具各采一次。关闭卸载时空闲 5 个进程，producer、原生和 MCP 分别为 153822、55206、22196 KiB PSS，首请求 80.4 毫秒，完成 471.2 毫秒。启用卸载时从 5 个进程降至 1 个，分项从 131630、51565、22207 降至 132684、0、0 KiB，冷唤醒首请求 304.4 毫秒，完成 638.7 毫秒。producer 含测试框架，单次采样受并行负载影响。

隔离发布准备使用临时 CLI 副本、现有工作区依赖和 pkgroll。构建提示空块、包外入口和打入依赖等警告。`node scripts/verify-agent-bundle.mjs` 检查 109 个文件，未发现外部 happy-agent 依赖。`node --check` 检查 `bin/{happy,happy-hosted-dot,happy-control-worker}.mjs` 和 `dist/{index,daemon/automationMain,codex/hostedDotMain}.mjs`。Hosted Dot 的 `--models` 入口从本地模拟 RPC 读回一个测试模型。Worker 五项演练使用隔离仓库和模拟服务管理器，覆盖入口清单、中断、PID 复用、重试和回退。未切换线上，未验证 Windows 本人 OAuth 首用、真实调度投递或线上 PSS。

### 复核 7ac1b5d4 的 Claude 恢复等待（2026-12-21）

父提交 `7ac1b5d4b51d91820563b9ffb809036af1e49c7c`。在只读快照根目录用 Bash 复算本轮 4 个源码和测试文件的联合摘要，应为 `19ff5b1a5df64bd2dcb9c9156493347677509f50d00faf140b0cb2d63b27a577`。无需 Git 或 Node。整树身份另用交付的 SHA 和 tree 核对。

```bash
sha256sum packages/happy-cli/src/claude/hostedClaudeRunner{,.test}.ts \
  packages/happy-cli/src/codex/{hostedDotMain,hostedDotLifecycle}.ts | sha256sum
grep -nE 'waitForRecovery|bounds a pending|invalidates a disconnected|closes real SDK' \
  packages/happy-cli/src/claude/hostedClaudeRunner{,.test}.ts
```

- 原版从 `runHostedDot` 冷恢复，在真实会话查询或模型读取返回后注入挂起。两条路径主动停止 31 秒后仍未退出。迟到成功时，会话查询多建了一个 Query，真实 CLI 下此次仍保留卸载标记。模型读取一路则清除了标记。
- 候选沿用每 100 毫秒检查停止、单次等待上限 30 秒的逻辑。查询前沿用本次输入队列标识归属，断开即失效。两处分别覆盖停止、同一轮完成竞态、实等超时。停止在 2 秒断言内生效。查询未确认时零建连，模型读取超时后原 Query 关闭，PID 消失，输入留队。重试后再让旧请求成功或拒绝，仍只派发一次并含原上下文。另测同一后端替换连接，旧目录结果失效，新连接可用。检查每次结束的 SIGTERM 监听数和 Query 开关次数。
- 本机 Claude SDK 0.3.295 的 `supportedModels()` 直接读取初始化结果的 models。初始化后单独挂起属于故障注入。真实 SDK 配静默进程测试无初始化响应、目录超时和仅初始化后不响应 MCP 状态请求，均核对退出。独立目录探测加速时钟。Claude Code 2.1.348 使用回环模型、模拟 Relay。生命周期重试先验证拒绝活跃进程，再在夹具账本模拟上次启动身份已失效。SDK 会话文件读取无中止参数，超时只停止等待并丢弃迟到结果。

有依赖的 Linux 检出沿用上节临时配置和 `runlocal`，在 `packages/happy-cli` 执行。原版对照在独立临时副本中仅替换本测试文件，前两个名称匹配的 7 项均失败。候选类型检查通过，Claude 整组 25 项通过，随后补测的静默 MCP 场景也通过。其余 7 个文件 133 项通过。按用例去重共 159 项。

```bash
pnpm run typecheck
runlocal src/claude/hostedClaudeRunner.test.ts -t 'bounds a pending|invalidates a disconnected|closes real SDK'
runlocal src/claude/hostedClaudeRunner.test.ts
GIT_ALLOW_PROTOCOL=file HAPPY_TEST_CODEX_APP_SERVER=$(command -v codex) runlocal \
  src/codex/{hostedDotMain,hostedDotLifecycle,hostedDotMcpRefresh,hostedInputCheckpoint,hostedTaskRetention}.test.ts \
  src/agyStream/{hostedAgyRunner,hostedAgyTransport}.test.ts
```

原版和候选在隔离 CLI 副本使用相同依赖执行 pkgroll 和 `node scripts/verify-agent-bundle.mjs`，日志逐字相同。各检查 109 个文件，92 个运行时文件未发现 happy-agent、jose 或 @modelcontextprotocol/server 的外部导入。警告涉及 bin 位于 dist 外、声明空块、依赖打包和未使用的导入。两版实际运行 CLI 版本查询、MCP stdio 初始化、Hosted Claude `--models` 均成功，模型各 5 个。Worker 仅导入检查两个入口函数，未启动服务。

### 复核 8599ff8e 的 Claude 停止与拒绝竞态（2026-12-21）

父提交 `8599ff8e944ababcf58e1efa7b3270f27956c35f`。快照根目录用 Bash 核对以下两个文件，预期摘要 `d6982fac4132f6883b471e290d0cec1ab15f85126b87e588d51739d72a8a781f`。后半段用 Node 22.22.0 直接执行源码中的等待函数，无需 Git、项目依赖或写权限。只验证成功、原始异常对象和失效优先级。原版在拒绝时得到 `sdk`，预期为 `stop`。候选输出 `6/6`。

```bash
sha256sum packages/happy-cli/src/claude/hostedClaudeRunner{,.test}.ts | sha256sum
{
  sed -n '/^async function waitForClaude</,/^}/p' packages/happy-cli/src/claude/hostedClaudeRunner.ts
  cat <<'JS'
import assert from 'node:assert/strict';
const sdk = Error('sdk');
for (const fail of [false, true]) {
  for (const reason of [null, Error('stop'), Error('replaced')]) {
    let stale = false;
    const read = waitForClaude(fail ? Promise.reject(sdk) : Promise.resolve(42),
      () => { if (stale && reason) throw reason; });
    stale = true;
    assert.equal(await read.catch(e => e), reason ?? (fail ? sdk : 42));
  }
}
console.log('6/6');
JS
} | node --input-type=module-typescript
```

- `checks uncached` 从真实卸载和排队开始，删除夹具的模型缓存。在 `getSessionInfo`、`initializationResult`、`supportedModels` 各自返回前，用 `requestHostedDotStop` 落盘后立即拒绝或成功。原版三处拒绝都写入 `blocked / hosted_start_or_recovery_failed`，输入仍为 `queued`，自动恢复返回 `user_stopped`，显式重启抛出 `hosted_restart_runtime_blocked`。同轮成功与无停止拒绝共六个对照通过。
- 候选九项通过。六个主动停止场景均写入 `stopped`，保留卸载标记和排队输入，零派发。自动恢复及启动尊重停止，显式重启写入回执后原线程只派发一次，请求含休眠前历史。无停止的三个拒绝保留错误详情，仍阻止重启。未改动全局重启或输入对账逻辑。
- SDK 0.3.295 和 Claude Code 2.1.348 使用隔离目录、回环模型、模拟 Relay。拒绝时点由测试注入。控制文件、SQLite、重启锁和回执走实际实现。Vitest 内运行的 producer 返回后，仅在夹具账本模拟旧启动身份失效。`startHostedDot` 启动空入口退出后，在测试进程重新进入 `runHostedDot`。跨进程回执另按上文两阶段命令验证，原生客户端为模拟。
- `invalidates a disconnected` 在同一后端断开查询、替换初始化和模型读取，旧结果成功或拒绝都不能接管新连接。临时观察到初始化换代两次调用旧 Query 的 `close()`，第二次复用 SDK 的 `cleanupPromise`。实测旧 PID 退出、新目录读取成功，保留原清理路径。

在有依赖的 Linux 检出沿用上节 `runlocal` 和隔离配置。原版对照使用父版实现配本轮测试。单测命令如下。

```bash
runlocal src/claude/hostedClaudeRunner.test.ts -t 'checks uncached|invalidates a disconnected'
runlocal src/claude/hostedClaudeRunner.test.ts
GIT_ALLOW_PROTOCOL=file HAPPY_TEST_CODEX_APP_SERVER=$(command -v codex) runlocal \
  src/codex/{hostedDotMain,hostedDotLifecycle,hostedDotMcpRefresh,hostedInputCheckpoint,hostedTaskRetention,hostedRelayReconcile}.test.ts \
  src/agyStream/{hostedAgyRunner,hostedAgyTransport}.test.ts
```

类型检查、Claude 36 项和共享回归 8 个文件 142 项通过。三处挂起均实等 30 秒上限，覆盖错误身份、迟到结果和重试。另跑上述定向 11 项和跨进程两阶段，均通过。隔离打包沿用上节步骤，原版和候选日志逐字相同，既有警告仍在。两版各核验 109 个文件，92 个运行时文件无上述三种外部导入。六个入口语法检查、CLI 版本、MCP 初始化、Claude 五个模型及 Worker 导出检查通过。未启动线上服务。

## 普通后台会话

普通后台会话由手机或 Web 通过 daemon 创建。在 Linux 上，Claude Code、Codex、CodeBuddy 和原生 AGY 可以在完成一轮、确认 Relay 输出收据并核对空闲后休眠，默认持续空闲 30 分钟。留在原对话发普通消息即可续办。会话与原生上下文仍保存在各自原位置。手动归档和工作区关闭继续走各自的入口。

有更晚输入、待发附件、待确认输出、审批、原生待答问题或后台工作时，运行器会保留当前进程，并在重新取得空闲证据后起算。交接先记录最后处理的输入序号，再关闭该代进程的接收。daemon 在开始下一代前核对旧 runner 和后端已退出，从 Relay 的持久消息续接。普通后台进程使用独立于派单的代际标记，Dot 交接保留原 grant 和任务绑定。

| 路径 | 续办依据 |
| --- | --- |
| Claude Code | SDK 使用原项目 JSONL 与显式原生会话 ID。续办校验原目录、权限配置和原生 ID。 |
| Codex | app-server 用原 thread ID 与持久线程。原有普通聊天、手动 `/sleep` 和托管任务交接继续使用同一个检查点。 |
| CodeBuddy | ACP `session/load` 读取原会话与本地历史。运行器核对原会话 ID，并复用已有权限与模型选项。 |
| Antigravity | 原生 stream-json 使用 `--conversation` 续办，等待原生程序回报原 ID，再开放输入。普通后台使用 Relay 唤醒，托管任务继续使用原 grant 下的 Dot 派发。SDK、legacy 和交互终端不参与休眠。 |
| Gemini、OpenClaw、dsh、通用 ACP | 当前 Happy 路径缺少通过真实启动与原 ID 回读验证的续办。 |
| 交互终端、tmux、旁聊、分叉、Hosted Dot、专有认证或启动环境 | 保留对应入口的生命周期和认证。 |

会话详情与现有授权的 `happy_status` 读取相同的休眠摘要。摘要记录适用性、有效阈值、起算和计划时间、实际探测、阻塞、进程退出确认和唤醒时间。旧记录的缺失证据显示为未知。进程代际标记、会话密钥和派发绑定留在本机。会话详情沿用账号会话访问权限，Dot 查询沿用原 grant 及会话归属。

AGY 按原生子进程跟踪未结束的工具，旧子进程收到取消信号后一直保留自己的工具状态，直至退出得到确认。成功的 `/usage` 和 `/skills` 可以用现有原生会话重新起算。`/clear` 会丢弃原上下文，下一次原生轮次完成后才有新的休眠检查点。未指定启动模型且原默认模型已从原生目录下架时，选择当次目录中的第一个模型。

托管 AGY 可接受同一个活跃 Happy runner 在中断后完成的人工续办。Worker 核对原 grant、机器、工作区和进程身份，用 Relay 的客户端输入序号、新轮次开始与完成记录证明交接。人工输入走独立取证，原有 Dot 请求仍以原请求 ID 对账。

2026-12-07 使用专用会话在已登录的原生 AGY 1.5.25 上验证了普通后台休眠、进程退出、daemon 换代后原 ID 和上下文恢复、重复发送仅完成一轮与再次休眠。托管中断后缺少工具结果的情况使用 NDJSON 夹具验证，包含 Worker 换代、人工续办及同一 Dot 请求并发重发。浏览器验收覆盖普通聊天、`/usage` 重启计时、休眠显示和归档后迟到输入保留。隔离阈值为 4 秒，30 分钟默认值由定向测试验证。

普通路径的隔离浏览器验收使用 `packages/happy-app/scripts/codex-session-sleep.e2e.mjs`。脚本支持对照旧 CLI、Claude 和 CodeBuddy 的自然探测，另外覆盖 Codex 的手动休眠路径。隔离验收使用真实执行器进程与本地模型接口，生产默认阈值及真机结果单独记录。

## 已有托管任务验收

2026-12-02，使用独立目录、Happy HOME、Relay、Worker、Dot grant 和回环模型服务。串行通过真实 HTTP MCP `happy_create_task`、`happy_send`、`happy_request_status`、`happy_status`、`happy_result` 验证。测试为休眠设置 4 秒阈值，生产默认 30 分钟。

## 执行器与认证

- Codex 使用本机 `0.172.0` app-server 和回环 Responses provider。原目录、`inspect` 和 `text` 三种模式都核对了原线程和上下文。原目录首轮执行中超过休眠阈值时 runner 保持运行，交接中到达的交办仍由原 runner 执行一次。另覆盖旧 Worker 退出后唤醒、并发重复 requestID、其他 grant、替换原目录、失效调查快照和唤醒启动失败后的安全重试。
- Claude Code 使用本机 `2.1.333`，隔离测试指定 Happy Agent SDK 调用该可执行文件。认证使用回环 Anthropic 接口的夹具 token，原 JSONL 会话通过 SDK `resume` 打开。模型请求包含前一轮的标记。 [Claude 会话持久化](https://platform.claude.com/cookbook/claude-agent-sdk-05-building-a-session-browser)
- CodeBuddy 使用本机 `2.185.0` 的 ACP 服务。隔离 HOME 未配置认证时，实测 `session/new` 和 `session/load` 返回 `Authentication required`。使用隔离环境的 `CODEBUDDY_API_KEY` 与回环 `CODEBUDDY_BASE_URL`，验证写入本地 JSONL、加载原 ACP ID 和恢复模型上下文。CLI 在加载后发出可选的 `_codebuddy.ai/modResidentInvalidate` 扩展请求，通用 ACP 客户端返回 `-32601`。随后的配置、轮次和结果均有成功记录。 [CodeBuddy ACP](https://www.codebuddy.ai/docs/cli/acp)
- AGY 本机为 `1.5.21`。隔离 HOME 的原生 stream-json 启动提示 Google OAuth；使用不存在的显式 `--conversation` 得到 `not found` 和退出码 1。文件访问记录确认 CLI 查询 `~/.gemini/antigravity-cli/conversations/<id>.db` 和 `<id>.pb`。隔离目录的合成存储条目用于验证 `conversations list` 的 ID 格式。实际派发闭环采用持久 NDJSON 夹具，已登录的原生 CLI 续办和 PSS 未验证。 [AGY 会话文档](https://antigravity.google/docs/cli-conversations)
- AGY Python SDK 实际为 `google-antigravity 0.1.13`，依赖为 `websockets 13.1`。隔离探测中，创建和 `RESUME` 连接都在 WebSocket 初始化阶段因 `additional_headers` 参数触发 `TypeError`。现有 Happy SDK bridge 使用 SDK 分配的临时会话位置，自动休眠在此模式下保持关闭。legacy 引擎的原派发入口不支持显式恢复语义。 [Antigravity SDK 持久化示例](https://github.com/google-antigravity/antigravity-sdk-python/blob/main/examples/getting_started/persistence.py)

## 进程证据

PSS 取自 Linux `/proc/<pid>/smaps_rollup`，单位为 KiB。后端列包含运行器所属的 Happy MCP 桥接进程，进程组退出后复查存活成员。

| 执行器和模式 | 旧 runner PID（PSS） | 旧后端 PID（各自 PSS） | 旧组 PSS 休眠前 → 后 | 续办 runner PID |
| --- | ---: | --- | ---: | ---: |
| Codex legacy | 1282760（110,663） | 1282885（11,522）、1282893（41,739） | 163,924 → 0 | 1287259 |
| Codex inspect | 1284565（160,236） | 1284692（11,864）、1284702（38,100） | 210,200 → 0 | 1287839 |
| Codex text | 1285008（150,816） | 1285149（11,346）、1285158（34,632） | 196,794 → 0 | 1288779 |
| Claude Code | 1250717（159,935） | 1251580（157,087） | 317,022 → 0 | 1257083 |
| CodeBuddy | 1264237（163,052） | 1264310（398,590）、1264906（35,612） | 597,254 → 0 | 1274726 |
| AGY NDJSON 夹具 | 1277753（155,606） | 1277838（13,057） | 168,663 → 0 | 1279787 |

每行都在 Worker 重启后核对原生会话 ID、前一轮上下文和唯一一次续办。Claude、CodeBuddy 和 AGY 夹具还核对了续办后的第二次休眠。Codex 专属 worktree 单独走 Owner 永久回收，回收后目录及临时目录消失，`happy_send` 返回 `WORKSPACE_RETIRED`，原轮次结果仍可读取。

CLI 229 项定向测试、Worker 102 项定向测试及两个包的类型检查通过。覆盖完成回执、未送达输入、Relay 元数据回滚应答丢失、daemon 交接应答丢失和原生会话不匹配。

本地原始报告及隔离脚本位于 `.e2e-artifacts/dot-agent-sleep-20261202.Kh12Hs/`。各执行器的 `*-candidate/report.json` 保留独立的 PID、会话 ID、队列和结果证据。Codex 两组报告见 `codex-candidate-candidate/report.json` 和 `codex-owner-candidate/report.json`。
