import { randomUUID } from 'expo-crypto';
import { z } from 'zod';
import { apiSocket } from './apiSocket';
import { dotsCommandRequest } from './dotsWorkspaceCommand';
import type { DotTodoScope } from './dotTodos';
import type { Message } from './typesMessage';

const id = z.string().uuid();
const identity = z.object({ workspaceId: id, dotId: id, requestId: id });
const refSchema = z.string().regex(/^happy-file:[A-Za-z0-9_-]{1,200}\/[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/);

const fileItem = z.object({
    id,
    ref: refSchema,
    name: z.string(),
    size: z.number().int().nonnegative(),
    mimeType: z.string(),
    source: z.enum(['upload', 'chat']),
    sourceSessionId: z.string(),
    createdAt: z.string(),
    taskId: id.optional(),
    taskTitle: z.string().optional(),
    origin: z.enum(['backfill']).optional(),
});

const deliveryItem = z.object({
    id: z.string(),
    name: z.string(),
    path: z.string(),
    taskId: id,
    taskTitle: z.string(),
    updatedAt: z.string(),
});

const listSchema = identity.extend({
    items: z.array(fileItem),
    deliveries: z.array(deliveryItem).default([]),
    nextOffset: z.number().int().positive().nullable(),
});

const receiptSchema = identity.extend({
    id,
    deleted: z.literal(true).optional(),
});

export type DotFileEntry = z.infer<typeof fileItem>;
export type DotDeliveryFile = z.infer<typeof deliveryItem>;
export type DotFileList = z.infer<typeof listSchema>;

export type RegisterDotFileInput = {
    ref: string;
    name: string;
    size: number;
    mimeType?: string;
    source: 'upload' | 'chat';
    sourceSessionId: string;
};

async function request<T extends z.infer<typeof identity>>(
    scope: DotTodoScope,
    requestId: string,
    payload: object,
    schema: z.ZodType<T>,
) {
    const { workspaceId, dotId, dotSessionId } = scope;
    const method = 'command' in payload ? 'testloop-dots-command' : 'testloop-dots-read';
    const raw = await dotsCommandRequest(() => apiSocket.sessionRPC(scope.sessionId, method, {
        schemaVersion: 1,
        action: 'file',
        workspaceId,
        dotId,
        dotSessionId,
        requestId,
        ...payload,
    }));
    const result = z.discriminatedUnion('ok', [
        z.object({ ok: z.literal(true), data: schema }),
        z.object({ ok: z.literal(false), error: z.string() }),
    ]).parse(raw);
    if (!result.ok) throw new Error(result.error);
    if (result.data.workspaceId !== workspaceId || result.data.dotId !== dotId || result.data.requestId !== requestId) {
        throw new Error('dot_file_invalid_response');
    }
    return result.data;
}

export function listDotFiles(scope: DotTodoScope, query = '', offset = 0) {
    const trimmed = query.trim();
    return request(scope, randomUUID(), {
        operation: 'list',
        offset,
        ...(trimmed ? { query: trimmed } : {}),
    }, listSchema);
}

export function registerDotFile(scope: DotTodoScope, input: RegisterDotFileInput, requestId = randomUUID()) {
    return request(scope, requestId, {
        command: {
            operation: 'register',
            ref: input.ref,
            name: input.name,
            size: input.size,
            mimeType: input.mimeType || 'application/octet-stream',
            source: input.source,
            sourceSessionId: input.sourceSessionId,
        },
    }, receiptSchema);
}

export function deleteDotFile(scope: DotTodoScope, fileId: string, requestId = randomUUID()) {
    return request(scope, requestId, {
        command: { operation: 'delete', id: fileId },
    }, receiptSchema);
}

const CHAT_FILE_REF_PATTERN = /happy-file:([A-Za-z0-9_-]{1,200})\/([a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})(?![\w-])/g;
const CHAT_DISPLAY_NAME_PATTERN = /📎\s*`([^`]{1,200})`/g;

/** Extract legacy or unindexed `happy-file:` attachments already sent in this Dot's loaded chat history. */
export function extractChatDotFiles(messages: readonly Message[] | undefined, dotSessionId: string): DotFileEntry[] {
    if (!messages?.length) return [];
    const seen = new Set<string>();
    const out: DotFileEntry[] = [];
    for (const msg of messages) {
        if (msg.kind !== 'user-text' || !msg.text) continue;
        const refs = [...msg.text.matchAll(CHAT_FILE_REF_PATTERN)];
        if (!refs.length) continue;
        const displayNames = msg.displayText
            ? [...msg.displayText.matchAll(CHAT_DISPLAY_NAME_PATTERN)].map(m => m[1].trim()).filter(Boolean)
            : [];
        for (let i = 0; i < refs.length; i++) {
            const match = refs[i];
            const ref = match[0];
            const sourceSessionId = match[1];
            const fileUuid = match[2];
            if (seen.has(ref)) continue;
            seen.add(ref);
            out.push({
                id: fileUuid,
                ref,
                name: displayNames[i] || `附件-${fileUuid.slice(0, 8)}`,
                size: 0,
                mimeType: 'application/octet-stream',
                source: 'chat',
                sourceSessionId: sourceSessionId || dotSessionId,
                createdAt: new Date(msg.createdAt || Date.now()).toISOString(),
            });
        }
    }
    return out.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}
