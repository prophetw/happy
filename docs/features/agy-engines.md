# AGY over ACP

`happy agy`, daemon launches, Dot execution tasks and wakes use
`agy acp --disable-telemetry` with the local Antigravity CLI sign-in.
Happy checks ACP protocol 1 and explicit support for `session/load` before
creating or loading a native session. The AGY release number is optional.
A confirmed protocol or capability mismatch ends the launch with a fixed
`AGY_ACP_*` receipt. The CLI supplies the reason through its private exit
pipe. A Relay record may already exist. Dot blocks first-message delivery
and automatic recreation. A missing proof or signal keeps the ordinary
unconfirmed launch checks in place. There is no fallback engine.
`--engine acp` is optional. Other explicit engines are rejected. Old
`HAPPY_AGY_ENGINE` and `agyEngine` settings no longer select a backend.

Hosted Dot chat uses a separate restricted launcher and the same ACP
handshake. It has its own input handling and native session identity.
Execution task steering does not route through hosted chat.

## Model, effort and permissions

Happy reads the native selection options on startup, applies model and
effort together, then publishes the confirmed values. Model discovery,
`/skills` and `/usage` are local CLI queries outside the prompt stream.

ACP waits for the native prompt response to settle a turn and sends images
as content blocks. It applies native execution modes and answers the
agent's typed approval requests. Explicit `yolo` and `bypassPermissions`
launch ACP with `--dangerously-skip-permissions`. Entering or leaving bypass
reloads the same native session in a process with the new approval setting.
Happy refuses launches or model turns requesting `read-only` or
`safe-yolo`. See [permission handling](agy-permission-handling.md)
for tested behavior. A failed ACP launch surfaces the startup error. An
interrupted connection leaves the input unconfirmed and terminates the
runner without resubmitting it. There is no fixed one-hour turn deadline.

### Dot execution tasks

ACP v1 has no concurrent prompt handoff flag. New execution sessions
advertise `dotSteerVersion: 1` for AGY 1.6.4 and 1.6.5, verified with
overlapping prompts. Other builds use queued follow-ups. A wake retains the original opt-in and
checks the new process again. Hosted Dot chat and historical sessions keep
their existing behavior.

The session RPC binds a supplement to the original input and Happy turn.
Each accepted supplement starts a `session/prompt` on the same ACP session.
Earlier prompts can end while their tools or text are still streaming.
Happy keeps one tool and approval lifecycle, separates native text messages,
and uses the last valid prompt's result once all outstanding replies settle.
A handoff during an active tool confirms delivery. During text generation
the receipt stays pending until a post-handoff tool call starts under the new
prompt or the new prompt responds. Check the final
answer for actual adoption. An uncertain receipt is queried with the same
request ID without resubmitting the text.

## Turn results and usage

Happy settles turns from the ACP prompt response. An ACP JSON-RPC error response confirms failure. For AGY
1.5.27, Happy recognizes the exact standalone
`⚠ NOT_FOUND (code 404): Requested entity was not found.` frame at
`end_turn`. A later text, thought or tool update rules out the terminal
signature. Existing visible output is preserved with a partial outcome.
Cancellation takes precedence over the warning. A lost response records an
unconfirmed outcome. The warning alone leaves the upstream resource unknown.

ACP's `usage_update` supplies the current context count and window size.
Subsequent prompt totals leave that confirmed context count intact.

See [session resume](agy-resume.md), [usage](agy-usage.md) and
[skills](agy-skills.md).
