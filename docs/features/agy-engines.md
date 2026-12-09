# AGY execution engines

Happy selects an Antigravity engine when starting a session. All engines use the same Happy session protocol and app UI.

| Engine | Directory | Default | Process model |
|--------|-----------|---------|---------------|
| `stream-json` | `packages/happy-cli/src/agyStream/` | **yes** | One persistent `agy --output-format stream-json` process per session; NDJSON events mapped to Happy envelopes |
| `acp` | `packages/happy-cli/src/agyStream/AgyAcpBackend.ts` | opt-in | Persistent `agy acp` stdio JSON-RPC session with native approvals and image blocks |
| `sdk` | `packages/happy-cli/src/agyStream/` (`AgySdkBackend`) | no | Python SDK bridge (`bridge/server.py`); only when a Gemini API key is configured |
| `legacy` | `packages/happy-cli/src/agy/` | no | One `agy --print` process per turn; conversation id recovered from agy's on-disk cache |

The stream-json engine is a strict superset of legacy: it adds structured tool
call/result events, permission prompts, live model switching, skills, title and
statusline/quota channels, and precise `agyConversationId` bookkeeping. Legacy
is kept frozen as an escape hatch.

> **Directory layout is intentional.** `src/agy/` holds the original per-turn
> engine and is kept byte-identical to upstream (`slopus/happy`); it must not
> be edited locally, so upstream changes to it merge cleanly. All new-engine,
> dispatcher, and engine-switch code lives in `src/agyStream/` (new directory,
> unknown to upstream) and therefore never conflicts with upstream merges.

## Engine selection

Resolution order (first valid value wins):

1. `--engine <acp|stream-json|sdk|legacy>` flag (daemon spawns can pass it through)
2. `HAPPY_AGY_ENGINE` environment variable
3. `agyEngine` field in `~/.happy/settings.json`
4. Default: `stream-json`

`cli` is accepted as an alias for `stream-json` (the original
`HAPPY_AGY_ENGINE` vocabulary was `sdk|cli`). Invalid values fall through to
the next level. See `src/agyStream/engine.ts` + `engine.test.ts`.

Backend auto-detection: with no explicit selection, `createAgyBackend` upgrades
the session to the SDK bridge when `GEMINI_API_KEY` is set. An explicit
`stream-json` selection pins the CLI engine (`forceEngine: 'cli'`) so the
presence of an API key cannot silently change behavior; `--engine sdk` pins
the bridge.

Legacy ignores spawn overrides that do not exist in its world
(`--model`, `--permission-mode`, `--resume`, `--dangerously-skip-permissions`)
and logs a warning instead of failing.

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

Try a fresh ordinary session with `happy agy --engine acp`. To opt a daemon or
Worker into ACP for new AGY launches, set `HAPPY_AGY_ENGINE=acp` in that
process's environment. ACP uses the installed Antigravity CLI and its
existing sign-in. The session's advertised model and reasoning selectors
determine which launch choices the custom ACP client can apply.

ACP waits for the native prompt response to settle a turn and sends images
as content blocks. It applies native execution modes and answers the
agent's typed approval requests. Launches requiring strict read-only or
safe-yolo are refused in ACP. An interrupted connection leaves the input
unconfirmed and terminates the runner without resubmitting it. There is
no fixed one-hour turn deadline.

## Resume

Happy stores a separate `agyAcpSessionId` and passes `--engine acp` on
resume. Direct terminal resume uses `happy agy --engine acp --resume <id>`.
Loaded history remains in the existing Happy transcript. A missing ACP
session ID blocks resume, and a bare `--resume` selects stream-json even
when ACP is configured for new sessions.

`--resume <agyConversationId>` and app-side resume land on the **stream-json
engine** (`runStreamJsonAgy` passes the conversation id through to the backend
and persists new ids into session metadata). The daemon also re-fetches agy
session records that predate `agyConversationId` bookkeeping. Legacy sessions
keep using the `AGY_CONVERSATIONS_CACHE` heuristic.

## Operations

- Select the persistent backup explicitly with `happy agy --engine stream-json`.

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
