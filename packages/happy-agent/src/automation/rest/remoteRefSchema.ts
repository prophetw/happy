import { z } from 'zod';
import { objectID } from './execution';
import { directoryPath, identifier } from './schema';

const remoteName = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/);
const branchRef = z.string().min(12).max(512).regex(/^refs\/heads\/[A-Za-z0-9_./-]+$/)
    .refine(ref => !ref.includes('..') && !ref.endsWith('.') && ref.split('/').every(part => part && !part.startsWith('.') && !part.endsWith('.lock')));
const treePath = z.string().min(1).max(1024).refine(path => !/[\\\x00-\x1f\x7f]/.test(path)
    && path.split('/').every(part => part && part !== '.' && part !== '..'));

export const remoteRefQuerySchema = z.object({ projectID: identifier, remote: remoteName, ref: branchRef,
    path: treePath.optional(), ancestor: objectID.optional() }).strict();
export type RemoteRefQuery = z.infer<typeof remoteRefQuerySchema>;

// These URLs are provisioned by the Worker operator and are never tool inputs.
const remoteURL = z.union([
    z.string().max(2048).regex(/^(?:https:\/\/|ssh:\/\/git@)[A-Za-z0-9.-]+(?::[0-9]+)?\/[A-Za-z0-9_./-]+$/),
    z.string().max(2048).regex(/^git@[A-Za-z0-9.-]+:[A-Za-z0-9_./-]+$/),
    directoryPath,
]);
export const remoteRefPinsSchema = z.record(directoryPath, z.record(remoteName, remoteURL));
export type RemoteRefPins = z.infer<typeof remoteRefPinsSchema>;

const observation = remoteRefQuerySchema.extend({ checkedAt: z.iso.datetime() });
export const remoteRefEvidenceSchema = z.discriminatedUnion('state', [
    observation.extend({ state: z.literal('resolved'), tip: objectID, tree: objectID.optional(),
        entry: z.object({ object: objectID, type: z.enum(['blob', 'tree', 'commit']), mode: z.string().regex(/^[0-7]{6}$/) }).strict().nullable().optional(),
        reachable: z.boolean().optional() }),
    observation.extend({ state: z.literal('ref_not_found') }),
    observation.extend({ state: z.literal('remote_unavailable'), tip: objectID.optional() }),
    observation.extend({ state: z.literal('ref_moved'), tip: objectID, currentTip: objectID.nullable() }),
    observation.extend({ state: z.literal('object_unavailable'), tip: objectID }),
]);
export type RemoteRefEvidence = z.infer<typeof remoteRefEvidenceSchema>;
