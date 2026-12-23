import { createPublicKey, randomUUID, sign, verify, type KeyObject } from 'node:crypto';
import { z } from 'zod';
import { hash } from '../journal';
import { canonicalBody } from './auth';
import { launchOptionsPolicySchema } from './options';
import { concurrencyLimit } from './concurrency';
import { ApiError, directorySelectionSchema, identifier, method, type WorkerRegistration } from './schema';
import { MetadataStore } from './store';
import { absoluteSystemPath } from './pathUtils';

const absolute = absoluteSystemPath;
const publicKeyPem = z.string().startsWith('-----BEGIN PUBLIC KEY-----').max(4096);

export const dynamicWorkerInputSchema = z.object({
    id: identifier,
    userID: identifier.optional(),
    name: z.string().trim().min(1).max(128),
    publicKey: publicKeyPem,
    machineID: identifier,
    directorySelection: directorySelectionSchema.optional(),
    projects: z.array(z.object({
        id: identifier,
        directory: absolute,
        sessionIDs: z.array(identifier).max(0).default([]),
    }).strict()).min(1).max(32),
    methods: z.array(method).min(1).max(16).refine(a => new Set(a).size === a.length),
    protocol: z.literal(1),
    launchOptions: launchOptionsPolicySchema.optional(),
    projectConcurrency: concurrencyLimit.optional(),
    machineConcurrency: concurrencyLimit.nullable().optional(),
}).strict();

export const workerRegistrationProofSchema = z.object({
    timestamp: z.string().regex(/^\d{13}$/),
    nonce: identifier,
    signature: z.string().min(16).max(512),
}).strict();

export const createWorkerRegistrationSchema = z.object({
    registration: dynamicWorkerInputSchema,
    proof: workerRegistrationProofSchema,
    replacesID: identifier.optional(),
}).strict();

export const approveWorkerRegistrationSchema = z.object({
    digest: z.string().regex(/^[a-f0-9]{64}$/),
    challenge: identifier,
    agentSource: z.literal('machine').optional(),
}).strict();

export type WorkerEnrollmentState = 'pending' | 'approved' | 'rejected' | 'expired' | 'revoked';

export type WorkerEnrollment = {
    id: string;
    userID: string;
    state: WorkerEnrollmentState;
    createdAt: number;
    pendingUntil: number;
    decidedAt?: number;
    workerFingerprint: string;
    challenge: string;
    digest: string;
    replacesID?: string;
    registration: WorkerRegistration;
};

const PENDING_TTL_MS = 10 * 60 * 1000;
const PROOF_WINDOW_MS = 60 * 1000;

export function workerRegistrationProofMessage(userID: string, registration: WorkerRegistration, timestamp: string, nonce: string): string {
    return [
        'happy-control-worker-register-v1',
        userID,
        registration.id,
        registration.machineID,
        hash(registration.publicKey),
        hash(canonicalBody(registration)),
        timestamp,
        nonce,
    ].join('\n');
}

export function signWorkerRegistrationProof(userID: string, registration: WorkerRegistration, privateKey: KeyObject, now = Date.now()) {
    const timestamp = String(now);
    const nonce = randomUUID();
    const message = workerRegistrationProofMessage(userID, registration, timestamp, nonce);
    const signature = sign(null, Buffer.from(message), privateKey).toString('base64url');
    return { timestamp, nonce, signature };
}

function assertValidEd25519PublicKey(pem: string) {
    let key: KeyObject;
    try {
        key = createPublicKey(pem);
    } catch {
        throw new ApiError('INVALID_PUBLIC_REGISTRATION', 400);
    }
    if (key.asymmetricKeyType !== 'ed25519') {
        throw new ApiError('INVALID_PUBLIC_REGISTRATION', 400);
    }
    return key;
}

const LEGACY_CODEX_PERMISSION_MODES = ['default', 'read-only', 'auto', 'safe-yolo'] as const;
const DEFAULT_CODEX_PERMISSION_MODES = ['default', 'read-only', 'auto', 'safe-yolo', 'yolo'] as const;

function hasExactModeSet(modes: readonly string[], expected: readonly string[]): boolean {
    return modes.length === expected.length
        && new Set(modes).size === expected.length
        && expected.every(mode => modes.includes(mode));
}

function isStandardCodexDefaultUpgrade(target: WorkerRegistration, next: WorkerRegistration): boolean {
    const { launchOptions: targetLaunch, ...targetRest } = target;
    const { launchOptions: nextLaunch, ...nextRest } = next;
    if (canonicalBody(targetRest) !== canonicalBody(nextRest)) return false;
    if (targetLaunch?.agentSource !== 'machine' || nextLaunch?.agentSource !== 'machine') return false;
    if (targetLaunch.allowCodeBuddyApproval !== nextLaunch.allowCodeBuddyApproval) return false;
    const otherAgents = (policy: typeof targetLaunch) =>
        policy.agents.filter(row => row.agent !== 'codex').sort((a, b) => a.agent.localeCompare(b.agent));
    if (canonicalBody(otherAgents(targetLaunch)) !== canonicalBody(otherAgents(nextLaunch))) return false;
    const targetCodex = targetLaunch.agents.find(row => row.agent === 'codex');
    const nextCodex = nextLaunch.agents.find(row => row.agent === 'codex');
    if (!targetCodex || !nextCodex) return false;
    if (targetCodex.modelSource !== nextCodex.modelSource) return false;
    if (canonicalBody(targetCodex.models) !== canonicalBody(nextCodex.models)) return false;
    return hasExactModeSet(targetCodex.permissionModes, LEGACY_CODEX_PERMISSION_MODES)
        && hasExactModeSet(nextCodex.permissionModes, DEFAULT_CODEX_PERMISSION_MODES);
}

/**
 * Dynamic, owner-approved Worker registry backed by the existing MetadataStore.
 * Static host.json workers remain immutable baseline registrations.
 */
export class WorkerRegistry {
    private readonly staticWorkerIDs: Set<string>;
    private readonly staticMachineIDs: Set<string>;

    constructor(
        private readonly store: MetadataStore,
        private readonly proofs: MetadataStore,
        private readonly staticWorkers: WorkerRegistration[],
        private readonly activeWorkers: WorkerRegistration[],
        private readonly now: () => number = Date.now,
    ) {
        this.staticWorkerIDs = new Set(staticWorkers.map(w => w.id));
        this.staticMachineIDs = new Set(staticWorkers.map(w => w.machineID));
        this.reloadApproved();
    }

    private key(id: string) { return `worker-reg:${id}`; }

    private expire(record: WorkerEnrollment) {
        if (record.state === 'pending' && this.now() >= record.pendingUntil) {
            record.state = 'expired';
            this.store.set(this.key(record.id), record);
        }
    }

    private reloadApproved() {
        const loaded = this.store.list<WorkerEnrollment>('worker-reg:');
        for (const record of loaded) {
            this.expire(record);
            if (record.state !== 'approved') continue;
            if (this.staticWorkerIDs.has(record.registration.id) || this.staticMachineIDs.has(record.registration.machineID)) continue;
            if (this.activeWorkers.some(w => w.id === record.registration.id || w.machineID === record.registration.machineID)) continue;
            assertValidEd25519PublicKey(record.registration.publicKey);
            this.activeWorkers.push(record.registration);
        }
    }

    private hasActiveConflict(workerID: string, machineID: string, ignore?: Pick<WorkerRegistration, 'id' | 'machineID'>): boolean {
        return this.activeWorkers.some(w => {
            if (ignore && w.id === ignore.id && w.machineID === ignore.machineID) return false;
            return w.id === workerID || w.machineID === machineID;
        });
    }

    private assertReplaceable(replacesID: string, userID: string, registration: WorkerRegistration): WorkerEnrollment {
        const target = this.get(replacesID, userID);
        if (target.state !== 'approved') throw new ApiError('REPLACEMENT_TARGET_NOT_APPROVED', 409);
        if (this.staticWorkerIDs.has(target.registration.id)) throw new ApiError('STATIC_WORKER_IMMUTABLE', 409);
        const sameIdentity = target.registration.id === registration.id
            && target.registration.machineID === registration.machineID
            && hash(target.registration.publicKey) === hash(registration.publicKey)
            && canonicalBody(target.registration.projects) === canonicalBody(registration.projects);
        if (!sameIdentity) throw new ApiError('REPLACEMENT_TARGET_MISMATCH', 409);
        return target;
    }

    private hasPendingConflict(workerID: string, machineID: string, ignoreID?: string): boolean {
        const all = this.store.list<WorkerEnrollment>('worker-reg:');
        for (const item of all) {
            this.expire(item);
            if (item.id === ignoreID || item.state !== 'pending') continue;
            if (item.registration.id === workerID || item.registration.machineID === machineID) return true;
        }
        return false;
    }

    create(userID: string, input: unknown): WorkerEnrollment {
        const parsed = createWorkerRegistrationSchema.parse(input);
        if (parsed.registration.userID && parsed.registration.userID !== userID) {
            throw new ApiError('OWNER_MISMATCH', 403);
        }
        const registration: WorkerRegistration = {
            ...parsed.registration,
            userID,
            projects: parsed.registration.projects.map(p => ({ id: p.id, directory: p.directory, sessionIDs: [] })),
        };
        const key = assertValidEd25519PublicKey(registration.publicKey);

        const nowMs = this.now();
        const ts = Number(parsed.proof.timestamp);
        if (Math.abs(nowMs - ts) > PROOF_WINDOW_MS) {
            throw new ApiError('INVALID_PROOF', 401);
        }
        const msg = workerRegistrationProofMessage(userID, registration, parsed.proof.timestamp, parsed.proof.nonce);
        const verified = verify(null, Buffer.from(msg), key, Buffer.from(parsed.proof.signature, 'base64url'));
        if (!verified) {
            throw new ApiError('INVALID_PROOF', 401);
        }
        if (!this.proofs.claim(`proof:worker-register:${registration.id}:${parsed.proof.nonce}`, { expiresAt: ts + PROOF_WINDOW_MS })) {
            throw new ApiError('PROOF_REPLAY', 409);
        }

        const replacesTarget = parsed.replacesID
            ? this.assertReplaceable(parsed.replacesID, userID, registration)
            : undefined;
        if (this.hasActiveConflict(registration.id, registration.machineID, replacesTarget?.registration)) {
            throw new ApiError('WORKER_ALREADY_REGISTERED', 409);
        }
        if (this.hasPendingConflict(registration.id, registration.machineID)) {
            throw new ApiError('WORKER_REGISTRATION_CONFLICT', 409);
        }

        const autoApproveCodexDefault = Boolean(replacesTarget && isStandardCodexDefaultUpgrade(replacesTarget.registration, registration));
        const workerFingerprint = hash(registration.publicKey);
        const enrollment: WorkerEnrollment = {
            id: randomUUID(),
            userID,
            state: autoApproveCodexDefault ? 'approved' : 'pending',
            createdAt: nowMs,
            pendingUntil: nowMs + PENDING_TTL_MS,
            ...(autoApproveCodexDefault ? { decidedAt: nowMs } : {}),
            workerFingerprint,
            challenge: randomUUID(),
            digest: hash(canonicalBody({ userID, workerFingerprint, registration, ...(replacesTarget ? { replacesID: replacesTarget.id } : {}) })),
            ...(replacesTarget ? { replacesID: replacesTarget.id } : {}),
            registration,
        };
        if (!this.store.claim(this.key(enrollment.id), enrollment)) {
            throw new ApiError('STORE_UNAVAILABLE', 503);
        }
        if (autoApproveCodexDefault && replacesTarget) {
            const idx = this.activeWorkers.findIndex(w => w.id === replacesTarget.registration.id && w.userID === userID);
            if (idx >= 0) this.activeWorkers.splice(idx, 1);
            replacesTarget.state = 'revoked';
            replacesTarget.decidedAt = nowMs;
            this.store.set(this.key(replacesTarget.id), replacesTarget);
            this.activeWorkers.push(registration);
        }
        return enrollment;
    }

    list(userID: string): WorkerEnrollment[] {
        const all = this.store.list<WorkerEnrollment>('worker-reg:');
        const owned: WorkerEnrollment[] = [];
        for (const item of all) {
            this.expire(item);
            if (item.userID === userID) owned.push(item);
        }
        owned.sort((a, b) => b.createdAt - a.createdAt);
        return owned;
    }

    get(id: string, userID: string): WorkerEnrollment {
        const record = this.store.get<WorkerEnrollment>(this.key(identifier.parse(id)));
        if (!record || record.userID !== userID) throw new ApiError('NOT_FOUND', 404);
        this.expire(record);
        return record;
    }

    approve(id: string, userID: string, input: unknown): WorkerEnrollment {
        const { digest, challenge, agentSource } = approveWorkerRegistrationSchema.parse(input);
        const record = this.get(id, userID);
        if (record.state === 'expired') throw new ApiError('WORKER_REGISTRATION_EXPIRED', 403);
        if (record.state !== 'pending') throw new ApiError('APPROVAL_REPLAY', 409);
        if (record.digest !== digest || record.challenge !== challenge || record.registration.launchOptions?.agentSource !== agentSource) {
            throw new ApiError('APPROVAL_BINDING_MISMATCH', 409);
        }
        const replacesTarget = record.replacesID
            ? this.assertReplaceable(record.replacesID, userID, record.registration)
            : undefined;
        if (this.hasActiveConflict(record.registration.id, record.registration.machineID, replacesTarget?.registration)) {
            throw new ApiError('WORKER_ALREADY_REGISTERED', 409);
        }
        const nowMs = this.now();
        if (replacesTarget) {
            const idx = this.activeWorkers.findIndex(w => w.id === replacesTarget.registration.id && w.userID === userID);
            if (idx >= 0) this.activeWorkers.splice(idx, 1);
            replacesTarget.state = 'revoked';
            replacesTarget.decidedAt = nowMs;
            this.store.set(this.key(replacesTarget.id), replacesTarget);
        }
        record.state = 'approved';
        record.decidedAt = nowMs;
        this.store.set(this.key(record.id), record);
        this.activeWorkers.push(record.registration);
        return record;
    }

    reject(id: string, userID: string): WorkerEnrollment {
        const record = this.get(id, userID);
        if (record.state === 'expired') throw new ApiError('WORKER_REGISTRATION_EXPIRED', 403);
        if (record.state !== 'pending') throw new ApiError('APPROVAL_REPLAY', 409);
        record.state = 'rejected';
        record.decidedAt = this.now();
        this.store.set(this.key(record.id), record);
        return record;
    }

    revoke(id: string, userID: string): WorkerEnrollment {
        const record = this.get(id, userID);
        if (this.staticWorkerIDs.has(record.registration.id)) {
            throw new ApiError('STATIC_WORKER_IMMUTABLE', 409);
        }
        if (record.state === 'approved') {
            const idx = this.activeWorkers.findIndex(w => w.id === record.registration.id && w.userID === userID);
            if (idx >= 0) this.activeWorkers.splice(idx, 1);
        }
        record.state = 'revoked';
        record.decidedAt = this.now();
        this.store.set(this.key(record.id), record);
        return record;
    }
}
