import { randomUUID } from 'expo-crypto';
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

// References stay in memory. An Expo route or browser history entry contains only the random ID.
export function storeSessionFilePreview(sessionId: string, reference: FileReference, workReport?: Preview['workReport']) {
    const id = randomUUID();
    if (previews.size >= 32) previews.delete(previews.keys().next().value!);
    previews.set(id, { ...reference, sessionId, workReport, account: sync.encryption, server: getServerUrl() });
    return id;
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
    if (!current(preview)) return reply;
    const workspaces = Object.values(storage.getState().sessions).filter(s => s.metadata?.testloopDots?.kind === 'workspace');
    const workspace = workspaces.length === 1 ? workspaces[0] : undefined;
    if (workspace?.metadata?.testloopDots?.kind === 'workspace') {
        // The workspace host may read only a task explicitly registered for this exact execution session.
        try {
            const recovered = await readDotExecutionFilePreview(workspace.id, workspace.metadata.testloopDots.workspaceId,
                sessionId, randomUUID(), path);
            const parsed = FileReply.safeParse(recovered);
            if (parsed.success && (parsed.data.ok || parsed.data.status === 'missing')) return parsed.data;
        } catch { /* Preserve the original session failure if the host cannot confirm a matching execution. */ }
    }
    return reply;
}

export async function loadSessionFilePreview(sessionId: string, id: string) {
    const preview = previews.get(id);
    if (!preview || preview.sessionId !== sessionId || !current(preview)) return { ok: false, status: 'expired' } as const;
    const session = storage.getState().sessions[sessionId];
    const metadata = session?.metadata?.testloopDots;
    const scope = preview.workReport ?? (metadata?.kind === 'dot' ? {
        workspaceSessionId: metadata.workspaceSessionId, workspaceId: metadata.workspaceId,
        dotId: metadata.dotId, dotSessionId: sessionId,
    } : undefined);
    const reply = scope
        ? await readDotFilePreview(scope, randomUUID(), preview.path)
        : await readOrdinaryPreview(preview);
    if (!current(preview)) return { ok: false, status: 'expired' } as const;
    const parsed = FileReply.safeParse(reply);
    if (!parsed.success) return { ok: false, status: 'unavailable' } as const;
    if (!parsed.data.ok) return parsed.data;
    return { ...parsed.data, line: preview.line };
}
