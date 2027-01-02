import { z } from 'zod';
import { hash } from '../journal';
import { canonicalBody, serviceClientFingerprint } from './auth';
import { ApiError, identifier, type Connection } from './schema';
import { dotClient, targetFrom, type DotTarget } from './grants';
import { directoryRouteID } from './dotProjects';
import type { MetadataStore } from './store';

const record = z.strictObject({ dotId: z.uuid(), machineID: identifier, checksum: z.string().regex(/^[0-9a-f]{64}$/) });
export const migration = z.strictObject({
    workspaceId: z.uuid(), apply: z.boolean(),
    entries: z.array(record.extend({ grantID: z.uuid(), deleted: z.boolean() })).max(800),
    policies: z.array(record).max(800),
});

export function legacyPolicyKey(userID: string, workspaceId: string, dotId: string, machineID: string) {
    return 'dot-access:' + hash(JSON.stringify([userID, workspaceId, dotId, machineID]));
}

// The gateway holds the exclusive metadata lock. Authenticate and compare the
// entire batch before changing anything. Publish targets before removing grants.
export function migrateDirectories(store: MetadataStore, userID: string, origin: string, input: z.infer<typeof migration>) {
    const { workspaceId, entries, policies, apply } = input;
    const policyKeys = new Set<string>(), ids = new Set<string>();
    const conflict = () => new ApiError('PROJECT_IDENTITY_CHANGED', 409);
    for (const row of policies) {
        const key = legacyPolicyKey(userID, workspaceId, row.dotId, row.machineID);
        const value = store.get(key);
        if (!value || policyKeys.has(key) || hash(JSON.stringify(value)) !== row.checksum) throw conflict();
        policyKeys.add(key);
    }
    const move = entries.map(row => {
        const old = store.get<Connection>('dot-grant:' + row.grantID);
        if (!old || ids.has(row.grantID) || old.id !== row.grantID || old.userID !== userID || !old.dotOwnerPath
            || old.dotBinding?.workspaceId !== workspaceId || old.dotBinding.dotId !== row.dotId || old.machineID !== row.machineID
            || old.credentialMode !== 'service-token-v1' || old.scopeVersion !== 3
            || store.get('connection:' + old.id) || store.get('service-token:' + old.id)
            || hash(JSON.stringify(old)) !== row.checksum) throw conflict();
        ids.add(row.grantID);
        const client = dotClient(userID, old.dotBinding);
        const target = targetFrom(old);
        if (old.clientID !== client.id || old.clientFingerprint !== serviceClientFingerprint(client)
            || !row.deleted && directoryRouteID(origin, { ...old.dotBinding, machineID: old.machineID, directory: target.project.directory }) !== old.id)
            throw conflict();
        if (row.deleted) target.state = 'revoked';
        const revision = store.get<{ revision: number }>(legacyPolicyKey(userID, workspaceId, row.dotId, row.machineID))?.revision;
        if (revision) target.dotAccessRevision = revision;
        const prior = store.get<DotTarget>('dot-target:' + old.id);
        if (prior && canonicalBody(target) !== canonicalBody(prior)) throw conflict();
        return { target, prior };
    });
    const historical: Connection[] = [];
    for (const c of store.list<Connection>('dot-grant:')) {
        if (c.userID !== userID || c.dotBinding?.workspaceId !== workspaceId || ids.has(c.id)) continue;
        const key = legacyPolicyKey(userID, workspaceId, c.dotBinding.dotId, c.machineID);
        if (!policyKeys.has(key)) continue;
        if (c.dotOwnerPath) throw conflict();
        // Preserve exactly the identity already signed into queued continuations.
        const revision = store.get<{ revision: number }>(key)?.revision;
        if (c.dotContinuation && revision && c.dotAccessRevision !== revision) historical.push({ ...c, dotAccessRevision: revision });
    }
    if (apply) {
        for (const { target, prior } of move) if (!prior) store.set('dot-target:' + target.id, target);
        for (const c of historical) store.set('dot-grant:' + c.id, c);
        for (const { target } of move) {
            store.delete('service-usage:' + target.id);
            store.delete('dot-grant:' + target.id);
        }
        for (const key of policyKeys) store.delete(key);
    }
    return { count: move.length, policies: policyKeys.size, historical: historical.length };
}
