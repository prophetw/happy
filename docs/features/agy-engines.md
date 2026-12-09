# AGY execution engines

Happy selects an Antigravity engine when starting a session. All engines use the same Happy session protocol and app UI.

| Engine | Directory | Default | Process model |
|--------|-----------|---------|---------------|
| `acp` | `packages/happy-cli/src/agyStream/AgyAcpBackend.ts` | verified fresh launches | ACP stdio with native config, permissions and prompt results |
| `stream-json` | `packages/happy-cli/src/agyStream/` | Compatibility path | One persistent `agy --output-format stream-json` process per session; NDJSON events mapped to Happy envelopes |
| `acp` | `packages/happy-cli/src/agyStream/AgyAcpBackend.ts` | Fresh ordinary launches on AGY 1.5.27 | Persistent `agy acp` stdio JSON-RPC session with native approvals and image blocks |
| `sdk` | `packages/happy-cli/src/agyStream/` (`AgySdkBackend`) | no | Python SDK bridge (`bridge/server.py`); only when a Gemini API key is configured |
| `legacy` | `packages/happy-cli/src/agy/` | no | One `agy --print` process per turn; conversation id recovered from agy's on-disk cache |

The stream-json engine is a strict superset of legacy: it adds structured tool
call/result events, tool notifications, live model switching, skills, title and
statusline/quota channels, and precise `agyConversationId` bookkeeping.

> **Directory layout is intentional.** `src/agy/` holds the original per-turn
> engine. The persistent engines and dispatcher live in `src/agyStream/`.

## Engine selection

Resolution order (first valid value wins):

1. `--engine <acp|stream-json|sdk|legacy>` flag (daemon spawns can pass it through)
2. `HAPPY_AGY_ENGINE` environment variable
3. `agyEngine` field in `~/.happy/settings.json`
4. Fresh `default`, `acceptEdits`, `auto`, `plan`, `yolo` and
   `bypassPermissions` sessions without a Gemini or Google API key use ACP
   on the tested CLI version (1.5.27).
   `yolo` and `bypassPermissions` use stream-json. API-key sessions retain the
   SDK selection. A new session that requires approvals fails closed when
   the configuration would select stream-json.

`cli` is accepted as an alias for `stream-json` (the original
`HAPPY_AGY_ENGINE` vocabulary was `sdk|cli`). Invalid values fall through to
the next level. See `src/agyStream/engine.ts` + `engine.test.ts`.

Backend auto-detection: with no explicit selection, `createAgyBackend` upgrades
the session to the SDK bridge when `GEMINI_API_KEY` is set. An explicit
`stream-json` selection pins the CLI engine (`forceEngine: 'cli'`) so the
presence of an API key cannot silently change behavior; `--engine sdk` pins
the bridge.

Legacy logs a warning for ignored model and supported permission overrides.
It rejects native resume and the unsupported strict modes.

## Model & effort contract

The app picker sends the model as a display name plus an independent effort
level in message meta (`meta.model`, `meta.effort`; `null` effort = reset).

- `resolveAgyModelSelection(model, effort, models?)`
  (`src/agyStream/discoverModels.ts`) combines them: `'Gemini 3.8 Flash' + 'high'`
  → `'Gemini 3.8 Flash (High)'`. Names already carrying a variant suffix and
  non-Gemini models pass through unchanged, so a suffix always wins.
- The stream-json engine keeps `selectedModel`/`selectedEffort` state across
  turns, mirroring the legacy contract, and restarts the persistent process
  via `backend.setModel()` only when the resolved name changes.
- Default model: `'Gemini 3.8 Flash (High)'` (matches the app default).
  Note the legacy engine's bare-CLI default resolves to
  `'Gemini 3.8 Flash (Medium)'` — the one intentional behavior difference.

## ACP sessions

A fresh ordinary session can also select ACP explicitly with
`happy agy --engine acp`. A daemon or Worker can set `HAPPY_AGY_ENGINE=acp`
to select ACP explicitly for new sessions. ACP uses the installed Antigravity CLI and its
existing sign-in. The session's advertised model and reasoning selectors
determine which launch choices the custom ACP client can apply.

ACP waits for the native prompt response to settle a turn and sends images
as content blocks. It applies native execution modes and answers the
agent's typed approval requests. Explicit `yolo` and `bypassPermissions`
launch ACP with `--dangerously-skip-permissions`. Entering or leaving bypass
reloads the same native session in a process with the new approval setting.
All AGY engines refuse launches or model turns requesting `read-only` or
`safe-yolo`. See [permission handling](agy-permission-handling.md)
for tested behavior. A failed ACP launch surfaces the startup error. An
interrupted connection leaves the input unconfirmed and terminates the
runner without resubmitting it. There is no fixed one-hour turn deadline.

## Resume

Happy stores `agyAcpSessionId` and the last confirmed Happy permission mode.
Resume, including idle wake, applies that mode on the same native ID before
accepting input. Older ACP records can use their known native mode, treating
native `default` as requiring approval. Missing or unknown permission state
blocks automatic ACP resume. Direct native resume requires the original mode
with `happy agy --engine acp --resume <id> --permission-mode <mode>`.
Loaded history remains in the existing Happy transcript. Bare `--resume`
selects stream-json even when ACP is configured for new sessions.

App-side resume of a historical stream-json session also passes the saved
`agyConversationId` through to the same stream-json engine. The daemon also re-fetches agy
session records that predate `agyConversationId` bookkeeping. Legacy sessions
keep using the `AGY_CONVERSATIONS_CACHE` heuristic.

## Native ACP and stream-json sessions

A fresh session can use native ACP on a verified AGY version. Explicit
`--engine acp` and `--engine stream-json` pin the protocol. Resume uses the
saved engine and its native ID. A bare legacy `--resume` uses stream-json.
Happy records the input cursor immediately before native handoff so a
disconnect or subsequent resume can skip already handed-off inputs. Existing
native sessions keep their launch permissions on ordinary composer sends.

The machine's `agy models` catalog lists launch options. After ACP starts,
the composer uses the native config snapshot for the running model's label
and available thought levels. An empty `thoughtLevels` list means the live
model has no effort selector. An absent list means no capability was
reported. Stream-json applies the model as a process argument and checks
`init.model` on versions that supply it. Its fixed model variants carry
their effort in the model name.

Happy uses the ACP prompt response or the stream-json result to close a turn.
An ACP JSON-RPC error response confirms failure. For AGY 1.5.27, the exact
standalone `⚠ NOT_FOUND (code 404): Requested entity was not found.` frame
followed by `end_turn` is handled as a terminal warning. Prior visible output
is retained with a partial outcome. A later text or tool update disqualifies
the warning as terminal. Cancelled prompts keep their cancellation outcome.
A lost response reports a confirmation failure. The underlying provider
resource cannot be identified from this warning alone.

ACP `usage_update` supplies the current context count and window size.
Prompt usage is accounted separately and cannot overwrite those confirmed
context values. Stream-json uses its step counts and the existing same-session
statusline fallback.

## Operations

- Select the persistent engine for a new full-access session with
  `happy agy --engine stream-json --permission-mode bypassPermissions`.
  AGY versions outside the automatically verified ACP version still route
  explicit full-access launches through stream-json by default. Setting
  `HAPPY_AGY_ENGINE=stream-json` also selects this fallback. Existing
  sessions resume in their saved engines.

- Roll back a broken stream-json session:
  `HAPPY_AGY_ENGINE=legacy happy agy` (or `"agyEngine": "legacy"` in
  `~/.happy/settings.json` for a persistent switch).
- Force the SDK bridge: `--engine sdk` (requires the
  `google-antigravity` Python package and `GEMINI_API_KEY`).

## Feature docs

- [agy Stream-JSON Backend](agy-stream-json-backend.md) — event mapping, backend factory, process lifecycle
- [agy Permission Handling](agy-permission-handling.md) — auto-approve rules, RPC approve/deny flow
- [agy Session Resume](agy-resume.md) — reconnect env vars, conversation id persistence
- [agy Skills](agy-skills.md) — `/skills` discovery and formatting
- [agy Usage](agy-usage.md) — `/usage` quota report
- [agy StatusLine & Quota](agy-statusline-quota.md) — statusline hook and quota cache channel
