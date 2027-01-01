/**
 * Codex App Server Client — drives Codex via the v2 JSON-RPC protocol
 * (`codex app-server`), replacing the legacy MCP-based CodexMcpClient.
 *
 * Protocol: JSON-RPC 2.0 over stdio (newline-delimited JSON).
 * Reference: codex-rs/app-server/README.md in the openai/codex repo.
 *
 * WARNING: @openai/codex-sdk (v0.118.0) exists but only wraps `codex exec`
 * (non-interactive, fire-and-forget). It has NO support for `app-server`,
 * interactive approvals, or bidirectional JSON-RPC. We need app-server for
 * mobile approval routing (exec:request, patch:request, mcp:call), which is
 * why this client is hand-rolled. Re-evaluate if the SDK ever adds an
 * app-server wrapper or approval callbacks. See docs/plans/codex-app-server-migration.md.
 */

import { execSync, type ChildProcess } from 'node:child_process';
import { spawn as crossSpawn } from 'cross-spawn';
import { createInterface, type Interface as ReadlineInterface } from 'node:readline';
import { logger } from '@/ui/logger';
import { WorkerModelDiagnostics } from './workerModelDiagnostics';
import type {
    InitializeParams,
    NewConversationParams,
    NewConversationResponse,
    ResumeConversationParams,
    ResumeConversationResponse,
    ForkConversationParams,
    ForkConversationResponse,
    ReadConversationParams,
    ReadConversationResponse,
    ListThreadsParams,
    ListThreadsResponse,
    RollbackConversationParams,
    RollbackConversationResponse,
    InjectItemsParams,
    InjectItemsResponse,
    ThreadGoal,
    ThreadGoalSetParams,
    ThreadGoalSetResponse,
    ThreadGoalClearParams,
    ThreadGoalClearResponse,
    Thread,
    InterruptConversationParams,
    ReviewDecision,
    EventMsg,
    JsonRpcRequest,
    JsonRpcResponse,
    ApprovalPolicy,
    SandboxMode,
    InputItem,
    ReasoningEffort,
    McpServerElicitationRequestResponse,
    ToolRequestUserInputParams,
    ToolRequestUserInputResponse,
} from './codexAppServerTypes';
import type { Metadata } from '../api/types';
import type { SandboxConfig } from '@/persistence';
import { initializeSandbox, wrapForMcpTransport } from '@/sandbox/manager';
import type { ProcessProbe } from './taskSleepProcesses';
import packageJson from '../../package.json';

type SpeedReceipt = NonNullable<Metadata['codexSpeed']>;
type PendingRequest = {
    resolve: (result: unknown) => void;
    reject: (error: Error) => void;
    method: string;
    epoch: number;
};

export class CodexTurnSpeedError extends Error {}

export class CodexRpcError extends Error {
    constructor(readonly method: string, readonly rpcMessage: string, readonly code: number, readonly data?: unknown) {
        super(`${method}: ${rpcMessage} (code=${code})`);
    }
}

type LegacyPatchChanges = Record<string, Record<string, unknown>>;

export type ApprovalHandler = (params: {
    type: 'exec' | 'patch' | 'mcp';
    callId: string;
    itemId?: string | null;
    threadId?: string | null;
    turnId?: string | null;
    approvalId?: string | null;
    command?: string[];
    cwd?: string;
    fileChanges?: Record<string, unknown>;
    reason?: string | null;
    toolName?: string;
    input?: unknown;
    serverName?: string;
    message?: string;
}) => Promise<ReviewDecision>;

function stringOrNull(value: unknown): string | null {
    return typeof value === 'string' && value.length > 0 ? value : null;
}

// Codex item ids are per-thread counters, so items from collab subagent
// threads collide with the main thread's. Scoping with the thread id keeps
// them unique — but the SAME scoped id must be used both for the tool-call
// events and for the approval requests of an item: the app attaches a
// permission card to its tool call by exact id equality.
function formatScopedItemKey(threadId: string | null, itemId: string): string {
    return threadId ? `${threadId}:${itemId}` : itemId;
}

/**
 * Check that `codex app-server` is available.
 */
function parseCodexCliVersion(version: string): { major: number; minor: number; patch: number } | null {
    const match = version.match(/codex-cli\s+(\d+)\.(\d+)\.(\d+)/);
    if (!match) return null;
    const major = Number(match[1]);
    const minor = Number(match[2]);
    const patch = Number(match[3]);
    if (!Number.isFinite(major) || !Number.isFinite(minor) || !Number.isFinite(patch)) {
        return null;
    }
    return { major, minor, patch };
}

let cachedCodexCliVersion: { value: { major: number; minor: number; patch: number } | null; expiresAt: number } | null = null;
const CODEX_VERSION_CACHE_TTL_MS = 10 * 60 * 1000;

function readCodexCliVersion(): { major: number; minor: number; patch: number } | null {
    if (cachedCodexCliVersion && Date.now() < cachedCodexCliVersion.expiresAt) {
        return cachedCodexCliVersion.value;
    }
    try {
        const version = execSync('codex --version', { encoding: 'utf8', windowsHide: true }).trim();
        const parsed = parseCodexCliVersion(version);
        cachedCodexCliVersion = { value: parsed, expiresAt: Date.now() + CODEX_VERSION_CACHE_TTL_MS };
        return parsed;
    } catch {
        cachedCodexCliVersion = { value: null, expiresAt: Date.now() + 60_000 };
        return null;
    }
}

function isAppServerAvailable(): boolean {
    const version = readCodexCliVersion();
    if (!version) {
        return false;
    }
    const { major, minor } = version;
    // GPT-6.1 Sol, Happy's default Codex model, requires Codex 0.153.0+.
    return major > 0 || minor >= 153;
}

function isGoalActionsAvailable(): boolean {
    const version = readCodexCliVersion();
    if (!version) {
        return false;
    }
    const { major, minor } = version;
    // thread/goal/set and thread/goal/clear are present in Codex 0.140+.
    return major > 0 || minor >= 140;
}

function normalizeRawFileChangeList(changes: unknown): LegacyPatchChanges | undefined {
    if (!Array.isArray(changes)) {
        return undefined;
    }

    const normalized: LegacyPatchChanges = {};
    for (const change of changes) {
        if (!change || typeof change !== 'object' || Array.isArray(change)) {
            continue;
        }

        const path = typeof change.path === 'string' ? change.path : null;
        if (!path) {
            continue;
        }

        const entry: Record<string, unknown> = {};
        const changeRecord = change as Record<string, unknown>;
        const kind = changeRecord.kind && typeof changeRecord.kind === 'object' && !Array.isArray(changeRecord.kind)
            ? changeRecord.kind as Record<string, unknown>
            : null;
        const type = typeof changeRecord.type === 'string'
            ? changeRecord.type
            : (typeof kind?.type === 'string' ? kind.type : null);
        const movePath = changeRecord.move_path ?? kind?.move_path ?? null;

        if (kind) {
            entry.kind = kind;
        } else if (type) {
            entry.kind = { type, move_path: movePath };
        }

        const diff = typeof changeRecord.diff === 'string'
            ? changeRecord.diff
            : (typeof changeRecord.unified_diff === 'string' ? changeRecord.unified_diff : null);
        if (diff !== null) {
            entry.diff = diff;
        }

        if (changeRecord.add && typeof changeRecord.add === 'object' && !Array.isArray(changeRecord.add)) {
            entry.add = changeRecord.add;
        }
        if (changeRecord.modify && typeof changeRecord.modify === 'object' && !Array.isArray(changeRecord.modify)) {
            entry.modify = changeRecord.modify;
        }
        if (changeRecord.delete && typeof changeRecord.delete === 'object' && !Array.isArray(changeRecord.delete)) {
            entry.delete = changeRecord.delete;
        }

        const content = typeof changeRecord.content === 'string' ? changeRecord.content : null;
        if (type === 'add' && content !== null) {
            entry.add = { content };
        }
        if (type === 'delete' && content !== null) {
            entry.delete = { content };
        }

        const oldContent = typeof changeRecord.oldContent === 'string'
            ? changeRecord.oldContent
            : (typeof changeRecord.old_content === 'string' ? changeRecord.old_content : null);
        const newContent = typeof changeRecord.newContent === 'string'
            ? changeRecord.newContent
            : (typeof changeRecord.new_content === 'string' ? changeRecord.new_content : null);
        if ((oldContent !== null || newContent !== null) && type !== 'add' && type !== 'delete') {
            entry.modify = {
                old_content: oldContent ?? '',
                new_content: newContent ?? '',
            };
        }

        normalized[path] = entry;
    }

    return Object.keys(normalized).length > 0 ? normalized : undefined;
}

export class CodexAppServerClient {
    private process: ChildProcess | null = null;
    private processClosed: Promise<void> | null = null;
    private readline: ReadlineInterface | null = null;
    private nextId = 1;
    private pending = new Map<number, PendingRequest>();
    private processEpoch = 0;
    private connected = false;
    private sandboxConfig?: SandboxConfig;
    private sandboxCleanup: (() => Promise<void>) | null = null;
    public sandboxEnabled = false;

    // Session state
    private _threadId: string | null = null;
    private _turnId: string | null = null;
    // 0.177.4 is the oldest protocol verified here. Older servers can silently
    // ignore unknown fields. Never advertise a tier on that basis alone.
    private turnSpeedProtocol = false;
    private providerSupportsSpeed = false;
    private threadProvider?: string;
    private speedReceipt?: { thread: string; receipt: SpeedReceipt; report: (receipt: SpeedReceipt) => void };
    get supportsTurnSpeed() {
        return this.turnSpeedProtocol && this.providerSupportsSpeed
            && (!this.threadProvider || this.threadProvider === 'openai');
    }
    private threadDefaults: {
        model?: string;
        cwd?: string;
        approvalPolicy?: ApprovalPolicy;
        sandbox?: SandboxMode;
        mcpServers?: Record<string, unknown>;
    } | null = null;

    // Turn completion tracking for the currently active sendTurnAndWait call.
    // A completion event only resolves once we have seen task_started for this turn.
    private pendingTurnCompletion: {
        resolve: (aborted: boolean) => void;
        turnId: string | null;
    } | null = null;

    // Tracks in-flight interruptTurn() RPCs so sendTurnAndWait can wait for them
    // before starting a new turn (prevents stale turn/interrupt from aborting the next turn).
    private pendingInterrupt: Promise<void> | null = null;
    private interruptRequestedTurnId: string | null = null;
    private notificationProtocol: 'unknown' | 'legacy' | 'raw' = 'unknown';
    private completedTurnIds = new Set<string>();
    private rawFileChangesByItemId = new Map<string, LegacyPatchChanges>();
    private rawSubagentActivitySignaturesByItemId = new Map<string, Set<string>>();
    private rawItemTurnIdByKey = new Map<string, string>();
    // Approval callIds currently awaiting an answer. One codex item can raise
    // several approval callbacks (approvalId exists to disambiguate them);
    // the bare scoped key is kept for the first so the app's permission ↔
    // tool-call join works, and only a concurrent second approval for the
    // same item gets a disambiguating suffix.
    private pendingApprovalCallIds = new Set<string>();

    // Handlers set by the consumer (runCodex.ts)
    private eventHandler: ((msg: EventMsg) => void) | null = null;
    private approvalHandler: ApprovalHandler | null = null;
    private userInputHandler: ((requestId: string, params: ToolRequestUserInputParams) => Promise<ToolRequestUserInputResponse>) | null = null;
    private userInputResolvedHandler: ((requestId: string) => void) | null = null;
    private submittedUserInputIds = new Set<number | string>();
    private userInputReceipt?: (id: string, received: boolean) => void;
    private pendingUserInputIds = new Set<number | string>();

    setUserInputHandler(
        handler: (requestId: string, params: ToolRequestUserInputParams) => Promise<ToolRequestUserInputResponse>,
        onResolved: (requestId: string) => void,
        onReceipt?: (requestId: string, received: boolean) => void,
    ): void {
        this.userInputReceipt = onReceipt;
        this.userInputHandler = handler;
        this.userInputResolvedHandler = onResolved;
    }

    private clearUserInputs(): void {
        for (const id of this.submittedUserInputIds) this.userInputReceipt?.(String(id), false);
        this.submittedUserInputIds.clear();
        const ids = [...this.pendingUserInputIds];
        this.pendingUserInputIds.clear();
        for (const id of ids) this.userInputResolvedHandler?.(String(id));
    }

    private readonly modelDiagnostics?: WorkerModelDiagnostics;

    constructor(sandboxConfig?: SandboxConfig, private readonly host?: { workerDiagnostics?: boolean; executable?: string; args?: string[]; env?: Record<string, string>; cwd?: string; config?: Record<string, unknown>; instructions?: string; excludeResumeTurns?: boolean; taskSleep?: boolean; disableApplyPatch?: boolean; onNotification?: (method: string, params: any) => void; onStderrLine?: (line: string) => void; onExit?: () => void; notificationTransaction?: (dispatch: () => void) => void }) {
        this.sandboxConfig = sandboxConfig;
        if (host?.workerDiagnostics) this.modelDiagnostics = new WorkerModelDiagnostics(
            event => logger.debug('[CodexModel] ' + JSON.stringify(event)));
    }

    get threadId(): string | null {
        return this._threadId;
    }

    get turnId(): string | null {
        return this._turnId;
    }

    supportsGoalActions(): boolean {
        return isGoalActionsAvailable();
    }

    setEventHandler(handler: (msg: EventMsg) => void): void {
        this.eventHandler = handler;
    }

    setApprovalHandler(handler: ApprovalHandler): void {
        this.approvalHandler = handler;
    }

    private extractTurnId(params: any): string | null {
        const turnId = params?.turn?.id ?? params?.turnId ?? params?.turn_id ?? null;
        return typeof turnId === 'string' && turnId.length > 0 ? turnId : null;
    }

    private extractTurnStatus(params: any): string | null {
        const status = params?.turn?.status ?? params?.status ?? null;
        return typeof status === 'string' && status.length > 0 ? status : null;
    }

    private notificationThreadId(params: any): string | null {
        return stringOrNull(params?.threadId)
            ?? stringOrNull(params?.thread_id)
            ?? stringOrNull(params?.conversationId)
            ?? stringOrNull(params?.msg?.thread_id)
            ?? stringOrNull(params?.msg?.threadId);
    }

    private isSessionThreadNotification(params: any): boolean {
        const threadId = this.notificationThreadId(params);
        // Older notifications omit thread identity; retain their existing behavior.
        return !threadId || !this._threadId || threadId === this._threadId;
    }

    private rememberItemTurn(key: string, turnId: string | null): void {
        if (!key || !turnId) return;
        this.rawItemTurnIdByKey.delete(key);
        this.rawItemTurnIdByKey.set(key, turnId);
        if (this.rawItemTurnIdByKey.size > 500) {
            const oldest = this.rawItemTurnIdByKey.keys().next().value;
            if (oldest !== undefined) this.rawItemTurnIdByKey.delete(oldest);
        }
    }

    private consumeItemTurn(key: string, explicitTurnId: string | null): string | null {
        const recorded = key ? this.rawItemTurnIdByKey.get(key) ?? null : null;
        if (key) this.rawItemTurnIdByKey.delete(key);
        return explicitTurnId ?? recorded;
    }

    private emitThreadEvent(params: any, event: EventMsg): void {
        const threadId = this.notificationThreadId(params);
        const turnId = stringOrNull(event.turn_id) ?? stringOrNull(event.turnId) ?? this.extractTurnId(params);
        if (threadId && this._threadId && threadId !== this._threadId) {
            this.eventHandler?.({
                ...event,
                agent_thread_id: stringOrNull(event.agent_thread_id) ?? stringOrNull(event.agentThreadId) ?? threadId,
                turn_id: turnId,
            });
            return;
        }
        this.eventHandler?.(turnId ? { ...event, turn_id: turnId } : event);
    }

    private isCurrentTurn(turnId: string | null): boolean {
        const currentTurnId = this.pendingTurnCompletion?.turnId ?? this._turnId;
        return !turnId || !currentTurnId || turnId === currentTurnId;
    }

    private shouldHandleRawNotification(method: string): boolean {
        const isRawNotification = method === 'thread/started'
            || method === 'thread/goal/updated'
            || method === 'thread/goal/cleared'
            || method === 'turn/started'
            || method === 'turn/completed'
            || method === 'thread/status/changed'
            || method === 'thread/tokenUsage/updated'
            || method.startsWith('item/');

        if (!isRawNotification) {
            return false;
        }

        if (this.notificationProtocol === 'legacy') {
            return false;
        }

        if (this.notificationProtocol === 'unknown') {
            this.notificationProtocol = 'raw';
        }

        return true;
    }

    private emitRawTurnCompletion(
        turnId: string | null,
        status: string | null,
        error: unknown,
        source: string,
    ): void {
        // A stale completion must not clear turn state or reach the consumer,
        // even when tryResolvePendingTurn would keep its promise pending.
        if (!this.isCurrentTurn(turnId)) {
            return;
        }
        const aborted = status === 'cancelled' || status === 'canceled' || status === 'aborted' || status === 'interrupted';

        this.tryResolvePendingTurn(aborted, turnId, source);
        this._turnId = null;
        if (!turnId || this.interruptRequestedTurnId === turnId) {
            this.interruptRequestedTurnId = null;
        }

        if (turnId && this.completedTurnIds.has(turnId)) {
            return;
        }
        if (turnId) {
            this.completedTurnIds.add(turnId);
        }

        if (aborted) {
            this.eventHandler?.({
                type: 'turn_aborted',
                thread_id: this._threadId,
                ...(turnId ? { turn_id: turnId } : {}),
                ...(status ? { status } : {}),
                ...(error !== undefined && error !== null ? { error } : {}),
            });
            return;
        }

        this.eventHandler?.({
            type: 'task_complete',
            thread_id: this._threadId,
            ...(turnId ? { turn_id: turnId } : {}),
            ...(status ? { status } : {}),
            ...(error !== undefined && error !== null ? { error } : {}),
        });
    }

    private handleRawNotification(method: string, params: any): boolean {
        if (!this.shouldHandleRawNotification(method)) {
            return false;
        }

        if (method === 'turn/started') {
            const turnId = this.extractTurnId(params);
            if (turnId) {
                this._turnId = turnId;
                if (this.interruptRequestedTurnId && this.interruptRequestedTurnId !== turnId) {
                    this.interruptRequestedTurnId = null;
                }
            }
            this.markPendingTurnStarted(turnId);
            this.eventHandler?.({
                type: 'task_started',
                thread_id: params.threadId,
                ...(turnId ? { turn_id: turnId } : {}),
            });
            return true;
        }

        if (method === 'turn/completed') {
            this.emitRawTurnCompletion(
                this.extractTurnId(params),
                this.extractTurnStatus(params),
                params?.turn?.error ?? params?.error,
                method,
            );
            return true;
        }

        if (method === 'thread/status/changed') {
            const statusType = params?.status?.type;
            if (statusType === 'idle' && this.pendingTurnCompletion) {
                const interrupted = Boolean(
                    this.pendingInterrupt
                    || (this._turnId && this.interruptRequestedTurnId === this._turnId),
                );
                this.emitRawTurnCompletion(this._turnId, interrupted ? 'interrupted' : 'completed', null, method);
            }
            return true;
        }

        if (method === 'thread/goal/updated') {
            const threadId = typeof params?.threadId === 'string'
                ? params.threadId
                : (typeof params?.goal?.threadId === 'string' ? params.goal.threadId : undefined);
            const turnId = typeof params?.turnId === 'string' ? params.turnId : null;
            this.eventHandler?.({
                type: 'thread_goal_updated',
                ...(threadId ? { thread_id: threadId, threadId } : {}),
                ...(turnId ? { turn_id: turnId, turnId } : {}),
                goal: params?.goal,
            });
            return true;
        }

        if (method === 'thread/goal/cleared') {
            const threadId = typeof params?.threadId === 'string' ? params.threadId : undefined;
            this.eventHandler?.({
                type: 'thread_goal_cleared',
                ...(threadId ? { thread_id: threadId, threadId } : {}),
            });
            return true;
        }

        if (method === 'thread/tokenUsage/updated') {
            const tokenUsage = params?.tokenUsage;
            if (tokenUsage && typeof tokenUsage === 'object') {
                this.eventHandler?.({
                    type: 'token_count',
                    ...tokenUsage,
                });
            }
            return true;
        }

        if (['item/agentMessage/delta', 'item/reasoning/textDelta', 'item/reasoning/summaryTextDelta'].includes(method)) {
            if (this.isSessionThreadNotification(params) && this.isCurrentTurn(this.extractTurnId(params))
                && typeof params?.delta === 'string' && params.delta.length > 0) {
                // Timing only: do not duplicate chat text or log every content chunk.
                this.eventHandler?.({ type: 'token_speed_output_delta', kind: method === 'item/agentMessage/delta' ? 'text' : 'reasoning' });
            }
            if (method === 'item/agentMessage/delta' && this.isSessionThreadNotification(params)
                && this.isCurrentTurn(this.extractTurnId(params)) && typeof params?.delta === 'string' && params.delta.length > 0) {
                this.eventHandler?.({ type: 'agent_message_delta', delta: params.delta, item_id: params.itemId,
                    thread_id: params.threadId, turn_id: this.extractTurnId(params) });
            }
            return true;
        }

        const item = params?.item;
        if (!item || typeof item !== 'object') {
            return method.startsWith('item/');
        }
        const emitItemEvent = (event: EventMsg) => this.emitThreadEvent(params, event);

        if (method === 'item/started' && item.type === 'commandExecution') {
            const itemId = typeof item.id === 'string' ? item.id : '';
            // Scoped the same way as the approval request for this item, so
            // the app can attach the permission card to the tool call.
            const callId = itemId ? formatScopedItemKey(stringOrNull(params?.threadId) ?? this._threadId, itemId) : '';
            const turnId = this.extractTurnId(params) ?? (this.isSessionThreadNotification(params) ? this._turnId : null);
            this.rememberItemTurn(callId, turnId);
            emitItemEvent({
                type: 'exec_command_begin',
                call_id: callId,
                callId,
                ...(turnId ? { turn_id: turnId } : {}),
                command: item.command,
                cwd: item.cwd,
                description: item.command,
            });
            return true;
        }

        if (method === 'item/completed' && item.type === 'commandExecution') {
            const itemId = typeof item.id === 'string' ? item.id : '';
            const callId = itemId ? formatScopedItemKey(stringOrNull(params?.threadId) ?? this._threadId, itemId) : '';
            const turnId = this.consumeItemTurn(callId, this.extractTurnId(params));
            emitItemEvent({
                type: 'exec_command_end',
                call_id: callId,
                callId,
                ...(turnId ? { turn_id: turnId } : {}),
                output: item.aggregatedOutput ?? '',
                exit_code: item.exitCode ?? null,
                duration_ms: item.durationMs ?? null,
                status: item.status,
                cwd: item.cwd,
                command: item.command,
            });
            return true;
        }

        if (item.type === 'fileChange') {
            const itemId = typeof item.id === 'string' ? item.id : '';
            const threadId = stringOrNull(params?.threadId) ?? this._threadId;
            const itemKey = itemId ? formatScopedItemKey(threadId, itemId) : '';
            const changes = normalizeRawFileChangeList(item.changes);

            if (itemId && changes) {
                this.rawFileChangesByItemId.set(itemKey, changes);
            }

            if (method === 'item/started') {
                const turnId = this.extractTurnId(params) ?? (this.isSessionThreadNotification(params) ? this._turnId : null);
                this.rememberItemTurn(itemKey, turnId);
                emitItemEvent({
                    type: 'patch_apply_begin',
                    call_id: itemKey,
                    callId: itemKey,
                    ...(turnId ? { turn_id: turnId } : {}),
                    changes: changes ?? {},
                });
                return true;
            }

            if (method === 'item/completed') {
                const turnId = this.consumeItemTurn(itemKey, this.extractTurnId(params));
                emitItemEvent({
                    type: 'patch_apply_end',
                    call_id: itemKey,
                    callId: itemKey,
                    ...(turnId ? { turn_id: turnId } : {}),
                    status: item.status,
                });

                if (itemId && (item.status === 'completed' || item.status === 'failed' || item.status === 'declined')) {
                    this.rawFileChangesByItemId.delete(itemKey);
                }
                return true;
            }
        }

        if (item.type === 'collabAgentToolCall') {
            const callId = typeof item.id === 'string' ? item.id : '';
            const payload = {
                call_id: callId,
                callId,
                tool: item.tool,
                status: item.status,
                sender_thread_id: item.senderThreadId,
                senderThreadId: item.senderThreadId,
                receiver_thread_ids: item.receiverThreadIds,
                receiverThreadIds: item.receiverThreadIds,
                prompt: item.prompt,
                model: item.model,
                reasoning_effort: item.reasoningEffort,
                reasoningEffort: item.reasoningEffort,
                agents_states: item.agentsStates,
                agentsStates: item.agentsStates,
            };

            if (method === 'item/started') {
                const turnId = this.extractTurnId(params) ?? (this.isSessionThreadNotification(params) ? this._turnId : null);
                this.rememberItemTurn(callId, turnId);
                emitItemEvent({
                    type: 'collab_agent_begin',
                    ...(turnId ? { turn_id: turnId } : {}),
                    ...payload,
                });
                return true;
            }

            if (method === 'item/completed') {
                const turnId = this.consumeItemTurn(callId, this.extractTurnId(params));
                emitItemEvent({
                    type: 'collab_agent_end',
                    ...(turnId ? { turn_id: turnId } : {}),
                    ...payload,
                });
                return true;
            }
        }

        if (item.type === 'subAgentActivity') {
            if (method === 'item/started' || method === 'item/completed') {
                const itemId = typeof item.id === 'string' ? item.id : '';
                const threadId = stringOrNull(params?.threadId);
                const itemKey = itemId ? formatScopedItemKey(threadId, itemId) : '';
                const signature = [
                    String(item.kind ?? ''),
                    String(item.agentThreadId ?? ''),
                    String(item.agentPath ?? ''),
                ].join('\0');
                const seenSignatures = itemKey
                    ? this.rawSubagentActivitySignaturesByItemId.get(itemKey)
                    : undefined;
                if (seenSignatures?.has(signature)) {
                    return true;
                }
                if (itemKey) {
                    const signatures = seenSignatures ?? new Set<string>();
                    signatures.add(signature);
                    this.rawSubagentActivitySignaturesByItemId.set(itemKey, signatures);
                }
                emitItemEvent({
                    type: 'subagent_activity',
                    item_id: item.id,
                    kind: item.kind,
                    agent_thread_id: item.agentThreadId,
                    agentThreadId: item.agentThreadId,
                    agent_path: item.agentPath,
                    agentPath: item.agentPath,
                });
            }
            return true;
        }

        if (method === 'item/completed' && item.type === 'agentMessage') {
            const text = typeof item.text === 'string' ? item.text : '';
            if (text.length > 0) {
                emitItemEvent({
                    type: 'agent_message',
                    message: text,
                    item_id: item.id,
                    phase: item.phase,
                    delivery: item.delivery,
                    questions: item.questions,
                    thread_id: params.threadId,
                    turn_id: this.extractTurnId(params),
                });
            }

            // Completing a message (including final_answer) does not end the turn:
            // Codex can consume steering input and continue under the same turn ID.
            // Only turn lifecycle notifications may clear the active turn.
            return true;
        }

        if ((method === 'item/started' || method === 'item/completed') && item.type === 'mcpToolCall') {
            const itemId = typeof item.id === 'string' ? item.id : '';
            const callId = itemId
                ? formatScopedItemKey(stringOrNull(params?.threadId) ?? this._threadId, itemId)
                : '';
            const turnId = method === 'item/started'
                ? (this.extractTurnId(params) ?? (this.isSessionThreadNotification(params) ? this._turnId : null))
                : this.consumeItemTurn(callId, this.extractTurnId(params));
            if (method === 'item/started') this.rememberItemTurn(callId, turnId);
            // Legacy MCP event names keep the structured result intact for the
            // session mapper, and token speed recognizes their begin/end pair.
            emitItemEvent({
                type: method === 'item/started' ? 'mcp_tool_call_begin' : 'mcp_tool_call_end',
                call_id: callId,
                callId,
                ...(turnId ? { turn_id: turnId } : {}),
                server: item.server,
                tool: item.tool,
                arguments: item.arguments,
                result: item.result,
                error: item.error,
                status: item.status,
            });
            return true;
        }

        if (method === 'item/started' || method === 'item/completed') {
            // Native tools and compaction have paired execution boundaries,
            // even when they have no UI mapping here. Exclude their duration
            // and let the next measured request recover after they finish.
            if (['dynamicToolCall', 'webSearch', 'imageGeneration',
                'imageView', 'sleep', 'contextCompaction'].includes(item.type)) {
                const itemId = typeof item.id === 'string' ? item.id : '';
                emitItemEvent({
                    type: method === 'item/started' ? 'token_speed_tool_begin' : 'token_speed_tool_end',
                    call_id: itemId ? formatScopedItemKey(stringOrNull(params?.threadId) ?? this._threadId, itemId) : '',
                });
            } else if (!['agentMessage', 'reasoning', 'userMessage'].includes(item.type)) {
                emitItemEvent({ type: 'token_speed_unknown_activity' });
            }
        }

        return method.startsWith('item/');
    }

    // ─── Lifecycle ──────────────────────────────────────────────

    async connect(): Promise<void> {
        if (this.connected) return;

        if (!isAppServerAvailable()) {
            throw new Error(
                'Codex CLI 0.153.0 or newer is required\n\n' +
                'Please install or update Codex CLI using one of these methods:\n\n' +
                'Option 1 - npm (recommended):\n  npm install -g @openai/codex\n\n' +
                'Option 2 - Homebrew (macOS):\n  brew install --cask codex\n\n' +
                'Alternatively, use Claude Code:\n  happy claude',
            );
        }

        let command = this.host?.executable ?? 'codex';
        let args = [...(this.host?.args ?? []), 'app-server', '--listen', 'stdio://'];
        this.sandboxEnabled = false;

        if (this.sandboxConfig?.enabled && process.platform !== 'win32') {
            try {
                this.sandboxCleanup = await initializeSandbox(this.sandboxConfig, process.cwd());
                const wrapped = await wrapForMcpTransport('codex', ['app-server', '--listen', 'stdio://']);
                command = wrapped.command;
                args = wrapped.args;
                this.sandboxEnabled = true;
                logger.info(`[CodexAppServer] Sandbox enabled`);
            } catch (error) {
                logger.warn('[CodexAppServer] Failed to initialize sandbox; continuing without.', error);
                this.sandboxCleanup = null;
            }
        }

        // Build env — same filtering as the old MCP client
        const env: Record<string, string> = {};
        for (const [key, value] of Object.entries(process.env)) {
            if (typeof value === 'string') env[key] = value;
        }
        // Mute noisy rollout list logging
        const filter = 'codex_core::rollout::list=off';
        if (!env.RUST_LOG) {
            env.RUST_LOG = filter;
        } else if (!env.RUST_LOG.includes('codex_core::rollout::list=')) {
            env.RUST_LOG += `,${filter}`;
        }
        if (this.sandboxEnabled) {
            env.CODEX_SANDBOX = 'seatbelt';
        }

        logger.debug(`[CodexAppServer] Spawning: ${command} ${args.join(' ')}`);

        const epoch = ++this.processEpoch;
        // Use cross-spawn so npm-installed wrappers (codex.cmd / codex.ps1) resolve on Windows.
        // Native child_process.spawn fails with ENOENT for .cmd shims (issues #980, #1016).
        const proc = crossSpawn(command, args, {
            stdio: ['pipe', 'pipe', 'pipe'],
            env: { ...env, ...this.host?.env, ...this.modelDiagnostics?.env },
            ...(this.host?.cwd ? { cwd: this.host.cwd } : {}),
            windowsHide: true,
        });
        this.process = proc;
        this.processClosed = new Promise(resolve => proc.once('close', resolve));

        proc.on('error', (err) => {
            logger.debug('[CodexAppServer] Process error:', err);
        });

        let stdoutDrained: Promise<void> | undefined;
        proc.on('exit', (code, signal) => {
            logger.debug(`[CodexAppServer] Process exited: code=${code} signal=${signal}`);
            // Ignore stale process exits from prior generations during reconnect.
            if (this.process !== proc || this.processEpoch !== epoch) {
                logger.debug('[CodexAppServer] Ignoring stale process exit');
                return;
            }
            this.connected = false;
            this.modelDiagnostics?.stop();
            this.host?.onExit?.();
            const finishExit = () => {
            if (this.process !== proc || this.processEpoch !== epoch) return;
                this.clearUserInputs();
                // Reject all pending requests
                for (const [id, req] of this.pending) {
                    if (req.epoch !== epoch) continue;
                    req.reject(new Error(`Codex process exited (code=${code}) while waiting for ${req.method}`));
                    this.pending.delete(id);
                }
                // An unexpected exit is a failed turn, not a user cancellation.
                if (this.pendingTurnCompletion) {
                    const turnId = this.pendingTurnCompletion.turnId ?? this._turnId;
                    if (turnId) this.completedTurnIds.add(turnId);
                    this.eventHandler?.({
                        type: 'turn_aborted', status: 'failed',
                        ...(turnId ? { turn_id: turnId } : {}),
                        error: { message: `Codex process exited (code=${code}, signal=${signal})`, codexErrorInfo: 'transportError' },
                    });
                    this._turnId = null;
                }
                // Keep the aborted return value for callers; the event carries the reason.
                this.resolvePendingTurn(true);
            };
            // exit may precede stdout EOF. Hosted's asynchronous consumer must
            // apply buffered responses/terminal frames before aborting anything
            // genuinely unresolved. Recheck identity after draining too.
            if (stdoutDrained) void stdoutDrained.then(finishExit).catch(error => logger.warn('[CodexAppServer] Hosted exit finalization failed', error));
            else finishExit();
        });

        if ((this.modelDiagnostics || this.host?.onStderrLine) && proc.stderr) {
            createInterface({ input: proc.stderr }).on('line', line => {
                if (this.process !== proc || this.processEpoch !== epoch) return;
                this.modelDiagnostics?.stderr(line);
                this.host?.onStderrLine?.(line);
            });
        } else {
            proc.stderr?.on('data', (chunk: Buffer) => {
                if (this.process !== proc || this.processEpoch !== epoch) return;
                const text = chunk.toString().trim();
                if (text) logger.debug(`[CodexAppServer:stderr] ${text}`);
            });
        }

        // Parse newline-delimited JSON from stdout
        this.readline = createInterface({ input: proc.stdout! });
        const consumeLine = (line: string) => {
            if (this.process !== proc || this.processEpoch !== epoch) return;
            this.handleLine(line, epoch);
        };
        if (this.host?.notificationTransaction) {
            // Hosted commits can be expensive. Consume with readline's bounded
            // async iterator (which pauses its input at the high-water mark),
            // yielding I/O between frames instead of blocking ACKs behind an
            // entire stdout buffer. Each frame remains synchronously durable.
            const lines = this.readline;
            stdoutDrained = (async () => {
                for await (const line of lines) {
                    if (this.process !== proc || this.processEpoch !== epoch) break;
                    consumeLine(line);
                    await new Promise<void>(resolve => setImmediate(resolve));
                }
            })().catch(error => {
                logger.warn('[CodexAppServer] Hosted notification consumer failed', error);
                if (this.process === proc && this.processEpoch === epoch) this.host?.onExit?.();
            });
        } else this.readline.on('line', consumeLine);

        // Perform initialize handshake
        const initParams: InitializeParams = {
            clientInfo: {
                name: 'happy-codex',
                title: 'Happy Codex Client',
                version: packageJson.version,
            },
            capabilities: {
                experimentalApi: true,
            },
        };
        const init = await this.request('initialize', initParams) as { userAgent?: string };
        const version = init?.userAgent?.match(/\/(\d+)\.(\d+)\.(\d+)\b/);
        this.turnSpeedProtocol = !!version && (+version[1] > 0 || +version[2] > 177 || (+version[2] === 177 && +version[3] >= 4));
        this.threadProvider = undefined;
        this.speedReceipt = undefined;
        this.providerSupportsSpeed = false;
        this.notify('initialized');
        this.connected = true;
        if (this.turnSpeedProtocol) {
            const provider = this.host?.config?.model_provider;
            if (provider) {
                this.providerSupportsSpeed = provider === 'openai' && !this.host?.config?.openai_base_url && !this.host?.config?.['model_providers.openai.base_url'];
            } else {
                // Read only the effective provider once per connection, including profile overrides.
                const reply = await this.request('config/read', {}, 5000).catch(() => null) as
                    { config?: { model_provider?: string; openai_base_url?: string } } | null;
                const config = reply?.config;
                this.providerSupportsSpeed = !!config && (!config.model_provider || config.model_provider === 'openai')
                    && !config.openai_base_url && !process.env.OPENAI_BASE_URL;
            }
        }
        logger.debug('[CodexAppServer] Connected and initialized');
    }

    private async disconnectInternal(opts?: { preserveThreadState?: boolean; waitForExit?: boolean }): Promise<void> {
        if (!this.connected && !this.process) return;

        const proc = this.process;
        const pid = proc?.pid;
        const epoch = this.processEpoch;
        logger.debug(`[CodexAppServer] Disconnecting; pid=${pid ?? 'none'}`);

        this.modelDiagnostics?.stop();
        this.readline?.close();
        this.readline = null;

        const drained = opts?.waitForExit ? this.processClosed : null;
        try {
            proc?.stdin?.end();
            if (opts?.waitForExit) proc?.stdout?.resume();
            else proc?.kill('SIGTERM');
        } catch { /* ignore */ }

        // Force kill after 2s (unref so timer doesn't block process exit)
        if (proc && pid && !opts?.waitForExit) {
            const killTimer = setTimeout(() => {
                if (proc.exitCode !== null || proc.signalCode !== null) return;
                try { proc.kill('SIGKILL'); } catch { /* already dead */ }
            }, 2000);
            killTimer.unref();
        }

        this.process = null;
        this.processClosed = null;
        this.connected = false;
        this.clearUserInputs();
        this._turnId = null;
        this.notificationProtocol = 'unknown';
        this.completedTurnIds.clear();
        if (!opts?.preserveThreadState) {
            this._threadId = null;
            this.threadDefaults = null;
        }

        // Fail in-flight requests from this process generation.
        for (const [id, req] of this.pending) {
            if (req.epoch !== epoch) continue;
            req.reject(new Error(`Codex process disconnected while waiting for ${req.method}`));
            this.pending.delete(id);
        }

        // Resolve pending turn completion (treat as abort)
        this.resolvePendingTurn(true);

        if (this.sandboxCleanup) {
            try { await this.sandboxCleanup(); } catch { /* ignore */ }
            this.sandboxCleanup = null;
        }
        this.sandboxEnabled = false;

        if (drained && proc) {
            const waitForClose = async () => {
                let timer: ReturnType<typeof setTimeout> | undefined;
                try {
                    return await Promise.race([drained.then(() => true),
                        new Promise<false>(resolve => { timer = setTimeout(() => resolve(false), 2000); })]);
                } finally { clearTimeout(timer); }
            };
            // Give stdio EOF a chance to drain the app-server's own MCP children first.
            for (const signal of ['SIGTERM', 'SIGKILL'] as const) {
                if (await waitForClose()) break;
                if (proc.exitCode === null && proc.signalCode === null) proc.kill(signal);
            }
            if (!await waitForClose()) throw new Error('hosted_native_stop_unconfirmed');
        }
        logger.debug('[CodexAppServer] Disconnected');
    }

    async disconnect(options?: { waitForExit?: boolean }): Promise<void> {
        await this.disconnectInternal(options);
    }

    async listModels(params: { cursor?: string; limit?: number } = {}): Promise<unknown> {
        return this.request('model/list', params, 10_000);
    }

    private buildThreadConfig(mcpServers?: Record<string, unknown>): Record<string, unknown> | null {
        return this.host?.config || mcpServers ? { ...this.host?.config, ...(mcpServers ? { mcp_servers: mcpServers } : {}) } : null;
    }

    private rememberThreadDefaults(opts: {
        model?: string;
        cwd?: string;
        approvalPolicy?: ApprovalPolicy;
        sandbox?: SandboxMode;
        mcpServers?: Record<string, unknown>;
    }): void {
        this.threadDefaults = {
            model: opts.model,
            cwd: opts.cwd,
            approvalPolicy: opts.approvalPolicy,
            sandbox: opts.sandbox,
            mcpServers: opts.mcpServers,
        };
    }

    // ─── Thread management ──────────────────────────────────────

    async startThread(opts: {
        model?: string;
        cwd?: string;
        approvalPolicy?: ApprovalPolicy;
        sandbox?: SandboxMode;
        mcpServers?: Record<string, unknown>;
        developerInstructions?: string;
    }): Promise<{ threadId: string; model: string; effort?: ReasoningEffort }> {
        const params: NewConversationParams = {
            model: opts.model ?? null,
            modelProvider: null,
            profile: null,
            cwd: opts.cwd ?? process.cwd(),
            approvalPolicy: opts.approvalPolicy ?? null,
            sandbox: opts.sandbox ?? null,
            config: this.buildThreadConfig(opts.mcpServers),
            baseInstructions: null,
            developerInstructions: opts.developerInstructions ?? this.host?.instructions ?? null,
            compactPrompt: null,
            includeApplyPatchTool: this.host?.disableApplyPatch ? false : null,
            experimentalRawEvents: false,
            persistExtendedHistory: true,
        };

        const result = await this.request('thread/start', params) as NewConversationResponse;
        this._threadId = result.thread.id;
        this._turnId = null;
        this.rawSubagentActivitySignaturesByItemId.clear();
        this.threadProvider = result.modelProvider;
        this.rememberThreadDefaults(opts);
        logger.debug('[CodexAppServer] Thread started:', this._threadId);
        return { threadId: result.thread.id, model: result.model, ...(result.reasoningEffort && { effort: result.reasoningEffort }) };
    }

    async resumeThread(opts?: {
        threadId?: string;
        model?: string;
        cwd?: string;
        approvalPolicy?: ApprovalPolicy;
        sandbox?: SandboxMode;
        mcpServers?: Record<string, unknown>;
    }): Promise<{ threadId: string; model: string; effort?: ReasoningEffort }> {
        const threadId = opts?.threadId ?? this._threadId;
        if (!threadId) {
            throw new Error('No thread available to resume.');
        }

        const defaults = this.threadDefaults ?? {};
        const params: ResumeConversationParams = {
            threadId,
            ...(this.host?.excludeResumeTurns ? { excludeTurns: true } : {}),
            model: opts?.model ?? defaults.model ?? null,
            modelProvider: null,
            cwd: opts?.cwd ?? defaults.cwd ?? process.cwd(),
            approvalPolicy: opts?.approvalPolicy ?? defaults.approvalPolicy ?? null,
            sandbox: opts?.sandbox ?? defaults.sandbox ?? null,
            config: this.buildThreadConfig(opts?.mcpServers ?? defaults.mcpServers),
            baseInstructions: null,
            developerInstructions: this.host?.instructions ?? null,
            persistExtendedHistory: true,
        };

        const epoch = this.processEpoch;
        const result = await this.request('thread/resume', params) as ResumeConversationResponse;
        if (this.processEpoch !== epoch || !this.connected) throw Error('codex_resume_disconnected');
        if (result?.thread?.id !== threadId) {
            await this.disconnect({ waitForExit: true });
            throw Error('hosted_mcp_thread_mismatch');
        }
        this._threadId = threadId;
        this._turnId = null;
        this.rawSubagentActivitySignaturesByItemId.clear();
        this.rememberThreadDefaults({
            model: opts?.model ?? defaults.model,
            cwd: opts?.cwd ?? defaults.cwd,
            approvalPolicy: opts?.approvalPolicy ?? defaults.approvalPolicy,
            sandbox: opts?.sandbox ?? defaults.sandbox,
            mcpServers: opts?.mcpServers ?? defaults.mcpServers,
        });
        this.threadProvider = result.modelProvider;
        logger.debug('[CodexAppServer] Thread resumed:', this._threadId);
        return { threadId: result.thread.id, model: result.model, ...(result.reasoningEffort && { effort: result.reasoningEffort }) };
    }

    async forkThread(opts: {
        threadId: string;
        model?: string;
        cwd?: string;
        approvalPolicy?: ApprovalPolicy;
        sandbox?: SandboxMode;
        mcpServers?: Record<string, unknown>;
    }): Promise<{ threadId: string; model: string; thread: Thread }> {
        const defaults = this.threadDefaults ?? {};
        const params: ForkConversationParams = {
            threadId: opts.threadId,
            model: opts.model ?? defaults.model ?? null,
            modelProvider: null,
            cwd: opts.cwd ?? defaults.cwd ?? process.cwd(),
            approvalPolicy: opts.approvalPolicy ?? defaults.approvalPolicy ?? null,
            sandbox: opts.sandbox ?? defaults.sandbox ?? null,
            config: this.buildThreadConfig(opts.mcpServers ?? defaults.mcpServers),
            baseInstructions: null,
            developerInstructions: this.host?.instructions ?? null,
            ephemeral: false,
            threadSource: null,
        };

        const result = await this.request('thread/fork', params) as ForkConversationResponse;
        this.threadProvider = result.modelProvider;
        this._threadId = result.thread.id;
        this._turnId = null;
        this.rememberThreadDefaults({
            model: opts.model ?? defaults.model,
            cwd: opts.cwd ?? defaults.cwd,
            approvalPolicy: opts.approvalPolicy ?? defaults.approvalPolicy,
            sandbox: opts.sandbox ?? defaults.sandbox,
            mcpServers: opts.mcpServers ?? defaults.mcpServers,
        });
        logger.debug('[CodexAppServer] Thread forked:', opts.threadId, '->', this._threadId);
        return { threadId: result.thread.id, model: result.model, thread: result.thread };
    }

    async listThreads(opts: ListThreadsParams = {}): Promise<ListThreadsResponse> {
        return await this.request('thread/list', opts) as ListThreadsResponse;
    }

    async readThread(opts: {
        threadId: string;
        includeTurns?: boolean;
        timeoutMs?: number;
    }): Promise<ReadConversationResponse> {
        const params: ReadConversationParams = {
            threadId: opts.threadId,
            includeTurns: opts.includeTurns ?? true,
        };
        const result = await this.request('thread/read', params, opts.timeoutMs) as ReadConversationResponse;
        if (result?.thread?.id !== opts.threadId) throw Error('codex_thread_read_mismatch');
        return result;
    }

    async readSleepReadyThread(threadId: string, checkProcesses?: () => Promise<ProcessProbe>, onActive?: () => void): Promise<Thread | null> {
        const transport = this.process;
        const timeoutMs = 5_000;
        const readIdleThread = async (id: string): Promise<Thread | null> => {
            const [read, goal, terminals] = await Promise.all([
                this.request('thread/read', { threadId: id, includeTurns: false }, timeoutMs) as Promise<ReadConversationResponse>,
                this.request('thread/goal/get', { threadId: id }, timeoutMs) as Promise<{ goal?: ThreadGoal | null }>,
                this.request('thread/backgroundTerminals/list', { threadId: id }, timeoutMs) as Promise<{ data: unknown[]; nextCursor?: string | null }>,
            ]);
            if (read.thread?.id === id && (read.thread.status?.type === 'active'
                || (goal.goal?.threadId === id && goal.goal.status === 'active')
                || (Array.isArray(terminals.data) && terminals.data.length > 0))) onActive?.();
            if (read.thread?.id !== id || read.thread.status?.type !== 'idle'
                || (goal.goal !== null && (goal.goal?.status !== 'complete' || goal.goal.threadId !== id))
                || !Array.isArray(terminals.data) || terminals.data.length !== 0 || terminals.nextCursor != null) return null;
            return read.thread;
        };

        const [thread, loaded] = await Promise.all([
            readIdleThread(threadId),
            this.request('thread/loaded/list', {}, timeoutMs) as Promise<{ data: string[]; nextCursor?: string | null }>,
        ]);
        if (!thread || thread.forkedFromId || thread.parentThreadId || thread.attachedToThreadId
            || !Array.isArray(loaded.data) || !loaded.data.includes(threadId) || loaded.nextCursor != null) return null;

        // Child threads can outlive the parent turn, including their terminals.
        const children = await Promise.all(loaded.data.filter(id => id !== threadId).map(readIdleThread));
        if (children.some(child => !child)) return null;
        const processes = await checkProcesses?.();
        if (processes && !processes.idle) return null;
        if (!this.connected || this.process !== transport || this._threadId !== threadId || this._turnId || this.pendingTurnCompletion
            || this.pendingInterrupt || this.pendingApprovalCallIds.size > 0 || this.pendingUserInputIds.size > 0) return null;
        return thread;
    }

    get transportPID(): number | undefined {
        const transport = this.process;
        return transport && transport.exitCode === null && transport.signalCode === null ? transport.pid : undefined;
    }

    async rollbackThread(opts: {
        threadId: string;
        numTurns: number;
    }): Promise<RollbackConversationResponse> {
        const params: RollbackConversationParams = {
            threadId: opts.threadId,
            numTurns: opts.numTurns,
        };
        return await this.request('thread/rollback', params) as RollbackConversationResponse;
    }

    async injectItems(opts: {
        threadId: string;
        items: unknown[];
    }): Promise<InjectItemsResponse> {
        const params: InjectItemsParams = {
            threadId: opts.threadId,
            items: opts.items,
        };
        return await this.request('thread/inject_items', params) as InjectItemsResponse;
    }

    async setGoal(opts: {
        threadId: string;
        objective: string;
        status?: ThreadGoalSetParams['status'];
        tokenBudget?: number | null;
    }): Promise<ThreadGoalSetResponse> {
        const params: ThreadGoalSetParams = {
            threadId: opts.threadId,
            objective: opts.objective,
            ...(opts.status !== undefined ? { status: opts.status } : {}),
            ...(opts.tokenBudget !== undefined ? { tokenBudget: opts.tokenBudget } : {}),
        };
        return await this.request('thread/goal/set', params) as ThreadGoalSetResponse;
    }

    async clearGoal(opts: {
        threadId: string;
    }): Promise<ThreadGoalClearResponse> {
        const params: ThreadGoalClearParams = {
            threadId: opts.threadId,
        };
        return await this.request('thread/goal/clear', params) as ThreadGoalClearResponse;
    }

    async reconnectAndResumeThread(threadId = this._threadId): Promise<boolean> {
        await this.disconnectInternal({ preserveThreadState: !!threadId });
        this._threadId = null;
        if (!threadId) return false;
        try {
            await this.connect();
            await this.resumeThread({ threadId });
            return true;
        } catch (error) {
            logger.warn('[CodexAppServer] Failed to resume thread after reconnect', error);
            await this.disconnect({ waitForExit: true });
            return false;
        }
    }

    // ─── Turn management ────────────────────────────────────────

    /** Default grace period after interrupt before forcing a restart (ms). */
    private static readonly ABORT_GRACE_MS = 3_000;

    private hasPendingTurnCompletion(): boolean {
        return this.pendingTurnCompletion !== null;
    }

    private resolvePendingTurn(aborted: boolean): void {
        if (!this.pendingTurnCompletion) return;
        this.pendingTurnCompletion.resolve(aborted);
        this.pendingTurnCompletion = null;
    }

    private markPendingTurnStarted(turnId?: string | null): void {
        if (!this.pendingTurnCompletion) return;
        if (turnId) {
            this.pendingTurnCompletion.turnId = turnId;
        }
    }

    private tryResolvePendingTurn(aborted: boolean, turnId: string | null, source: string): void {
        const pending = this.pendingTurnCompletion;
        if (!pending) return;

        // Guard against stale completion notifications from a *different* turn.
        // We use turn ID matching instead of the `started` flag because Codex
        // can skip the turn/started notification entirely for fast turns,
        // which would cause us to discard a valid turn/completed and hang forever.
        if (pending.turnId && turnId && pending.turnId !== turnId) {
            logger.debug(
                `[CodexAppServer] Ignoring ${source} for turn ${turnId}; awaiting ${pending.turnId}`,
            );
            return;
        }

        this.resolvePendingTurn(aborted);
    }

    private async waitForTurnCompletion(timeoutMs: number): Promise<boolean> {
        if (!this.hasPendingTurnCompletion()) {
            return true;
        }

        const deadline = Date.now() + Math.max(0, timeoutMs);
        while (this.hasPendingTurnCompletion()) {
            if (Date.now() >= deadline) {
                return false;
            }
            await new Promise((resolve) => setTimeout(resolve, 25));
        }
        return true;
    }

    /**
     * Request turn interruption and optionally force-restart the app-server if
     * the turn does not settle within a short grace period.
     */
    async abortTurnWithFallback(opts?: {
        gracePeriodMs?: number;
        forceRestartOnTimeout?: boolean;
    }): Promise<{ hadActiveTurn: boolean; aborted: boolean; forcedRestart: boolean; resumedThread: boolean }> {
        const hadActiveTurn = this.hasPendingTurnCompletion();

        // No active turn pending in this client call-site.
        if (!hadActiveTurn) {
            return { hadActiveTurn: false, aborted: false, forcedRestart: false, resumedThread: false };
        }

        const gracePeriodMs = opts?.gracePeriodMs ?? CodexAppServerClient.ABORT_GRACE_MS;
        // Best-effort interrupt request first, but do not block the fallback on
        // the interrupt RPC itself. Codex can stop emitting responses while a
        // tool/subagent/MCP call is wedged, and in that case the restart fallback
        // is the mechanism that actually makes Stop Execution reliable.
        void this.interruptTurn({ timeoutMs: Math.max(1, gracePeriodMs) });

        const settled = await this.waitForTurnCompletion(gracePeriodMs);
        if (settled) {
            return { hadActiveTurn: true, aborted: true, forcedRestart: false, resumedThread: false };
        }

        const shouldForceRestart = opts?.forceRestartOnTimeout ?? true;
        if (!shouldForceRestart) {
            return { hadActiveTurn: true, aborted: false, forcedRestart: false, resumedThread: false };
        }

        logger.warn(`[CodexAppServer] interrupt did not settle turn in ${gracePeriodMs}ms; force-restarting app-server`);
        const pendingTurnId = this.pendingTurnCompletion?.turnId ?? this._turnId;
        if (this.pendingTurnCompletion) {
            this.eventHandler?.({
                type: 'turn_aborted',
                reason: 'interrupted',
                ...(pendingTurnId ? { turn_id: pendingTurnId } : {}),
                forced_restart: true,
            });
        }
        const resumedThread = await this.reconnectAndResumeThread();
        return { hadActiveTurn: true, aborted: true, forcedRestart: true, resumedThread };
    }

    /**
     * Send a user turn and wait for it to complete.
     * Returns when task_complete or turn_aborted is received.
     */
    async sendTurn(prompt: string, opts?: {
        model?: string;
        cwd?: string;
        approvalPolicy?: ApprovalPolicy;
        sandbox?: SandboxMode;
        effort?: ReasoningEffort;
        speed?: 'standard' | 'fast';
        onSpeedSent?: (receipt: SpeedReceipt) => void;
        developerInstructions?: string;
        extraInputItems?: InputItem[];
        beforeStart?: (threadId: string | null) => void;
        onAcceptedTurnId?: (turnId: string) => void;
    }): Promise<void> {
        const extraInputItems = opts?.extraInputItems ?? [];
        const input: InputItem[] = [];
        if (prompt.length > 0 || extraInputItems.length === 0) {
            input.push({ type: 'text', text: prompt });
        }
        input.push(...extraInputItems);

        // Build params — only include optional fields when set (server uses thread defaults otherwise)
        const params: Record<string, unknown> = {
            threadId: this._threadId,
            input,
        };
        if (opts?.cwd) params.cwd = opts.cwd;
        if (opts?.approvalPolicy) params.approvalPolicy = opts.approvalPolicy;
        if (opts?.model) params.model = opts.model;
        if (opts?.effort) params.effort = opts.effort;
        if (opts?.speed && !this.turnSpeedProtocol) throw new CodexTurnSpeedError('当前 Codex 版本不支持单轮速度，请升级后重试');
        if (opts?.speed === 'fast' && !this.supportsTurnSpeed) throw new CodexTurnSpeedError('当前服务商未确认支持 Fast，请切换标准速度');
        const sent = opts?.speed === 'fast' ? 'priority' : 'default';
        // Never mutate the thread's tier, including on resume and model switches.
        if (this.turnSpeedProtocol) params.serviceTierForTurn = sent;
        if (opts?.developerInstructions !== undefined) {
            // Thread resume can retain the original rollout's instruction. The
            // per-turn override applies the saved instruction on the same thread.
            const model = opts.model ?? this.threadDefaults?.model;
            if (!model) throw new Error('developer_instructions_model_required');
            params.collaborationMode = { mode: 'default', settings: {
                model, reasoning_effort: opts.effort ?? null, developer_instructions: opts.developerInstructions,
            } };
        }

        // Map sandbox mode to the camelCase policy format the server expects
        if (opts?.sandbox) {
            switch (opts.sandbox) {
                case 'workspace-write':
                    params.sandboxPolicy = { type: 'workspaceWrite' };
                    break;
                case 'danger-full-access':
                    params.sandboxPolicy = { type: 'dangerFullAccess' };
                    break;
                case 'read-only':
                    params.sandboxPolicy = { type: 'readOnly' };
                    break;
            }
        }

        // turn/start returns immediately; turn completes via events.
        // We don't await completion here — the caller's event handler
        // tracks task_complete / turn_aborted.
        // Pending interrupts may have replaced the transport while this turn waited.
        opts?.beforeStart?.(this.connected && this.process?.stdin?.writable ? this._threadId : null);
        if (!this._threadId) throw new Error('No active thread. Call startThread first.');
        const result = await this.request('turn/start', params) as { turn?: { id?: string | null } };
        const turnId = result?.turn?.id;
        if (typeof turnId === 'string' && turnId.length > 0) {
            if (!this.completedTurnIds.has(turnId)) {
                this._turnId = turnId;
            }
            if (this.pendingTurnCompletion) {
                this.pendingTurnCompletion.turnId = turnId;
            }
            if (this.turnSpeedProtocol && opts?.onSpeedSent) {
                const receipt: SpeedReceipt = { turnId, requested: opts.speed ?? 'standard', sent };
                this.speedReceipt = { thread: this._threadId, receipt, report: opts.onSpeedSent };
                opts.onSpeedSent(receipt);
            }
            opts?.onAcceptedTurnId?.(turnId);
        }
    }

    /**
     * Send a user turn and wait for it to complete (task_complete or turn_aborted).
     * Returns { aborted: true } if the turn was aborted (user cancel, permission reject, etc.).
     */
    async sendTurnAndWait(prompt: string, opts?: {
        model?: string;
        cwd?: string;
        approvalPolicy?: ApprovalPolicy;
        sandbox?: SandboxMode;
        effort?: ReasoningEffort;
        speed?: 'standard' | 'fast';
        onSpeedSent?: (receipt: SpeedReceipt) => void;
        developerInstructions?: string;
        extraInputItems?: InputItem[];
        beforeStart?: (threadId: string | null) => void;
        onAcceptedTurnId?: (turnId: string) => void;
    }): Promise<{ aborted: boolean }> {
        // Wait for any in-flight interruptTurn() to complete before starting a new
        // turn. Otherwise the stale turn/interrupt RPC can reach Codex after our
        // turn/start and abort the wrong turn.
        if (this.pendingInterrupt) {
            await this.pendingInterrupt;
            // Yield to the event loop so any stale turn_aborted/task_complete
            // notifications queued by the interrupted turn are processed now
            // (harmlessly, since pendingTurnCompletion is null at this point).
            await new Promise(resolve => setTimeout(resolve, 0));
        }

        const completion = new Promise<boolean>((resolve) => {
            this.pendingTurnCompletion = {
                resolve,
                turnId: null,
            };
        });

        try {
            await this.sendTurn(prompt, opts);
        } catch (err) {
            this.pendingTurnCompletion = null;
            throw err;
        }

        const aborted = await completion;
        return { aborted };
    }

    async interruptTurn(opts?: { timeoutMs?: number }): Promise<void> {
        if (!this._threadId) return;
        if (!this._turnId) {
            logger.debug('[CodexAppServer] interruptTurn: no active turnId, skipping');
            return;
        }
        const params: InterruptConversationParams = {
            threadId: this._threadId,
            turnId: this._turnId,
        };
        this.interruptRequestedTurnId = this._turnId;
        const doInterrupt = async () => {
            try {
                await this.request('turn/interrupt', params, opts?.timeoutMs);
            } catch (err) {
                // Ignore if no turn is active
                logger.debug('[CodexAppServer] interruptTurn error (may be expected):', err);
            } finally {
                this.pendingInterrupt = null;
            }
        };
        this.pendingInterrupt = doInterrupt();
        return this.pendingInterrupt;
    }

    // ─── State queries ──────────────────────────────────────────

    hasActiveThread(): boolean {
        return this._threadId !== null;
    }

    clearThreadState(): void {
        logger.debug(
            `[CodexAppServer] Clearing thread state: thread=${this._threadId ?? 'none'} turn=${this._turnId ?? 'none'}`,
        );
        this.resolvePendingTurn(true);
        this._threadId = null;
        this._turnId = null;
        this.interruptRequestedTurnId = null;
        this.threadDefaults = null;
        this.completedTurnIds.clear();
        this.rawFileChangesByItemId.clear();
        this.rawSubagentActivitySignaturesByItemId.clear();
        this.rawItemTurnIdByKey.clear();
    }

    // ─── JSON-RPC transport ─────────────────────────────────────

    /** Default timeout for RPC requests (ms). */
    private static readonly REQUEST_TIMEOUT_MS = 30_000;

    private request(method: string, params?: unknown, timeoutMs?: number): Promise<unknown> {
        const timeout = timeoutMs ?? CodexAppServerClient.REQUEST_TIMEOUT_MS;
        return new Promise((resolve, reject) => {
            if (!this.process?.stdin?.writable) {
                reject(new Error(`Cannot send ${method}: stdin not writable`));
                return;
            }
            const id = this.nextId++;

            const timer = setTimeout(() => {
                this.pending.delete(id);
                reject(new Error(`${method} timed out after ${timeout}ms (id=${id})`));
            }, timeout);

            this.pending.set(id, {
                resolve: (result) => { clearTimeout(timer); resolve(result); },
                reject: (err) => { clearTimeout(timer); reject(err); },
                method,
                epoch: this.processEpoch,
            });

            const msg: JsonRpcRequest = { jsonrpc: '2.0', id, method, params };
            const line = JSON.stringify(msg) + '\n';
            logger.debug(`[CodexAppServer] → ${method} (id=${id})`);
            this.process.stdin.write(line);
        });
    }

    private notify(method: string, params?: unknown): void {
        if (!this.process?.stdin?.writable) return;
        const msg: JsonRpcRequest = { jsonrpc: '2.0', method, params };
        this.process.stdin.write(JSON.stringify(msg) + '\n');
        logger.debug(`[CodexAppServer] → ${method} (notification)`);
    }

    /** Hosted callers can distinguish a definitive rejection from a turn that just ended. */
    async steerTurn(text: string, extraInputItems: InputItem[] = [], opts?: { reportRejection?: boolean; expectedTurnId?: string }): Promise<boolean> {
        const threadId = this._threadId;
        const expectedTurnId = this._turnId;
        if (!threadId || !expectedTurnId || !this.pendingTurnCompletion) return false;
        if (opts?.expectedTurnId && (opts.expectedTurnId !== expectedTurnId || this.pendingInterrupt
            || this.interruptRequestedTurnId === expectedTurnId)) return false;
        const input: InputItem[] = [
            ...(text.trim() ? [{ type: 'text' as const, text }] : []),
            ...extraInputItems,
        ];
        if (input.length === 0) return false;
        try {
            const receipt = await this.request('turn/steer', { threadId, expectedTurnId, input }) as { turnId?: string };
            if (opts?.expectedTurnId && receipt?.turnId !== expectedTurnId) {
                throw new Error('Unconfirmed turn/steer response');
            }
            return true;
        } catch (error) {
            if (error instanceof CodexRpcError) {
                const turnChanged = error.rpcMessage === 'no active turn to steer'
                    || /^expected active turn id `[^`]+` but found `[^`]+`$/.test(error.rpcMessage);
                if (opts?.reportRejection && !turnChanged) throw error;
                logger.debug('[CodexAppServer] Steer rejected; input can be queued', error.code);
                return false;
            }
            throw error;
        }
    }

    private respond(id: number | string, result: unknown): void {
        if (!this.process?.stdin?.writable) return;
        const msg: JsonRpcResponse = { jsonrpc: '2.0', id, result };
        this.process.stdin.write(JSON.stringify(msg) + '\n');
        logger.debug(`[CodexAppServer] → response (id=${id})`);
    }

    private handleLine(line: string, sourceEpoch: number = this.processEpoch): void {
        if (sourceEpoch !== this.processEpoch) {
            return;
        }
        if (!line.trim()) return;

        let msg: any;
        try {
            msg = JSON.parse(line);
        } catch {
            logger.debug('[CodexAppServer] Non-JSON line:', line.substring(0, 200));
            return;
        }

        // Response to our request
        if (msg.id != null && (msg.result !== undefined || msg.error !== undefined)) {
            const pending = this.pending.get(msg.id);
            if (pending) {
                if (pending.epoch !== sourceEpoch) {
                    logger.debug(`[CodexAppServer] Ignoring response from stale epoch for id=${msg.id}`);
                    return;
                }
                this.pending.delete(msg.id);
                if (msg.error) {
                    pending.reject(new CodexRpcError(pending.method, msg.error.message, msg.error.code, msg.error.data));
                } else {
                    pending.resolve(msg.result);
                }
            }
            return;
        }

        // Server → client request (approvals)
        if (msg.id != null && msg.method) {
            this.handleServerRequest(msg.id, msg.method, msg.params).catch((err) => {
                logger.debug('[CodexAppServer] Error handling server request:', err);
            });
            return;
        }

        // Notification (no id)
        if (msg.method) {
            const dispatch = () => this.handleNotification(msg.method, msg.params);
            // A hosted owner can durably commit the raw and synthesized callbacks
            // together before this native frame returns. No timer/input buffering.
            if (this.host?.notificationTransaction) this.host.notificationTransaction(dispatch);
            else dispatch();
            return;
        }

        logger.debug('[CodexAppServer] Unhandled message:', JSON.stringify(msg).substring(0, 300));
    }

    /**
     * Map our internal ReviewDecision to the wire format the server expects.
     * Server uses: accept, acceptForSession, decline, cancel
     * Our handler uses: approved, approved_for_session, denied, abort
     */
    /**
     * Map our internal ReviewDecision to the wire format codex expects.
     * v2 methods (item/*) use: accept/acceptForSession/decline/cancel
     * Legacy methods (execCommandApproval/applyPatchApproval) use: approved/approved_for_session/denied/abort
     */
    private mapDecisionToWire(decision: ReviewDecision, legacy: boolean): string | Record<string, unknown> {
        if (typeof decision === 'string') {
            if (legacy) {
                // Legacy wire format — pass through as-is (approved/denied/abort)
                return decision;
            }
            // v2 wire format
            switch (decision) {
                case 'approved': return 'accept';
                case 'approved_for_session': return 'acceptForSession';
                case 'denied': return 'decline';
                case 'abort': return 'cancel';
                default: return 'decline';
            }
        }
        // Object variant: approved_execpolicy_amendment → pass through as-is
        if ('approved_execpolicy_amendment' in decision) {
            return decision;
        }
        return legacy ? 'denied' : 'decline';
    }

    private parseToolNameFromElicitationMessage(message: unknown): string | null {
        if (typeof message !== 'string') {
            return null;
        }
        const match = message.match(/tool "([^"]+)"/i);
        return match?.[1] ?? null;
    }

    private mapDecisionToMcpElicitationResponse(
        decision: ReviewDecision,
        params: any,
    ): McpServerElicitationRequestResponse {
        if (typeof decision === 'string') {
            switch (decision) {
                case 'approved':
                case 'approved_for_session':
                    return {
                        action: 'accept',
                        content: params?.mode === 'form' ? {} : null,
                        _meta: null,
                    };
                case 'abort':
                    return {
                        action: 'cancel',
                        content: null,
                        _meta: null,
                    };
                case 'denied':
                default:
                    return {
                        action: 'decline',
                        content: null,
                        _meta: null,
                    };
            }
        }

        return {
            action: 'decline',
            content: null,
            _meta: null,
        };
    }

    private async handleServerRequest(id: number | string, method: string, params: any): Promise<void> {
        if (method === 'item/tool/requestUserInput') {
            const epoch = this.processEpoch;
            if (this.pendingUserInputIds.has(id) || this.submittedUserInputIds.has(id)) return;
            this.pendingUserInputIds.add(id);
            try {
                const result = this.userInputHandler
                    ? await this.userInputHandler(String(id), params)
                    : { answers: {} };
                if (epoch === this.processEpoch && this.pendingUserInputIds.delete(id)) {
                    if (this.userInputReceipt && Object.keys(result.answers).length) {
                        if (!this.process?.stdin?.writable) return this.userInputReceipt(String(id), false);
                        this.submittedUserInputIds.add(id);
                    }
                    this.respond(id, result);
                }
            } catch (error) {
                if (epoch === this.processEpoch && this.pendingUserInputIds.delete(id)) this.respond(id, { answers: {} });
                throw error;
            }
            return;
        }
        if (method === 'mcpServer/elicitation/request') {
            const threadId = stringOrNull(params?.threadId) ?? this._threadId;
            const turnId = stringOrNull(params?.turnId);
            const serverName = stringOrNull(params?.serverName) ?? 'mcp';
            const toolName = this.parseToolNameFromElicitationMessage(params?.message) ?? serverName;
            const itemId = `${serverName}:${id}`;
            const decision = await this.handleApproval({
                type: 'mcp',
                callId: formatScopedItemKey(threadId, itemId),
                itemId,
                threadId,
                turnId,
                approvalId: String(id),
                toolName,
                input: params?._meta?.tool_params ?? {},
                serverName,
                message: params?.message,
            });
            this.respond(id, this.mapDecisionToMcpElicitationResponse(decision, params));
            return;
        }

        // Command execution approval
        if (method === 'item/commandExecution/requestApproval' || method === 'execCommandApproval') {
            const legacy = method === 'execCommandApproval';
            const threadId = stringOrNull(params?.threadId) ?? stringOrNull(params?.conversationId) ?? this._threadId;
            const turnId = stringOrNull(params?.turnId);
            const itemId = stringOrNull(params?.itemId) ?? stringOrNull(params?.callId) ?? String(id);
            const approvalId = stringOrNull(params?.approvalId);
            // Legacy events pass through with raw call ids, so legacy
            // approvals must stay raw too; v2 uses the scoped item key that
            // exec_command_begin emitted for this item, so the app joins
            // permission ↔ tool call by exact id equality. Only a concurrent
            // second approval for the same item gets an approvalId suffix.
            const callId = legacy
                ? itemId
                : this.resolveApprovalCallId(formatScopedItemKey(threadId, itemId), approvalId ?? String(id));
            this.pendingApprovalCallIds.add(callId);
            try {
                const decision = await this.handleApproval({
                    type: 'exec',
                    callId,
                    itemId,
                    threadId,
                    turnId,
                    approvalId,
                    command: Array.isArray(params.command)
                        ? params.command
                        : params.command != null ? [params.command] : [],
                    cwd: params.cwd,
                    reason: params.reason,
                });
                this.respond(id, { decision: this.mapDecisionToWire(decision, legacy) });
            } finally {
                this.pendingApprovalCallIds.delete(callId);
            }
            return;
        }

        // File change / patch approval
        if (method === 'item/fileChange/requestApproval' || method === 'applyPatchApproval') {
            const legacy = method === 'applyPatchApproval';
            const threadId = stringOrNull(params?.threadId) ?? stringOrNull(params?.conversationId) ?? this._threadId;
            const turnId = stringOrNull(params?.turnId);
            const itemId = stringOrNull(params?.itemId) ?? stringOrNull(params?.callId) ?? String(id);
            const itemKey = formatScopedItemKey(threadId, itemId);
            const callId = legacy ? itemId : this.resolveApprovalCallId(itemKey, String(id));
            this.pendingApprovalCallIds.add(callId);
            try {
                const decision = await this.handleApproval({
                    type: 'patch',
                    callId,
                    itemId,
                    threadId,
                    turnId,
                    fileChanges: params.fileChanges ?? (typeof itemId === 'string'
                        ? this.rawFileChangesByItemId.get(itemKey) ?? this.rawFileChangesByItemId.get(itemId)
                        : undefined),
                    reason: params.reason,
                });
                this.respond(id, { decision: this.mapDecisionToWire(decision, legacy) });
            } finally {
                this.pendingApprovalCallIds.delete(callId);
            }
            return;
        }

        // Unknown server request — respond so server doesn't hang
        logger.debug(`[CodexAppServer] Unknown server request: ${method}`);
        this.respond(id, {});
    }

    // The bare scoped key keeps the app's permission ↔ tool-call join for the
    // common single-approval case; a SECOND approval arriving while the first
    // is still pending gets a disambiguating suffix instead of silently
    // overwriting the first one's pending entry (which would orphan its
    // promise and hang the codex request forever).
    private resolveApprovalCallId(baseCallId: string, disambiguator: string): string {
        return this.pendingApprovalCallIds.has(baseCallId)
            ? `${baseCallId}:${disambiguator}`
            : baseCallId;
    }

    private async handleApproval(params: Parameters<ApprovalHandler>[0]): Promise<ReviewDecision> {
        if (this.approvalHandler) {
            try {
                return await this.approvalHandler(params);
            } catch (err) {
                logger.debug('[CodexAppServer] Approval handler error:', err);
                return 'denied';
            }
        }
        return 'denied'; // default: deny if no handler
    }

    private handleNotification(method: string, params: any): void {
        this.host?.onNotification?.(method, params);
        if (this.modelDiagnostics && params?.threadId === this._threadId) {
            this.modelDiagnostics.notify(method, params);
        }
        if (method === 'serverRequest/resolved') {
            if (this.submittedUserInputIds.delete(params.requestId)) {
                this.userInputReceipt?.(String(params.requestId), true);
            } else if (this.pendingUserInputIds.delete(params.requestId)) {
                this.userInputResolvedHandler?.(String(params.requestId));
            }
            return;
        }
        const isLegacyEvent = method === 'codex/event' || method.startsWith('codex/event/');
        const isUsage = method === 'thread/tokenUsage/updated'
            || (isLegacyEvent && params?.msg?.type === 'token_count');
        // Subagent counts and late snapshots from a previous turn cannot be
        // paired with the parent model response's timing or context window.
        if (isUsage && (!this.isSessionThreadNotification(params)
            || !this.isCurrentTurn(this.extractTurnId(params)
                ?? stringOrNull(params?.msg?.turn_id) ?? stringOrNull(params?.msg?.turnId)))) {
            return;
        }
        // Only a reported usage tier for this specific turn is evidence. Neither
        // the requested value nor a successful turn/start confirms the provider tier.
        if (isUsage && this.speedReceipt) {
            const { thread, receipt, report } = this.speedReceipt;
            const turn = this.extractTurnId(params) ?? params?.msg?.turn_id ?? params?.msg?.turnId;
            const usage = params?.tokenUsage ?? params?.msg;
            const tier = usage?.serviceTier ?? usage?.service_tier;
            if (thread === this._threadId && turn === receipt.turnId && typeof tier === 'string' &&
                ['priority', 'default', 'flex', 'scale', 'auto'].includes(tier)) {
                this.speedReceipt = undefined;
                report({ ...receipt, confirmed: tier });
            }
        }
        const isTurnLifecycle = method === 'turn/started' || method === 'turn/completed'
            || method === 'thread/status/changed'
            || (isLegacyEvent && (params?.msg?.type === 'task_started'
                || params?.msg?.type === 'task_complete' || params?.msg?.type === 'turn_aborted'));
        // App-server multiplexes subagent threads onto this same transport.
        // Filter lifecycle events before they can change protocol/turn state
        // or emit a session-level task completion. Child content still flows.
        if (isTurnLifecycle && !this.isSessionThreadNotification(params)) {
            return;
        }
        // codex/event notifications: either `codex/event` or `codex/event/<type>`
        if (isLegacyEvent) {
            this.notificationProtocol = 'legacy';
            const msg = params?.msg;
            if (msg) {
                if ((msg.type === 'task_complete' || msg.type === 'turn_aborted')
                    && !this.isCurrentTurn(msg.turn_id ?? msg.turnId ?? null)) {
                    return;
                }
                // Extract turn_id from task_started events
                if (msg.type === 'task_started' && msg.turn_id) {
                    this._turnId = msg.turn_id;
                }
                if (msg.type === 'task_started') {
                    this.markPendingTurnStarted(msg.turn_id ?? msg.turnId ?? null);
                }
                // Fire event handler first (so consumer processes the event)
                this.emitThreadEvent(params, msg);
                // Then resolve turn completion promise
                if (msg.type === 'task_complete' || msg.type === 'turn_aborted') {
                    const turnId = msg.turn_id ?? msg.turnId ?? null;
                    // Mark as completed so v2 turn/completed doesn't duplicate
                    if (turnId) {
                        this.completedTurnIds.add(turnId);
                    }
                    this.tryResolvePendingTurn(
                        msg.type === 'turn_aborted',
                        turnId,
                        `codex/event/${msg.type}`,
                    );
                    this._turnId = null;
                }
            }
            return;
        }

        if (this.handleRawNotification(method, params)) {
            logger.debug(`[CodexAppServer] Raw notification: ${method}`);
            return;
        }

        // v2 lifecycle notifications
        if (method === 'thread/started' || method === 'turn/started' ||
            method === 'turn/completed' || method === 'thread/status/changed') {
            logger.debug(`[CodexAppServer] Lifecycle notification: ${method}`);
            // Mark the turn as started so the completion guard lets it through.
            if (method === 'turn/started') {
                const turnId = this.extractTurnId(params);
                if (turnId) {
                    this._turnId = turnId;
                }
                this.markPendingTurnStarted(turnId);
            }
            // turn/completed is a fallback signal — for mid-inference interrupts,
            // Codex may only signal completion here (not via codex/event turn_aborted).
            // emitRawTurnCompletion deduplicates via completedTurnIds if legacy already handled it.
            if (method === 'turn/completed') {
                this.emitRawTurnCompletion(
                    this.extractTurnId(params),
                    this.extractTurnStatus(params),
                    params?.turn?.error ?? params?.error,
                    method,
                );
            }
            return;
        }

        // MCP server lifecycle: log payload so we can diagnose failed launches
        // (e.g. happy-mcp bridge failing on Windows due to shebang execution).
        if (method === 'mcpServer/startupStatus/updated') {
            logger.debug(`[CodexAppServer] mcpServer startup status:`, params);
            return;
        }

        logger.debug(`[CodexAppServer] Notification: ${method}`);
    }
}
