import { EnhancedMode } from "./loop";
import { query, type CanCallToolOptions, type QueryOptions, type SDKMessage, type SDKSystemMessage, AbortError, SDKUserMessage } from '@/claude/sdk'
import type { MessageParam } from '@anthropic-ai/sdk/resources'
import { mapToClaudeMode } from "./utils/permissionMode";
import { claudeCheckSession } from "./utils/claudeCheckSession";
import { join } from 'node:path';
import { parseSpecialCommand } from "@/parsers/specialCommands";
import { logger } from "@/lib";
import { PushableAsyncIterable } from "@/utils/PushableAsyncIterable";
import { getProjectPath } from "./utils/path";
import { awaitFileExist } from "@/modules/watcher/awaitFileExist";
import { systemPrompt } from "./utils/systemPrompt";
import { PermissionResult } from "./sdk/types";
import type { JsRuntime } from "./runClaude";
import { fromRateLimitEvent, windowsFromGetUsage, type UnboundRateLimit, type UsageLimitsPatch, type RateLimitEventInfo } from "./utils/usageLimits";
import type { UsageLimitWindow } from "@/api/types";
import { pluginsFromArgs } from './utils/pluginsFromArgs';
import { claudeProviderAuthMessage } from './utils/providerAuth';
import { updateHookSettingsEffort } from './utils/generateHookSettings';
import { classifyClaudeResult, type ExecutorFailure } from '@slopus/happy-wire';

export async function claudeRemote(opts: {

    // Fixed parameters
    sessionId: string | null,
    path: string,
    mcpServers?: Record<string, any>,
    claudeEnvVars?: Record<string, string>,
    claudeArgs?: string[],
    allowedTools: string[],
    signal?: AbortSignal,
    canCallTool: (toolName: string, input: unknown, mode: EnhancedMode, options: CanCallToolOptions) => Promise<PermissionResult>,
    /** Called when the Query object is ready — allows permission handler to call setPermissionMode */
    onQueryReady?: (query: { setPermissionMode: (mode: string) => Promise<void> }) => void,
    strictResume?: boolean,
    /** Registers a synchronous input handler for messages explicitly requested during the active turn. */
    onSteeringReady?: (steer: (message: MessageParam['content']) => boolean) => void,
    /** Path to temporary settings file with SessionStart hook (required for session tracking) */
    hookSettingsPath: string,
    /** JavaScript runtime to use for spawning Claude Code (default: 'node') */
    jsRuntime?: JsRuntime,

    // Dynamic parameters
    nextMessage: () => Promise<{ message: MessageParam['content'], mode: EnhancedMode, seq?: number } | null>,
    onReady: (status?: 'failed', failure?: ExecutorFailure) => void | Promise<void>,
    isAborted: (toolCallId: string) => boolean,

    // Callbacks
    onSessionFound: (id: string) => void,
    onThinkingChange?: (thinking: boolean) => void,
    onMessage: (message: SDKMessage) => void,
    onDotBoundary?: QueryOptions['onDotBoundary'],
    onTokenSpeedBoundary?: QueryOptions['onTokenSpeedBoundary'],
    onCompletionEvent?: (message: string) => void,
    onSessionReset?: () => void,
    onSDKMetadata?: (metadata: { tools?: string[]; slashCommands?: string[]; mcpServers?: { name: string; status: string }[]; skills?: string[]; currentModelCode?: string; currentThoughtLevelCode?: string }) => void,
    /** Per-turn plan rate-limit delta; the launcher merges it into agent state. */
    onUsageLimits?: (patch: UsageLimitsPatch) => void
}) {

    // Check if session is valid
    let startFrom = opts.sessionId;
    if (opts.sessionId && !claudeCheckSession(opts.sessionId, opts.path)) {
        startFrom = null;
    }
    
    // Extract --resume from claudeArgs if present (for first spawn)
    if (!startFrom && opts.claudeArgs) {
        for (let i = 0; i < opts.claudeArgs.length; i++) {
            if (opts.claudeArgs[i] === '--resume') {
                // Check if next arg exists and looks like a session ID
                if (i + 1 < opts.claudeArgs.length) {
                    const nextArg = opts.claudeArgs[i + 1];
                    // If next arg doesn't start with dash and contains dashes, it's likely a UUID
                    if (!nextArg.startsWith('-') && nextArg.includes('-')) {
                        startFrom = nextArg;
                        logger.debug(`[claudeRemote] Found --resume with session ID: ${startFrom}`);
                        break;
                    } else {
                        // Just --resume without UUID - SDK doesn't support this
                        logger.debug('[claudeRemote] Found --resume without session ID - not supported in remote mode');
                        break;
                    }
                } else {
                    // --resume at end of args - SDK doesn't support this
                    logger.debug('[claudeRemote] Found --resume without session ID - not supported in remote mode');
                    break;
                }
            }
        }
    }

    if (opts.strictResume && (!startFrom || !claudeCheckSession(startFrom, opts.path))) {
        throw new Error('Saved Claude session is unavailable.');
    }

    // Set environment variables for Claude Code SDK
    if (opts.claudeEnvVars) {
        Object.entries(opts.claudeEnvVars).forEach(([key, value]) => {
            process.env[key] = value;
        });
    }

    // Get initial message
    const initial = await opts.nextMessage();
    if (!initial) { // No initial message - exit
        return;
    }

    // Handle special commands (extract text for parsing when content is a block array)
    const initialText = typeof initial.message === 'string'
        ? initial.message
        : (initial.message.find((b) => b.type === 'text') as { type: 'text'; text: string } | undefined)?.text ?? '';
    const specialCommand = parseSpecialCommand(initialText);

    // Handle /clear command
    if (specialCommand.type === 'clear') {
        if (opts.onCompletionEvent) {
            opts.onCompletionEvent('Context was reset');
        }
        if (opts.onSessionReset) {
            opts.onSessionReset();
        }
        await opts.onReady();
        return;
    }

    // Handle /compact command
    let isCompactCommand = false;
    if (specialCommand.type === 'compact') {
        logger.debug('[claudeRemote] /compact command detected - will process as normal but with compaction behavior');
        isCompactCommand = true;
        if (opts.onCompletionEvent) {
            opts.onCompletionEvent('Compaction started');
        }
    }

    // Prepare SDK options. Refresh the settings file first: the SDK spawns a
    // fresh Claude process for this query and reads `--settings` at startup.
    // Without this, a query rebuild after a model/effort change (or resume)
    // would keep the previous effort pinned in the file.
    let mode = initial.mode;
    updateHookSettingsEffort(opts.hookSettingsPath, initial.mode.effort);
    const sdkOptions: QueryOptions = {
        onDotBoundary: opts.onDotBoundary,
        onTokenSpeedBoundary: opts.onTokenSpeedBoundary,
        cwd: opts.path,
        resume: startFrom ?? undefined,
        mcpServers: opts.mcpServers,
        plugins: pluginsFromArgs(opts.claudeArgs, opts.path),
        permissionMode: mapToClaudeMode(initial.mode.permissionMode),
        model: initial.mode.model,
        fallbackModel: initial.mode.fallbackModel,
        customSystemPrompt: initial.mode.customSystemPrompt ? initial.mode.customSystemPrompt + '\n\n' + systemPrompt : undefined,
        appendSystemPrompt: initial.mode.appendSystemPrompt ? initial.mode.appendSystemPrompt + '\n\n' + systemPrompt : systemPrompt,
        allowedTools: initial.mode.allowedTools ? initial.mode.allowedTools.concat(opts.allowedTools) : opts.allowedTools,
        disallowedTools: initial.mode.disallowedTools,
        effort: initial.mode.effort,
        canCallTool: (toolName: string, input: unknown, options: CanCallToolOptions) => opts.canCallTool(toolName, input, mode, options),
        abort: opts.signal,
        settingsPath: opts.hookSettingsPath,
    }

    // Per-turn only: do not retain stale auth/error state after a user retries.
    let providerAuthFailed = false;
    let lastAssistantError: string | undefined;
    let lastRejectedRateLimit: { status?: string; resetsAt?: number } | undefined;

    // Track thinking state
    let thinking = false;
    const updateThinking = (newThinking: boolean) => {
        if (thinking !== newThinking) {
            thinking = newThinking;
            logger.debug(`[claudeRemote] Thinking state changed to: ${thinking}`);
            if (opts.onThinkingChange) {
                opts.onThinkingChange(thinking);
            }
        }
    };

    // Push initial message
    let messages = new PushableAsyncIterable<SDKUserMessage>();
    messages.push({
        type: 'user',
        parent_tool_use_id: null,
        message: {
            role: 'user',
            content: initial.message,
        },
    });

    // Start the loop
    const response = query({
        prompt: messages,
        options: sdkOptions,
    });

    // Expose query control methods to permission handler
    if (opts.onQueryReady) {
        opts.onQueryReady({
            setPermissionMode: (mode: string) => response.setPermissionMode(mode as any),
        });
    }

    // Claude accepts asynchronous user input while a turn is running and can
    // fold it into that turn between tool rounds. Ordinary messages retain the
    // existing Happy queue; only an explicit steering request uses this path.
    let turnActive = true;
    let nextMessagePending = false;
    let inputEnded = false;
    let endInputAfterTurn = false;
    const endInput = () => {
        inputEnded = true;
        messages.end();
        // EOF alone can leave an idle Claude SDK query alive forever. Closing
        // the query lets the launcher finish and consume a mode-changed pending
        // message in a fresh query instead of silently parking it here.
        response.close();
    };
    const requestNextMessage = () => {
        // A steered message can produce its own result while an earlier queue
        // read is still pending. Never create a second competing queue waiter.
        if (nextMessagePending || inputEnded || endInputAfterTurn || opts.signal?.aborted) return;
        nextMessagePending = true;
        opts.nextMessage().then((next) => {
            nextMessagePending = false;
            if (!next) {
                if (turnActive) endInputAfterTurn = true;
                else endInput();
                return;
            }
            mode = next.mode;
            turnActive = true;
            lastAssistantError = undefined;
            lastRejectedRateLimit = undefined;
            updateThinking(true);
            messages.push({ type: 'user', parent_tool_use_id: null, message: { role: 'user', content: next.message } });
        }).catch(() => {
            nextMessagePending = false;
            if (turnActive) endInputAfterTurn = true;
            else endInput();
        });
    };
    opts.onSteeringReady?.((content) => {
        if (!turnActive || inputEnded || opts.signal?.aborted) return false;
        messages.push({ type: 'user', parent_tool_use_id: null, message: { role: 'user', content } });
        return true;
    });

    // Plan rate-limit accumulation: events are buffered and flushed once per
    // result (coalescing agent-state writes to at most one per turn). The seed
    // runs on the first result of this invocation — the Query object does not
    // exist before the first user message, so there is no session-start hook.
    const pendingUsageWindows = new Map<string, UsageLimitWindow>();
    let pendingUnbound: UnboundRateLimit | null = null;
    let usageSeeded = false;
    let lastUsageSignature: string | null = null;
    let lastUsageEmittedAt = 0;
    // Identical data still gets re-written occasionally so the snapshot's
    // capturedAt (the app's "as of" footer) doesn't misreport freshness.
    const USAGE_REFRESH_INTERVAL_MS = 5 * 60_000;
    const flushUsageLimits = async () => {
        if (!opts.onUsageLimits) return;
        let seededThisFlush = false;
        if (!usageSeeded) {
            usageSeeded = true;
            // typeof-gated: the method is experimental and absent in older SDKs.
            const usageFn = (response as any).usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET;
            if (typeof usageFn === 'function') {
                try {
                    const usage = await usageFn.call(response);
                    if (usage?.rate_limits_available && usage.rate_limits) {
                        for (const w of windowsFromGetUsage(usage.rate_limits)) {
                            // Events are fresher than the seed for the same
                            // window, but allowed events carry no utilization —
                            // backfill the snapshot's percentage so it isn't
                            // dropped on the floor.
                            const pending = pendingUsageWindows.get(w.id);
                            if (!pending) {
                                pendingUsageWindows.set(w.id, w);
                            } else if (pending.utilization === null || pending.utilization === undefined) {
                                pendingUsageWindows.set(w.id, {
                                    ...pending,
                                    utilization: w.utilization,
                                    resetsAt: pending.resetsAt ?? w.resetsAt,
                                });
                            }
                        }
                        seededThisFlush = true;
                    }
                } catch (e) {
                    logger.debug('[claudeRemote] usage seed failed (ignored)', e);
                }
            }
        }
        if (pendingUsageWindows.size === 0 && !pendingUnbound) return;
        const patch: UsageLimitsPatch = {
            capturedAt: Date.now(),
            windows: [...pendingUsageWindows.values()],
            unbound: pendingUnbound ?? undefined,
            // A full snapshot replaces persisted windows so ones the backend
            // stopped reporting don't linger with a stale status.
            replace: seededThisFlush || undefined,
        };
        pendingUsageWindows.clear();
        pendingUnbound = null;
        const signature = JSON.stringify([patch.windows, patch.unbound ?? null]);
        if (signature === lastUsageSignature && Date.now() - lastUsageEmittedAt < USAGE_REFRESH_INTERVAL_MS) return;
        lastUsageSignature = signature;
        lastUsageEmittedAt = Date.now();
        opts.onUsageLimits(patch);
    };
    // Serialized: a second result must not interleave with a flush that is
    // still awaiting the seed, or it would drain the buffer mid-merge and
    // emit a second, out-of-order patch.
    let usageFlushChain: Promise<void> = Promise.resolve();
    const scheduleUsageFlush = () => {
        usageFlushChain = usageFlushChain
            .then(flushUsageLimits)
            .catch((e) => {
                logger.debug('[claudeRemote] usage flush failed (ignored)', e);
            });
    };

    updateThinking(true);
    try {
        logger.debug(`[claudeRemote] Starting to iterate over response`);

        for await (const message of response) {
            if (message.type === 'stream_event') {
                // The converter needs content timing as well as lifecycle and
                // usage. It only queues completed usage snapshots, so partial
                // content never duplicates chat blocks or enters these logs.
                opts.onMessage(message);
                continue;
            }
            const authMessage = claudeProviderAuthMessage(message);
            if (authMessage && !providerAuthFailed) {
                providerAuthFailed = true;
                opts.onCompletionEvent?.(authMessage);
            }
            if (message.type === 'assistant') {
                const err = (message as { error?: unknown }).error;
                if (typeof err === 'string' && err) lastAssistantError = err;
            }
            logger.debugLargeJson(`[claudeRemote] Message ${message.type}`, message);

            // Handle messages. During /compact, Claude emits the generated
            // summary as a normal assistant text message before the result.
            // Mark it so downstream UI/protocol mapping can treat it as
            // housekeeping instead of a real assistant response.
            const outboundMessage = isCompactCommand && message.type === 'assistant'
                ? { ...message, isCompactSummary: true } as SDKMessage
                : message;
            opts.onMessage(outboundMessage);

            // Handle special system messages
            if (message.type === 'system' && message.subtype === 'init') {
                // Start thinking when session initializes
                updateThinking(true);

                const systemInit = message as SDKSystemMessage;

                // Session id is still in memory, wait until session file is written to disk
                // Start a watcher for to detect the session id
                // Emit SDK metadata (tools, slash commands) from init message
                if (opts.onSDKMetadata) {
                    opts.onSDKMetadata({
                        tools: systemInit.tools,
                        currentModelCode: systemInit.model,
                        currentThoughtLevelCode: sdkOptions.effort,
                        slashCommands: systemInit.slash_commands,
                        mcpServers: systemInit.mcp_servers?.map(s => ({ name: s.name, status: s.status })),
                        skills: systemInit.skills,
                    });
                }

                // Session id is still in memory, wait until session file is written to disk
                // Start a watcher for to detect the session id
                if (opts.strictResume && systemInit.session_id !== startFrom) {
                    throw new Error('Claude started a different native session during wake.');
                }
                if (systemInit.session_id) {
                    logger.debug(`[claudeRemote] Waiting for session file to be written to disk: ${systemInit.session_id}`);
                    const projectDir = getProjectPath(opts.path);
                    const found = await awaitFileExist(join(projectDir, `${systemInit.session_id}.jsonl`), 30000);
                    logger.debug(`[claudeRemote] Session file found: ${systemInit.session_id} ${found}`);
                    if (!found) {
                        // The transcript never landed on disk within the grace
                        // window. We still register the id so the (now
                        // bounded) scanner watcher can pick it up if it shows
                        // up late and otherwise drops it cleanly instead of
                        // wedging — but surface the anomaly so a stuck remote
                        // launch is visible in the app rather than a silent
                        // "dead instance".
                        logger.debug(`[claudeRemote] WARNING: session transcript ${systemInit.session_id} never appeared after 30s`);
                        opts.onCompletionEvent?.('⚠️ Claude session did not produce a transcript — the agent may be unresponsive. Try sending your message again.');
                    }
                    opts.onSessionFound(systemInit.session_id);
                }
            }

            // Buffer plan rate-limit events; flushed on the next result
            if (message.type === 'rate_limit_event') {
                const info = (message as { rate_limit_info?: RateLimitEventInfo }).rate_limit_info;
                if (info) {
                    if (info.status === 'rejected') {
                        lastRejectedRateLimit = {
                            status: info.status,
                            ...(typeof info.resetsAt === 'number' ? { resetsAt: info.resetsAt } : {}),
                        };
                    }
                    const normalized = fromRateLimitEvent(info);
                    if (normalized.window) {
                        pendingUsageWindows.set(normalized.window.id, normalized.window);
                    } else if (normalized.unbound) {
                        pendingUnbound = normalized.unbound;
                    }
                }
            }

            // Handle result messages
            if (message.type === 'result') {
                turnActive = false;
                updateThinking(false);
                logger.debug('[claudeRemote] Result received');

                // Fire-and-forget: unavailable for API key / Bedrock / Vertex
                // sessions and experimental besides, so failures are ignored.
                scheduleUsageFlush();

                // Send completion messages
                if (isCompactCommand) {
                    logger.debug('[claudeRemote] Compaction completed');
                    if (opts.onCompletionEvent && !providerAuthFailed) {
                        opts.onCompletionEvent('Compaction completed');
                    }
                    isCompactCommand = false;
                }

                // Send ready event
                if (providerAuthFailed || message.is_error) {
                    const resultRateLimit = (message as { rate_limit_info?: { status?: string; resetsAt?: number } }).rate_limit_info;
                    const failure = providerAuthFailed ? undefined : classifyClaudeResult({
                        is_error: (message as { is_error?: boolean }).is_error,
                        subtype: (message as { subtype?: string }).subtype,
                        apiErrorStatus: (message as { api_error_status?: number; apiErrorStatus?: number }).api_error_status
                            ?? (message as { apiErrorStatus?: number }).apiErrorStatus,
                        result: (message as { subtype?: string; result?: string }).subtype === 'success'
                            ? (message as { result?: string }).result : undefined,
                        errors: (message as { subtype?: string; errors?: string[] }).subtype === 'success'
                            ? [] : (message as { errors?: string[] }).errors,
                        rate_limit_info: resultRateLimit ?? lastRejectedRateLimit,
                        assistantError: lastAssistantError,
                    }, Date.now());
                    await opts.onReady('failed', failure);
                } else {
                    await opts.onReady();
                }
                providerAuthFailed = false;
                lastAssistantError = undefined;
                lastRejectedRateLimit = undefined;

                // Wait for the next ordinary user message without blocking the
                // response loop. Background task messages can continue flowing.
                if (endInputAfterTurn) endInput();
                else requestNextMessage();
            }

            // Handle tool result
            if (message.type === 'user') {
                const msg = message as SDKUserMessage;
                if (msg.message.role === 'user' && Array.isArray(msg.message.content)) {
                    for (let c of msg.message.content) {
                        if (c.type === 'tool_result' && c.tool_use_id && opts.isAborted(c.tool_use_id)) {
                            logger.debug('[claudeRemote] Tool aborted, exiting claudeRemote');
                            return;
                        }
                    }
                }
            }
        }
    } catch (e) {
        if (e instanceof AbortError) {
            logger.debug(`[claudeRemote] Aborted`);
            // Ignore
        } else {
            throw e;
        }
    } finally {
        turnActive = false;
        updateThinking(false);
    }
}
