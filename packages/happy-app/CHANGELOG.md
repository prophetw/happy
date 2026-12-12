# December 12 - Dispatch settings by machine

- Choose which models, reasoning levels and permissions to use on each machine, or keep your account defaults.
- Review automatic executor discovery when approving a new Worker. Newly detected tools use default permissions unless you explicitly approve more.

# December 12 - Dot projects and editing across devices

Requires the updated TestLoop host and Happy Control.

- Select a folder on a specific machine and save your Dot to grant ongoing access. Uncheck it and save to stop new tasks there. Removing the binding or revoking access also stops new tasks.
- If you edit a Dot on two devices, you'll see a conflict before an older draft can overwrite newer settings.

# December 11 - Dot models and reasoning

- Choose a main conversation model and reasoning level from the options your Dot host supports. Existing Dots keep their saved choices.
- Set a default model and reasoning level for each task executor in Dot dispatch settings, or choose Follow System to restore its defaults.

# December 11 - Choose projects for your Dot

Requires the updated TestLoop host and Happy Control.

- **Choose where a Dot can work** when you create it, or leave the project list empty to chat.
- **Change its projects** from the same edit screen. Existing project selections are already filled in.

# November 22 - Clearer CodeBuddy tools

Requires the updated Happy CLI.

- **See what each tool used** — file targets, search terms, MCP names, and unknown tool names appear directly in the conversation.
- **Inspect work in one place** — open a tool to review its inputs, output, errors, status, or diff, including after a refresh.
- **Keep partial results honest** — completed text stays visible while failed tools and partial turn details remain clearly identified.
- Community Credits: [@prophetw](https://github.com/prophetw).

# November 21 - CodeBuddy sessions

Requires the updated Happy CLI and a signed-in CodeBuddy CLI on the selected machine.

- **Start a CodeBuddy session** by choosing CodeBuddy in Happy's new session screen.
- **Choose a CodeBuddy model and permission mode** before sending your first message.
- Thanks to [@prophetw](https://github.com/prophetw).

# November 17 - Simpler Dot controls

Requires the updated TestLoop host.

- **Save memories directly** — add, edit, or forget a memory from its form, with drafts preserved when versions conflict.
- **Find everyday actions sooner** — use Chat, Work, and Memory; open diagnostics when you need more detail.
- **Confirm tools with one tap** — review the preview and confirm without copying a command.
- Community Credits: [@prophetw](https://github.com/prophetw).

# November 11 - More relevant Dot memories

Requires the updated TestLoop host.

- **Use relevant memories** — leave unrelated memories out of the background for your current question.
- **Understand skipped memories** — see when a memory was unrelated to that question.
- Community Credits: [@prophetw](https://github.com/prophetw).

# November 10 - Open Dots sooner

Requires the updated TestLoop host.

- **Open Dots sooner** — see your last loaded directory while the latest work refreshes in the background.
- **Understand waiting work** — see why a task is waiting and when Happy will automatically check again.
- Community Credits: [@prophetw](https://github.com/prophetw).

# November 9 - Move memories between Dots and your account

Requires the updated TestLoop host and memory gateway.

- **Move a memory with one tap** — make a Dot memory available to all your Dots, or move an account memory into the current Dot, keeping its content and expiry.
- **Resume interrupted moves** — recover the original request or stop while keeping existing copies; conflicting memories are never silently overwritten.
- Community Credits: [@prophetw](https://github.com/prophetw).

# November 8 - Bring Dots back online

Requires the updated TestLoop host and configured host recovery service.

- **Recover with one tap** — bring an offline Dot back to its original conversation, keeping chats and memories.
- Community Credits: [@prophetw](https://github.com/prophetw).

# November 7 - Keep Dot work in one conversation

Requires the updated TestLoop host and a native Dot conversation.

- **Assign investigations directly** — send project work to Happy and keep chatting while it runs; results return to the same conversation.
- **Choose projects in MCP** — manage the connection and allowed projects from one page.
- **Keep existing conversations** — the host can migrate an idle Dot while preserving chats, memories and settled work, and keeping already processed requests from running again.

# November 6 - Manage Dots with confidence

Requires the updated TestLoop host.

- **Start a fresh context** — clear a Dot's model context without losing visible chat history, memories, authorizations, or active work.
- **Delete with an audit trail** — remove a Dot after its work has stopped, remove its local bindings, and keep its archived conversation and task history.
- **Edit identity and duties** — update a Dot's name and long-term responsibilities from the same management dialog.

# November 5 - MCP tools for Dots

Connect each Dot to the tools it needs. Requires the updated TestLoop host.

- **Add MCP services** — configure HTTP or local stdio services, inspect their tools, and choose which Dots can use them.
- **Paste a token** — save HTTP tokens securely on the host, replace or clear them when needed, without setting local environment variables.
- **Open existing authorizations** — single-project service connections display their approval details correctly alongside multi-project connections.
- **One connection interface** — use MCP for project execution and model discovery; migrate existing REST connections while keeping selected projects and task history.

# October 26 - Model speed, explained

Requires the updated Happy CLI.

- **See the calculation** — tap a reply's tok/s figure to see the sampled output tokens, elapsed time, and request count. Claude speed updates as each model response arrives during a turn.
- Community Credits: [@prophetw](https://github.com/prophetw).

# October 18 - Switch your relay

Requires the updated Happy CLI and a compatible server.

- **Switch your relay** — move your phone and online computers to a self-hosted server without pairing again. Previous history stays on the old server.
- **Switch without waiting** — save your server URL to switch immediately; computers and sessions reconnect automatically while the app is open.
- Community Credits: [@prophetw](https://github.com/prophetw).

# October 15 - Answer and steer Codex

Requires the updated Happy CLI and a new or restarted Codex session.

- **Answer while Codex works** — choose an option or write your own answer to its asynchronous questions on your phone.
- **Send now** — adjust Codex's direction during a running task, without waiting for the next turn. Ordinary send still queues your message.
- Community Credits: [@prophetw](https://github.com/prophetw).

# October 11 - Start conversations reliably

- **New chats** — first messages no longer wait for older chats to finish syncing.
- Community Credits: [@prophetw](https://github.com/prophetw).

# October 10 - Find the right conversation

- **Resume picker** — `/resume` now lists Claude and Codex conversations from your current directory first.
- Community Credits: [@prophetw](https://github.com/prophetw).

# October 9 - Resume Codex chats

- **Resume Codex chats** — type `/resume` in a Codex chat to continue a conversation from your computer, with its history. Requires the updated Happy CLI.
- Community Credits: [@prophetw](https://github.com/prophetw), [@chphch](https://github.com/chphch).

# September 20 - Closer to Happy Desktop

- **Bots** — make one from your phone: pick a face, name it, start talking.
- **In sync** — drafts follow you between phone and desktop, and sent messages show when the agent picks them up.
- **Colored diffs** — highlighted, with a workspace's full branch changes.
- **Projects** — Group by Project shows checkouts, with their chats as tabs.
- **Paste a picture** — the + in the composer now asks Paste or Photo Library, so a screenshot goes straight in.
- **Send stays put** — a long model name shortens instead of pushing the send button out of the composer.
- **Fixes** — chats open faster, history loads on scroll, Android prompts stay put.
- Community Credits: [@f-liva](https://github.com/f-liva), [@chphch](https://github.com/chphch), [@a37836323](https://github.com/a37836323), [@suntaoathome](https://github.com/suntaoathome).

# September 19 - DeepSeek model picker

- **DeepSeek models** — the model picker now lists your DeepSeek harness models before a session starts, and Settings → Agents lets you set a default model. The list appears once your machine's Happy CLI is updated.
- **Chat titles** — DeepSeek (and OpenCode) sessions now name themselves: the agent reads your conversation and picks a short title, Claude-style, instead of showing "New Chat" forever.

# September 5 - New models, clearer changes

- **New models** - GPT-6 Astra in Codex and Fable 5.1 in Claude.
- **Review changes on your phone** - Session info → View changes, with a file list, before/after images, expandable context, and whitespace filtering.
- **Cleaner diffs** - tap a file in a patch to open it full-screen. Added and deleted files now display correctly.
- **Steadier chats** - the chat holds its place when the keyboard opens, and older messages load more reliably.

# August 25.5 - Quick fixes

- **Auto by default** — new Claude and Codex sessions start in Auto permission mode.
- **Better backwards compatibility** — older CLIs work better, but for the best experience we recommend running `npm i -g happy` on your machines.

# August 25 - Your list, your way

Thank you [@qqshDA](https://github.com/qqshDA) and [@theflysurfer](https://github.com/theflysurfer) for speaking up for layout choice - we are listening.

- **Your layout** - filter button on the sessions screen: Flat List or Group by Project. Syncs across devices.
- **Project view, rebuilt** - avatar, live +/- branch changes, status dots.
- **Avatar styles are back** - Brutalist, Pixelated, Gradient - plus Black & White.
- **Tools open by default** - edits and outputs inline in chat. Prefer one-liners? Settings → Appearance.
- **"Don't ask again" sticks** - permission grants are finally remembered.
- **On a Mac?** Native desktop app - [Happy Desktop](https://github.com/slopus/happy-desktop).

Issues? Crazy ideas? Find us on Twitter - [@bra1n_dump](https://x.com/bra1n_dump) or [@Ex3NDR](https://x.com/Ex3NDR). [GitHub issues](https://github.com/slopus/happy/issues) and [Discord](https://discord.gg/fX9WBAhyfD) work too.

# August 24 - Back to basics

Your sessions in one flat, colorful list - plus polish everywhere.

- **One list** - every session in a single colorful column, active ones on top, project and worktree on each row. Archive is a tap away.
- **Android** - model, effort, and permission pickers are readable again.
- **Composer** - pick your agent and permission mode right where you type. Modes are one clear word, Auto first.
- **Copy** - tap the icon next to an agent reply to copy it; long-press your own message.
- **Gemini 3.6 Flash** - new in the Antigravity model picker.
- Thank you to the community who merged fixes and improvements for this update: [@chphch](https://github.com/chphch), [@abhisheksoni27](https://github.com/abhisheksoni27), [@charliezong18](https://github.com/charliezong18)

# August 3 - Composer and tool calls

Shorter tool output and a composer that behaves again.

- Tool calls show as one-line rows you can open for details - turn it off with Compact Tool Calls in Settings → Appearance.
- The mic is back in the send button - voice when the composer is empty, send once you've typed, stop while the agent works.
- Model and effort sit together next to the send button, and no longer get cut off when you switch.
- Model, effort, and permission pickers are legible again on iOS 26.
- The send button is visible again on the light theme.
- Composer pickers stay tappable while the keyboard is open.

# July 28 - Liquid glass, Opus 5

A full mobile refresh and a new top model.

- Liquid-glass mobile UI - glass surfaces across navigation, headers, modals, and session lists.
- Opus 5 in the Claude model picker.
- Side chats - fork a parallel conversation right next to your session.
- Redesigned new-session screen - prompt, attachments, voice, model, effort, and permissions in one place. Drafts are preserved.
- Pick your own sidebar panels, with keyboard shortcuts.
- Session launch and resume are more reliable.

# July 11 - GPT-5.6, Antigravity, bugfixes

New models, a new agent, and live subagent rendering.

- GPT-5.6 Sol, Terra, and Luna in the Codex model picker.
- New agent: Antigravity (agy) - Google's CLI (update the CLI first: `npm i -g happy`).
- Claude and Codex subagents render live in chat.
- Codex yolo actually stops asking for permissions.
- New status bar - branch, model, effort, context. Tap to switch model or effort.
- Your first machine appears immediately during onboarding.
- Resuming phone-created sessions works reliably.
- Message bubble colors in Settings → Appearance.
- Model/permission/effort picks reset once - they now sync across devices.

# July 2 - Fable in Claude Code

Fable is available from the Claude Code model picker.

# June 22 - Goals and cleaner commands

Agent goals and slash commands are easier to follow, with steadier remote sessions.

- Active goals appear above the composer for supported Claude and Codex sessions.
- `/goal` and skill commands render cleanly in chat instead of showing raw command internals.
- Codex skills now appear in the slash-command menu.
- Remote sessions handle first messages and resumed transcripts more reliably.

# May 15 - Cleaner, steadier chat

Less clutter in the conversation, fewer stuck states, smoother scrolling.

- Slash commands render as a clean chip - no more raw command markup or duplicated text.
- Skill runs no longer dump a wall of raw instructions into the chat.
- Chats pick up their real title instead of staying stuck on "New chat".
- The view stays put while the agent streams - no more scroll jumps when you've scrolled up to read.
- "Permission required" prompts clear properly after a session is interrupted.
- Resumed sessions no longer replay your whole history as duplicate messages.
- Slash-command and file autocomplete shows more results and keeps the highlighted item in view.

# May 13 - Faster long chats

Long sessions open instantly. Messages load latest-first with older history streaming in on scroll.

- Parallel decryption - no more freezing on sessions with thousands of messages.
- Backward pagination - scroll up to load history on demand.

# May 7 - Session retention, new sidebar, code editor, session branching

Desktop got a full refresh with a file browser, built-in editor, and zen mode. Sessions can now be branched or rewound.

**Session retention: 2 months.** Older sessions are cleaned up automatically to keep storage costs manageable.

## Features and fixes

- Thinking effort selection bug fixed.
- Smarter push notifications - suppressed when you're already in the app.
- Unread dots persist on sessions until you open them.
- Redesigned sidebar with file browser, code editor, and zen mode.
- Fixed stale sessions refusing to load, blank screen on launch, dual cursors in remote mode, `claude --resume` not finding Happy sessions.

## Experimental

Enable in Settings → Features:

- File diffs sidebar - see git changes next to chat on desktop.
- Session fork & rewind - branch off any session or roll back to any message.

# April 26 - Voice fixes, diffs, scroll

Voice actually works reliably now, plus better content rendering.

- Voice calls no longer break on second session.
- Tables and code blocks scroll horizontally.
- New diff viewer with syntax highlighting and unified/split toggle.
- Model and effort choices persist on mobile.
- Permission prompts no longer get lost.
- Settings stop randomly resetting during sync.
- Scroll-to-bottom button in chat.
- Delete machines from settings.

# April 8 - Gemini models, voice onboarding, CLI fixes

New models, smoother onboarding, fewer CLI hangs.

- Latest Gemini models in the picker.
- Better voice onboarding - clearer first-run prompts.
- CLI plan approval buttons actually show up now.
- CLI background tasks and Codex turns no longer hang.

# March 19 - New session screen, git worktrees, more agents

Completely new way to start sessions, plus worktree support and more agents.

- New session composer - pick machine, worktree, draft persists.
- Git worktree management from the app. Auto-cleanup on delete.
- Auto plan mode when your agent enters planning.
- OpenClaw as a selectable agent.
- Session quick actions, resume, delete from info screen.
- "Bypass" renamed to "yolo".

# December 22 - Agent updates, voice changes, tables

Agent config changes and voice pricing heads-up.

- Gemini support coming via ACP.
- Model config removed from app - use CLI defaults.
- Voice going subscription after 3 free trials.
- Markdown tables render properly now.

# September 12 - Codex, daemon mode, one-tap launch

Sessions start instantly now. No more manual CLI startup.

- Codex support for code completion and generation.
- Daemon mode - sessions start instantly without manual CLI startup.
- One-tap launch from mobile.
- Connect Anthropic and GPT accounts.

# August 29 - GitHub integration

Your GitHub identity in Happy.

- Connect your GitHub account via OAuth.
- Avatar, name, and bio sync to the app.
- Encrypted token storage.

# June 26 - QR login, dark mode, voice

Link devices instantly, look good doing it.

- QR code auth for instant device linking.
- Dark theme with system preference detection.
- Faster voice responses.
- Modified file indicators in session list.
- 15+ languages for voice.

# May 12 - Hello world

First release. Everything is new.

- E2E encrypted sessions.
- Voice assistant.
- File manager with syntax highlighting.
- Real-time sync across devices.
