import { MMKV } from 'react-native-mmkv';
import { z } from 'zod';
import type { DotTodoScope } from './dotTodos';
import { writeDotPlan } from './dotPlans';

const id = z.string().uuid();
const save = z.object({
    requestId: id, tags: z.array(z.string()).optional(), title: z.string(), body: z.string(), target: z.enum(['dot', 'global']),
    source: z.object({ id, revision: z.number().int().positive(), scope: z.enum(['dot', 'global']) }).optional(),
});
export type NoteSave = z.infer<typeof save>;

const pending = new MMKV({ id: 'dot-note-writes' });
const key = (s: DotTodoScope) => JSON.stringify([s.encryption.anonID, s.serverUrl, s.sessionId, s.workspaceId, s.dotId, s.dotSessionId]);

export async function pendingNoteSave(scope: DotTodoScope) {
    const binding = key(scope);
    const encrypted = pending.getString(binding);
    if (!encrypted) return null;
    const raw = await scope.encryption.decryptRaw(encrypted);
    return z.object({ binding: z.literal(binding), write: save }).parse(raw).write;
}

// Keep the request encrypted until its outcome is known, including across a reload.
export async function sendNoteSave(scope: DotTodoScope, write: NoteSave) {
    const binding = key(scope);
    const previous = await pendingNoteSave(scope);
    if (previous && previous.requestId !== write.requestId) throw Error('dot_plan_other_save_pending');
    const encrypted = await scope.encryption.encryptRaw({ binding, write });
    pending.set(binding, encrypted);
    const clear = () => {
        if (pending.getString(binding) === encrypted) pending.delete(binding);
    };
    const { title, body, tags, target, source } = write;
    const content = { title, body, ...(tags && { tags }) };
    const change = source?.scope === target || (!source && target === 'dot') ? {} : { scope: target };
    try {
        const result = await writeDotPlan(scope, write.requestId, source
            ? { operation: 'update', id: source.id, revision: source.revision, ...change, changes: content }
            : { operation: 'create', ...content, ...change });
        clear();
        return result;
    } catch (error) {
        if (error instanceof Error && ['dot_plan_revision_conflict', 'dot_plan_not_found', 'dot_plan_invalid_request',
            'assistant_dot_binding_changed', 'assistant_dots_workspace_not_authorized'].includes(error.message)) clear();
        throw error;
    }
}
