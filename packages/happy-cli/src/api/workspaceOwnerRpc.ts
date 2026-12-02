import { workspaceOwnerRpcRequestSchema, workspaceReclaimPolicySchema, type WorkspaceReclaimScope } from '@slopus/happy-wire';
import { z } from 'zod';

function localTarget(value: string | undefined): string | undefined {
    if (!value) return;
    try {
        const url = new URL(value);
        if (url.protocol === 'http:' && url.hostname === '127.0.0.1' && url.port && url.href === url.origin + '/') {
            return url.origin;
        }
    } catch { /* Invalid local configuration leaves the bridge disabled. */ }
    return undefined;
}

export function createWorkspaceOwnerRpc(
    config: { url?: string; origin?: string },
    machineID: string,
    bearer: () => string,
) {
    const target = localTarget(config.url);
    const origin = localTarget(config.origin);
    if (!target || !origin) return;

    const failure = (status: number, code: string, dispatch = 'not_started') =>
        ({ status, body: { version: 1, ok: false, error: { code }, dispatch } });

    return async (input: unknown) => {
        const parsed = workspaceOwnerRpcRequestSchema.safeParse(input);
        if (!parsed.success) return failure(400, 'INVALID_REQUEST');
        const { route, body } = parsed.data;
        if ('machineID' in body && body.machineID !== machineID) return failure(403, 'WORKSPACE_SCOPE_DENIED');

        try {
            const response = await fetch(`${target}/api/workspace-owner/v1/${route}`, {
                method: 'POST',
                redirect: 'error',
                signal: AbortSignal.timeout(route === 'reclaim-policy' ? 3_000 : route === 'delivery' ? 155_000 : 24_000),
                headers: { Origin: origin, Authorization: `Bearer ${bearer()}`, 'Content-Type': 'application/json' },
                body: JSON.stringify(body),
            });
            return { status: response.status, body: await response.json() };
        } catch {
            const mayMutate = route === 'closeout' || route === 'admission' && 'action' in body && body.action==='register' || route === 'write' || route === 'delivery' || route === 'reclaim';
            return failure(503, mayMutate ? 'WORKSPACE_RESULT_UNKNOWN' : 'WORKSPACE_MANAGER_UNAVAILABLE',
                mayMutate ? 'unknown' : 'not_started');
        }
    };
}

const policyReply = z.object({ version: z.literal(1), ok: z.literal(true), data: workspaceReclaimPolicySchema });
export async function readWorkspaceReclaimPolicy(rpc: ReturnType<typeof createWorkspaceOwnerRpc>, target: WorkspaceReclaimScope) {
    const reply = await rpc?.({ route: 'reclaim-policy', body: target });
    if (reply?.status !== 200) return 'unknown';
    const result = policyReply.safeParse(reply.body);
    if (!result.success) return 'unknown';
    const policy = result.data.data;
    if (policy.machineID !== target.machineID || policy.projectID !== target.projectID || policy.grantID !== target.grantID) return 'unknown';
    return policy.policy;
}
