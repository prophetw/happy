import { randomUUID } from 'expo-crypto';
import { MMKV } from 'react-native-mmkv';
import { z } from 'zod';
import { apiSocket } from './apiSocket';
import { readDotExecutionFilePreview, readDotFilePreview, type DotWorkReportRequest } from './dotsWorkspaceRead';
import { getServerUrl } from './serverConfig';
import { storage } from './storage';
import { sync } from './sync';

type FileReference = { path: string; line: number | null };
type Preview = FileReference & {
    sessionId: string;
    account: typeof sync.encryption;
    server: string;
    workReport?: DotWorkReportRequest & { workspaceSessionId: string };
};

const previews = new Map<string, Preview>();
const savedPreviews = new MMKV({ id: 'session-file-previews' });
const previewLimit = 32;
const referenceSchema = z.object({
    id: z.string().uuid(), sessionId: z.string(), server: z.string(),
    path: z.string().min(1).max(4096), line: z.number().int().positive().nullable(),
    workReport: z.object({
        workspaceSessionId: z.string(), workspaceId: z.string().uuid(), dotId: z.string().uuid(),
        dotSessionId: z.string(), taskId: z.string().uuid(),
    }).optional(),
});

// The route contains only the random ID. The account key protects the reference on this device.
export async function storeSessionFilePreview(sessionId: string, reference: FileReference, workReport?: Preview['workReport']) {
    const id = randomUUID();
    const account = sync.encryption;
    const data = { ...reference, sessionId, workReport, server: getServerUrl() };
    const preview = { ...data, account };
    if (previews.size >= previewLimit) previews.delete(previews.keys().next().value!);
    previews.set(id, preview);
    try {
        const encrypted = await account.encryptRaw({ id, ...data });
        if (current(preview)) {
            const keys = savedPreviews.getAllKeys();
            for (const key of keys.slice(0, Math.max(0, keys.length - previewLimit + 1))) savedPreviews.delete(key);
            savedPreviews.set(id, encrypted);
        }
    } catch { /* The current view can still use its in-memory reference. */ }
    return id;
}

async function restorePreview(sessionId: string, id: string): Promise<Preview | undefined> {
    const account = sync.encryption;
    try {
        const raw = savedPreviews.getString(id);
        if (!raw) return;
        const result = referenceSchema.safeParse(await account.decryptRaw(raw));
        if (!result.success || result.data.id !== id || result.data.sessionId !== sessionId
            || result.data.server !== getServerUrl() || account !== sync.encryption) return;
        if (!storage.getState().sessions[sessionId] || !account.getSessionEncryption(sessionId)) {
            await sync.refreshDotsSessions();
        }
        if (!account.getSessionEncryption(sessionId)) return;
        return { ...result.data, account };
    } catch { return undefined; }
}

function current(preview: Preview) {
    return preview.account === sync.encryption && preview.server === getServerUrl()
        && Boolean(storage.getState().sessions[preview.sessionId]);
}

const FileReply = z.discriminatedUnion('ok', [
    z.object({ ok: z.literal(true), name: z.string().max(255).regex(/^[^/\\]+\.(md|json)$/i), text: z.string().max(512 * 1024) }),
    z.object({ ok: z.literal(false), status: z.enum(['missing', 'denied', 'unavailable']) }),
]);

async function readOrdinaryPreview(preview: Preview) {
    const { sessionId, path } = preview;
    let reply: unknown;
    try {
        reply = await apiSocket.sessionRPC<unknown, { path: string }>(sessionId, 'readFilePreview', { path });
        const parsed = FileReply.safeParse(reply);
        if (parsed.success && (parsed.data.ok || parsed.data.status === 'missing')) return parsed.data;
    } catch { /* A registered execution can outlive its session RPC. */ }
    const workspaceSessions = () => Object.values(storage.getState().sessions)
        .filter(session => session.metadata?.testloopDots?.kind === 'workspace');
    let workspaces = workspaceSessions();
    if (!workspaces.length || workspaces.some(ws => !preview.account.getSessionEncryption(ws.id))) {
        try { await sync.refreshDotsSessions(); } catch { /* Best-effort directory refresh. */ }
        if (!current(preview)) return reply;
        workspaces = workspaceSessions();
    }
    for (const workspace of workspaces) {
        const binding = workspace.metadata?.testloopDots;
        if (binding?.kind !== 'workspace') continue;
        if (!current(preview)) return reply;
        // Each host verifies the registration for this exact execution session.
        try {
            const recovered = await readDotExecutionFilePreview(workspace.id, binding.workspaceId,
                sessionId, randomUUID(), path);
            const parsed = FileReply.safeParse(recovered);
            if (parsed.success && (parsed.data.ok || parsed.data.status === 'missing')) return parsed.data;
        } catch { /* An unavailable workspace does not rule out a registration in another workspace. */ }
    }
    return reply;
}

export async function loadSessionFilePreview(sessionId: string, id: string) {
    const preview = previews.get(id) ?? await restorePreview(sessionId, id);
    if (!preview || preview.sessionId !== sessionId || !current(preview)) return { ok: false, status: 'expired' } as const;
    const session = storage.getState().sessions[sessionId];
    const metadata = session?.metadata?.testloopDots;
    const scope = preview.workReport ?? (metadata?.kind === 'dot' ? {
        workspaceSessionId: metadata.workspaceSessionId, workspaceId: metadata.workspaceId,
        dotId: metadata.dotId, dotSessionId: sessionId,
    } : undefined);
    if (scope && !preview.account.getSessionEncryption(scope.workspaceSessionId)) {
        // A direct link can restore the Dot before the separate workspace session is hydrated.
        await sync.refreshDotsSessions();
        if (!current(preview)) return { ok: false, status: 'expired' } as const;
    }
    const reply = scope
        ? await readDotFilePreview(scope, randomUUID(), preview.path)
        : await readOrdinaryPreview(preview);
    if (!current(preview)) return { ok: false, status: 'expired' } as const;
    const parsed = FileReply.safeParse(reply);
    if (!parsed.success) return { ok: false, status: 'unavailable' } as const;
    if (!parsed.data.ok) return parsed.data;
    return { ...parsed.data, line: preview.line };
}
