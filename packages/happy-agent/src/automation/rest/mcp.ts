import { McpServer, type CallToolResult } from '@modelcontextprotocol/server';
import type { SkillCatalog } from '@modelcontextprotocol/server/ext/skills';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { hash } from '../journal';
import type { ControlClient } from './client';
import { ApiError, identifier, scopeSchema, sendSchema, taskTitleSchema } from './schema';
import { executionSchema, retiredExecutionError } from './execution';
import { taskOptionsSchema } from './options';
import { loadControlSkills } from './skills';
import { remoteRefQuerySchema } from './remoteRefSchema';

const page = { cursor: z.string().max(256).optional(), limit: z.number().int().min(1).max(200).optional() };
const events = { sessionID: identifier, after_seq: z.number().int().nonnegative().optional(), cursor: z.string().min(1).max(256).optional(), limit: z.number().int().min(1).max(500).optional() };
export const toolContracts = {
    happy_connection: { method: 'GET', schema: z.object({}).strict(), route: (_: any, grantID: string) => `/connections/${identifier.parse(grantID)}` },
    happy_machines: { method: 'GET', schema: z.object(page).strict(), route: (_: any) => '/machines', query: true },
    happy_projects: { method: 'GET', schema: z.object({}).strict(), route: (_: any) => '/projects' },
    happy_remote_ref: { method: 'GET', schema: remoteRefQuerySchema, route: (_: any) => '/remote-ref', query: true },
    happy_sessions: { method: 'GET', schema: z.object(page).strict(), route: (_: any) => '/sessions', query: true },
    happy_create_task: { method: 'POST', schema: z.object({ requestID: identifier, machineID: identifier, projectID: identifier, title: taskTitleSchema.optional(), options: taskOptionsSchema.optional(), execution: executionSchema.optional() }).strict(), route: (_: any) => '/tasks' },
    happy_options: { method: 'GET', schema: z.object({ machineID: identifier }).strict(), route: (_: any) => '/options', query: true },
    happy_send: { method: 'POST', schema: sendSchema.safeExtend({ sessionID: identifier }), route: (a: any) => `/sessions/${a.sessionID}/messages`, omit: 'sessionID' },
    happy_status: { method: 'GET', schema: z.object(events).strict(), route: (a: any) => `/sessions/${a.sessionID}/status`, query: true, omit: 'sessionID' },
    happy_events: { method: 'GET', schema: z.object(events).strict(), route: (a: any) => `/sessions/${a.sessionID}/events`, query: true, omit: 'sessionID' },
    happy_result: { method: 'GET', schema: z.object({ ...events, turnID: identifier,
        char_offset: z.number().int().nonnegative().max(1_000_000).optional(),
        max_chars: z.number().int().min(1).max(16_000).optional(),
    }).strict().refine(q => (q.char_offset === undefined && q.max_chars === undefined) || (q.after_seq === undefined && q.cursor === undefined)), route: (a: any) => `/sessions/${a.sessionID}/result`, query: true, omit: 'sessionID' },
    happy_cancel: { method: 'POST', schema: z.object({ sessionID: identifier, requestID: identifier, sendRequestID: identifier.optional(), queuedOnly: z.literal(true).optional() }).strict(), route: (a: any) => `/sessions/${a.sessionID}/cancel`, omit: 'sessionID' },
    happy_request_status: { method: 'GET', schema: z.object({ requestID: identifier }).strict(), route: (a: any) => `/requests/${a.requestID}`, omit: 'requestID' },
} as const;
const toolDescriptions: Record<string, string> = {
    happy_send: 'For an ordinary first or idle send, provide sessionID, text and a stable requestID. To add information to a running task, also supply its original sendRequestID and, when known, turnID. Clarify ambiguous targets. To explicitly resume interrupted work use delivery="continue" with both original IDs. Do not initiate historical confirmation from the agent. Immediate delivery is the default for supplements. Use delivery="queue" for an explicit later turn. Only deliveryState="delivered" confirms current-turn delivery. Report queued and its deliveryReason, pending, or failed accurately. Reconcile uncertainty with happy_request_status using the same requestID. Never cancel, resend or create a replacement.',
    happy_remote_ref: 'Check a live branch on exactly one authorized Git remote without creating a task or using a project write slot. Use projectID from happy_projects, the configured remote name (for example github or origin), and a full refs/heads/... ref. Call separately for each requested remote. Use path to verify an exact repository-relative Git tree entry at the observed tip and ancestor (full commit SHA) to verify its reachability from that tip. Entry presence cannot establish that a specific commit was merged. Omit both fields for tip only. In resolved, entry null means absent and reachable false means the commit is outside the observed history. Report the checkedAt time, observed tip and any missing evidence. For a denied, unavailable or moved ref, do not substitute local HEAD, the checkout or a remote-tracking ref.',
    happy_create_task: 'Classify the requested outcome before creating a session. For a remote branch, push or merge question call happy_remote_ref with the named remote and ref before considering task creation. Answer ordinary questions directly. New tasks only support execution.mode="legacy" (default, authorized original checkout) and execution.mode="worktree" (explicit isolation starting from committed HEAD). Retired modes (read-only, inspect, integration, text) and their parameters (candidate, source, handoff) are rejected before dispatch. Investigation, development, testing and acceptance can run in the same ordinary session; keep execution mode separate from real permissionMode (use happy_options to verify model, effort and permissionMode, including real read-only permissions when requested). Ordinary writes can overlap in the original checkout; sequence known overlapping edits and do not create worktrees just to obtain another slot. In the send instruction, require preserving staged, unstaged and untracked user edits: no resetting, restoring, stashing, cleaning, or switching branches to clear existing work; if a required change overlaps user edits, report the conflict before overwriting. Report execution.reclaimPolicy from the confirmed create receipt when selecting a worktree. Create and send are separate operations; use a stable requestID for each and query the original receipt if an outcome is uncertain.',
    happy_status: 'Read the process, permission or input waits, and the latest observed turn. Pass only sessionID for the summary. To match a send receipt, check that the turn seq follows the send seq. Explicit after_seq/cursor pagination omits hidden placeholder rows and reports their count as omittedCount; advance with nextCursor while hasMore is true. Use happy_events for history.',
    happy_result: 'Read a completed turn in one call. Pass only sessionID and the observed turnID so the Worker can assemble the final reply. If truncated or hasMoreChars is true, pass char_offset=nextCharOffset (with optional max_chars<=16000) to page boundedly through the full original turn without widening single-message limits. Only page when concrete details needed for the user are missing; do not dump full long reports into context automatically. Explicit after_seq or cursor pagination omits hidden placeholder rows and reports omittedCount; continue with nextCursor while hasMore is true.',
    happy_events: 'Read event evidence by session and sequence for live progress or debugging. Hidden placeholder rows are omitted and counted in omittedCount; continue with nextCursor while hasMore is true.',
};
// Independent HTTP connections can overtake each other before gateway admission.
const activeSupplements = new Map<string, Promise<unknown>>();
export async function callControlTool(client: ControlClient, grantID: string, name: keyof typeof toolContracts, input: unknown) {
    const contract = toolContracts[name];
    if (!contract) throw new Error('UNKNOWN_TOOL');
    if (name === 'happy_create_task' && input && typeof input === 'object' && !Array.isArray(input)) {
        const retiredCode = retiredExecutionError((input as Record<string, unknown>).execution);
        if (retiredCode) throw new ApiError(retiredCode, 409);
    }
    const args = contract.schema.parse(input) as Record<string, unknown>, values = { ...args };
    if ('omit' in contract) delete values[contract.omit];
    let route = contract.route(args, grantID);
    if ('query' in contract && contract.query) {
        const query = new URLSearchParams(Object.entries(values).filter(([,v]) => v !== undefined).map(([k,v]) => [k, String(v)] as [string, string]));
        if ((name === 'happy_status' || name === 'happy_result') && values.after_seq === undefined
            && values.cursor === undefined && (values.limit === undefined || name === 'happy_result' && (values.char_offset !== undefined || values.max_chars !== undefined))) {
            const compact = new URLSearchParams(query);
            compact.set('view', 'compact');
            const result = await client.request('GET', route + '?' + compact, undefined, grantID);
            // A new MCP can be connected to a gateway or Worker that only knows the evidence page.
            if (result?.ok !== false || !['INVALID_REQUEST', 'COMPACT_READ_UNAVAILABLE'].includes(result.error?.code)
                || values.char_offset !== undefined || values.max_chars !== undefined) return result;
        }
        if (query.size) route += '?' + query.toString().replaceAll('.', '%2E').replaceAll('+', '%20').replaceAll('*', '%2A');
    }
    const send = () => client.request(contract.method, route, contract.method === 'POST' ? values : undefined, grantID);
    if (name !== 'happy_send' || !values.sendRequestID) return send();
    const key = grantID + ':' + values.sendRequestID;
    const prior = activeSupplements.get(key);
    const pending = prior ? prior.then(send, send) : send();
    activeSupplements.set(key, pending);
    try { return await pending; }
    finally { if (activeSupplements.get(key) === pending) activeSupplements.delete(key); }
}
/** Create/send stay two durable operations, with deterministic child IDs visible on uncertainty. */
export async function startTask(client: ControlClient, grantID: string, input: { requestID: string; machineID: string; projectID: string; text: string;
    options?: { agent?: string; model?: string; permissionMode?: string; effort?: string; speed?: 'standard' | 'fast' } }) {
    identifier.parse(input.requestID);
    const requests = { create: hash(`${input.requestID}:create`), send: hash(`${input.requestID}:send`) };
    let created: any;
    try { created = await callControlTool(client, grantID, 'happy_create_task', { requestID: requests.create, machineID: input.machineID, projectID: input.projectID, ...(input.options ? { options: input.options } : {}) }); }
    catch { return { requests, phase: 'create', result: { ok: false, error: { code: 'CONTROL_UNAVAILABLE_OR_UNKNOWN', retryable: false } } }; }
    if (!created.ok || created.data?.state !== 'confirmed' || !created.data?.sessionID) return { requests, phase: 'create', result: created };
    let sent: any;
    try { sent = await callControlTool(client, grantID, 'happy_send', { requestID: requests.send, sessionID: created.data.sessionID, text: input.text }); }
    catch { return { requests, phase: 'send', sessionID: created.data.sessionID, result: { ok: false, error: { code: 'CONTROL_UNAVAILABLE_OR_UNKNOWN', retryable: false } } }; }
    return { requests, phase: 'send', taskID: requests.create, sessionID: created.data.sessionID, result: sent };
}
export type ControlMcpOptions = { authorize?: (name: string, input: unknown) => Promise<void>; allowConnectionRequest?: boolean; skills?: SkillCatalog };
export function createControlMcp(client: ControlClient, grant: () => string, options: ControlMcpOptions = {}) {
    const failure = (error: unknown): CallToolResult => {
        const data = { version: 1, ok: false, error: { code: error instanceof ApiError ? error.code : 'CONTROL_UNAVAILABLE_OR_UNKNOWN', retryable: false } };
        return { content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: data, isError: true };
    };
    const server = new McpServer({ name: 'happy-control', version: '1.0.0' });
    for (const [name, contract] of Object.entries(toolContracts)) server.registerTool(name, {
        description: toolDescriptions[name] ?? `Happy task control: ${name}. Create a session, then send the instruction with a stable requestID. The default (legacy) continues the authorized original checkout and preserves existing edits; dirty work is allowed. Use the existing session for follow-up on the same task. Use a worktree when the task needs a separate branch or committed baseline, and check execution.reclaimPolicy on its create receipt for automatic, manual or unknown cleanup. Ordinary writes in the same checkout can overlap within the project limit; declare shared service/database/port resources in execution.resources when used. Queued work starts automatically when its actual conflicts clear. A failed status read does not mean the task stopped. Reconcile the original request before any retry; never repeat an uncertain mutation or cancel/recreate it as recovery. Never change the user's permissionMode. Cancel may target sendRequestID.`,
        inputSchema: contract.schema,
        ...(name === 'happy_remote_ref' ? { annotations: { readOnlyHint: true, openWorldHint: true } } : {}),
    }, async (input: unknown): Promise<CallToolResult> => {
        try {
            await options.authorize?.(name, input);
            const result = await callControlTool(client, grant(), name as keyof typeof toolContracts, input);
            return { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result, isError: result.ok === false };
        } catch (error) { return failure(error); }
    });
    if (options.allowConnectionRequest !== false) server.registerTool('happy_request_connection', { description: 'Request a scoped connection; requires explicit approval in Happy. Does not grant access.', inputSchema: scopeSchema }, async args => {
        try { await options.authorize?.('happy_request_connection', args); const result = await client.request('POST', '/connections', scopeSchema.parse(args)); return { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result }; }
        catch (error) { return failure(error); }
    });
    options.skills?.attach(server);
    return server;
}
export async function connectControlStdio(client: ControlClient, grant: () => string, options: ControlMcpOptions = {}) {
    const skills = options.skills ?? await loadControlSkills();
    const server = createControlMcp(client, grant, { ...options, skills }); await server.connect(new StdioServerTransport()); return server;
}
