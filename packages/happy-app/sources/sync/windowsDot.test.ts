import { it, expect, describe } from 'vitest';
import { createHash, randomUUID } from 'node:crypto';
import {
    localDispatchHint,
    classifyComputerMismatch,
    ComputerMismatchError,
    preferredProfile,
    personalAssistant,
    verifyComputer,
    verifyRegistration,
    type Local,
} from './windowsDot';

const key = 'fixture-public';
const a = { id: 'A', hasApiKey: true, protocol: 'openai-responses', defaultModel: 'choice' };
const b = { ...a, id: 'B' };
function setup() {
    const registration = { publicKey: key, id: 'local', userID: 'owner', machineID: 'machine', projects: [{ directory: 'home' }] };
    const enrollment = { id: 'here', userID: 'owner', digest: 'd', challenge: 'c', registration,
        workerFingerprint: createHash('sha256').update(key).digest('hex') };
    return { worker: { registration, status: { paired: true, userID: 'owner', machineID: 'machine', workerID: 'local',
        projectMapping: { effectiveProjectDir: 'home' }, providers: { profiles: [a, b] },
        executors: { codex: { authenticated: false } }, enrollment } } } as unknown as Local;
}

it('explains missing local dispatch prerequisites without granting any capability', () => {
    const data = setup();
    expect(localDispatchHint(data)).toContain('配对');
    data.worker.status!.enrollment!.state = 'approved';
    expect(localDispatchHint(data)).toContain('启动');
    data.worker.status!.workerProcess = { running: true, pid: 1 };
    data.localHost = { count: 1, sessionId: 's', workspaceId: 'w', dispatchHint: '缺少 requests.get' };
    expect(localDispatchHint(data)).toContain('requests.get');
});

it('keeps the same request across concurrent starts in one workspace', () => {
    const id = randomUUID();
    expect(personalAssistant(id)).toEqual(personalAssistant(id));
    expect(personalAssistant(id).requestId).not.toBe(personalAssistant(randomUUID()).requestId);
});

it('never approves siblings or changes of identity, fingerprint or directory', async () => {
    const data = setup(), st = verifyComputer(data, data, 'owner'), entry = st.enrollment!;
    expect(await verifyRegistration(st, key, entry)).toBe(entry);
    for (const change of [{ id: 'other' }, { userID: 'another' }, { digest: 'different' }, { challenge: 'stale' },
        { workerFingerprint: 'wrong' }, { registration: { ...entry.registration, machineID: 'other' } },
        { registration: { ...entry.registration, projects: [] } }]) {
        await expect(verifyRegistration(st, key, { ...entry, ...change })).rejects.toThrow('mismatch');
    }
    expect(() => verifyComputer(data, data, 'another')).toThrow('account_mismatch');
    st.projectMapping.effectiveProjectDir = 'different';
    expect(() => verifyComputer(setup(), data, 'owner')).toThrow('directory_mismatch');
});

it('honors a binding, prefers official login over guessing and ignores unusable providers', () => {
    const st = setup().worker.status!;
    expect(preferredProfile(st)).toBeUndefined();
    st.executors.codex.boundProviderId = 'B';
    expect(preferredProfile(st)).toBe(b);
    st.providers.profiles = [{ ...st.providers.profiles[0] }, { ...st.providers.profiles[1], protocol: 'anthropic-messages' }];
    expect(preferredProfile(st)).toBeUndefined();
    st.executors.codex.boundProviderId = undefined;
    expect(preferredProfile(st)?.id).toBe('A');
    st.executors.codex.authenticated = true;
    expect(preferredProfile(st)).toBeUndefined();
});

describe('classifyComputerMismatch / verifyComputer', () => {
    it('distinguishes account_mismatch from machine_mismatch, directory_mismatch, and partial_credentials', () => {
        const base = setup();
        expect(classifyComputerMismatch(base, base, 'owner')).toBeNull();
        expect(classifyComputerMismatch(base, base, 'other-user')).toBe('account_mismatch');
        try {
            verifyComputer(base, base, 'other-user');
            throw new Error('should throw');
        } catch (err) {
            expect(err).toBeInstanceOf(ComputerMismatchError);
            expect((err as ComputerMismatchError).code).toBe('account_mismatch');
        }

        const otherMachine = setup();
        otherMachine.worker.status!.machineID = 'other-machine';
        expect(classifyComputerMismatch(base, otherMachine, 'owner')).toBe('machine_mismatch');

        const otherKey = setup();
        otherKey.worker.registration.publicKey = 'other-pk';
        expect(classifyComputerMismatch(base, otherKey, 'owner')).toBe('machine_mismatch');

        const otherDir = setup();
        otherDir.worker.status!.projectMapping.effectiveProjectDir = 'other-dir';
        expect(classifyComputerMismatch(base, otherDir, 'owner')).toBe('directory_mismatch');

        const partial = setup();
        partial.worker.status!.bindingState = 'partial_credentials';
        expect(classifyComputerMismatch(partial, partial, 'owner')).toBe('partial_credentials');
    });

    it('never hides directory or machine mismatches behind account_mismatch', () => {
        const before = setup();
        const dirChanged = setup();
        dirChanged.worker.status!.projectMapping.effectiveProjectDir = 'other-dir';
        expect(classifyComputerMismatch(before, dirChanged, 'other-user')).toBe('directory_mismatch');

        const machineChanged = setup();
        machineChanged.worker.status!.machineID = 'other-machine';
        expect(classifyComputerMismatch(before, machineChanged, 'other-user')).toBe('machine_mismatch');
    });
});
