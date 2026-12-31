import { z } from 'zod';
import { decodeBase64, decryptWithDataKey, encodeBase64, encryptWithDataKey, getRandomBytes, libsodiumEncryptForPublicKey } from './encryption';

const uuid = z.string().uuid();
const route = z.object({
    workspaceSession: z.string().regex(/^[\w-]{1,128}$/), taskId: uuid, sendId: uuid,
    publicKey: z.string().regex(/^[A-Za-z0-9+/]{43}=$/),
});
type Rpc = (request: { method: string; params: string }) => Promise<{ ok: boolean; result?: string }>;

export async function globalNoteRpc(target: unknown, sessionId: string, seq: number, messageId: string, command: object, rpc: Rpc) {
    const parsed = route.safeParse(target);
    if (!parsed.success) return { ok: false, error: 'note_route_unavailable' };
    try {
        const { workspaceSession, taskId, sendId, publicKey } = parsed.data;
        const key = getRandomBytes(32);
        const sealed = encodeBase64(libsodiumEncryptForPublicKey(key, decodeBase64(publicKey)));
        const payload = encodeBase64(encryptWithDataKey({ ...command, sessionId, seq, messageId }, key));
        const ack = await rpc({ method: workspaceSession + ':testloop-global-note', params: JSON.stringify({ taskId, sendId, sealed, payload }) });
        if (ack.ok && ack.result) {
            const result = decryptWithDataKey(decodeBase64(ack.result), key);
            if (typeof result?.ok === 'boolean') return result;
        }
    } catch { /* Do not expose transport details, keys or content to the caller. */ }
    return { ok: false, error: 'note_host_unavailable' };
}
