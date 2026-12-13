# agy Stream-JSON Backend

Feature document for the Happy CLI integration with the agy (Antigravity) CLI
through its native stream-json mode.

## Goal

Drive agy as a single long-lived child process per Happy session, eliminating
per-turn cold starts (harness boot, keyring, eligibility checks) while
supporting multi-turn conversation, mid-session model switching, and crash
recovery with full context preservation.

## Core Entry Points

| File | Role |
|---|---|
| `packages/happy-cli/src/agyStream/runStreamJsonAgy.ts` | Session loop: remote message intake, metadata updates, turn orchestration |
| `packages/happy-cli/src/agyStream/AgyBackend.ts` | `AgentBackend` implementation owning the persistent agy child process |
| `packages/happy-cli/src/agyStream/streamJson.ts` | NDJSON stream parser (text deltas, thinking, tool calls, results) |
| `packages/happy-cli/src/agyStream/discoverModels.ts` | `agy models` discovery + slug/display-name resolution |
| `packages/happy-cli/src/agyStream/skills.ts` | Skills discovery, standalone print invocation, and formatters (avoids stream-json `/skills` errors) |
| `packages/happy-cli/src/agyStream/AgySdkBackend.ts` | Alternative Python SDK-bridge backend (model is passed per-turn, so it needs no restart-on-model-change) |

## Architecture

```
Happy iOS/Web client
   │  (encrypted WebSocket; user messages carry meta.model / meta.permissionMode)
   ▼
runAgy.ts  session.onUserMessage
   │  ├─ backend.setModel(meta.model)          ← may trigger process restart
   │  └─ messageQueue.push(text)
   ▼
AgyBackend (persistent process driver)
   │  spawn: agy --input-format stream-json --output-format stream-json
   │            [--dangerously-skip-permissions] [--model <name>]
   │            [--conversation <id>] [--print-timeout <timeout>] --add-dir <cwd>
   ▼
agy child process  ──NDJSON over stdout──▶  StreamJsonParser ──▶ AgentMessage events
```

## Data Flow

1. **Startup**: `startSession()` → `ensureChildRunning()` → `spawnPersistentChild()`.
   Startup completes when the child emits `{"event":"init","conversation_id":...}`;
   the conversation id is stored and surfaced via `onConversationId` listeners.
2. **Turn**: `sendPrompt()` writes `{"event":"user","message":{"content":...}}` to
   the child's stdin once. The runner serializes prompts in `runStreamJsonAgy.ts`.
   A success requires a confirmed result and no outstanding calls from that prompt.
3. **Model switch**: the client's model picker applies the new model to the
   *next* user message via `meta.model`. `runAgy.ts` calls
   `backend.setModel()` and updates session metadata (`currentModelCode`) so the
   UI reflects the selection immediately.

## Model Switching Restarts the Process

`--model` is a **spawn-time flag**; a running agy process keeps using the model
it was started with. To make client-side model changes actually take effect:

- `AgyBackend.setModel()` compares the resolved model against the current one.
  Unchanged → no-op.
- If the child is alive and **no turn or tool is running**, the child is killed
  (`SIGTERM`) immediately; the next `sendPrompt()` respawns with the new
  `--model` and the same `--conversation <id>` (context preserved).
- If a turn **is running**, killing mid-turn would fail the in-flight prompt,
  so the restart is deferred via `pendingModelRestart` and executed in the
  `sendPrompt()` `finally` block after the turn settles. An outstanding tool
  defers the switch. A prompt requiring the switch is refused with `agyModelBusy`.

Consequence: the model reported in session metadata and the model actually in
use can briefly diverge while a turn is in flight; they converge once the turn
completes and the next prompt respawns the process.

Read-only local commands (`/clear`, `/usage`, `/skills`) never start a model
turn. The session loop parses the command before applying a message's mode
envelope, so a model or permission attached to one of these messages is ignored:
it must not restart the persistent process or re-model a session that was
launched with another model (an older client used to attach the account default
to `/usage`). The next real turn carries the user's current selection.

`AgySdkBackend` does **not** need this: it passes `model` inside every `chat`
bridge request, so changes apply on the next turn with no restart.

## Key Data Structures

- `AgyBackendOptions` — `cwd`, `permissionMode`, `model`, `models`
  (discovered list for slug resolution), `conversationId`, `printTimeout`, `spawnFn`
  (injectable for tests), `maxRetries`.
- Stream-json events (see `streamJson.ts`): `init`, `step_update`
  (text/thinking/tool deltas), `result` (`SUCCESS` | `ERROR`).
- `DiscoveredModel { code, value, slug?, description? }` — `code`/`value` are
  display names accepted by `agy --model`; `resolveAgyModelName()` maps slugs
  (e.g. `gemini-3.8-flash-high`) to display names.

The stream-json backend passes `--print-timeout 0s` by default so a turn can
finish its background work regardless of elapsed time. Callers can pass an
explicit `printTimeout` when they need a deadline. Users can still cancel an
active turn through Happy.

## Progress and recovery

- After two minutes without new model content, a new call or a tool result,
  Happy posts one service message on that turn. A subsequent progress event
  reports recovery. Heartbeats and token counts do not reset this clock.
  Neither notice contains command text. Long tasks keep running.
- `finished_reason=print_timeout` takes precedence over `SUCCESS`. This
  produces `partial/agyPrintTimeout`. A success with pending tools produces
  `partial/agyToolsPending`. Neither sends a completion push or a sleep
  checkpoint. A late tool result updates the original call and turn only.
- The parser keys native steps within one child and assigns distinct wire
  call IDs. Error states and nonzero exit codes in the AGY 1.5.30
  `run_command` header mark the tool as failed. A model answer may still
  explain a failed command. A current tool failure plus a native error stays
  failed or partial even with an answer.
- EOF flushes a final complete JSON record without a newline. After process
  exit, wait at most 500 ms for inherited pipes. Losing the result after
  dispatch yields `agyTurnUnconfirmed`. Cancel requests signal only the
  owned child. Report whether it exits within five seconds. An unconfirmed
  cancellation blocks automatic replacement. External effects can outlive AGY.
- Never replay a command on timeout. Check its receipt, process and target
  state before deciding how to continue. For input-free Windows commands
  under WSL, see `deploy/automation/wsl-powershell.sh` and `DEPLOY.md`.

## External Dependencies

- `agy` CLI on PATH (resolved via `resolveAgyBin()`), with stream-json support
  and the `agy models` subcommand for discovery.
- Google OAuth / network access for agy's eligibility checks.

## Session notifications

The shared stream-json/SDK runner uses the existing `PushNotificationClient`
and `/v1/sessions/:id/push-event` endpoint to notify registered phones:

- A successfully completed model turn sends one `done` event. Startup,
  `/clear`, `/usage`, `/skills`, failed turns and cancelled turns do not send
  completion pushes. Repeated backend idle/status events do not send pushes.
- A tool that actually enters the permission handler's pending state sends
  one `permission` event with its request ID. Safe tools and automatic approval
  modes do not notify; repeated updates for the same pending tool share its
  approval and notification.
- Push requests contain the current Happy session ID and metadata, including
  after offline reconnection swaps the session. The server applies the focus
  policy and handles device delivery; a push failure does not fail the task.

AGY currently exposes no separate structured question event in this runner;
plain assistant text is not classified as a question notification. The frozen
legacy engine and other agent flavors are unchanged.

Deploy this CLI build to each computer running AGY. Restart the daemon after
installation and reopen/resume existing AGY sessions to load the new runner;
phone OTA updates do not update computer-side processes. The phone still needs
notification permission and a registered token on the same account/server.
The new session-specific focus policy requires the matching server deployment.

## Error Paths

- **Transient startup failures** (eligibility check, EOF, TLS handshake,
  rate limit — see `isRetryableAgyError`): retried up to `maxRetries` times
  with linear backoff inside `ensureChildRunning()`.
- **Non-retryable startup failure**: `startSession()`/`sendPrompt()` reject;
  the turn ends as failed.
- **Mid-turn process exit**: the active turn rejects with
  "agy process exited unexpectedly"; the *next* prompt respawns the process
  with `--conversation <id>`.
- **Stale events from a replaced process**: a killed process's `close`/`error`/
  stdout events arrive asynchronously and may land after a replacement has
  already spawned (model-change restart). All child-event handlers are guarded
  by `this.child === child` so a stale process can neither clear the live
  reference nor feed/reject the active turn. (`cancel()` nulls the reference
  before `close` arrives, so the turn-rejection path also fires on
  `this.child === null` to keep aborts working.)
- **Model discovery failure**: falls back to the static `AGY_MODELS` list.

## Testing

`npx vitest run src/agyStream/AgyBackend.test.ts src/agyStream/streamJson.test.ts`

Covers: persistent multi-turn in one process, startup retry, single error
status on failed turns, mid-turn crash, and model switching (no-op on
unchanged model, immediate restart when idle, deferred restart mid-turn,
respawn args carrying new `--model` + preserved `--conversation`).

`src/agyStream/runStreamJsonAgy.test.ts` also exercises the real runner,
permission RPC handler and push client through a mocked HTTP transport,
covering successful turns, cancellation races, command suppression,
reconnection, duplicate permissions and push failures. No real push is sent.

## Change Log

- 2026-09-06: Intercept `/skills` in `runAgy.ts` and handle via standalone `agy --print /skills` invocation, preventing `stream-json` error (`/skills is answered by the CLI itself and is unavailable with --input-format stream-json`). Populates skills into session metadata on startup and exposes `happy skills` CLI subcommand.
- 2026-09-03: Update model catalog for agy: add Gemini 3.8 Flash (High/Medium/Low),
  retire legacy Gemini 3.1 / 3.5 / 3.6 models to keep pickers concise, and update
  default agy model to Gemini 3.8 Flash (High). Filter retired models from discovery
  and client dropdown menus.
- 2026-08-27: Pass `--print-timeout` to persistent `agy` child process and update
  default `AGY_PRINT_TIMEOUT` to 60 minutes (`60m`), preventing long-running
  complex multi-step tasks from timing out after the default 5 minutes.
- 2026-08-21: Fix race where a late `close` event from the killed process
  cleared the replacement's `this.child` reference after a model-change
  restart, silently dropping the next prompt (`this.child?.stdin?.write` on
  null) and hanging the turn forever. Child-event handlers are now guarded by
  identity checks.
- 2026-08-21: `setModel()` now restarts the persistent process on model change
  (deferred while a turn is running), so client-side model switching takes
  effect on the next prompt instead of only after a crash/respawn.
- 2026-08-21: Native persistent single-process stream-json driver introduced
  (replaces per-turn process spawning), with explicit conversation id
  management and startup retry.
