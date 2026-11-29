# Codex questions and immediate messages

Happy uses Codex's existing app-server protocol for both questions and messages
sent during a running task. These features require an updated Happy CLI on the
computer as well as the updated app.

## Questions

The adapter handles two protocol forms:

- `item/tool/requestUserInput` is a server request. Happy publishes a question
  card through `agentState.communications` and returns the selected or typed
  answers through that request's JSON-RPC response. `isBlocking` determines
  whether the session is waiting for input; an absent value preserves the
  blocking behavior of older Codex versions. `serverRequest/resolved` removes
  expired requests without sending a late response.
- An `agentMessage` with `delivery: "async"` carries `questions` independently
  of a server request. Happy displays these as non-blocking cards. Their answers
  enter the current turn through `turn/steer`, or enter the message queue if the
  turn has already finished. Cards remain answerable after turn completion.
  These cards currently belong to the primary conversation; child-thread async
  messages remain transcript text rather than offering a reply that would be
  sent to the wrong thread. Native child questions use their JSON-RPC responses.

Both forms send a question notification through Happy's existing session push
API, using the session title and the usual device/focus preferences. Replayed
async question events do not send another notification. A pending asynchronous
question keeps the session running while Codex works; once the turn stops, the
session shows that an answer is required. A turn with unanswered questions does
not send a completion notification that would replace the question reminder.

The existing choice form supports both suggested options and a written answer.
Text-only questions use the answer sheet above the composer. Sending an ordinary
chat message dismisses blocking forms, while asynchronous forms remain pending.
Stop, `/clear`, and session shutdown cancel remaining questions. Answering or
cancelling a card on one device updates its state on other connected devices.

## Immediate messages

During a running Codex task, the composer offers **Send now** alongside ordinary
send. Ordinary send keeps queueing the message for the next turn. Send now adds
`meta.deliveryMode: "steer"` to the encrypted user message. The CLI calls
`turn/steer` with the active `threadId`, `expectedTurnId`, and text/image input.
It neither interrupts the task nor starts a second turn.

If the task finishes before the input is accepted, or Codex explicitly rejects
steering, Happy queues the message once for the next turn. Transport failures
that leave acceptance uncertain are reported instead of automatically replaying
the message. Slash commands retain their queue ordering. Model, effort, and
permission changes apply to subsequent turns, as `turn/steer` does not accept
turn-level overrides.

The CLI advertises `metadata.codexCapabilities` so older CLI sessions do not
offer an immediate-send button they cannot honor.

## Sleep and continue a background chat

An ordinary background Codex chat started by the Happy daemon sleeps after
30 minutes of inactivity. The timer starts when a turn has completed and Relay
has acknowledged its output. New user input cancels that timer. Happy checks
the native thread, background work, pending questions and permissions, queued
input and output receipts before handing the chat to the daemon. The runner
and its Codex process then exit. The conversation stays in the list and its
working directory stays available. To sleep sooner, send `/sleep` by itself.

Set `HAPPY_CODEX_IDLE_SLEEP_MS` in the daemon's environment to set the delay for
the runners it launches. The value is a whole number of milliseconds from `1`
to `2147483647`. `0` turns off automatic sleep and keeps `/sleep` available.
An unset or invalid value uses the 30-minute default. Each runner reads the
setting at startup. A replacement runner launched on wake inherits the
daemon's environment, including its current timeout.

Send a message in the same chat to continue. The machine's daemon checks Relay
for new input, opens the original Codex thread in the original directory and
reads forward from the saved message position. Opening the history alone lets
the chat stay asleep. Explicitly archiving the chat cancels its pending wake.
If the new runner dies after taking ownership and Happy cannot tell whether
Codex processed the message, automatic retries pause. Check the conversation
before stopping and resuming that session. The message remains in Relay history.

This requires a sleep-capable Happy CLI and Relay, the original machine's
daemon, and a Codex app-server that can report thread, terminal and goal state.
If a manual `/sleep` check fails, the chat explains why the runner stayed
online. Interactive terminals, hosted Dots and managed task sessions have
their own lifecycles.

Protocol reference: [Codex App Server](https://learn.chatgpt.com/docs/app-server).
